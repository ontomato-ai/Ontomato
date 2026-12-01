package io.ontomato.dataengine.service.impl;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.AuditLog;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.AuditLogDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.FunctionPackage.ExplanationWrite;
import io.ontomato.dataengine.service.FunctionReExplainJobService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SessionRegistryService;
import io.ontomato.dataengine.service.agent.AgentJson;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

@Service
public class FunctionReExplainJobServiceImpl implements FunctionReExplainJobService {
  private static final Logger LOG = LoggerFactory.getLogger(FunctionReExplainJobServiceImpl.class);

  private final OntologyAgentStore store;
  private final SessionRegistryService sessions;
  private final FunctionDao functions;
  private final FunctionCodeExplanationService explanations;
  private final CapabilityDefinitions capabilities;
  private static final String BACKFILL = "system-backfill";
  private final AuditLogDao audit;

  private record Job(UUID id, String domain, String actorId, String actorName, User domainEditor) {
    boolean backfill() {
      return domainEditor == null;
    }
  }
  private final Set<UUID> activeJobs = ConcurrentHashMap.newKeySet();
  private final ExecutorService worker = Executors.newSingleThreadExecutor();

  public FunctionReExplainJobServiceImpl(OntologyAgentStore store, SessionRegistryService sessions,
      FunctionDao functions, FunctionCodeExplanationService explanations, CapabilityDefinitions capabilities,
      AuditLogDao audit) {
    this.store = store;
    this.sessions = sessions;
    this.functions = functions;
    this.explanations = explanations;
    this.capabilities = capabilities;
    this.audit = audit;
  }

  @PostConstruct
  void initialize() {
    store.update("""
        CREATE TABLE IF NOT EXISTS function_reexplain_jobs (
          job_id uuid PRIMARY KEY,
          domain_id text NOT NULL,
          user_id text NOT NULL,
          owner_node text NOT NULL,
          state jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
        """);
    store.update("""
        ALTER TABLE function_reexplain_jobs
        ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()
        """);
    store.update("""
        UPDATE function_reexplain_jobs SET state=state || ?::jsonb, updated_at=now()
        WHERE state->>'status' IN ('queued','running') AND (owner_node=? OR updated_at < now() - interval '30 minutes')
        """, AgentJson.json(interrupted()), sessions.getNodeId());
  }

  @PreDestroy
  void stop() {
    worker.shutdownNow();
  }

  @Override
  public JSONObject start(List<String> ids, boolean missingOnly, User user, String lang) {
    String domain = user.getDomainId();
    boolean domainWide = ids == null || ids.isEmpty();
    var failures = new JSONArray();
    List<Function> candidates = new ArrayList<>();
    if (domainWide) {
      candidates.addAll(functions.queryExecutableByDomain(domain));
    } else {
      for (String requested : new LinkedHashSet<>(ids)) {
        var function = functions.queryById(requested);
        if (executableInDomain(function, domain)) candidates.add(function);
        else failures.add(JSONObject.of("id", requested, "message", "Function not found"));
      }
    }
    var subject = capabilities.subject(user);
    var selected = candidates.stream()
        .filter(fn -> executableInDomain(fn, domain))
        .filter(fn -> !domainWide || capabilities.allows(subject, CapabilityDefinitions.access(fn, Verb.EDIT)))
        .toList();
    if (!domainWide)
      for (var function : selected) capabilities.require(subject, CapabilityDefinitions.access(function, Verb.EDIT));
    var job = new Job(UUID.randomUUID(), domain, user.getId(), user.getUserName(), user);
    return start(job, selected, failures, missingOnly, lang);
  }

  @Override
  public List<JSONObject> startBackfill(List<String> domains, String actorId, String actorName, String lang) {
    var jobs = new ArrayList<JSONObject>();
    for (String domain : domains) {
      var job = new Job(UUID.randomUUID(), domain, actorId, actorName, null);
      jobs.add(start(job, functions.queryExecutableByDomain(domain), new JSONArray(), true, lang));
    }
    return jobs;
  }

  private JSONObject start(Job job, List<Function> selected, JSONArray failures, boolean missingOnly, String lang) {
    UUID id = job.id();
    String now = Instant.now().toString();
    var initial = JSONObject.of("jobId", id.toString(), "domainId", job.domain(),
        "status", job.backfill() ? "queued" : "running",
        "missingOnly", missingOnly, "total", selected.size() + failures.size(), "processed", failures.size(), "succeeded", 0,
        "skipped", 0, "failed", failures.size(), "startedAt", job.backfill() ? null : now, "finishedAt", null,
        "failures", failures, "warnings", new JSONArray());
    if (job.backfill()) {
      initial.put("mode", BACKFILL);
      initial.put("queuedAt", now);
    }
    var running = AgentJson.copy(initial);
    activeJobs.add(id);
    try {
      store.transaction(() -> {
        store.update("""
            INSERT INTO function_reexplain_jobs(job_id,domain_id,user_id,owner_node,state)
            VALUES(?,?,?,?,?::jsonb)
            """, id, job.domain(), job.actorId(), sessions.getNodeId(), AgentJson.json(initial));
        if (job.backfill()) audit(job, "queued", JSONObject.of("total", initial.getIntValue("total")));
        return null;
      });
      try {
        worker.execute(() -> run(job, running, selected, lang));
      } catch (RejectedExecutionException unavailable) {
        finish(job, initial, "interrupted");
        throw unavailable;
      }
    } catch (RuntimeException unavailable) {
      activeJobs.remove(id);
      throw unavailable;
    }
    return initial;
  }

  private void run(Job job, JSONObject state, List<Function> selected, String lang) {
    try {
      if (job.backfill() && !beginBackfill(job, state)) return;
      if (job.backfill() && !explanations.hasConfiguredModel(job.domain())) {
        state.put("reason", "MODEL_NOT_CONFIGURED");
        state.put("skipped", selected.size());
        state.put("processed", selected.size());
        finish(job, state, "skipped");
        return;
      }
      boolean modelUnavailable = process(job, state, selected, lang);
      String status;
      if (Thread.currentThread().isInterrupted()) status = "interrupted";
      else if (modelUnavailable) status = "model_unavailable";
      else if (job.backfill() && state.getIntValue("failed") > 0) status = "completed_with_failures";
      else status = "completed";
      finish(job, state, status);
    } catch (Exception error) {
      LOG.error("Function re-explanation job {} failed", job.id(), error);
      state.put("reason", failureCode(error));
      finish(job, state, "failed");
    } finally {
      activeJobs.remove(job.id());
    }
  }

  private boolean beginBackfill(Job job, JSONObject state) {
    state.put("status", "running");
    state.put("startedAt", Instant.now().toString());
    return store.transaction(() -> {
      int changed = store.update("""
          UPDATE function_reexplain_jobs SET updated_at=now(), state=?::jsonb
          WHERE job_id=? AND state->>'status'='queued'
          """, AgentJson.json(state), job.id());
      if (changed == 0) return false;
      audit(job, "started", JSONObject.of("total", state.getIntValue("total")));
      return true;
    });
  }

  private boolean process(Job job, JSONObject state, List<Function> selected, String lang) {
    boolean missingOnly = state.getBooleanValue("missingOnly");
    String previousModelFailure = null;
    int consecutiveModelFailures = 0;
    for (var candidate : selected) {
      if (Thread.currentThread().isInterrupted()) return false;
      try {
        var next = AgentJson.copy(state);
        var function = requireCurrent(candidate.getId(), job.domain());
        requireEdit(job, function);
        if (missingOnly && FunctionPackage.isExplanationReady(function)) {
          if (!advance(job.id(), next, "skipped")) return false;
          state.putAll(next);
          continue;
        }
        var explanation = explanations.explainFunction(function, lang);
        previousModelFailure = null;
        consecutiveModelFailures = 0;
        boolean recorded = store.transaction(() -> {
          if (!lockRunning(job.id())) return false;
          ExplanationWrite result = update(function, explanation, job, missingOnly);
          var warning = result.warning(candidate.getId());
          if (warning != null) next.getJSONArray("warnings").add(warning);
          return advance(job.id(), next, result.saved() ? "succeeded" : "skipped");
        });
        if (!recorded) return false;
        state.putAll(next);
      } catch (Exception error) {
        if (Thread.currentThread().isInterrupted()) return false;
        String modelFailure = job.backfill() ? modelFailureCode(error) : null;
        if (modelFailure == null) consecutiveModelFailures = 0;
        else if (modelFailure.equals(previousModelFailure)) consecutiveModelFailures++;
        else consecutiveModelFailures = 1;
        previousModelFailure = modelFailure;
        boolean stopDomain = consecutiveModelFailures >= 2;
        var next = AgentJson.copy(state);
        boolean recorded = store.transaction(() -> {
          if (!lockRunning(job.id())) return false;
          if (modelFailure == null) {
            String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
            String code = failureCode(error);
            next.getJSONArray("failures").add(JSONObject.of("id", candidate.getId(), "name", candidate.getName(),
                "operation", candidate.getOperation(), "code", code, "message", message));
            if (job.backfill()) audit(job, "failed", JSONObject.of("functionId", candidate.getId(), "code", code));
          } else {
            var previous = next.getJSONObject("modelFailure");
            int attempts = previous == null ? 1 : previous.getIntValue("attempts") + 1;
            next.put("modelFailure", JSONObject.of("code", modelFailure, "attempts", attempts));
            if (stopDomain) {
              next.put("reason", "MODEL_UNAVAILABLE");
              next.put("unprocessed", next.getIntValue("total") - next.getIntValue("processed") - 1);
            }
          }
          return advance(job.id(), next, "failed");
        });
        if (!recorded) return false;
        state.putAll(next);
        if (stopDomain) return true;
      }
    }
    return false;
  }

  private static String modelFailureCode(Exception error) {
    if (!(error instanceof AgentHttpException agent)) return null;
    if ("MODEL_NOT_CONFIGURED".equals(agent.code()) || "MODEL_REASONING_WIRE_UNAVAILABLE".equals(agent.code()))
      return agent.code();
    if (!"MODEL_CHAT_FAILED".equals(agent.code())) return null;
    return switch (agent.status()) {
      case 401, 403 -> "MODEL_PROVIDER_AUTH_REJECTED";
      case 404 -> "MODEL_PROVIDER_NOT_FOUND";
      default -> null;
    };
  }

  private boolean lockRunning(UUID id) {
    return !store.rows("""
        SELECT job_id FROM function_reexplain_jobs WHERE job_id=? AND state->>'status'='running' FOR UPDATE
        """, id).isEmpty();
  }

  private boolean advance(UUID id, JSONObject state, String outcome) {
    state.put(outcome, state.getIntValue(outcome) + 1);
    state.put("processed", state.getIntValue("processed") + 1);
    return save(id, state);
  }

  private static String failureCode(Exception error) {
    return switch (error) {
      case OwnerRefusal owner -> owner.code();
      case AgentHttpException agent -> agent.code();
      default -> "FUNCTION_EXPLANATION_FAILED";
    };
  }

  private void requireEdit(Job job, Function function) {
    if (!job.backfill())
      capabilities.require(capabilities.subject(job.domainEditor()), CapabilityDefinitions.access(function, Verb.EDIT));
  }

  private ExplanationWrite update(Function original, FunctionCodeExplanationService.ExplainedFunction explanation, Job job,
      boolean missingOnly) {
    String id = original.getId(), domain = job.domain();
    functions.lock(id);
    var current = requireCurrent(id, domain);
    requireEdit(job, current);
    if (missingOnly && explanation.codeSegments() != null && FunctionPackage.isExplanationReady(current))
      return ExplanationWrite.SKIPPED;
    if (!Objects.equals(original.getOperation(), current.getOperation())
        || !Objects.equals(original.getParameters(), current.getParameters())
        || !explanation.codeHash().equals(FunctionPackage.hash(current.getFiles())))
      throw new OwnerRefusal("FUNCTION_EXPLANATION_INPUT_CHANGED", "Function source or parameters changed during explanation");
    if (FunctionPackage.keepExistingExplanation(current, explanation.codeHash(), explanation.codeSegments())) {
      if (job.backfill()) audit(job, "skipped", JSONObject.of("functionId", id,
          "warning", ExplanationWrite.PRESERVED.warning(id)));
      return ExplanationWrite.PRESERVED;
    }
    ReturnDef returns = current.getReturnDef() == null ? new ReturnDef() : current.getReturnDef();
    var graph = explanation.sourceAnalysis();
    if (graph != null) {
      var labels = FunctionPackage.extractLabels(graph);
      var existing = returns.getColumnLabels();
      if (existing != null) existing.forEach((key, label) -> {
        if (labels.containsKey(key)) labels.put(key, label);
      });
      FunctionPackage.applyLabels(graph, labels);
      returns.setColumnLabels(FunctionPackage.extractLabels(graph));
    }
    returns.setSourceAnalysis(graph);
    if (Function.OPERATION_READ.equals(current.getOperation())) {
      returns.setClassNames(FunctionPackage.sourceClasses(graph));
    } else if (graph != null) {
      var classNames = new LinkedHashSet<>(FunctionPackage.sourceClasses(graph));
      if (returns.getClassNames() != null) classNames.addAll(returns.getClassNames());
      returns.setClassNames(List.copyOf(classNames));
    }
    if (functions.updateExplanation(id, domain, explanation.codeSegments(), explanation.businessMeaning(),
        returns, FunctionDao.buildClassNamesStr(current.getParameters(), returns),
        explanation.codeHash(), explanation.explanationVersion()) != 1)
      throw functionMissing();
    var result = explanation.codeSegments() == null ? ExplanationWrite.SAVED_WITHOUT_SEGMENTS : ExplanationWrite.SAVED;
    if (job.backfill()) audit(job, "applied", JSONObject.of("functionId", id, "warning", result.warning(id)));
    return result;
  }

  private Function requireCurrent(String id, String domain) {
    var function = functions.queryById(id);
    if (!executableInDomain(function, domain)) throw functionMissing();
    return function;
  }

  private static boolean executableInDomain(Function function, String domain) {
    return function != null && domain.equals(function.getDomainId())
        && (Function.OPERATION_READ.equals(function.getOperation()) || Function.OPERATION_WRITE.equals(function.getOperation()));
  }

  private static OwnerRefusal functionMissing() {
    return new OwnerRefusal("FUNCTION_NOT_FOUND", "Executable function no longer exists in the current domain");
  }

  private void finish(Job job, JSONObject state, String status) {
    state.put("status", status);
    state.put("finishedAt", Instant.now().toString());
    store.transaction(() -> {
      if (save(job.id(), state) && job.backfill()) audit(job, status, JSONObject.of("reason", state.getString("reason"),
          "succeeded", state.getIntValue("succeeded"), "skipped", state.getIntValue("skipped"),
          "failed", state.getIntValue("failed"), "modelFailure", state.getJSONObject("modelFailure"),
          "unprocessed", state.getInteger("unprocessed")));
      return null;
    });
  }

  private void audit(Job job, String outcome, JSONObject details) {
    details.put("jobId", job.id().toString());
    details.put("runContext", "domain-system");
    details.put("outcome", outcome);
    var event = new AuditLog();
    event.setId(UUID.randomUUID().toString());
    event.setBussiness("FUNCTION");
    event.setOperation("EXPLANATION_BACKFILL");
    event.setByAi(false);
    event.setUserId(job.actorId());
    event.setUserName(job.actorName());
    event.setDescription("Function explanation backfill");
    event.setParamter(AgentJson.json(details));
    event.setOperateTime(System.currentTimeMillis());
    audit.save(event, job.domain());
  }

  private boolean save(UUID id, JSONObject state) {
    return store.update("""
        UPDATE function_reexplain_jobs SET state=?::jsonb, updated_at=now()
        WHERE job_id=? AND state->>'status' IN ('queued','running')
        """, AgentJson.json(state), id) == 1;
  }

  @Override
  public JSONObject status(String jobId, User user) {
    return scopedState("job_id=? AND ", "", user, OntologyAgentStore.uuid(jobId));
  }

  @Override
  public JSONObject latest(User user) {
    return scopedState("", " ORDER BY created_at DESC, job_id DESC LIMIT 1", user);
  }

  private JSONObject scopedState(String filter, String order, User user, Object... filters) {
    boolean admin = isAdmin(user);
    String sql = """
        SELECT job_id, owner_node, state, updated_at < now() - interval '30 minutes' AS stale
        FROM function_reexplain_jobs WHERE
        """
        + filter + "state->>'mode' IS DISTINCT FROM 'system-backfill' AND domain_id=?" + (admin ? "" : " AND user_id=?") + order;
    var values = new ArrayList<>(List.of(filters));
    values.add(user.getDomainId());
    if (!admin) values.add(user.getId());
    return readState(sql, values.toArray());
  }

  @Override
  public JSONObject backfillStatus(String jobId, String actorId) {
    return readState("""
        SELECT job_id, owner_node, state, updated_at < now() - interval '30 minutes' AS stale
        FROM function_reexplain_jobs
        WHERE job_id=? AND user_id=? AND state->>'mode'='system-backfill'
        """, OntologyAgentStore.uuid(jobId), actorId);
  }

  private JSONObject readState(String sql, Object... values) {
    var row = store.one(sql, values);
    var state = row.getJSONObject("state");
    String status = state.getString("status");
    if (!"queued".equals(status) && !"running".equals(status)) return state;
    UUID id = UUID.fromString(row.getString("job_id"));
    boolean local = Objects.equals(sessions.getNodeId(), row.getString("owner_node"));
    if (local ? activeJobs.contains(id) : !row.getBooleanValue("stale")) return state;
    var interrupted = interrupted();
    String staleOnly = local ? "" : " AND updated_at < now() - interval '30 minutes'";
    int changed = store.update("""
        UPDATE function_reexplain_jobs SET state=state || ?::jsonb, updated_at=now()
        WHERE job_id=? AND state->>'status' IN ('queued','running')
        """ + staleOnly, AgentJson.json(interrupted), id);
    if (changed == 0) return store.one(sql, values).getJSONObject("state");
    state.putAll(interrupted);
    return state;
  }

  private boolean isAdmin(User user) {
    var subject = capabilities.subject(user);
    return subject != null && subject.roles() != null && subject.roles().administrator();
  }

  private static JSONObject interrupted() {
    return JSONObject.of("status", "interrupted", "finishedAt", Instant.now().toString());
  }
}
