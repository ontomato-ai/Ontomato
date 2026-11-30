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
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.service.ExecutedQueryTracker.ExecutedQuery;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QueryAccessService.GrantUser;
import io.ontomato.dataengine.service.QueryPermissions;
import io.ontomato.dataengine.service.QuerySourceAnalysis;
import io.ontomato.dataengine.service.agent.AgentJson;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.agent.OntologyGenerationPrompts;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;

@Service
public class FunctionCodeExplanationServiceImpl implements FunctionCodeExplanationService {
  private static final ObjectMapper MODEL_JSON =
      new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
          DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY);

  private final OntologyGenerationService generations;
  private final AgentRuntimeClient runtime;
  private final JSONRuleDao schemas;
  private final LangService languages;

  public FunctionCodeExplanationServiceImpl(OntologyGenerationService generations, AgentRuntimeClient runtime,
      JSONRuleDao schemas, LangService languages) {
    this.generations = generations;
    this.runtime = runtime;
    this.schemas = schemas;
    this.languages = languages;
  }

  @Override
  public ExplainedFunction explainDraft(String operation, List<FunctionFile> files, List<Parameter> parameters,
      JSONObject columnLabels, Owner owner, String lang) {
    return OntologyGenerationService.asOwner(new GrantUser(owner.userId(), owner.domainId()),
        () -> explain(operation, files, parameters, columnLabels, owner, lang, true));
  }

  @Override
  public ExplainedFunction explainFunction(Function function, String lang) {
    var returns = function.getReturnDef();
    return explain(function.getOperation(), function.getFiles(), function.getParameters(),
        returns == null ? null : returns.getColumnLabels(), generations.owner(function.getDomainId()), lang, false);
  }

  private ExplainedFunction explain(String operation, List<FunctionFile> files, List<Parameter> parameters,
      JSONObject labels, Owner owner, String lang, boolean draft) {
    FunctionCodeExplanationValidator.requireOperation(operation);
    var canonical = FunctionPackage.accept(files, parameters, lang);
    String domain = owner.domainId();
    var rule = schemas.query(domain);
    if (Function.OPERATION_READ.equals(operation) && FunctionPackage.isPureDsl(canonical, parameters)) {
      var result = FunctionPackage.buildPureDslExplanation(canonical, labels, classDefs(rule), lang);
      FunctionPackage.validateSourcesExistInSchema(result.sourceAnalysis(), classDefs(rule));
      String reference = draft ? generations.recordDeterministicExplanation(owner, AgentJson.json(canonical),
          result.codeHash(), result.explanationVersion(),
          payload(operation, result.codeSegments(), result.businessMeaning(), result.sourceAnalysis())) : null;
      return new ExplainedFunction(reference, result.codeSegments(), result.businessMeaning(), result.sourceAnalysis(),
          result.codeHash(), result.explanationVersion());
    }

    var visibleRule = generations.authorizedRule(rule, domain);
    String prompt = OntologyGenerationPrompts.functionCodeExplainer(operation, canonical, parameters,
        visibleRule, lang, languages);
    String hash = FunctionPackage.hash(canonical);
    int version = Function.EXPLANATION_VERSION;
    try (var generation = generations.generate("explain", UUID.randomUUID().toString(), prompt,
        lang, domain, AgentJson.json(canonical))) {
      var accepted = FunctionCodeExplanationValidator.validate(operation, canonical, generation.result(),
          labels, classDefs(visibleRule));
      String ref = generation.settle(() -> generation.acceptExplanation(hash, version,
          payload(operation, accepted.codeSegments(), accepted.businessMeaning(), accepted.sourceAnalysis())));
      return new ExplainedFunction(ref, accepted.codeSegments(), accepted.businessMeaning(), accepted.sourceAnalysis(),
          hash, version);
    }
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
      FunctionPackage.validateSourcesExistInSchema(graph, classDefs(schemas.query(owner.domainId())));
      FunctionPackage.applyLabels(graph, columnLabels);
    }
    return new ExplainedFunction(reference, accepted.getJSONArray("codeSegments"),
        accepted.getObject("businessMeaning", BusinessMeaning.class), graph, hash, Function.EXPLANATION_VERSION);
  }

  @Override
  public JSONObject explainOneShotColumns(List<FunctionFile> files, List<ExecutedQuery> executedQueries,
      Set<String> returnedKeys, JSONObject columnLabels, String domainId, String correlationId, String lang)
      throws Exception {
    Set<String> expected = returnedKeys.isEmpty() && columnLabels != null
        ? new LinkedHashSet<>(columnLabels.keySet()) : new LinkedHashSet<>(returnedKeys);
    record Field(String className, String attrName) {}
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
    var definitions = classDefs(schemas.query(domainId)).stream()
        .filter(definition -> classNames.contains(definition.get("className"))).toList();
    String system = OntologyGenerationPrompts.oneShotColumnExplanation(lang);
    String input = AgentJson.json(JSONObject.of("files", files, "executedQueries", queries,
        "returnedKeys", expected, "classDef", definitions));
    var output = parseModelOutput(runtime.chat(domainId, correlationId, system, input, null));
    if (!output.keySet().equals(Set.of("outputColumns"))
        || !(output.get("outputColumns") instanceof JSONArray columns))
      throw new IllegalArgumentException("Expected a JSON object containing only an outputColumns array");
    var graph = FunctionCodeExplanationValidator.sourceAnalysis(columns, columnLabels, definitions);
    for (Object item : columns) {
      var column = JSONObject.from(item);
      for (Object value : column.getJSONArray("sources")) {
        var source = JSONObject.from(value);
        var field = new Field(source.getString("className"), source.getString("attrName"));
        if (!queriedFields.contains(field))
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
