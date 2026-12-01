package io.ontomato.dataengine.service.impl;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.service.ExecutedQueryTracker.ExecutedQuery;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QueryPermissions;
import io.ontomato.dataengine.service.QuerySourceAnalysis;
import io.ontomato.dataengine.service.QuerySubgraphContract;
import io.ontomato.dataengine.service.agent.AgentJson;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentModelSettings;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.agent.OntologyGenerationPrompts;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

@Slf4j
@Service
public class FunctionCodeExplanationServiceImpl implements FunctionCodeExplanationService {
  private static final int MAX_MALFORMED_JSON_ATTEMPTS = 2;
  private static final ObjectMapper MODEL_JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
          DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY);

  private final OntologyGenerationService generations;
  private final AgentRuntimeClient runtime;
  private final JSONRuleDao schemas;
  private final LangService languages;
  private final OntologyAgentModelSettings agentModels;

  @Autowired
  public FunctionCodeExplanationServiceImpl(OntologyGenerationService generations, AgentRuntimeClient runtime,
      JSONRuleDao schemas, LangService languages, OntologyAgentModelSettings agentModels) {
    this.generations = generations;
    this.runtime = runtime;
    this.schemas = schemas;
    this.languages = languages;
    this.agentModels = agentModels;
  }

  public FunctionCodeExplanationServiceImpl(OntologyGenerationService generations, AgentRuntimeClient runtime,
      JSONRuleDao schemas, LangService languages) {
    this(generations, runtime, schemas, languages, null);
  }

  private record ExplanationContext(String domainId, Map<String, Object> structure) {
    List<Map<String, Object>> classes() {
      return classDefs(structure);
    }
  }

  private ExplanationContext context(String domainId) {
    var rule = schemas.query(domainId);
    var structure = new LinkedHashMap<String, Object>();
    structure.put("classDef", rule.get("classDef"));
    structure.put("relationship_rule", rule.get("relationship_rule"));
    return new ExplanationContext(domainId, structure);
  }

  @Override
  public ExplainedFunction explainDraft(String operation, List<FunctionFile> files, List<Parameter> parameters,
      JSONObject columnLabels, Owner owner, String lang) throws Exception {
    var result = explain(operation, files, parameters, columnLabels, context(owner.domainId()), lang);
    String reference = generations.recordAcceptedExplanation(owner, result.codeHash(), result.explanationVersion(),
        payload(operation, result.codeSegments(), result.businessMeaning(), result.sourceAnalysis()));
    return new ExplainedFunction(reference, result.codeSegments(), result.businessMeaning(),
        result.sourceAnalysis(), result.codeHash(), result.explanationVersion());
  }

  @Override
  public ExplainedFunction explainFunction(Function function, String lang) throws Exception {
    return explain(function.getOperation(), function.getFiles(), function.getParameters(),
        null, context(function.getDomainId()), lang);
  }

  private ExplainedFunction explain(String operation, List<FunctionFile> files, List<Parameter> parameters,
      JSONObject labels, ExplanationContext context, String lang) throws Exception {
    FunctionCodeExplanationValidator.requireOperation(operation);
    var canonical = FunctionPackage.accept(files, parameters, lang);
    if (Function.OPERATION_READ.equals(operation) && FunctionPackage.isPureDsl(canonical, parameters)) {
      var result = FunctionPackage.buildPureDslExplanation(canonical, labels, context.classes(), lang);
      FunctionPackage.validateSourcesExistInSchema(result.sourceAnalysis(), context.classes());
      return new ExplainedFunction(null, result.codeSegments(), result.businessMeaning(),
          result.sourceAnalysis(), result.codeHash(), result.explanationVersion());
    }

    String system = OntologyGenerationPrompts.functionCodeExplainer(operation, parameters,
        context.structure(), lang, languages);
    String input = AgentJson.json(JSONObject.of("files", canonical));
    try {
      JSONObject parsed = chatJsonForExplain(context.domainId(), UUID.randomUUID().toString(),
          system, input, false);
      var accepted = FunctionCodeExplanationValidator.validate(operation, canonical, parsed,
          labels, context.classes());
      return new ExplainedFunction(null, accepted.codeSegments(), accepted.businessMeaning(), accepted.sourceAnalysis(),
          FunctionPackage.hash(canonical), Function.EXPLANATION_VERSION);
    } catch (OwnerRefusal refusal) {
      throw refusal;
    } catch (IllegalArgumentException invalid) {
      throw new OwnerRefusal("FUNCTION_EXPLANATION_OUTPUT_INVALID", invalid.getMessage());
    }
  }

  @Override
  public ExplainedFunction acceptVerifiedReadSourceAnalysis(
      List<FunctionFile> files,
      List<Parameter> parameters,
      JSONObject sourceAnalysis,
      JSONObject columnLabels,
      Owner owner,
      String lang) {
    if (sourceAnalysis == null) {
      throw new IllegalArgumentException("Read function sourceAnalysis is required");
    }
    var canonical = FunctionPackage.accept(files, parameters, lang);
    String hash = FunctionPackage.hash(canonical);
    var classDefs = context(owner.domainId()).classes();
    var graph = QuerySubgraphContract.validate(JSON.parseObject(AgentJson.json(sourceAnalysis)));
    FunctionPackage.validateSourcesExistInSchema(graph, classDefs);
    FunctionPackage.applyLabels(graph, columnLabels);

    BusinessMeaning meaning = new BusinessMeaning();
    meaning.setOperations(List.of());
    meaning.setNegativeEffect("");

    Function candidate = new Function();
    candidate.setOperation(Function.OPERATION_READ);
    candidate.setDomainId(owner.domainId());
    candidate.setFiles(canonical);
    candidate.setParameters(parameters);
    candidate.setBusinessMeaning(meaning);
    candidate.setCodeSegments(null);
    candidate.setCodeHash(hash);
    candidate.setExplanationVersion(Function.EXPLANATION_VERSION);
    ReturnDef returns = new ReturnDef();
    returns.setIsVoid(false);
    returns.setSourceAnalysis(graph);
    returns.setColumnLabels(FunctionPackage.extractLabels(graph));
    candidate.setReturnDef(returns);
    // Single readiness gate shared with newly generated and imported functions.
    FunctionCodeExplanationValidator.requireReady(candidate, classDefs);

    String reference = generations.recordAcceptedExplanation(owner, hash, Function.EXPLANATION_VERSION,
        payload(Function.OPERATION_READ, null, meaning, graph));
    return new ExplainedFunction(reference, null, meaning, graph, hash, Function.EXPLANATION_VERSION);
  }

  private static JSONObject payload(String operation, JSONArray segments, BusinessMeaning meaning, JSONObject graph) {
    return JSONObject.of("operation", operation, "codeSegments", segments, "businessMeaning", meaning,
        "sourceAnalysis", graph);
  }

  @Override
  public ExplainedFunction loadVerifiedExplanation(String reference, String operation, List<FunctionFile> files,
      JSONObject columnLabels, Owner owner) {
    FunctionCodeExplanationValidator.requireOperation(operation);
    String hash = FunctionPackage.hash(files);
    var evidence = generations.explanationEvidence(reference, owner);
    var accepted = evidence.getJSONObject("acceptedResult");
    if (!hash.equals(evidence.getString("sourceDigest"))
        || !Objects.equals(Function.EXPLANATION_VERSION, evidence.getInteger("explanationVersion"))
        || accepted == null || !operation.equals(accepted.getString("operation"))) {
      throw new OwnerRefusal("FUNCTION_EXPLANATION_REQUIRED", "Explanation does not match the current function");
    }
    var graph = accepted.getJSONObject("sourceAnalysis");
    if (graph != null || Function.OPERATION_READ.equals(operation)) {
      if (graph == null)
        throw new OwnerRefusal("FUNCTION_EXPLANATION_REQUIRED", "Read function explanation requires sourceAnalysis");
      graph = JSON.parseObject(AgentJson.json(graph));
      FunctionPackage.validateSourcesExistInSchema(graph, context(owner.domainId()).classes());
      FunctionPackage.applyLabels(graph, columnLabels);
    }
    return new ExplainedFunction(reference, accepted.getJSONArray("codeSegments"),
        accepted.getObject("businessMeaning", BusinessMeaning.class), graph, hash, Function.EXPLANATION_VERSION);
  }

  private record Field(String className, String attrName) {}

  private record ExecutedSummary(Set<String> classNames, Set<Field> queriedFields, JSONArray queries) {}

  private static ExecutedSummary summarizeExecutedQueries(List<ExecutedQuery> executedQueries) {
    var classNames = new HashSet<String>();
    var queriedFields = new HashSet<Field>();
    var queries = new JSONArray();
    for (int i = 0; i < executedQueries.size(); i++) {
      var graph = executedQueries.get(i).sourceAnalysis();
      var columns = new JSONArray();
      QueryPermissions.sources(graph).forEach((key, sources) -> {
        var lineage = new JSONArray();
        for (var source : sources) {
          queriedFields.add(new Field(source.className(), source.attrName()));
          lineage.add(JSONObject.of("className", source.className(), "attrName", source.attrName(),
              "use", source.use().name().toLowerCase(Locale.ROOT)));
        }
        columns.add(JSONObject.of("key", key, "sources", lineage));
      });
      queries.add(JSONObject.of("queryIndex", i, "outputColumns", columns));

      var nodes = new HashMap<String, JSONObject>();
      for (Object item : graph.getJSONArray("nodes")) {
        var node = JSONObject.from(item);
        nodes.put(node.getString("id"), node);
      }
      for (Object item : graph.getJSONArray("edges")) {
        var edge = JSONObject.from(item);
        if ("contains".equals(edge.getString("kind"))) {
          queriedFields.add(new Field(nodes.get(edge.getString("source")).getString("className"),
              nodes.get(edge.getString("target")).getString("attrName")));
        }
      }
      classNames.addAll(FunctionPackage.sourceClasses(graph));
    }
    return new ExecutedSummary(classNames, queriedFields, queries);
  }

  @Override
  public boolean hasConfiguredModel(String domainId) throws Exception {
    var selection = agentModels.selection(domainId, OntologyGenerationService.agentId("explain"));
    var options = runtime.json(domainId, "function-explanation-model", "/v1/models/options", "GET", null, null);
    String selected = selection.getString("modelId");
    String model = selected == null ? options.getString("defaultModel") : selected;
    return options.getJSONArray("models").stream().map(JSONObject::from)
        .anyMatch(option -> "chat".equals(option.getString("type")) && option.getString("name").equals(model));
  }

  private String chatForExplain(String domainId, String correlationId, String system, String input,
      boolean preferLowestWhenUnset) throws Exception {
    String modelId = null;
    String reasoningLevel = null;
    if (agentModels != null) {
      var selection = agentModels.selection(domainId, OntologyGenerationService.agentId("explain"));
      if (selection != null) {
        modelId = selection.getString("modelId");
        reasoningLevel = selection.getString("reasoningLevel");
      }
    }
    boolean preferLowest = preferLowestWhenUnset
        && (modelId == null || modelId.isBlank())
        && (reasoningLevel == null || reasoningLevel.isBlank());
    return preferLowest
        ? runtime.chat(domainId, correlationId, system, input, modelId, reasoningLevel, true)
        : runtime.chat(domainId, correlationId, system, input, modelId, reasoningLevel);
  }

  /** Retry once when model output is truncated or not a JSON object; do not retry transport or auth failures. */
  private JSONObject chatJsonForExplain(String domainId, String correlationId, String system, String input,
      boolean preferLowestWhenUnset) throws Exception {
    IllegalArgumentException lastError = null;
    for (int attempt = 1; attempt <= MAX_MALFORMED_JSON_ATTEMPTS; attempt++) {
      String content = chatForExplain(domainId, correlationId, system, input, preferLowestWhenUnset);
      try {
        return parseModelOutput(content);
      } catch (IllegalArgumentException malformed) {
        lastError = malformed;
        if (attempt < MAX_MALFORMED_JSON_ATTEMPTS) {
          log.warn("Retrying function code explanation after incomplete JSON output (attempt {}/{}): {}",
              attempt, MAX_MALFORMED_JSON_ATTEMPTS, malformed.getMessage());
        }
      }
    }
    throw lastError;
  }

  private JSONArray chatOneShotColumns(String domainId, String correlationId, String system, String input)
      throws Exception {
    IllegalArgumentException lastError = null;
    for (int attempt = 1; attempt <= MAX_MALFORMED_JSON_ATTEMPTS; attempt++) {
      String content = chatForExplain(domainId, correlationId, system, input, true);
      try {
        var output = parseModelOutput(content);
        if (!output.keySet().equals(Set.of("outputColumns"))
            || !(output.get("outputColumns") instanceof JSONArray columns))
          throw new IllegalArgumentException("Expected a JSON object containing only an outputColumns array");
        return columns;
      } catch (IllegalArgumentException malformed) {
        lastError = malformed;
        if (attempt < MAX_MALFORMED_JSON_ATTEMPTS) {
          log.warn("Retrying one-shot column explanation after incomplete JSON output (attempt {}/{}): {}",
              attempt, MAX_MALFORMED_JSON_ATTEMPTS, malformed.getMessage());
        }
      }
    }
    throw lastError;
  }

  @Override
  public JSONArray explainOneShotFiles(List<FunctionFile> files, JSONObject columnLabels,
      String domainId, String correlationId, String lang) throws Exception {
    var allDefs = context(domainId).classes();
    var referencedClasses = new HashSet<String>();
    var staticQueries = new JSONArray();
    if (files != null) {
      for (var file : files) {
        if (file == null || file.getPath() == null || file.getContent() == null) continue;
        if (file.getPath().toLowerCase(Locale.ROOT).endsWith(".json")) {
          try {
            JSONObject parsed = JSON.parseObject(file.getContent());
            if (parsed != null && parsed.getJSONObject("answer") != null
                && parsed.getJSONObject("answer").getJSONArray("steps") != null) {
              JSONObject graph = QuerySourceAnalysis.fromDsl(parsed, allDefs);
              var cols = new JSONArray();
              QueryPermissions.sources(graph).forEach((key, sources) -> {
                var lineage = new JSONArray();
                for (var source : sources) {
                  lineage.add(JSONObject.of("className", source.className(), "attrName", source.attrName(),
                      "use", source.use().name().toLowerCase(Locale.ROOT)));
                }
                cols.add(JSONObject.of("key", key, "sources", lineage));
              });
              staticQueries.add(JSONObject.of("path", file.getPath(), "outputColumns", cols));
              referencedClasses.addAll(FunctionPackage.sourceClasses(graph));
            }
          } catch (RuntimeException ignored) {
            // Non-DSL or templated JSON files are still passed verbatim in files.
          }
        }
      }
      if (allDefs != null) {
        for (var def : allDefs) {
          Object rawName = def.get("className");
          if (!(rawName instanceof String name) || name.isBlank()) continue;
          for (var file : files) {
            if (file != null && file.getContent() != null && file.getContent().contains(name)) {
              referencedClasses.add(name);
              break;
            }
          }
        }
      }
    }
    List<Map<String, Object>> compactDefs = allDefs == null ? List.of()
        : (referencedClasses.isEmpty() ? allDefs
            : allDefs.stream().filter(def -> referencedClasses.contains(def.get("className"))).toList());
    JSONObject payload = JSONObject.of("files", files, "classDef", compactDefs);
    if (!staticQueries.isEmpty()) payload.put("staticQueries", staticQueries);
    if (columnLabels != null && !columnLabels.isEmpty()) {
      payload.put("expectedColumnKeys", new LinkedHashSet<>(columnLabels.keySet()));
    }
    String system = OntologyGenerationPrompts.oneShotFilesColumnExplanation(lang);
    return chatOneShotColumns(domainId, correlationId, system, AgentJson.json(payload));
  }

  @Override
  public JSONObject reconcileOneShotColumns(JSONArray outputColumns, List<ExecutedQuery> executedQueries,
      Set<String> returnedKeys, JSONObject columnLabels, List<Map<String, Object>> classDefs) {
    if (outputColumns == null) return null;
    Set<String> expected = returnedKeys.isEmpty() && columnLabels != null
        ? new LinkedHashSet<>(columnLabels.keySet()) : new LinkedHashSet<>(returnedKeys);
    var summary = summarizeExecutedQueries(executedQueries);
    List<Map<String, Object>> definitions = classDefs == null ? List.of()
        : (summary.classNames().isEmpty() ? classDefs
            : classDefs.stream().filter(def -> summary.classNames().contains(def.get("className"))).toList());
    try {
      var graph = FunctionCodeExplanationValidator.sourceAnalysis(outputColumns, columnLabels, definitions);
      for (Object item : outputColumns) {
        var column = JSONObject.from(item);
        for (Object value : column.getJSONArray("sources")) {
          var source = JSONObject.from(value);
          var field = new Field(source.getString("className"), source.getString("attrName"));
          if (!summary.queriedFields().contains(field)) return null;
        }
      }
      var actual = new LinkedHashSet<>(QuerySourceAnalysis.outputKeys(graph));
      if (!expected.equals(actual)) return null;
      return graph;
    } catch (RuntimeException mismatch) {
      return null;
    }
  }

  @Override
  public JSONObject explainOneShotColumns(List<FunctionFile> files, List<ExecutedQuery> executedQueries,
      Set<String> returnedKeys, JSONObject columnLabels, String domainId, String correlationId, String lang)
      throws Exception {
    Set<String> expected = returnedKeys.isEmpty() && columnLabels != null
        ? new LinkedHashSet<>(columnLabels.keySet()) : new LinkedHashSet<>(returnedKeys);
    var summary = summarizeExecutedQueries(executedQueries);
    var definitions = context(domainId).classes().stream()
        .filter(definition -> summary.classNames().contains(definition.get("className"))).toList();
    String system = OntologyGenerationPrompts.oneShotColumnExplanation(lang);
    String input = AgentJson.json(JSONObject.of("files", files, "executedQueries", summary.queries(),
        "returnedKeys", expected, "classDef", definitions));
    JSONArray columns = chatOneShotColumns(domainId, correlationId, system, input);
    var graph = FunctionCodeExplanationValidator.sourceAnalysis(columns, columnLabels, definitions);
    for (Object item : columns) {
      var column = JSONObject.from(item);
      for (Object value : column.getJSONArray("sources")) {
        var source = JSONObject.from(value);
        var field = new Field(source.getString("className"), source.getString("attrName"));
        if (!summary.queriedFields().contains(field))
          throw new IllegalArgumentException(
              "Output source was not queried: " + field.className() + "." + field.attrName());
      }
    }
    var actual = new LinkedHashSet<>(QuerySourceAnalysis.outputKeys(graph));
    if (!expected.equals(actual)) {
      var missing = new LinkedHashSet<>(expected);
      missing.removeAll(actual);
      var extra = new LinkedHashSet<>(actual);
      extra.removeAll(expected);
      throw new IllegalArgumentException("outputColumns keys do not match returnedKeys: missing " + missing
          + ", unexpected " + extra);
    }
    return graph;
  }

  private static JSONObject parseModelOutput(String response) {
    String text = response == null ? "" : response.strip();
    if (text.startsWith("```") && text.endsWith("```") && text.indexOf('\n') >= 0)
      text = text.substring(text.indexOf('\n') + 1, text.length() - 3).strip();
    try {
      var node = MODEL_JSON.readTree(text);
      if (node == null || !node.isObject()) throw new IllegalArgumentException("Expected a JSON object");
      return JSON.parseObject(node.toString());
    } catch (JsonProcessingException invalid) {
      throw new IllegalArgumentException("Invalid JSON: " + invalid.getOriginalMessage(), invalid);
    }
  }

  @SuppressWarnings("unchecked")
  private static List<Map<String, Object>> classDefs(Map<String, Object> rule) {
    return (List<Map<String, Object>>) rule.get("classDef");
  }
}
