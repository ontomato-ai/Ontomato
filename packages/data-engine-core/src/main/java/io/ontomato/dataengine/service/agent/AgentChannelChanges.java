package io.ontomato.dataengine.service.agent;

import static io.ontomato.dataengine.service.agent.OntologyAgentStore.*;
import com.alibaba.fastjson2.JSONObject;
import java.time.Clock;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;

/**
 * Business commit points signal references; status and results remain with their owners.
 *
 * <p>Runtime change signals are persisted on {@code ontology_agent_runs.pending_change_kind} and retried by
 * {@link #deliverPendingRunChanges()}. Because each run produces at most one {@code progress} signal (monotonic
 * {@code runtime_admitted} flip) and at most one {@code delivery} signal ({@code UNIQUE(run_id,source,source_id)} on
 * {@code ontology_retrieval_deliveries}), with {@code delivery} superseding {@code progress}, storing only the latest
 * pending kind and clearing conditionally on that kind never drops a signal.
 */
@Service
public class AgentChannelChanges {
  static final int DEFAULT_BATCH_LIMIT = 10;
  static final long DEFAULT_BATCH_BUDGET_MS = 3_000L;
  static final long DEFAULT_INITIAL_BACKOFF_MS = 2_000L;
  static final long DEFAULT_MAX_BACKOFF_MS = 30_000L;
  static final long DEFAULT_ERROR_ESCALATION_MS = 180_000L;

  private record RetryState(int failures, long firstFailedAtMillis, long nextRetryAtMillis, boolean escalated) {}

  private final OntologyAgentStore store;
  private final AgentRuntimeClient runtime;
  private final RestClient workbench;
  private final Clock clock;
  private final int batchLimit;
  private final long batchBudgetMs;
  private final long initialBackoffMs;
  private final long maxBackoffMs;
  private final long errorEscalationMs;
  private final ConcurrentHashMap<String, RetryState> retryStates = new ConcurrentHashMap<>();
  private static final org.slf4j.Logger LOG = org.slf4j.LoggerFactory.getLogger(AgentChannelChanges.class);

  @Autowired
  public AgentChannelChanges(OntologyAgentStore store, AgentRuntimeClient runtime,
      @Value("${WORKBENCH_INTERNAL_URL:${AGENT_RUNTIME_CALLBACK_URL:http://127.0.0.1:3000}}") String url,
      @Value("${ONTOMATO_QUERY_SERVICE_TOKEN:}") String token) {
    this(store, runtime, url, token, Clock.systemUTC(), DEFAULT_BATCH_LIMIT, DEFAULT_BATCH_BUDGET_MS,
        DEFAULT_INITIAL_BACKOFF_MS, DEFAULT_MAX_BACKOFF_MS, DEFAULT_ERROR_ESCALATION_MS);
  }

  AgentChannelChanges(OntologyAgentStore store, AgentRuntimeClient runtime, String url, String token, Clock clock,
      int batchLimit, long batchBudgetMs, long initialBackoffMs, long maxBackoffMs, long errorEscalationMs) {
    this.store = store;
    this.runtime = runtime;
    this.clock = clock;
    this.batchLimit = batchLimit;
    this.batchBudgetMs = batchBudgetMs;
    this.initialBackoffMs = initialBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.errorEscalationMs = errorEscalationMs;
    var requests = new org.springframework.http.client.SimpleClientHttpRequestFactory();
    requests.setConnectTimeout(5000);
    requests.setReadTimeout(30000);
    workbench = RestClient.builder().requestFactory(requests).baseUrl(url)
        .defaultHeader("X-Ontomato-Query-Service-Token", token).build();
  }

  /** Fast-path notification to runtime; failures stay persisted for recovery and never disrupt the caller. */
  public void run(String session, String run, Owner owner, String kind) {
    try {
      var row = store.run(session, run, owner);
      if (!row.getJSONObject("request").getBooleanValue("agentChannel")) return;
    } catch (Exception failure) {
      LOG.warn("Failed to inspect run before change delivery: domain={} run={} kind={}",
          owner.domainId(), run, kind, failure);
      return;
    }
    deliverRunChange(owner.domainId(), run, kind);
  }

  /** Re-delivers persisted runtime change signals within bounded batch size, time budget and per-run backoff. */
  public void deliverPendingRunChanges() {
    List<JSONObject> pending;
    try {
      pending = store.rows(
          "SELECT r.id,r.pending_change_kind,s.domain_id FROM ontology_agent_runs r"
              + " JOIN ontology_agent_sessions s ON s.id=r.session_id"
              + " WHERE r.pending_change_kind IS NOT NULL ORDER BY r.created_at,r.id");
    } catch (Exception failure) {
      LOG.warn("Failed to scan pending agent run changes", failure);
      return;
    }
    if (pending.isEmpty()) {
      retryStates.clear();
      return;
    }
    long started = clock.millis();
    int attempted = 0;
    for (var row : pending) {
      long now = clock.millis();
      if (attempted >= batchLimit || (attempted > 0 && now - started >= batchBudgetMs)) break;
      String run = row.getString("id");
      RetryState state = retryStates.get(run);
      if (state != null && now < state.nextRetryAtMillis()) continue;
      attempted++;
      deliverRunChange(row.getString("domain_id"), run, row.getString("pending_change_kind"));
    }
  }

  private void deliverRunChange(String domain, String run, String kind) {
    try {
      runtime.json(domain, run, "/v1/channel/runs/" + run + "/changed", "POST", JSONObject.of("kind", kind), null);
      clearPendingChange(domain, run, kind, false);
    } catch (AgentHttpException failure) {
      // Runtime only opens HTTP after full PG recovery and reads admissions directly from PG, so 404 means unknown run.
      if (failure.status() == 404) {
        clearPendingChange(domain, run, kind, true);
        return;
      }
      recordDeliveryFailure(domain, run, kind, failure);
    } catch (Exception failure) {
      recordDeliveryFailure(domain, run, kind, failure);
    }
  }

  private void clearPendingChange(String domain, String run, String kind, boolean missing) {
    try {
      store.update(
          "UPDATE ontology_agent_runs SET pending_change_kind=NULL WHERE id=? AND pending_change_kind=?",
          uuid(run), kind);
    } catch (Exception failure) {
      LOG.warn("Failed to clear pending agent change: domain={} run={} kind={}", domain, run, kind, failure);
      return;
    }
    RetryState previous = retryStates.remove(run);
    if (missing) {
      if (previous != null) {
        LOG.info("Agent change delivery stopped after runtime 404: domain={} run={} kind={} attempts={}",
            domain, run, kind, previous.failures());
      } else {
        LOG.info("Agent runtime reported run missing (404), clearing pending change: domain={} run={} kind={}",
            domain, run, kind);
      }
    } else if (previous != null) {
      LOG.info("Agent change delivery recovered: domain={} run={} kind={} attempts={}",
          domain, run, kind, previous.failures());
    }
  }

  private void recordDeliveryFailure(String domain, String run, String kind, Exception failure) {
    long now = clock.millis();
    retryStates.compute(run, (ignored, previous) -> {
      int failures = previous == null ? 1 : previous.failures() + 1;
      long firstFailedAt = previous == null ? now : previous.firstFailedAtMillis();
      long delay = Math.min(maxBackoffMs, initialBackoffMs << Math.min(failures - 1, 10));
      boolean escalated = previous != null && previous.escalated();
      if (previous == null) {
        LOG.warn("Agent change delivery failed, will retry: domain={} run={} kind={}", domain, run, kind, failure);
      } else if (!escalated && now - firstFailedAt >= errorEscalationMs) {
        escalated = true;
        LOG.error(
            "Agent change delivery still failing after {}ms: domain={} run={} kind={} attempts={}",
            now - firstFailedAt, domain, run, kind, failures, failure);
      } else {
        LOG.debug("Agent change delivery retry failed: domain={} run={} kind={} attempts={}",
            domain, run, kind, failures, failure);
      }
      return new RetryState(failures, firstFailedAt, now + delay, escalated);
    });
  }

  /** A check belongs to the reply that adopted the checked outputs, whichever round delivered them. */
  public void job(String job) {
    for(var row:store.rows("SELECT r.quality_adoption->>'replyRunId' AS reply,s.domain_id FROM ontology_agent_runs r JOIN ontology_agent_sessions s ON s.id=r.session_id WHERE r.qc_id=? AND r.quality_adoption IS NOT NULL",uuid(job)))
      reply(row.getString("domain_id"),row.getString("reply"));
  }
  /** The reply's run lives on the workbench host; only a reference crosses, the workbench signals its own run. */
  public void reply(String domain,String run) {
    try {
      workbench.post().uri("/internal/assistant/runs/{run}/quality-changed",run).header("X-Domain-Id",domain).retrieve().toBodilessEntity();
    } catch(Exception failure) {
      LOG.warn("Workbench quality change delivery failed: domain={} run={}",domain,run,failure);
    }
  }
}
