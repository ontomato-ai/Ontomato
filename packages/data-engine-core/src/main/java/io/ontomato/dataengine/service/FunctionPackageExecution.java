package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Shared execution engine for unified Function file bundles: saved read functions / metrics
 * (enforcing the mandatory explanation readiness gate) and one-shot retrieval file bundles.
 */
public final class FunctionPackageExecution {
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
    return executeSaved(id, function, parameters, access, lang, minutes, ontology, python, null);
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
      JSONObject workflowPredicate)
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
      PythonAuthority authority = readAuthority(isUuid(id) ? id : null, access);
      execution = python.executeFiles(id, files, minutes, lang, authority, values);
      rows = PythonRows.parse(execution.getResult(), execution.getError());
    }
    return new Result(QueryPermissions.mask(rows, analysis, access.permission()), analysis, values, execution);
  }

  /**
   * Execute a one-shot file bundle for ad-hoc data retrieval: pure-DSL bundles derive sourceAnalysis
   * deterministically with zero LLM calls; Python bundles track executed DSL queries and run a fast
   * single-call column lineage classification before masking and returning rows.
   */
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
      FunctionCodeExplanationService explainer)
      throws Exception {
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

    String runId = isUuid(id) ? id : UUID.randomUUID().toString();
    PythonAuthority authority = readAuthority(runId, access);
    List<ExecutedQueryTracker.ExecutedQuery> executedQueries;
    PythonExecuteResult execution;
    if (tracker != null) tracker.begin(runId);
    try {
      execution = python.executeFiles(id, files, minutes, lang, authority, values);
    } finally {
      executedQueries = tracker == null ? List.of() : tracker.finish(runId);
    }
    JSONArray rows = PythonRows.parse(execution.getResult(), execution.getError());
    Set<String> returnedKeys = collectReturnedKeys(rows, columnLabels);
    if (explainer == null) {
      throw new IllegalStateException("FunctionCodeExplanationService is not configured");
    }
    JSONObject analysis =
        explainer.explainOneShotColumns(
            files,
            executedQueries,
            returnedKeys,
            columnLabels,
            access.user().getDomainId(),
            runId,
            lang);
    QueryPermissions.authorizeInputs(analysis, access.permission(), definitions);
    return new Result(QueryPermissions.mask(rows, analysis, access.permission()), analysis, values, execution);
  }

  private static PythonAuthority readAuthority(String executionId, QueryAccessService.Access access) {
    PythonAuthority authority =
        PythonAuthority.read(access.user().getId(), access.user().getDomainId())
            .withExecution(access.executionUserId(), access.initiatorUserId())
            .withClasses(QueryAccessService.classScope(access.permission(), access.classNames()))
            .withTarget(access.target());
    if (executionId != null) {
      authority = authority.forExecution(executionId);
    }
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

  private static Set<String> collectReturnedKeys(JSONArray rows, JSONObject columnLabels) {
    Set<String> keys = new LinkedHashSet<>();
    if (rows != null) {
      for (int i = 0; i < rows.size(); i++) {
        JSONObject row = rows.getJSONObject(i);
        if (row != null) keys.addAll(row.keySet());
      }
    }
    if (keys.isEmpty() && columnLabels != null) {
      keys.addAll(columnLabels.keySet());
    }
    return keys;
  }
}
