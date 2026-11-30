package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.service.ExecutedQueryTracker.ExecutedQuery;
import io.ontomato.dataengine.service.QueryPermissions.Source;
import io.ontomato.dataengine.service.QueryPermissions.Use;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import org.apache.logging.log4j.ThreadContext;

/**
 * Shared execution engine for unified Function file bundles: saved read functions / metrics
 * (enforcing the mandatory explanation readiness gate) and one-shot retrieval file bundles.
 */
public final class FunctionPackageExecution {
  private static final Executor EXPLAIN_EXECUTOR =
      runnable -> Thread.ofVirtual().name("oneshot-explain").start(runnable);

  private FunctionPackageExecution() {}

  public record Result(
      JSONArray rows,
      JSONObject analysis,
      JSONObject parameters,
      PythonExecuteResult execution) {}

  public static Result executeSaved(
      String id,
      Function function,
      JSONObject parameters,
      QueryAccessService.Access access,
      String lang,
      int minutes,
      OntologyQueryService ontology,
      PythonExecuteService python)
      throws Exception {
    return executeSaved(id, function, parameters, access, lang, minutes, ontology, python, null, null);
  }

  @SuppressWarnings("unchecked")
  public static Result executeSaved(
      String id,
      Function function,
      JSONObject parameters,
      QueryAccessService.Access access,
      String lang,
      int minutes,
      OntologyQueryService ontology,
      PythonExecuteService python,
      JSONObject workflowPredicate,
      ExecutedQueryTracker tracker)
      throws Exception {
    if (function == null) {
      throw new IllegalArgumentException("Function is required");
    }
    if (!Function.OPERATION_READ.equals(function.getOperation())) {
      throw new IllegalArgumentException("Saved read execution requires an OPERATION_READ Function");
    }
    List<FunctionFile> files =
        FunctionPackage.accept(function.getFiles(), function.getParameters(), lang);
    // Mandatory execution gate: never execute or fall back to unmasked detail rows when explanation is missing/stale.
    boolean zh = lang != null && lang.toLowerCase(Locale.ROOT).startsWith("zh");
    FunctionPackage.requireExplanationReady(
        function,
        zh
            ? "该函数尚未完成代码解释，暂无法执行"
            : "This function has not been explained for its current files and cannot be executed.");

    JSONObject values =
        parameters == null
            ? MetricViewBindings.values(function)
            : JSON.parseObject(JSON.toJSONString(parameters, Feature.WriteMapNullValue));
    MetricViewBindings.validateValues(function, values);

    JSONObject analysis =
        QuerySubgraphContract.validate(
            JSON.parseObject(
                JSON.toJSONString(function.getReturnDef().getSourceAnalysis(), Feature.WriteMapNullValue)));
    List<Map<String, Object>> definitions =
        (List<Map<String, Object>>) ontology.rule(access).get("classDef");
    QueryPermissions.authorizeInputs(analysis, access.permission(), definitions);

    JSONArray rows;
    PythonExecuteResult execution;
    List<ExecutedQuery> executedQueries = List.of();
    if (FunctionPackage.isPureDsl(files, function.getParameters())) {
      JSONObject query = FunctionPackage.pureDslQuery(files, function.getParameters());
      JSONObject result =
          JSONObject.from(
              workflowPredicate == null
                  ? ontology.execute(query, access)
                  : ontology.executeGoverned(query, access, workflowPredicate));
      if (result.getJSONArray("data").size() != 1) {
        throw new IllegalArgumentException("One output table is required");
      }
      JSONObject datum = result.getJSONArray("data").getJSONObject(0);
      rows = datum.getJSONArray("answer");
      execution = new PythonExecuteResult();
      execution.setResult(JSON.toJSONString(JSONObject.of("answer", rows), Feature.WriteMapNullValue));
      execution.setPartialQuery(OntologyQueryService.partial(datum));
    } else {
      String execId = isUuid(id) ? id : UUID.randomUUID().toString();
      PythonAuthority authority = readAuthority(execId, access);
      if (tracker != null) tracker.begin(execId);
      try {
        execution = python.executeFiles(id, files, minutes, lang, authority, values);
      } finally {
        executedQueries = tracker == null ? List.of() : tracker.finish(execId);
      }
      rows = PythonRows.parse(execution.getResult(), execution.getError());
    }
    return new Result(maskReadOutputs(rows, analysis, access.permission(), executedQueries), analysis, values, execution);
  }

  /**
   * Execute a one-shot file bundle for ad-hoc data retrieval: pure-DSL bundles derive sourceAnalysis
   * deterministically with zero LLM calls; Python bundles track executed DSL queries and run a fast
   * single-call column lineage classification before masking and returning rows.
   */
  public static Result executeOneShot(
      String id,
      List<FunctionFile> rawFiles,
      JSONObject parameters,
      JSONObject columnLabels,
      QueryAccessService.Access access,
      String lang,
      int minutes,
      OntologyQueryService ontology,
      PythonExecuteService python,
      ExecutedQueryTracker tracker,
      FunctionCodeExplanationService explainer)
      throws Exception {
    String runId = isUuid(id) ? id : UUID.randomUUID().toString();
    return executeOneShot(id, rawFiles, parameters, columnLabels, access, lang, minutes, ontology,
        python, tracker, explainer, runId, null);
  }

  @FunctionalInterface
  public interface ParentGrantIssuer {
    PythonAuthority.ParentGrant issue(PythonAuthority authority) throws Exception;
  }

  @SuppressWarnings("unchecked")
  public static Result executeOneShot(
      String id,
      List<FunctionFile> rawFiles,
      JSONObject parameters,
      JSONObject columnLabels,
      QueryAccessService.Access access,
      String lang,
      int minutes,
      OntologyQueryService ontology,
      PythonExecuteService python,
      ExecutedQueryTracker tracker,
      FunctionCodeExplanationService explainer,
      String runId,
      ParentGrantIssuer parentGrantIssuer)
      throws Exception {
    PythonAuthority authority = null;
    if (parentGrantIssuer != null) {
      authority = readAuthority(runId, access);
      authority = authority.withParent(parentGrantIssuer.issue(authority));
    }
    JSONObject values =
        parameters == null
            ? new JSONObject()
            : JSON.parseObject(JSON.toJSONString(parameters, Feature.WriteMapNullValue));
    List<Parameter> syntheticParams = syntheticParameters(values);
    List<FunctionFile> files = FunctionPackage.accept(rawFiles, syntheticParams, lang);
    List<Map<String, Object>> definitions =
        (List<Map<String, Object>>) ontology.rule(access).get("classDef");

    if (FunctionPackage.isPureDsl(files, syntheticParams)) {
      JSONObject dsl = FunctionPackage.pureDslQuery(files, syntheticParams);
      JSONObject analysis = QuerySourceAnalysis.fromDsl(dsl, definitions);
      if (columnLabels != null && !columnLabels.isEmpty()) {
        FunctionPackage.applyLabels(analysis, columnLabels);
      }
      QueryPermissions.authorizeInputs(analysis, access.permission(), definitions);
      JSONObject result = JSONObject.from(ontology.execute(dsl, access));
      if (result.getJSONArray("data").size() != 1) {
        throw new IllegalArgumentException("One output table is required");
      }
      JSONObject datum = result.getJSONArray("data").getJSONObject(0);
      JSONArray rows = datum.getJSONArray("answer");
      PythonExecuteResult execution = new PythonExecuteResult();
      execution.setResult(JSON.toJSONString(JSONObject.of("answer", rows), Feature.WriteMapNullValue));
      execution.setPartialQuery(OntologyQueryService.partial(datum));
      return new Result(QueryPermissions.mask(rows, analysis, access.permission()), analysis, values, execution);
    }

    if (authority == null) authority = readAuthority(runId, access);
    // Start file-based column explanation concurrently with Python execution; explanation only reads files.
    CompletableFuture<JSONArray> speculativeExplain = null;
    if (explainer != null) {
      Map<String, String> mdc = ThreadContext.getImmutableContext();
      speculativeExplain =
          CompletableFuture.supplyAsync(
              () -> {
                Map<String, String> prev = ThreadContext.getImmutableContext();
                ThreadContext.clearMap();
                if (mdc != null) ThreadContext.putAll(mdc);
                try {
                  return explainer.explainOneShotFiles(
                      files, columnLabels, definitions, access.user().getDomainId(), runId, lang);
                } catch (Exception error) {
                  throw new CompletionException(error);
                } finally {
                  ThreadContext.clearMap();
                  if (prev != null) ThreadContext.putAll(prev);
                }
              },
              EXPLAIN_EXECUTOR);
    }
    List<ExecutedQuery> executedQueries;
    PythonExecuteResult execution;
    if (tracker != null) tracker.begin(runId);
    try {
      execution = python.executeFiles(id, files, minutes, lang, authority, values);
    } catch (Throwable error) {
      if (speculativeExplain != null) speculativeExplain.cancel(true);
      throw error;
    } finally {
      executedQueries = tracker == null ? List.of() : tracker.finish(runId);
    }
    JSONArray rows = PythonRows.parse(execution.getResult(), execution.getError());
    if (rows.isEmpty()) {
      if (speculativeExplain != null) speculativeExplain.cancel(true);
      return new Result(rows, null, values, execution);
    }
    Set<String> returnedKeys = collectReturnedKeys(rows);
    if (explainer == null) {
      throw new IllegalStateException("FunctionCodeExplanationService is not configured");
    }
    JSONObject analysis = null;
    if (speculativeExplain != null) {
      JSONArray speculativeColumns = awaitSpeculativeExplain(speculativeExplain);
      if (speculativeColumns != null) {
        analysis =
            explainer.reconcileOneShotColumns(
                speculativeColumns, executedQueries, returnedKeys, columnLabels, definitions);
      }
    }
    if (analysis == null) {
      analysis =
          explainer.explainOneShotColumns(
              files,
              executedQueries,
              returnedKeys,
              columnLabels,
              access.user().getDomainId(),
              runId,
              lang);
    }
    QueryPermissions.authorizeInputs(analysis, access.permission(), definitions);
    return new Result(maskReadOutputs(rows, analysis, access.permission(), executedQueries), analysis, values, execution);
  }

  private static JSONArray awaitSpeculativeExplain(CompletableFuture<JSONArray> future) throws Exception {
    try {
      return future.get();
    } catch (InterruptedException interrupted) {
      future.cancel(true);
      Thread.currentThread().interrupt();
      throw interrupted;
    } catch (CancellationException cancelled) {
      return null;
    } catch (ExecutionException failure) {
      Throwable cause = failure.getCause();
      if (cause instanceof CompletionException && cause.getCause() != null) cause = cause.getCause();
      // Fall back once to explainOneShotColumns (with exact executedQueries & returnedKeys) when
      // static file explanation returns malformed/mismatched output; propagate transport/auth errors.
      if (cause instanceof IllegalArgumentException) return null;
      if (cause instanceof Exception checked) throw checked;
      if (cause instanceof Error err) throw err;
      throw new IllegalStateException("Concurrent explanation failed", cause);
    }
  }

  private record Field(String className, String attrName) {}

  private static JSONArray maskReadOutputs(JSONArray rows, JSONObject analysis,
      UserDataPermission permission, List<ExecutedQuery> executedQueries) {
    Set<Field> restrictedRaw = new HashSet<>();
    for (var query : executedQueries) {
      for (var sources : QueryPermissions.sources(query.sourceAnalysis()).values()) {
        for (var source : sources) {
          if (source.use() == Use.DETAIL
              && !QueryPermissions.allowed(permission, source.className(), source.attrName(), Use.DETAIL)) {
            restrictedRaw.add(new Field(source.className(), source.attrName()));
          }
        }
      }
    }
    JSONArray masked = QueryPermissions.mask(rows, analysis, permission, !restrictedRaw.isEmpty());
    if (restrictedRaw.isEmpty()) return masked;

    var sourcesByKey = QueryPermissions.sources(analysis);
    Set<Field> declaredFields = new HashSet<>();
    for (var sources : sourcesByKey.values())
      for (Source source : sources) declaredFields.add(new Field(source.className(), source.attrName()));

    boolean incomplete = !declaredFields.containsAll(restrictedRaw);
    for (Object value : masked) {
      ((JSONObject) value).replaceAll((key, cell) ->
          incomplete || sourcesByKey.getOrDefault(key, Set.of()).isEmpty() ? "****" : cell);
    }
    return masked;
  }

  private static PythonAuthority readAuthority(String executionId, QueryAccessService.Access access) {
    var authority = PythonAuthority.read(access.user().getId(), access.user().getDomainId())
        .withExecution(access.executionUserId(), access.initiatorUserId())
        .withClasses(QueryAccessService.classScope(access.permission(), access.classNames()))
        .withTarget(access.target())
        .forExecution(executionId);
    if (access.grant() != null) {
      authority =
          authority.withParent(
              new PythonAuthority.ParentGrant(
                  access.credential(),
                  access.grant().getString("runId"),
                  access.grant().getLongValue("expiresAt")));
    }
    return authority;
  }

  private static boolean isUuid(String value) {
    if (value == null || value.isBlank()) return false;
    try {
      UUID.fromString(value);
      return true;
    } catch (IllegalArgumentException ignored) {
      return false;
    }
  }

  private static List<Parameter> syntheticParameters(JSONObject values) {
    if (values == null || values.isEmpty()) return List.of();
    return values.keySet().stream()
        .map(
            name -> {
              Parameter p = new Parameter();
              p.setName(name);
              p.setType(Parameter.TYPE_STRING);
              return p;
            })
        .toList();
  }

  private static Set<String> collectReturnedKeys(JSONArray rows) {
    Set<String> keys = new LinkedHashSet<>();
    for (Object row : rows) {
      if (!(row instanceof Map<?, ?>)) throw new IllegalArgumentException("Result rows must be objects");
      keys.addAll(JSONObject.from(row).keySet());
    }
    return keys;
  }
}
