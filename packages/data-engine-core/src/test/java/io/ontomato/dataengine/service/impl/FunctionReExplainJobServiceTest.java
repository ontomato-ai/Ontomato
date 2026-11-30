package io.ontomato.dataengine.service.impl;

import static io.ontomato.dataengine.service.impl.FunctionCodeExplanationValidatorTest.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionCodeExplanationService.ExplainedFunction;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.QueryAccessService.GrantUser;
import io.ontomato.dataengine.service.SessionRegistryService;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class FunctionReExplainJobServiceTest {
  @Test
  void recordsEachOutcomeAndContinuesAfterPermissionAndModelFailures() throws Exception {
    var store = mock(OntologyAgentStore.class);
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var capabilities = mock(CapabilityDefinitions.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class), dao, explanations,
        capabilities, mock(OntologyGenerationService.class));
    try {
      var ready = function("already-ready");
      var forbidden = function("forbidden");
      var failed = function("model-failed");
      var succeeds = function("explained");
      var graph = FunctionPackage.toSourceAnalysis(JSONArray.of(column("avg", "salary")), null, SCHEMA);
      var returns = new ReturnDef();
      returns.setSourceAnalysis(graph);
      ready.setReturnDef(returns);
      var codeSegments = JSONArray.of(segment("main.py", 2));
      ready.setCodeSegments(codeSegments);
      ready.setCodeHash(FunctionPackage.hash(FILES));
      ready.setExplanationVersion(Function.EXPLANATION_VERSION);
      var candidates = List.of(ready, forbidden, failed, succeeds);
      when(dao.queryExecutableByDomain("domain")).thenReturn(candidates);
      for (var function : candidates) when(dao.queryById(function.getId())).thenReturn(function);
      doThrow(new IllegalArgumentException("Permission denied"))
          .when(capabilities).require(isNull(), eq(CapabilityDefinitions.access(forbidden, Verb.EDIT)));
      when(explanations.explainFunction(failed, "en")).thenThrow(new IllegalArgumentException("Unusable model output"));
      when(explanations.explainFunction(succeeds, "en")).thenReturn(new ExplainedFunction(
          null, codeSegments, null, graph, FunctionPackage.hash(FILES), Function.EXPLANATION_VERSION));
      when(dao.updateExplanation(eq("explained"), eq("domain"), any(), isNull(), any(), anyString(), anyInt()))
          .thenReturn(1);
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var progress = new ArrayList<Integer>();
      var completed = new CompletableFuture<JSONObject>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state="), any(), any())).thenAnswer(call -> {
        JSONObject state = JSONObject.parseObject(call.getArgument(1, String.class));
        if ("running".equals(state.getString("status"))) progress.add(state.getIntValue("processed"));
        else completed.complete(state);
        return 1;
      });

      var initial = jobs.start(List.of(), true, new GrantUser("author", "domain"), "en");
      assertEquals("running", initial.getString("status"));
      assertEquals(0, initial.getIntValue("processed"));
      assertTrue(initial.getJSONArray("failures").isEmpty());
      var finalState = completed.get(5, TimeUnit.SECONDS);
      assertEquals("completed", finalState.getString("status"));
      assertEquals(List.of(1, 2, 3, 4), progress);
      assertEquals(1, finalState.getIntValue("skipped"));
      assertEquals(1, finalState.getIntValue("succeeded"));
      assertEquals(2, finalState.getIntValue("failed"));
      var failures = finalState.getJSONArray("failures");
      assertEquals("forbidden", failures.getJSONObject(0).getString("id"));
      assertEquals("Unusable model output", failures.getJSONObject(1).getString("message"));
      var persisted = ArgumentCaptor.forClass(ReturnDef.class);
      verify(dao).updateExplanation(eq("explained"), eq("domain"), any(), isNull(), persisted.capture(),
          anyString(), eq(Function.EXPLANATION_VERSION));
      assertEquals(List.of("Employee"), persisted.getValue().getClassNames());
    } finally {
      jobs.stop();
    }
  }

  private static Function function(String id) {
    var function = new Function();
    function.setId(id);
    function.setName(id);
    function.setDomainId("domain");
    function.setOperation(Function.OPERATION_READ);
    function.setFiles(FILES);
    return function;
  }
}
