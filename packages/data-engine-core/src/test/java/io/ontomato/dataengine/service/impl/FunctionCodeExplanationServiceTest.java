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
  private final FunctionCodeExplanationServiceImpl explanations =
      new FunctionCodeExplanationServiceImpl(generations, runtime, schemas, languages);

  @BeforeEach
  void setup() {
    when(schemas.query(owner.domainId())).thenReturn(Map.of("classDef", SCHEMA));
  }

  @Test
  void deterministicDraftCreatesVerifiableEvidenceWithoutCallingModel() {
    var supplied = List.of(new FunctionFile("custom.json", dsl().toJSONString()));
    var canonical = FunctionPackage.fromDsl(dsl());
    when(generations.recordDeterministicExplanation(eq(owner), anyString(),
        eq(FunctionPackage.hash(canonical)), eq(Function.EXPLANATION_VERSION), any())).thenReturn("trusted");
    var result = explanations.explainDraft(Function.OPERATION_READ, supplied, List.of(), null, owner, "en");
    assertEquals("trusted", result.explanationRef());
    assertEquals(List.of("salary"), QuerySourceAnalysis.outputKeys(result.sourceAnalysis()));

    var payload = ArgumentCaptor.forClass(JSONObject.class);
    verify(generations).recordDeterministicExplanation(eq(owner), anyString(), eq(result.codeHash()),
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
  void oneShotRetriesWithExactColumnErrorAndKeepsExecutedQueriesInThePrompt() throws Exception {
    var executed = new ExecutedQuery(dsl(), QuerySourceAnalysis.fromDsl(dsl(), SCHEMA));
    when(runtime.chat(eq(owner.domainId()), eq("correlation"), anyString(), anyString(), isNull()))
        .thenReturn(columns("wrong"), "```json\n" + columns("avg") + "\n```");
    var graph = explanations.explainOneShotColumns(FILES, List.of(executed), Set.of("avg"),
        null, owner.domainId(), "correlation", "en");
    assertEquals(List.of("avg"), QuerySourceAnalysis.outputKeys(graph));

    var prompts = ArgumentCaptor.forClass(String.class);
    verify(runtime, times(2)).chat(eq(owner.domainId()), eq("correlation"), anyString(), prompts.capture(), isNull());
    var input = JSONObject.parseObject(prompts.getAllValues().getFirst());
    assertEquals("helpers.py", input.getJSONArray("files").getJSONObject(1).getString("path"));
    assertEquals(executed.sourceAnalysis(), input.getJSONArray("executedQueries").getJSONObject(0).getJSONObject("sourceAnalysis"));
    assertTrue(prompts.getAllValues().getLast().contains("missing [avg], unexpected [wrong]"));
    verifyNoInteractions(generations);
  }

  @Test
  void oneShotFallsBackToDeclaredColumnsAndRejectsAnInvalidSecondResponse() throws Exception {
    var executed = new ExecutedQuery(dsl(), QuerySourceAnalysis.fromDsl(dsl(), SCHEMA));
    when(runtime.chat(anyString(), anyString(), anyString(), anyString(), isNull()))
        .thenReturn("not JSON", columns("undeclared"));
    assertThrows(IllegalArgumentException.class, () -> explanations.explainOneShotColumns(FILES, List.of(executed),
        Set.of(), JSONObject.of("avg", "Mean salary"), owner.domainId(), "correlation", "en"));
    verify(runtime, times(2)).chat(anyString(), anyString(), anyString(), anyString(), isNull());
    verifyNoInteractions(generations);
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
