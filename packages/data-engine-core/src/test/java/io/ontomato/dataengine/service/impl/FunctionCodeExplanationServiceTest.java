package io.ontomato.dataengine.service.impl;

import static io.ontomato.dataengine.service.impl.FunctionCodeExplanationValidatorTest.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.service.ExecutedQueryTracker.ExecutedQuery;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QuerySourceAnalysis;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentModelSettings;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class FunctionCodeExplanationServiceTest {
  private final Owner owner = new Owner("fixture-user", "fixture-domain");
  private final OntologyGenerationService generations = mock(OntologyGenerationService.class);
  private final AgentRuntimeClient runtime = mock(AgentRuntimeClient.class);
  private final JSONRuleDao schemas = mock(JSONRuleDao.class);
  private final LangService languages = mock(LangService.class);
  private final OntologyAgentModelSettings agentModels = mock(OntologyAgentModelSettings.class);
  private final FunctionCodeExplanationServiceImpl explanations =
      new FunctionCodeExplanationServiceImpl(generations, runtime, schemas, languages, agentModels);

  @BeforeEach
  void setup() {
    when(schemas.query(owner.domainId())).thenReturn(Map.of("classDef", SCHEMA));
    when(agentModels.selection(owner.domainId(), OntologyGenerationService.agentId("explain")))
        .thenReturn(JSONObject.of("modelId", null));
  }

  @Test
  void deterministicDraftCreatesVerifiableEvidenceWithoutCallingModel() throws Exception {
    var supplied = List.of(new FunctionFile("custom.json", dsl().toJSONString()));
    var canonical = FunctionPackage.fromDsl(dsl());
    when(generations.recordAcceptedExplanation(eq(owner),
        eq(FunctionPackage.hash(canonical)), eq(Function.EXPLANATION_VERSION), any())).thenReturn("trusted");
    var result = explanations.explainDraft(Function.OPERATION_READ, supplied, List.of(), null, owner, "en");
    assertEquals("trusted", result.explanationRef());
    assertEquals(List.of("salary"), QuerySourceAnalysis.outputKeys(result.sourceAnalysis()));

    var payload = ArgumentCaptor.forClass(JSONObject.class);
    verify(generations).recordAcceptedExplanation(eq(owner), eq(result.codeHash()),
        eq(result.explanationVersion()), payload.capture());
    assertFalse(payload.getValue().containsKey("outputColumns"));
    when(generations.explanationEvidence("trusted", owner)).thenReturn(JSONObject.of(
        "sourceDigest", result.codeHash(), "explanationVersion", result.explanationVersion(),
        "acceptedResult", payload.getValue()));
    var verified = explanations.loadVerifiedExplanation("trusted", Function.OPERATION_READ, canonical,
        JSONObject.of("salary", "Annual salary"), owner);
    assertEquals("Annual salary", FunctionPackage.extractLabels(verified.sourceAnalysis()).getString("salary"));
    assertThrows(OwnerRefusal.class, () -> explanations.loadVerifiedExplanation(
        "trusted", Function.OPERATION_READ, FILES, null, owner));
    verify(generations, never()).generate(anyString(), anyString(), anyString(), anyString(), anyString(), anyString());
    verifyNoInteractions(runtime);
  }

  @Test
  void oneShotUsesOnlySanitizedQueryLineageAndCallsTheModelOnce() throws Exception {
    var query = dsl();
    query.getJSONObject("answer").getJSONArray("steps").getJSONObject(0)
        .getJSONObject("graph").getJSONArray("patterns").getJSONObject(0).getJSONArray("objects")
        .getJSONObject(0).put("conditions", JSONObject.of("properties",
            JSONObject.of("field", "salary", "operator", "=", "value", "sensitive-filter-fixture")));
    var executed = new ExecutedQuery(query, QuerySourceAnalysis.fromDsl(query, SCHEMA));
    when(runtime.chat(eq(owner.domainId()), eq("correlation"), anyString(), anyString(), isNull(), isNull(), eq(true)))
        .thenReturn("```json\n" + columns("avg") + "\n```");
    var graph = explanations.explainOneShotColumns(FILES, List.of(executed), Set.of("avg"),
        null, owner.domainId(), "correlation", "en");
    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(graph));

    var prompt = ArgumentCaptor.forClass(String.class);
    verify(runtime).chat(eq(owner.domainId()), eq("correlation"), anyString(), prompt.capture(), isNull(), isNull(), eq(true));
    var input = JSONObject.parseObject(prompt.getValue());
    assertEquals("helpers.py", input.getJSONArray("files").getJSONObject(1).getString("path"));
    assertEquals(JSONArray.of(JSONObject.of("queryIndex", 0, "outputColumns", JSONArray.of(
        JSONObject.of("key", "salary", "sources", JSONArray.of(
            JSONObject.of("className", "Employee", "attrName", "salary", "use", "detail")))))),
        input.getJSONArray("executedQueries"));
    assertFalse(prompt.getValue().contains("sensitive-filter-fixture"));
    verifyNoInteractions(generations);
  }

  @Test
  void oneShotFailsClosedOnInvalidOutputWithoutRetry() throws Exception {
    var executed = new ExecutedQuery(dsl(), QuerySourceAnalysis.fromDsl(dsl(), SCHEMA));
    when(runtime.chat(anyString(), anyString(), anyString(), anyString(), isNull(), isNull(), eq(true)))
        .thenReturn(columns("undeclared"));
    var error = assertThrows(IllegalArgumentException.class, () -> explanations.explainOneShotColumns(
        FILES, List.of(executed), Set.of(), JSONObject.of("avg", "Mean salary"), owner.domainId(), "correlation", "en"));
    assertTrue(error.getMessage().contains("missing [avg], unexpected [undeclared]"));
    verify(runtime).chat(anyString(), anyString(), anyString(), anyString(), isNull(), isNull(), eq(true));
  }

  @Test
  void oneShotRejectsSchemaFieldsThatWereNotQueried() throws Exception {
    List<Map<String, Object>> schema = List.of(Map.of("className", "Employee", "attrs", List.of(
        Map.of("name", "salary", "enable", true), Map.of("name", "bonus", "enable", true))));
    when(schemas.query(owner.domainId())).thenReturn(Map.of("classDef", schema));
    var executed = new ExecutedQuery(dsl(), QuerySourceAnalysis.fromDsl(dsl(), schema));
    when(runtime.chat(anyString(), anyString(), anyString(), anyString(), isNull(), isNull(), eq(true)))
        .thenReturn(JSONObject.of("outputColumns", JSONArray.of(column("avg", "bonus"))).toJSONString());
    var error = assertThrows(IllegalArgumentException.class, () -> explanations.explainOneShotColumns(
        FILES, List.of(executed), Set.of("avg"), null, owner.domainId(), "correlation", "en"));
    assertTrue(error.getMessage().contains("Output source was not queried: Employee.bonus"));
    verify(runtime).chat(anyString(), anyString(), anyString(), anyString(), isNull(), isNull(), eq(true));
  }

  @Test
  void oneShotFromFilesUsesLowestReasoningWhenExplainSelectionIsUnset() throws Exception {
    var bundle = List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nprint(1)\n"),
        new FunctionFile("queries/staff.json", dsl().toJSONString()));
    when(runtime.chat(eq(owner.domainId()), eq("corr-unset"), anyString(), anyString(),
        isNull(), isNull(), eq(true)))
        .thenReturn(columns("avg"));

    var rawColumns = explanations.explainOneShotFiles(bundle, JSONObject.of("avg", "Mean salary"),
        owner.domainId(), "corr-unset", "en");
    assertEquals(1, rawColumns.size());
    verify(runtime).chat(eq(owner.domainId()), eq("corr-unset"), anyString(), anyString(),
        isNull(), isNull(), eq(true));
  }

  @Test
  void oneShotFromFilesHonorsExplicitModelDefaultSelectionWithoutForcingLowest() throws Exception {
    when(agentModels.selection(owner.domainId(), OntologyGenerationService.agentId("explain")))
        .thenReturn(JSONObject.of("modelId", "deepseek-flash"));
    var bundle = List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nprint(1)\n"),
        new FunctionFile("queries/staff.json", dsl().toJSONString()));
    when(runtime.chat(eq(owner.domainId()), eq("corr-explicit-default"), anyString(), anyString(),
        eq("deepseek-flash"), isNull()))
        .thenReturn(columns("avg"));

    var rawColumns = explanations.explainOneShotFiles(bundle, JSONObject.of("avg", "Mean salary"),
        owner.domainId(), "corr-explicit-default", "en");
    assertEquals(1, rawColumns.size());
    verify(runtime).chat(eq(owner.domainId()), eq("corr-explicit-default"), anyString(), anyString(),
        eq("deepseek-flash"), isNull());
  }

  @Test
  void oneShotFromFilesUsesConfiguredExplainSelectionAndReconcilesAgainstExecutedQueries() throws Exception {
    when(agentModels.selection(owner.domainId(), OntologyGenerationService.agentId("explain")))
        .thenReturn(JSONObject.of("modelId", "deepseek-flash", "reasoningLevel", "low"));
    var bundle = List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nprint(1)\n"),
        new FunctionFile("queries/staff.json", dsl().toJSONString()));
    when(runtime.chat(eq(owner.domainId()), eq("corr-1"), anyString(), anyString(),
        eq("deepseek-flash"), eq("low")))
        .thenReturn(columns("avg"));

    var rawColumns = explanations.explainOneShotFiles(bundle, JSONObject.of("avg", "Mean salary"),
        owner.domainId(), "corr-1", "en");
    var prompt = ArgumentCaptor.forClass(String.class);
    verify(runtime).chat(eq(owner.domainId()), eq("corr-1"), anyString(), prompt.capture(),
        eq("deepseek-flash"), eq("low"));
    var payload = JSONObject.parseObject(prompt.getValue());
    assertEquals("queries/staff.json", payload.getJSONArray("staticQueries").getJSONObject(0).getString("path"));
    assertEquals(JSONArray.of("avg"), payload.getJSONArray("expectedColumnKeys"));

    var executed = new ExecutedQuery(dsl(), QuerySourceAnalysis.fromDsl(dsl(), SCHEMA));
    var graph = explanations.reconcileOneShotColumns(rawColumns, List.of(executed), Set.of("avg"),
        JSONObject.of("avg", "Mean salary"), SCHEMA);
    assertNotNull(graph);
    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(graph));
    assertNull(explanations.reconcileOneShotColumns(rawColumns, List.of(executed), Set.of("dynamic_col"),
        null, SCHEMA));
  }

  @Test
  void savedPackageExplainsCompleteFilesAndDomainStructureInOneCall() throws Exception {
    when(languages.get("en", "lang")).thenReturn("English");
    var function = new Function();
    function.setOperation(Function.OPERATION_READ);
    function.setDomainId(owner.domainId());
    function.setFiles(FILES);
    function.setParameters(List.of());
    var output = JSONObject.of("segs", JSONArray.of(JSONObject.of("id", "s1", "file", "main.py",
        "kind", "COMPUTE", "title", "Compute", "narrative", "Compute",
        "codeRange", JSONObject.of("start", 1, "end", 1))), "operations", new JSONArray(),
        "negativeEffect", "", "outputColumns", JSONArray.of(column("avg", "salary")));
    when(runtime.chat(eq(owner.domainId()), anyString(), anyString(), anyString(), isNull(), isNull()))
        .thenReturn(output.toJSONString());

    var accepted = explanations.explainFunction(function, "en");

    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(accepted.sourceAnalysis()));
    assertNull(accepted.explanationRef());
    var system = ArgumentCaptor.forClass(String.class);
    var input = ArgumentCaptor.forClass(String.class);
    verify(runtime).chat(eq(owner.domainId()), anyString(), system.capture(), input.capture(), isNull(), isNull());
    assertTrue(system.getValue().contains("Employee"));
    assertEquals(FILES.size(), JSONObject.parseObject(input.getValue()).getJSONArray("files").size());
    verifyNoInteractions(generations);
  }

  @Test
  void invalidSegmentsLeaveValidBusinessMeaningAndSourceAnalysisAvailable() throws Exception {
    when(languages.get("en", "lang")).thenReturn("English");
    var function = new Function();
    function.setOperation(Function.OPERATION_READ);
    function.setDomainId(owner.domainId());
    function.setFiles(FILES);
    function.setParameters(List.of());
    var output = JSONObject.of("segs", JSONArray.of(JSONObject.of("id", "s1", "file", "main.py",
        "kind", "COMPUTE", "title", "Compute", "narrative", "Compute",
        "codeRange", JSONObject.of("start", 1, "end", 100))), "operations", new JSONArray(),
        "negativeEffect", "", "outputColumns", JSONArray.of(column("avg", "salary")));
    when(runtime.chat(eq(owner.domainId()), anyString(), anyString(), anyString(), isNull(), isNull()))
        .thenReturn(output.toJSONString());

    var explained = explanations.explainFunction(function, "en");
    assertNull(explained.codeSegments());
    assertEquals(List.of(), explained.businessMeaning().getOperations());
    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(explained.sourceAnalysis()));
    verifyNoInteractions(generations);
  }

  @Test
  void invalidSourceAndBusinessMeaningRejectTheWholeDraftWithDistinctCodes() throws Exception {
    when(languages.get("en", "lang")).thenReturn("English");
    var invalidSource = JSONObject.of("operations", new JSONArray(), "negativeEffect", "",
        "outputColumns", JSONArray.of(column("avg", "unknown")));
    var invalidMeaning = JSONObject.of("operations", "invalid", "negativeEffect", "",
        "outputColumns", JSONArray.of(column("avg", "salary")));
    when(runtime.chat(eq(owner.domainId()), anyString(), anyString(), anyString(), isNull(), isNull()))
        .thenReturn(invalidSource.toJSONString(), invalidMeaning.toJSONString());

    assertEquals("FUNCTION_EXPLANATION_SOURCE_INVALID", assertThrows(OwnerRefusal.class,
        () -> explanations.explainDraft(Function.OPERATION_READ, FILES, List.of(), null, owner, "en")).code());
    assertEquals("FUNCTION_EXPLANATION_BUSINESS_MEANING_INVALID", assertThrows(OwnerRefusal.class,
        () -> explanations.explainDraft(Function.OPERATION_READ, FILES, List.of(), null, owner, "en")).code());
    verifyNoInteractions(generations);
  }

  @Test
  void explainRetriesOnceOnTruncatedJsonAndSucceeds() throws Exception {
    when(languages.get("en", "lang")).thenReturn("English");
    var valid = JSONObject.of("segs", JSONArray.of(JSONObject.of("id", "s1", "file", "main.py",
        "kind", "COMPUTE", "title", "Compute", "narrative", "Compute",
        "codeRange", JSONObject.of("start", 1, "end", 1))), "operations", new JSONArray(),
        "negativeEffect", "", "outputColumns", JSONArray.of(column("avg", "salary")));
    when(runtime.chat(eq(owner.domainId()), anyString(), anyString(), anyString(), isNull(), isNull()))
        .thenReturn("{\"segs\": [{\"id\": \"s1\"", valid.toJSONString());

    var function = new Function();
    function.setOperation(Function.OPERATION_READ);
    function.setDomainId(owner.domainId());
    function.setFiles(FILES);
    function.setParameters(List.of());

    var accepted = explanations.explainFunction(function, "en");
    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(accepted.sourceAnalysis()));
    verify(runtime, times(2)).chat(eq(owner.domainId()), anyString(), anyString(), anyString(), isNull(), isNull());
  }

  @Test
  void oneShotRetriesOnceOnTruncatedJsonAndSucceeds() throws Exception {
    var executed = new ExecutedQuery(dsl(), QuerySourceAnalysis.fromDsl(dsl(), SCHEMA));
    when(runtime.chat(eq(owner.domainId()), eq("corr-retry"), anyString(), anyString(), isNull(), isNull(), eq(true)))
        .thenReturn("{\"outputColumns\": [{\"key\": \"avg\"", columns("avg"));

    var graph = explanations.explainOneShotColumns(FILES, List.of(executed), Set.of("avg"),
        null, owner.domainId(), "corr-retry", "en");
    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(graph));
    verify(runtime, times(2)).chat(eq(owner.domainId()), eq("corr-retry"), anyString(), anyString(), isNull(), isNull(), eq(true));
  }

  @Test
  void acceptVerifiedReadSourceAnalysisEnforcesSchemaAndReadinessGate() throws Exception {
    var graph = FunctionPackage.toSourceAnalysis(
        JSONArray.of(column("avg", "salary")), JSONObject.of("avg", "Mean salary"), SCHEMA);
    String hash = FunctionPackage.hash(FunctionPackage.accept(FILES, List.of(), "en"));
    when(generations.recordAcceptedExplanation(eq(owner), eq(hash), eq(Function.EXPLANATION_VERSION), any()))
        .thenReturn("verified-ref");

    var accepted = explanations.acceptVerifiedReadSourceAnalysis(
        FILES, List.of(), graph, JSONObject.of("avg", "Average Salary"), owner, "en");
    assertEquals("verified-ref", accepted.explanationRef());
    assertNull(accepted.codeSegments());
    assertNotNull(accepted.businessMeaning());
    assertEquals("Average Salary", FunctionPackage.extractLabels(accepted.sourceAnalysis()).getString("avg"));

    var unknownFieldGraph = JSONObject.of(
        "schema", "ontomato.query-subgraph.v1",
        "nodes", JSONArray.of(
            JSONObject.of("id", "c:Employee", "kind", "class", "className", "Employee", "label", "Employee"),
            JSONObject.of("id", "a:Employee.missing", "kind", "attribute", "className", "Employee", "attrName", "missing", "label", "missing"),
            JSONObject.of("id", "o:avg", "kind", "output", "key", "avg", "label", "avg")),
        "edges", JSONArray.of(
            JSONObject.of("id", "e1", "kind", "contains", "source", "c:Employee", "target", "a:Employee.missing"),
            JSONObject.of("id", "e2", "kind", "dependency", "source", "a:Employee.missing", "target", "o:avg", "role", "value")));
    assertThrows(IllegalArgumentException.class, () -> explanations.acceptVerifiedReadSourceAnalysis(
        FILES, List.of(), unknownFieldGraph, JSONObject.of("avg", "Average Salary"), owner, "en"));
  }

  private static String columns(String key) {
    return JSONObject.of("outputColumns", JSONArray.of(column(key, "salary"))).toJSONString();
  }

  private static JSONObject dsl() {
    return JSONObject.parseObject("""
        {"problem":"Read salary","answer":{"steps":[
          {"graph":{"patterns":[{"objects":[{"idx":0,"variable":"e","class":"Employee"}]}]},
           "output":{"to_user":true,"fields":[{"variable":"e","field":"salary","as":"salary"}]}}
        ]}}
        """);
  }
}
