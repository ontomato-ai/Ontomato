package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import java.util.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

/** Formal execution and result authorization belong to the ontology, not the code runner. */
@Service
public class QueryOutputService {
  private final PythonExecuteService python;
  private final ABCProgramService programs;
  private final OntologyQueryService ontology;
  private final BusinessConfigService config;
  private final SubjectValueResolver subjectValues;
  @Autowired private WorkflowPendingQuery pending;
  @Autowired(required = false) private ExecutedQueryTracker executedQueryTracker;
  @Autowired(required = false) private FunctionCodeExplanationService explanationService;

  public QueryOutputService(PythonExecuteService python, ABCProgramService programs,
      OntologyQueryService ontology, BusinessConfigService config, SubjectValueResolver subjectValues) {
    this.python = python; this.programs = programs; this.ontology = ontology; this.config = config;
    this.subjectValues = subjectValues;
  }

  public JSONObject execute(String id, JSONObject recipe, JSONObject analysis,
      QueryAccessService.Access access, String lang) throws Exception {
    return execute(id, recipe, analysis, access, lang, List.of());
  }

  public JSONObject executeMetric(JSONObject request, QueryAccessService.Access access, String lang) throws Exception {
    var recipe = JSONObject.of("kind", "metric", "metricId", request.getString("id"),
        "revision", request.getString("revision"), "parameters", request.getJSONObject("parameters"));
    if (request.containsKey("bindingId")) recipe.put("bindingId", request.getString("bindingId"));
    return execute(UUID.randomUUID().toString(), recipe, null, access, lang);
  }

  public JSONObject execute(String id, JSONObject recipe, JSONObject analysis,
      QueryAccessService.Access access, String lang, List<String> classNames) throws Exception {
    String kind = recipe.getString("kind");
    QueryAccessService.Access scopedAccess = scoped(access, classNames);
    if ("files".equals(kind)) {
      List<FunctionFile> rawFiles = FunctionPackage.parseFilesInput(recipe.get("files"));
      JSONObject rawParams = recipe.getJSONObject("parameters");
      JSONObject resolvedParams = subjectValues.resolveValues(rawParams == null ? new JSONObject() : rawParams, access.user());
      List<Parameter> syntheticParams = syntheticParameters(resolvedParams);
      List<FunctionFile> canonical = FunctionPackage.accept(rawFiles, syntheticParams, lang);
      String digest = FunctionPackage.hash(canonical);
      if (recipe.containsKey("filesSha256") && !digest.equals(recipe.getString("filesSha256")))
        throw new IllegalArgumentException("Function files digest mismatch");
      int minutes = FunctionPackage.isPureDsl(canonical, syntheticParams) ? 1 : timeoutMinutes(access);
      JSONObject labels = recipe.getJSONObject("columnLabels");
      FunctionPackageExecution.Result result = FunctionPackageExecution.executeOneShot(
          id, canonical, resolvedParams, labels, scopedAccess, lang, minutes,
          ontology, python, executedQueryTracker, explanationService);
      JSONObject effectiveLabels = labels != null && !labels.isEmpty()
          ? labels : FunctionPackage.extractLabels(result.analysis());
      recipe.put("files", QuerySourceSnapshot.filesJson(canonical));
      recipe.put("parameters", result.parameters());
      recipe.put("columnLabels", effectiveLabels);
      recipe.put("filesSha256", digest);
      recipe.put("executionInputSha256",
          OntologyQueryService.digest(JSONObject.of("filesSha256", digest, "parameters", result.parameters())));
      return receipt(id, recipe, result);
    }
    if ("metric".equals(kind)) {
      var selectedMetric = ontology.metric(recipe.getString("metricId"), recipe.getString("revision"), access);
      String bindingId = recipe.getString("bindingId");
      JSONObject values = subjectValues.metricParameters(selectedMetric, bindingId, recipe.getJSONObject("parameters"), access.user());
      Function function = selectedMetric.getFunction();
      List<FunctionFile> canonical = FunctionPackage.normalize(function.getFiles());
      String digest = FunctionPackage.hash(canonical);
      int minutes = FunctionPackage.isPureDsl(canonical, function.getParameters()) ? 1 : timeoutMinutes(access);
      FunctionPackageExecution.Result result = selectedMetric.isWorkflowPending()
          ? pending.execute(id, selectedMetric, values, scopedAccess, lang)
          : FunctionPackageExecution.executeSaved(id, function, values, scopedAccess, lang, minutes, ontology, python, null, executedQueryTracker);
      recipe.put("files", QuerySourceSnapshot.filesJson(canonical));
      recipe.put("parameters", result.parameters());
      recipe.put("columnLabels", FunctionPackage.extractLabels(result.analysis()));
      recipe.put("filesSha256", digest);
      recipe.put("executionInputSha256",
          OntologyQueryService.digest(JSONObject.of("filesSha256", digest, "parameters", result.parameters())));
      return receipt(id, recipe, result);
    }
    throw new IllegalArgumentException("Unknown output recipe: " + kind);
  }

  private JSONObject receipt(String id, JSONObject recipe, FunctionPackageExecution.Result result) {
    var analysis = result.analysis() == null ? QuerySourceAnalysis.empty() : result.analysis();
    var columns = analysis.getJSONArray("nodes").stream().map(JSONObject::from)
        .filter(n -> "output".equals(n.getString("kind"))).map(n ->
            JSONObject.of("key", n.getString("key"), "label", n.getString("label"), "type", null)).toList();
    return JSONObject.of("receiptId", id, "executedAt", java.time.Instant.now().toString(),
        "recipe", recipe, "columns", columns, "rows", result.rows(),
        "sourceAnalysis", analysis, "truncation", result.execution().getPartialQuery());
  }

  private int timeoutMinutes(QueryAccessService.Access access) {
    if (config == null) return 1;
    return Math.max(1, (int) (config.get(access.user().getDomainId()).getDslCookerTimeout() / 60000));
  }

  private static List<Parameter> syntheticParameters(JSONObject values) {
    if (values == null || values.isEmpty()) return List.of();
    return values.keySet().stream().map(name -> {
      Parameter p = new Parameter();
      p.setName(name);
      p.setType(Parameter.TYPE_STRING);
      return p;
    }).toList();
  }

  private QueryAccessService.Access scoped(QueryAccessService.Access access, List<String> classes) {
    if (classes == null || classes.isEmpty()) return access;
    var selected = access.classNames().isEmpty() ? classes : classes.stream().filter(access.classNames()::contains).toList();
    if (selected.isEmpty()) throw new IllegalArgumentException("No classes remain in the task scope");
    return new QueryAccessService.Access(access.user(), access.permission(), access.grant(), access.credential(), access.expiresAt(), selected, access.target(),access.executionUserId(),access.initiatorUserId());
  }

  public static String hash(String code) {
    try { return java.util.HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
        .digest(code.getBytes(java.nio.charset.StandardCharsets.UTF_8))); }
    catch (Exception error) { throw new IllegalStateException(error); }
  }
}
