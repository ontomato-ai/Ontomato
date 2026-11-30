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
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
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
      PythonAuthority authority = bindAuthority(
          PythonAuthority.read(access.user().getId(), access.user().getDomainId()),
          isUuid(id) ? id : null, access);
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
    PythonAuthority authority = bindAuthority(
        PythonAuthority.oneShotRead(access.user().getId(), access.user().getDomainId()),
        runId, access);
    List<ExecutedQuery> executedQueries;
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
    enforceConservativeOneShotLineage(analysis, executedQueries, access.permission());
    QueryPermissions.authorizeInputs(analysis, access.permission(), definitions);
    return new Result(QueryPermissions.mask(rows, analysis, access.permission()), analysis, values, execution);
  }

  private static void enforceConservativeOneShotLineage(
      JSONObject analysis, List<ExecutedQuery> executedQueries, UserDataPermission permission) {
    Set<Source> restrictedRaw = new LinkedHashSet<>();
    for (var query : executedQueries) {
      for (var sources : QueryPermissions.sources(query.sourceAnalysis()).values()) {
        for (var source : sources) {
          if (source.use() == Use.DETAIL
              && !QueryPermissions.allowed(permission, source.className(), source.attrName(), Use.DETAIL))
            restrictedRaw.add(source);
        }
      }
    }
    if (restrictedRaw.isEmpty()) return;

    var sourcesByKey = QueryPermissions.sources(analysis);
    var nodes = analysis.getJSONArray("nodes");
    var edges = analysis.getJSONArray("edges");
    var byId = new HashMap<String, JSONObject>();
    var incoming = new HashMap<String, List<JSONObject>>();
    var outputs = new ArrayList<JSONObject>();
    for (int i = 0; i < nodes.size(); i++) {
      var node = nodes.getJSONObject(i);
      byId.put(node.getString("id"), node);
      if ("output".equals(node.getString("kind"))) outputs.add(node);
    }
    for (int i = 0; i < edges.size(); i++) {
      var edge = edges.getJSONObject(i);
      if ("dependency".equals(edge.getString("kind")))
        incoming.computeIfAbsent(edge.getString("target"), ignored -> new ArrayList<>()).add(edge);
    }

    String restrictedField = null;
    for (var output : outputs) {
      var sources = sourcesByKey.get(output.getString("key"));
      String outputId = output.getString("id");
      if (sources.isEmpty()) {
        if (restrictedField == null) {
          var source = restrictedRaw.iterator().next();
          String owner = "restricted-class-" + UUID.randomUUID();
          restrictedField = "restricted-field-" + UUID.randomUUID();
          nodes.add(JSONObject.of("id", owner, "kind", "class", "label", source.className(),
              "queryId", analysis.getJSONArray("queries").getJSONObject(0).getString("id"),
              "className", source.className(), "variable", "restricted"));
          nodes.add(JSONObject.of("id", restrictedField, "kind", "field", "label",
              source.attrName(), "attrName", source.attrName()));
          edges.add(JSONObject.of("id", "restricted-owner-" + UUID.randomUUID(), "kind", "contains",
              "source", owner, "target", restrictedField));
        }
        String operationId = incoming.get(outputId).getFirst().getString("source");
        byId.get(operationId).put("operation", "project");
        edges.add(JSONObject.of("id", "restricted-value-" + UUID.randomUUID(),
            "kind", "dependency", "source", restrictedField, "target", operationId, "role", "value", "label", ""));
      } else if (sources.stream().anyMatch(source ->
          restrictedRaw.contains(new Source(source.className(), source.attrName(), Use.DETAIL)))) {
        clampUpstreamDetail(outputId, byId, incoming);
      }
    }
  }

  private static void clampUpstreamDetail(String outputId, Map<String, JSONObject> nodes,
      Map<String, List<JSONObject>> incoming) {
    var upstream = new ArrayDeque<String>();
    var visited = new HashSet<String>();
    upstream.push(outputId);
    while (!upstream.isEmpty()) {
      String id = upstream.pop();
      if (!visited.add(id)) continue;
      var node = nodes.get(id);
      if ("operation".equals(node.getString("kind"))) {
        String operation = node.getString("operation");
        // A constant has no inputs, so it cannot reduce the use of an upstream field.
        if ("aggregate".equals(operation) || "group".equals(operation))
          node.put("operation", "project");
      }
      for (var edge : incoming.getOrDefault(id, List.of())) {
        if ("group".equals(edge.getString("role"))) edge.put("role", "value");
        upstream.push(edge.getString("source"));
      }
    }
  }

  private static PythonAuthority bindAuthority(
      PythonAuthority authority, String executionId, QueryAccessService.Access access) {
    authority = authority.withExecution(access.executionUserId(), access.initiatorUserId())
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
