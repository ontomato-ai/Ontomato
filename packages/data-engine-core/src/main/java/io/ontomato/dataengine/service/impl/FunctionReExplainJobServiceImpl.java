package io.ontomato.dataengine.service.impl;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.FunctionReExplainJobService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SessionRegistryService;
import io.ontomato.dataengine.service.agent.AgentJson;
import io.ontomato.dataengine.service.agent.OntologyAgentAccess;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.time.Instant;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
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
  private final OntologyGenerationService generations;
  private final ExecutorService worker = Executors.newSingleThreadExecutor();

  public FunctionReExplainJobServiceImpl(OntologyAgentStore store, SessionRegistryService sessions,
      FunctionDao functions, FunctionCodeExplanationService explanations, CapabilityDefinitions capabilities,
      OntologyGenerationService generations) {
    this.store = store;
    this.sessions = sessions;
    this.functions = functions;
    this.explanations = explanations;
    this.capabilities = capabilities;
    this.generations = generations;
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
          created_at timestamptz NOT NULL DEFAULT now()
        )
        """);
    store.update("""
        UPDATE function_reexplain_jobs SET state=state || ?::jsonb
        WHERE owner_node=? AND state->>'status'='running'
        """, AgentJson.json(JSONObject.of("status", "interrupted", "finishedAt", Instant.now().toString())),
        sessions.getNodeId());
  }

  @PreDestroy
  void stop() {
    worker.shutdownNow();
  }

  @Override
  public JSONObject start(List<String> ids, boolean missingOnly, User user, String lang) {
    String domain = user.getDomainId();
    List<Function> candidates = ids == null || ids.isEmpty()
        ? functions.queryExecutableByDomain(domain)
        : new LinkedHashSet<>(ids).stream().map(functions::queryById).toList();
    var selected = candidates.stream().filter(fn -> executableInDomain(fn, domain)).toList();
    var context = selected.isEmpty() ? null : generations.captureBatchContext(new Owner(user.getId(), domain), lang);
    UUID id = UUID.randomUUID();
    var initial = JSONObject.of("jobId", id.toString(), "domainId", domain, "status", "running",
        "missingOnly", missingOnly, "total", selected.size(), "processed", 0, "succeeded", 0,
        "skipped", 0, "failed", 0, "startedAt", Instant.now().toString(), "finishedAt", null,
        "failures", new JSONArray());
    store.update("""
        INSERT INTO function_reexplain_jobs(job_id,domain_id,user_id,owner_node,state)
        VALUES(?,?,?,?,?::jsonb)
        """, id, domain, user.getId(), sessions.getNodeId(), AgentJson.json(initial));
    var running = AgentJson.copy(initial);
    try {
      worker.execute(() -> run(id, running, selected, user, lang, context));
    } catch (RejectedExecutionException unavailable) {
      finish(id, initial, "interrupted");
      throw unavailable;
    }
    return initial;
  }

  private void run(UUID id, JSONObject state, List<Function> selected, User user, String lang,
      OntologyAgentAccess.Context context) {
    try {
      OntologyGenerationService.asOwner(user, () -> {
        if (context == null) process(id, state, selected, user, lang);
        else OntologyGenerationService.asContext(context, () -> {
          process(id, state, selected, user, lang);
          return null;
        });
        return null;
      });
      finish(id, state, Thread.currentThread().isInterrupted() ? "interrupted" : "completed");
    } catch (Exception error) {
      LOG.error("Function re-explanation job {} failed", id, error);
      finish(id, state, "failed");
    }
  }

  private void process(UUID id, JSONObject state, List<Function> selected, User user, String lang) {
    for (var candidate : selected) {
      if (Thread.currentThread().isInterrupted()) return;
      String outcome;
      try {
        var function = requireCurrent(candidate.getId(), user.getDomainId());
        capabilities.require(capabilities.subject(user), CapabilityDefinitions.access(function, Verb.EDIT));
        if (state.getBooleanValue("missingOnly") && FunctionPackage.isExplanationReady(function)) {
          outcome = "skipped";
        } else {
          var explanation = explanations.explainFunction(function, lang);
          store.transaction(() -> {
            update(function, explanation, user);
            return null;
          });
          outcome = "succeeded";
        }
      } catch (Exception error) {
        if (Thread.currentThread().isInterrupted()) return;
        String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
        state.getJSONArray("failures").add(JSONObject.of("id", candidate.getId(), "name", candidate.getName(),
            "operation", candidate.getOperation(), "message", message));
        outcome = "failed";
      }
      state.put(outcome, state.getIntValue(outcome) + 1);
      state.put("processed", state.getIntValue("processed") + 1);
      save(id, state);
    }
  }

  private void update(Function original, FunctionCodeExplanationService.ExplainedFunction explanation, User user) {
    String id = original.getId(), domain = user.getDomainId();
    functions.lock(id);
    var current = requireCurrent(id, domain);
    if (!Objects.equals(original.getOperation(), current.getOperation())
        || !Objects.equals(original.getParameters(), current.getParameters())
        || !explanation.codeHash().equals(FunctionPackage.hash(current.getFiles())))
      throw new IllegalArgumentException("Function source or parameters changed during explanation");
    var access = CapabilityDefinitions.access(current, Verb.EDIT);
    if (!access.equals(CapabilityDefinitions.access(original, Verb.EDIT)))
      capabilities.require(capabilities.subject(user), access);
    ReturnDef returns = current.getReturnDef() == null ? new ReturnDef() : current.getReturnDef();
    var graph = explanation.sourceAnalysis();
    if (graph != null) FunctionPackage.applyLabels(graph, returns.getColumnLabels());
    returns.setSourceAnalysis(graph);
    if (Function.OPERATION_READ.equals(current.getOperation())) {
      returns.setClassNames(FunctionPackage.sourceClasses(graph));
    } else if (graph != null) {
      var classNames = new LinkedHashSet<>(FunctionPackage.sourceClasses(graph));
      if (returns.getClassNames() != null) classNames.addAll(returns.getClassNames());
      returns.setClassNames(List.copyOf(classNames));
    }
    if (functions.updateExplanation(id, domain, explanation.codeSegments(), explanation.businessMeaning(),
        returns, explanation.codeHash(), explanation.explanationVersion()) != 1)
      throw functionMissing();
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

  private void finish(UUID id, JSONObject state, String status) {
    state.put("status", status);
    state.put("finishedAt", Instant.now().toString());
    save(id, state);
  }

  private void save(UUID id, JSONObject state) {
    store.update("UPDATE function_reexplain_jobs SET state=?::jsonb WHERE job_id=?", AgentJson.json(state), id);
  }

  @Override
  public JSONObject status(String jobId, String domainId) {
    return store.one("SELECT state FROM function_reexplain_jobs WHERE job_id=? AND domain_id=?",
        OntologyAgentStore.uuid(jobId), domainId).getJSONObject("state");
  }

  @Override
  public JSONObject latest(String domainId) {
    return store.one("""
        SELECT state FROM function_reexplain_jobs
        WHERE domain_id=? ORDER BY created_at DESC, job_id DESC LIMIT 1
        """, domainId).getJSONObject("state");
  }
}
