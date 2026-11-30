package io.ontomato.dataengine.service.agent;

import static io.ontomato.dataengine.service.agent.OntologyAgentStore.*;

import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.*;
import io.ontomato.dataengine.util.SystemUtils;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.*;
import org.springframework.context.annotation.Lazy;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;

/** Runs ontology definitions and consumes only this run's immutable delivery. */
@Service
public class OntologyGenerationService {
  public static final Set<String> KINDS =
      Set.of(
          "action",
          "explain",
          "metric",
          "describe",
          "quality");
  private static final ThreadLocal<OntologyAgentAccess.Context> CURRENT_CONTEXT = new ThreadLocal<>();
  private static final ThreadLocal<QueryAccessService.Access> CURRENT_ACCESS = new ThreadLocal<>();
  private static final ThreadLocal<Owner> CURRENT = new ThreadLocal<>();
  private static final ThreadLocal<String> SOURCE_RUN = new ThreadLocal<>();
  // Admission composes identity and permissions only when execution starts, never during metadata construction.
  private final ObjectProvider<AgentCaller> callers;
  private final ObjectProvider<AgentChannelRuns> channel;
  private final OntologyAgentStore store;
  private final AgentRuntimeClient runtime;
  private final OntologyAgentDefinitions definitions;
  private final QueryGrantService grants;
  private final SessionRegistryService sessions;
  private final GenerationOperations operations;
  private final RuntimeCodeClient code;
  private final DataPermissionLookup permissions;
  private final Set<String> active = java.util.concurrent.ConcurrentHashMap.newKeySet();
  private final CleanupRetry cleanupRetries = new CleanupRetry();
  /** How long a stop wait may last before the business, cancel and deadline checks run again. */
  private static final long BUSINESS_CHECK_MS = 5_000;
  private static final org.slf4j.Logger LOG =
      org.slf4j.LoggerFactory.getLogger(OntologyGenerationService.class);

  public OntologyGenerationService(
      OntologyAgentStore store,
      AgentRuntimeClient runtime,
      OntologyAgentDefinitions definitions,
      QueryGrantService grants,
      SessionRegistryService sessions,
      GenerationOperations operations,
      RuntimeCodeClient code, @Lazy DataPermissionLookup permissions,ObjectProvider<AgentCaller> callers,ObjectProvider<AgentChannelRuns> channel) {
    this.callers=callers; this.channel=channel;
    this.store = store;
    this.runtime = runtime;
    this.definitions = definitions;
    this.grants = grants;
    this.sessions = sessions;
    this.operations = operations;
    this.code = code;
    this.permissions = permissions;
  }

  @FunctionalInterface
  public interface Work<T> {
    T run() throws Exception;
  }

  public static <T> T asOwner(User user, Work<T> work) {
    var previous = CURRENT.get();
    CURRENT.set(new Owner(user.getId(), user.getDomainId()));
    try {
      return work.run();
    } catch (RuntimeException error) {
      throw error;
    } catch (Exception error) {
      throw new IllegalStateException(error.getMessage(), error);
    } finally {
      if (previous == null) CURRENT.remove();
      else CURRENT.set(previous);
    }
  }

  public static <T> T asOwner(QueryAccessService.Access access,Work<T> work) {
    var previous=CURRENT_ACCESS.get();CURRENT_ACCESS.set(access);
    try { return asOwner(new QueryAccessService.GrantUser(access.initiatorUserId()==null?access.user().getId():access.initiatorUserId(),access.user().getDomainId()),work); }
    finally { if(previous==null) CURRENT_ACCESS.remove(); else CURRENT_ACCESS.set(previous); }
  }

  /** Runs background host work under an authenticated request context captured on the servlet thread. */
  public static <T> T asContext(OntologyAgentAccess.Context context, Work<T> work) {
    if (context == null) throw new IllegalArgumentException("Context is required");
    var previousContext = CURRENT_CONTEXT.get();
    var previousAccess = CURRENT_ACCESS.get();
    var previousOwner = CURRENT.get();
    CURRENT_CONTEXT.set(context);
    if (context.access() != null) CURRENT_ACCESS.set(context.access());
    CURRENT.set(context.owner());
    try {
      return work.run();
    } catch (RuntimeException error) {
      throw error;
    } catch (Exception error) {
      throw new IllegalStateException(error.getMessage(), error);
    } finally {
      if (previousContext == null) CURRENT_CONTEXT.remove();
      else CURRENT_CONTEXT.set(previousContext);
      if (previousAccess == null) CURRENT_ACCESS.remove();
      else CURRENT_ACCESS.set(previousAccess);
      if (previousOwner == null) CURRENT.remove();
      else CURRENT.set(previousOwner);
    }
  }

  /** Captures the initiating request context before handing background generation off the servlet thread. */
  public OntologyAgentAccess.Context captureContext(Owner owner, String lang) {
    return captureContext(owner, lang, Instant.now().plusSeconds(deadlineSeconds("explain")).toEpochMilli());
  }

  public OntologyAgentAccess.Context captureBatchContext(Owner owner, String lang) {
    return captureContext(owner, lang, Long.MAX_VALUE);
  }

  private OntologyAgentAccess.Context captureContext(Owner owner, String lang, long deadline) {
    var existing = CURRENT_CONTEXT.get();
    if (existing != null) {
      return lang == null ? existing : new OntologyAgentAccess.Context(
          existing.owner(), existing.access(), existing.token(), existing.apiKey(),
          lang, existing.expiresAt(), existing.callerId(), existing.executionUserId());
    }
    var request = org.springframework.web.context.request.RequestContextHolder.getRequestAttributes();
    if (!(request instanceof org.springframework.web.context.request.ServletRequestAttributes)) {
      return null;
    }
    var captured = asOwner(
        new QueryAccessService.GrantUser(owner.userId(), owner.domainId()),
        () -> callers.getObject().ownerContext(
            owner, executionAccess(owner.domainId()), lang == null ? "en" : lang, deadline));
    // Background generation outlives the HTTP request (and any calling agent turn), so prefer direct
    // user credentials when present instead of binding to a transient caller reference.
    if (captured.token() != null || captured.apiKey() != null) {
      return new OntologyAgentAccess.Context(
          captured.owner(), captured.access(), captured.token(), captured.apiKey(),
          captured.language(), captured.expiresAt(), null, captured.executionUserId());
    }
    return captured;
  }
  public static String sourceRun() { return SOURCE_RUN.get(); }

  /** Background host work inherits the initiating chain by reference, never by copying credentials. */
  public static <T> T asSourceRun(String run, Work<T> work) {
    String previous=SOURCE_RUN.get();
    if(run==null) SOURCE_RUN.remove(); else SOURCE_RUN.set(run);
    try { return work.run(); }
    catch(RuntimeException error) { throw error; }
    catch(Exception error) { throw new IllegalStateException(error.getMessage(),error); }
    finally { if(previous==null) SOURCE_RUN.remove(); else SOURCE_RUN.set(previous); }
  }
  public Map<String, Object> authorizedRule(Map<String, Object> rule, String domain) {
    var access=executionAccess(domain);
    return QueryPermissions.visibleRule(rule,access.permission(),access.classNames());
  }

  public QueryAccessService.Access executionAccess(String domain) {
    var actor = owner(domain);
    if(CURRENT_ACCESS.get()!=null) return CURRENT_ACCESS.get();
    var request=org.springframework.web.context.request.RequestContextHolder.getRequestAttributes();
    if(request instanceof org.springframework.web.context.request.ServletRequestAttributes servlet && servlet.getRequest().getAttribute(QueryGrantService.ATTRIBUTE) instanceof JSONObject grant)
      return new QueryAccessService.Access(new QueryAccessService.GrantUser(grant.getString("userId"),domain),permissions.getDataPermission(grant.getString("userId"),domain),grant,null,grant.getLong("expiresAt"));
    return new QueryAccessService.Access(new QueryAccessService.GrantUser(actor.userId(), domain),
        permissions.getDataPermission(actor.userId(), domain), null, null, null);
  }

  public Owner owner(String domain) {
    var owner = CURRENT.get();
    if (owner == null) {
      User user = SystemUtils.getCurUser();
      if (user == null)
        throw new AgentHttpException(401, "UNAUTHENTICATED", "Generation requires an owner");
      owner = new Owner(user.getId(), user.getDomainId());
    }
    if (!domain.equals(owner.domainId())) throw AgentHttpException.missing();
    return owner;
  }

  public static String agentId(String kind) {
    if (!KINDS.contains(kind)) throw AgentHttpException.invalid("Unknown generation kind");
    if (kind.equals("metric")) return OntologyAgentDefinitions.METRICVIEW_AGENT;
    return UUID.nameUUIDFromBytes(("ontology-generation:" + kind).getBytes(StandardCharsets.UTF_8))
        .toString();
  }

  public JSONObject open(String kind,String businessId,String source,Owner owner,boolean external) {
    return openAt(kind,businessId,source,owner,external,UUID.randomUUID().toString(),UUID.randomUUID().toString(),false,List.of(),List.of());
  }

  public JSONObject openExternal(String kind, String businessId, String source, Owner owner, List<String> requested, QueryAccessService.Access access) {
    List<String> allowed = kind.equals("action") && !requested.isEmpty()
        ? QueryAccessService.classScope(access.permission(), access.classNames()) : List.of();
    return openAt(kind, businessId, source, owner, true, UUID.randomUUID().toString(),
        UUID.randomUUID().toString(), false, requested, allowed);
  }

  private JSONObject openAt(String kind,String businessId,String source,Owner owner,boolean external,String session,String run,
      boolean channelManaged,List<String> requested,List<String> allowed) {
    if(kind.equals("action")) operations.requireWriteAccess(owner);
    var classes = kind.equals("action") ? operations.sandboxClasses(owner.domainId(), requested, allowed) : List.<String>of();
    var request = new JSONObject();
    if (channelManaged) request.put("agentChannel", true);
    if (!classes.isEmpty()) request.put("sandboxClasses", classes);
    long expiresAt = System.currentTimeMillis() + deadlineSeconds(kind) * 1000L;
    String agent = agentId(kind);
    if (!external && !channelManaged) active.add(run);
    try {
      store.transaction(
          () -> {
            store.createSession(session, owner, agent, !external);
            store.update(
                "INSERT INTO"
                    + " ontology_agent_runs(id,session_id,input_hash,request,open,deadline,external,decision_revision)"
                    + " VALUES(?,?,?,?::jsonb,true,?::timestamptz,?,0)",
                uuid(run),
                uuid(session),
                AgentJson.hash(JSONObject.of("kind", kind, "businessId", businessId)),
                AgentJson.json(request),
                Instant.now().plusSeconds(deadlineSeconds(kind)).toString(),
                external);
            store.update(
                "INSERT INTO"
                    + " ontology_generations(run_id,business_id,kind,sandbox_id,source,owner_node)"
                    + " VALUES(?,?,?,?,?,?)",
                uuid(run),
                businessId,
                kind,
                null,
                source,
                sessions.getNodeId());
            return null;
          });
    } catch (RuntimeException error) {
      active.remove(run);
      throw error;
    }
    try {
      if ("action".equals(kind) && !classes.isEmpty()) {
        String sandbox = operations.openSandbox(run, owner, expiresAt, classes);
        store.update("UPDATE ontology_generations SET sandbox_id=? WHERE run_id=?", sandbox, uuid(run));
      }
    } catch (RuntimeException error) {
      close(session, run, owner);
      throw error;
    }
    return JSONObject.of("sessionId", session, "runId", run);
  }

  public Generation generate(
      String kind, String businessId, String prompt, String lang, String domain) {
    return generate(kind, businessId, prompt, lang, domain, null);
  }

  public Generation generate(
      String kind, String businessId, String prompt, String lang, String domain, String source) {
    if (kind.equals("metric"))
      throw AgentHttpException.invalid("MetricView generation has its own agent");
    return generate(kind, businessId, prompt, lang, domain, source, false, false);
  }

  /** MetricView generation runs as its own agent with its own definition and skill package. */
  public Generation generateMetricView(
      String businessId, String prompt, String lang, String domain) {
    return generate("metric", businessId, prompt, lang, domain, null, true, false);
  }

  /** Dataset settlement may reuse a published metric; ordinary creation still requires a tested package. */
  public Generation settleMetricView(String businessId, String prompt, String lang, String domain) {
    return generate("metric", businessId, prompt, lang, domain, null, true, true);
  }

  /** Explanation is short-lived; a stuck explain run must not hold the draft request for 10 minutes. */
  private static long deadlineSeconds(String kind) {
    return kind.equals("explain") ? 180 : 600;
  }

  private Generation generate(
      String kind,
      String businessId,
      String prompt,
      String lang,
      String domain,
      String source,
      boolean metricView,
      boolean settlement) {
    Owner owner = owner(domain);
    var ids = open(kind, businessId, source, owner, false);
    String session = ids.getString("sessionId"), run = ids.getString("runId");
    var delivery = new Generation(session, run, owner);
    try {
      checkBusiness(businessId);
      runtime.json(domain,run,"/v1/sessions","POST",Map.of(),session);
      long runDeadline = Instant.parse(store.run(session,run,owner).getString("deadline")).toEpochMilli();
      var captured = CURRENT_CONTEXT.get();
      var context = captured != null
          ? new OntologyAgentAccess.Context(
              captured.owner(), captured.access(), captured.token(), captured.apiKey(),
              lang == null ? captured.language() : lang,
              captured.expiresAt() == null ? runDeadline : Math.min(runDeadline, captured.expiresAt()),
              captured.callerId(), captured.executionUserId())
          : callers.getObject().ownerContext(owner, executionAccess(domain), lang == null ? "en" : lang, runDeadline);
      channel.getObject().send(agentId(kind),session,run,JSONObject.of("role","notification","kind","agent-message","source",JSONObject.of("kind","external"),"content","Complete the ontology "+kind+" task. Read the "+(metricView?"metricview-generation":"ontology-generation")+" skill and write outputs/result.json.","timestamp",System.currentTimeMillis()),
        JSONObject.of("kind",kind,"businessId",businessId,"prompt",prompt,"source",source),context,sourceRun(),false,false);
      while (true) {
        checkBusiness(businessId);
        var current = store.run(session, run, owner);
        long left =
            Instant.parse(current.getString("deadline")).toEpochMilli() - System.currentTimeMillis();
        if (current.getBooleanValue("cancel_requested") || left <= 0) throw closed();
        // The runtime answers at the stop; between bounded waits the business, cancel and deadline checks run again.
        var view = runtime.waitStopped(domain, run, Math.min(BUSINESS_CHECK_MS, left));
        if (!"running".equals(view.getString("status"))) break;
      }
      JSONObject snapshot = runtime.run(domain, run);
      store.update(
          "UPDATE ontology_agent_runs SET open=false,observed_state=?::jsonb WHERE id=?",
          AgentJson.json(snapshot.getJSONObject("run")),
          uuid(run));
      var finished = snapshot.getJSONObject("run");
      // The runtime stops a looping agent itself and says why; that reason is the user's answer.
      if ("aborted".equals(finished.getString("stopReason")) && finished.getString("errorMessage") != null)
        throw new AgentHttpException(409, "AGENT_STOPPED", finished.getString("errorMessage"));
      if (!"stop".equals(finished.getString("stopReason")))
        throw new IllegalStateException("Ontology generation did not complete successfully");
      var result = JSON.parseObject(file(domain, session, run, "outputs/result.json"));
      if (result == null) throw new IllegalArgumentException("Missing generation result");
      boolean reuse = false;
      if (settlement) {
        String outcome = AgentJson.text(result, "kind");
        if ("reuse".equals(outcome)) {
          AgentJson.fields(result, "kind", "metricId", "revision", "parameters");
          AgentJson.text(result, "metricId");
          AgentJson.text(result, "revision");
          if (!(result.get("parameters") instanceof JSONObject))
            throw AgentHttpException.invalid("Metric reuse requires parameter values");
          reuse = true;
        } else if ("create".equals(outcome)) {
          AgentJson.fields(result, "kind", "filePaths", "parameters", "columnLabels", "name", "logic");
          if (!(result.get("columnLabels") instanceof JSONObject))
            throw AgentHttpException.invalid("Metric creation requires output labels");
        } else throw AgentHttpException.invalid("Metric settlement must reuse or create");
      }
      if (!reuse && (kind.equals("action") || kind.equals("metric"))) {
        if (result.containsKey("code") || result.containsKey("queryPackage"))
          throw AgentHttpException.invalid("Deliver package files through filePaths under outputs/");
        var rawParams = result.containsKey("parameters") ? result.getJSONArray("parameters") : result.getJSONArray("parameterDefs");
        var parameters = rawParams == null ? List.<io.ontomato.dataengine.bean.function.Parameter>of()
            : operations.actionParameters(domain, rawParams);
        var files = deliverFiles(domain, session, run, result.getJSONArray("filePaths"), parameters, lang);
        operations.requireFileTest(run, kind, domain, files, parameters);
        var delivered = new JSONArray();
        for (var file : files) delivered.add(JSONObject.of("path", file.getPath(), "content", file.getContent()));
        result.put("files", delivered);
      }
      delivery.result = result;
      return delivery;
    } catch (Exception error) {
      delivery.close();
      if (error instanceof RuntimeException runtimeError) throw runtimeError;
      throw new IllegalStateException("Ontology generation failed", error);
    }
  }

  public static String kindForAgent(String agent) {
    return KINDS.stream().filter(kind -> agentId(kind).equals(agent)).findFirst().orElse(null);
  }
  public JSONObject prepare(String session,String run,String kind,JSONObject input,JSONObject parameters,OntologyAgentAccess.Context context) throws Exception {
    AgentJson.fields(parameters,"kind","businessId","prompt","source");
    String businessId=AgentJson.text(parameters,"businessId"),prompt=AgentJson.text(parameters,"prompt");
    checkBusiness(businessId);
    var boundSession = store.session(session, context.owner());
    var row=store.run(session,run,context.owner());
    var owned=store.one("SELECT kind,business_id,source FROM ontology_generations WHERE run_id=?",uuid(run));
    if (row.getBooleanValue("external") || !boundSession.getBooleanValue("runtime_owned")
        || !agentId(kind).equals(boundSession.getString("agent_id"))
        || !kind.equals(owned.getString("kind")) || !businessId.equals(owned.getString("business_id"))
        || !Objects.equals(parameters.getString("source"), owned.getString("source")))
      throw conflict("Generation requires its registered internal business call");
    store.update("UPDATE ontology_agent_runs SET request=request || ?::jsonb WHERE id=?",AgentJson.json(JSONObject.of("agentChannel",true,"input",input,"executionUserId",context.executionUserId(),"classNames",context.access().classNames())),uuid(run));
    var skills=kind.equals("metric")?definitions.publishMetricView():definitions.publishGeneration();
    long deadline=Instant.parse(row.getString("deadline")).toEpochMilli();
    if(context.expiresAt()!=null) deadline=Math.min(deadline,context.expiresAt());
    var definition=kind.equals("metric")?definitions.metricView(context.owner().domainId(),prompt,context.language(),deadline-System.currentTimeMillis(),skills):definitions.generation(context.owner().domainId(),kind,prompt,context.language(),deadline-System.currentTimeMillis(),skills);
    if ("explain".equals(kind)) {
      String level = definition.getString("reasoningLevel");
      if (level == null || "default".equals(level)) {
        applyLowestReasoningDefault(context.owner().domainId(), run, definition);
      }
    }
    String token=grants.issueForTarget("ontology-generation", run, deadline, context.access(),
        JSONObject.of("executionUserId", context.executionUserId(), "initiatorUserId", context.owner().userId()));
    store.transaction(() -> store.gate(session,run,context.owner()));
    return JSONObject.of("language",context.language(),"input",input,"definition",definition,
      "businessCallbacks", callbacks(runtime.ontologyUrl(), token, token));
  }

  static JSONObject callbacks(String ontologyUrl, String generationGrant, String queryGrant) {
    String base = ontologyUrl.replaceFirst("/$", "");
    String generation = base + "/ontology/ai/generation";
    return JSONObject.of(
        "generation", callback(generation, generation, generationGrant),
        "ontology", callback(base, base + "/ontology/query", queryGrant));
  }

  private static JSONObject callback(String url, String scope, String grant) {
    return JSONObject.of("owner", "ontology", "baseUrl", url,
        "pathPrefix", java.net.URI.create(scope).getRawPath(), "credentialHeader", "tk", "credential", grant);
  }
  public void settleProvider(String session,String run,Owner owner) throws Exception {
    store.run(session,run,owner);
    var snapshot=runtime.run(owner.domainId(),run);
    store.update("UPDATE ontology_agent_runs SET open=false,observed_state=?::jsonb WHERE id=?",AgentJson.json(snapshot.getJSONObject("run")),uuid(run));
    grants.revoke(owner.domainId(),run);
  }
  public void cancelProvider(String session,String run,Owner owner) {
    store.closeRun(session,run,owner);active.remove(run);
    reconcileCancellation(session,run,owner,false);
  }

  /** Defaults explain background runs to the target chat model's lowest supported reasoning level when unset. */
  private void applyLowestReasoningDefault(String domain, String correlation, JSONObject definition) {
    try {
      JSONObject options = runtime.json(domain, correlation, "/v1/models/options", "GET", null, null);
      if (options == null) return;
      String targetModel = definition.getString("modelId");
      if (targetModel == null || targetModel.isBlank()) targetModel = options.getString("defaultModel");
      if (targetModel == null || targetModel.isBlank()) return;
      JSONArray models = options.getJSONArray("models");
      if (models == null) return;
      for (Object item : models) {
        JSONObject entry = JSONObject.from(item);
        if (!targetModel.equals(entry.getString("name")) || !"chat".equals(entry.getString("type"))) continue;
        JSONArray levels = entry.getJSONArray("levels");
        if (levels == null) return;
        for (Object levelObj : levels) {
          if (levelObj instanceof String level && !level.isBlank() && !"default".equals(level)) {
            definition.put("modelId", targetModel);
            definition.put("reasoningLevel", level);
            return;
          }
        }
        return;
      }
    } catch (Exception ignored) {
      // If options cannot be queried (e.g. unit stubs), proceed with the existing definition.
    }
  }

  public static String packageOutputPath(Object entry) {
    String prefix = "outputs/";
    if (!(entry instanceof String path) || !path.startsWith(prefix))
      throw new AgentHttpException(422, "INVALID_RESULT_PATH", "filePaths must list files under outputs/");
    return FunctionPackage.path(path.substring(prefix.length()));
  }

  private List<io.ontomato.dataengine.bean.function.FunctionFile> deliverFiles(
      String domain, String session, String run, JSONArray filePaths,
      List<io.ontomato.dataengine.bean.function.Parameter> parameters, String lang) throws Exception {
    if (filePaths == null || filePaths.isEmpty())
      throw AgentHttpException.invalid("filePaths must be a non-empty array of outputs/ file paths");
    var delivered = new ArrayList<io.ontomato.dataengine.bean.function.FunctionFile>();
    for (Object entry : filePaths) {
      String packagePath = packageOutputPath(entry);
      delivered.add(new io.ontomato.dataengine.bean.function.FunctionFile(
          packagePath, file(domain, session, run, (String) entry)));
    }
    return FunctionPackage.accept(delivered, parameters, lang);
  }

  private String file(String domain, String session, String run, String path) throws Exception {
    if (path == null || path.startsWith("/") || Arrays.asList(path.split("/", -1)).contains(".."))
      throw AgentHttpException.invalid("Invalid result path");
    var artifacts =
        runtime
            .json(
                domain,
                run,
                "/v1/runs/"
                    + run
                    + "/artifacts?path="
                    + java.net.URLEncoder.encode(path, StandardCharsets.UTF_8),
                "GET",
                null,
                null)
            .getJSONArray("artifacts");
    if (artifacts == null || artifacts.isEmpty())
      throw new IllegalStateException("Missing generation file: " + path);
    var artifact = artifacts.getJSONObject(artifacts.size() - 1);
    if (!run.equals(artifact.getString("runId"))
        || !session.equals(artifact.getString("sessionId")))
      throw new IllegalStateException("Inherited files are not generation deliveries");
    return new String(
        runtime.bytes(domain, run, "/v1/artifacts/" + artifact.getString("id") + "/content"),
        StandardCharsets.UTF_8);
  }

  private void checkBusiness(String id) {
    if (Thread.currentThread().isInterrupted() || sessions.isSessionCancelled(id))
      throw new SessionCancelledException(id);
  }

  public void cancel(String session, String run, Owner owner) {
    store.run(session, run, owner);
    String business =
        store
            .one("SELECT business_id FROM ontology_generations WHERE run_id=?", uuid(run))
            .getString("business_id");
    store.closeRun(session, run, owner);
    sessions.markSessionCancelled(business, System.currentTimeMillis());
    close(session, run, owner);
  }

  public void close(String session, String run, Owner owner) {
    store.closeRun(session, run, owner);
    active.remove(run);
    reconcileCancellation(session,run,owner,true);
  }

  private void reconcileCancellation(String session, String run, Owner owner,boolean interruptRuntime) {
    boolean interrupted = Thread.interrupted();
    try {
      tolerateMissing(() -> grants.revoke(owner.domainId(), run));
      tolerateMissing(() -> sessions.markSessionCancelled(run, System.currentTimeMillis()));
      for (var test :
          store.rows(
              "SELECT execution_id FROM ontology_generation_tests WHERE run_id=?", uuid(run))) {
        grants.revoke(owner.domainId(), test.getString("execution_id"));
        tolerateMissing(() -> code.closeIntent(owner.domainId(), test.getString("execution_id")));
      }
      var intent=store.run(session,run,owner);
      if (interruptRuntime && !intent.getBooleanValue("external") && (intent.getJSONObject("observed_state")==null || !"stopped".equals(intent.getJSONObject("observed_state").getString("status"))))
        tolerateMissing(
            () ->
                runtime.json(
                    owner.domainId(),
                    run,
                    "/v1/sessions/" + session + "/run-intents/" + run + "/cancel",
                    "POST",
                    Map.of(),
                    null));
      var g = store.one("SELECT * FROM ontology_generations WHERE run_id=?", uuid(run));
      if (g.getString("sandbox_id") != null)
        tolerateMissing(() -> operations.dropSandbox(g.getString("sandbox_id"), owner.domainId()));
      store.transaction(
          () -> {
            store.update(
                "UPDATE ontology_generations SET source=NULL,sandbox_id=NULL WHERE"
                    + " run_id=?",
                uuid(run));
            store.update(
                "UPDATE ontology_agent_runs SET cancel_confirmed=true WHERE id=?", uuid(run));
            return null;
          });
      cleanupRetries.succeeded(run);
    } catch (Exception error) {
      String reason = failureReason(error);
      if (cleanupRetries.failed(run, reason))
        LOG.warn("Generation cleanup awaits reconciliation: {} ({})", run, reason, error);
      else LOG.debug("Generation cleanup retry suppressed: {} ({})", run, reason);
    } finally {
      if (interrupted) Thread.currentThread().interrupt();
    }
  }

  @FunctionalInterface
  private interface CleanupStep {
    void run() throws Exception;
  }

  /** A missing remote resource already has the end state cleanup wants, so it is not a failure. */
  private static void tolerateMissing(CleanupStep step) throws Exception {
    try {
      step.run();
    } catch (Exception error) {
      if (!notFound(error)) throw error;
    }
  }

  private static boolean notFound(Throwable error) {
    for (Throwable cause = error; cause != null; cause = cause.getCause()) {
      if (cause instanceof AgentHttpException http && http.status() == 404) return true;
      if (cause.getCause() == cause) break;
    }
    return false;
  }

  /** A stable key for the failure, so an unchanged cause does not warn again on every retry. */
  private static String failureReason(Throwable error) {
    Throwable cause = error;
    while (cause.getCause() != null && cause.getCause() != cause) cause = cause.getCause();
    if (cause instanceof AgentHttpException http)
      return "HTTP " + http.status() + " " + http.code() + ": " + http.getMessage();
    String message = cause.getMessage();
    return cause.getClass().getSimpleName() + (message == null ? "" : ": " + message);
  }

  @org.springframework.scheduling.annotation.Scheduled(fixedDelay = 1000)
  public void recover() {
    long now = System.currentTimeMillis();
    for (var row :
        store.rows(
            "SELECT r.*,s.user_id,s.domain_id FROM ontology_generations g JOIN ontology_agent_runs"
                + " r ON r.id=g.run_id JOIN ontology_agent_sessions s ON s.id=r.session_id WHERE"
                + " g.owner_node=? AND r.cancel_confirmed=false AND s.agent_id<>?",
            sessions.getNodeId(),
            uuid(ActionCreationService.AGENT))) {
      String run = row.getString("id");
      boolean expired = Instant.parse(row.getString("deadline")).toEpochMilli() <= now;
      if ((row.getBooleanValue("cancel_requested")
              || expired
              || (!row.getBooleanValue("external") && !active.contains(run)
                  && (!row.getJSONObject("request").getBooleanValue("agentChannel") || row.getJSONObject("observed_state")!=null && "stopped".equals(row.getJSONObject("observed_state").getString("status")))))
          && cleanupRetries.due(run))
        close(row.getString("session_id"), run, OntologyAgentStore.owner(row));
    }
  }

  /** Records trusted Java output under the same evidence contract as a completed model run. */
  public String recordDeterministicExplanation(Owner owner, String source, String digest, int version,
      JSONObject acceptedResult) {
    var ids = open("explain", UUID.randomUUID().toString(), source, owner, false);
    String run = ids.getString("runId");
    try (var delivery = new Generation(ids.getString("sessionId"), run, owner)) {
      store.update("UPDATE ontology_agent_runs SET open=false,observed_state=?::jsonb WHERE id=?",
          AgentJson.json(JSONObject.of("status", "stopped", "stopReason", "stop")), uuid(run));
      return delivery.settle(() -> delivery.acceptExplanation(digest, version, acceptedResult));
    }
  }

  public JSONObject explanationEvidence(String explanationRef, Owner owner) {
    var row = store.one("""
        SELECT g.explanation FROM ontology_generations g
          JOIN ontology_agent_runs r ON r.id=g.run_id
          JOIN ontology_agent_sessions s ON s.id=r.session_id
          LEFT JOIN ontology_platform_authoring_runs a ON a.run_id::text=g.explanation->>'authoringRunId'
          WHERE g.run_id=? AND g.kind='explain' AND g.settled AND g.explanation IS NOT NULL
            AND NOT r.external AND r.observed_state->>'stopReason'='stop' AND s.domain_id=?
            AND (s.user_id=? OR r.request->>'executionUserId'=? AND a.user_id=s.user_id AND a.domain_id=s.domain_id)
        """, uuid(explanationRef), owner.domainId(), owner.userId(), owner.userId());
    return row.getJSONObject("explanation");
  }

  void attachAuthoringExplanation(String explanationRef, Owner owner, String authoringRun) {
    explanationEvidence(explanationRef, owner);
    store.update("UPDATE ontology_generations SET explanation=explanation || ?::jsonb WHERE run_id=?",
        AgentJson.json(JSONObject.of("authoringRunId", authoringRun)), uuid(explanationRef));
  }

  public final class Generation implements AutoCloseable {
    private final String session, run;
    private final Owner owner;
    private JSONObject result;

    Generation(String session, String run, Owner owner) {
      this.session = session;
      this.run = run;
      this.owner = owner;
    }

    public JSONObject result() {
      return result;
    }

    /** The explanation core calls this inside settle, after accepting the structured result. */
    public String acceptExplanation(String sourceDigest, int explanationVersion, JSONObject acceptedResult) {
      var evidence = JSONObject.of("sourceDigest", sourceDigest, "explanationVersion", explanationVersion,
          "acceptedResultRef", run, "acceptedResult", acceptedResult);
      int writes = store.update("UPDATE ontology_generations SET explanation=?::jsonb"
              + " WHERE run_id=? AND kind='explain' AND explanation IS NULL", AgentJson.json(evidence), uuid(run));
      if (writes != 1) throw conflict("Explanation evidence was already accepted");
      return run;
    }

    public <T> T settle(Work<T> work) {
      return store.transaction(
          () -> {
            store.one("SELECT id FROM ontology_agent_runs WHERE id=? FOR UPDATE", uuid(run));
            var row = store.run(session, run, owner);
            var g = store.one("SELECT * FROM ontology_generations WHERE run_id=?", uuid(run));
            checkBusiness(g.getString("business_id"));
            if (row.getBooleanValue("cancel_requested")
                || g.getBooleanValue("settled")
                || Instant.parse(row.getString("deadline")).toEpochMilli()
                    <= System.currentTimeMillis()) throw closed();
            try {
              T value = work.run();
              store.update(
                  "UPDATE ontology_generations SET settled=true WHERE run_id=?", uuid(run));
              return value;
            } catch (RuntimeException e) {
              throw e;
            } catch (Exception e) {
              throw new IllegalStateException(e);
            }
          });
    }

    @Override
    public void close() {
      OntologyGenerationService.this.close(session, run, owner);
    }
  }
}
