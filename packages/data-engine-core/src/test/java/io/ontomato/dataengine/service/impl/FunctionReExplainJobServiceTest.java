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
import io.ontomato.dataengine.service.authorization.AuthorizationService.Decision;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.RoleResolution;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class FunctionReExplainJobServiceTest {
  @Test
  void domainWideJobSkipsUneditableFunctionsAndReexplainsInvalidSegments() throws Exception {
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
      succeeds.setReturnDef(returns);
      succeeds.setCodeSegments(JSONArray.of(segment("main.py", 99)));
      succeeds.setCodeHash(FunctionPackage.hash(FILES));
      succeeds.setExplanationVersion(Function.EXPLANATION_VERSION);
      var candidates = List.of(ready, forbidden, failed, succeeds);
      when(dao.queryExecutableByDomain("domain")).thenReturn(candidates);
      for (var function : candidates) when(dao.queryById(function.getId())).thenReturn(function);
      for (var fn : List.of(ready, failed, succeeds))
        when(capabilities.allows(isNull(), eq(CapabilityDefinitions.access(fn, Verb.EDIT)))).thenReturn(true);
      when(explanations.explainFunction(failed, "en")).thenThrow(new IllegalArgumentException("Unusable model output"));
      when(explanations.explainFunction(succeeds, "en")).thenReturn(new ExplainedFunction(
          null, codeSegments, null, graph, FunctionPackage.hash(FILES), Function.EXPLANATION_VERSION));
      when(dao.updateExplanation(eq("explained"), eq("domain"), any(), isNull(), any(), eq(",Employee,"), anyString(), anyInt()))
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
      assertEquals(3, initial.getIntValue("total"));
      assertTrue(initial.getJSONArray("failures").isEmpty());
      var finalState = completed.get(5, TimeUnit.SECONDS);
      assertEquals("completed", finalState.getString("status"));
      assertEquals(List.of(1, 2, 3), progress);
      assertEquals(1, finalState.getIntValue("skipped"));
      assertEquals(1, finalState.getIntValue("succeeded"));
      assertEquals(1, finalState.getIntValue("failed"));
      var failures = finalState.getJSONArray("failures");
      assertEquals("model-failed", failures.getJSONObject(0).getString("id"));
      assertEquals("Unusable model output", failures.getJSONObject(0).getString("message"));
      verify(dao, never()).queryById("forbidden");
      verify(capabilities, never()).require(isNull(), eq(CapabilityDefinitions.access(forbidden, Verb.EDIT)));
      var writes = inOrder(dao, capabilities);
      writes.verify(dao).lock("explained");
      writes.verify(capabilities).require(isNull(), eq(CapabilityDefinitions.access(succeeds, Verb.EDIT)));
      var persisted = ArgumentCaptor.forClass(ReturnDef.class);
      verify(dao).updateExplanation(eq("explained"), eq("domain"), any(), isNull(), persisted.capture(),
          eq(",Employee,"), anyString(), eq(Function.EXPLANATION_VERSION));
      assertEquals(List.of("Employee"), persisted.getValue().getClassNames());
    } finally {
      jobs.stop();
    }
  }

  @Test
  void explicitIdsRequireEditBeforeCreatingAnyJob() {
    var store = mock(OntologyAgentStore.class);
    var functions = mock(FunctionDao.class);
    var capabilities = mock(CapabilityDefinitions.class);
    var generations = mock(OntologyGenerationService.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class),
        functions, mock(FunctionCodeExplanationService.class), capabilities, generations);
    try {
      var forbidden = function("forbidden");
      var user = new GrantUser("author", "domain");
      var subject = CapabilityDefinitionTestSupport.subject("domain", "author");
      when(capabilities.subject(user)).thenReturn(subject);
      when(functions.queryById("forbidden")).thenReturn(forbidden);
      doThrow(new CapabilityDefinitions.Denied(new Decision(false, "FORBIDDEN", "Edit required")))
          .when(capabilities).require(subject, CapabilityDefinitions.access(forbidden, Verb.EDIT));
      var error = assertThrows(CapabilityDefinitions.Denied.class,
          () -> jobs.start(List.of("forbidden"), false, user, "en"));
      assertEquals(403, error.getStatusCode().value());
      verifyNoInteractions(store, generations);
    } finally {
      jobs.stop();
    }
  }

  @Test
  void statusAndLatestScopeByUserAndDomainAndReconcileAbandonedLocalJobs() {
    var store = mock(OntologyAgentStore.class);
    var capabilities = mock(CapabilityDefinitions.class);
    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("local");
    var jobs = new FunctionReExplainJobServiceImpl(store, sessions, mock(FunctionDao.class),
        mock(FunctionCodeExplanationService.class), capabilities, mock(OntologyGenerationService.class));
    try {
      jobs.initialize();
      verify(store).update(contains("ADD COLUMN IF NOT EXISTS updated_at"));
      verify(store).update(contains("interval '30 minutes'"), anyString(), eq("local"));
      var user = new GrantUser("author", "domain");
      var admin = new GrantUser("admin", "domain");
      var adminIdentity = CapabilityDefinitionTestSupport.subject("domain", "admin").identity();
      when(capabilities.subject(admin)).thenReturn(new SubjectContext(adminIdentity,
          new RoleResolution(null, null, null, null, null, true), null, null, null));
      var id = UUID.randomUUID();
      var completed = JSONObject.of("status", "completed");
      when(store.one(contains("job_id=? AND domain_id=? AND user_id=?"), eq(id), eq("domain"), eq("author")))
          .thenReturn(JSONObject.of("state", completed));
      when(store.one(contains("domain_id=? AND user_id=? ORDER BY"), eq("domain"), eq("author")))
          .thenReturn(JSONObject.of("state", completed));
      when(store.one(contains("job_id=? AND domain_id=?"), eq(id), eq("domain")))
          .thenReturn(JSONObject.of("job_id", id.toString(), "owner_node", "local",
              "state", JSONObject.of("status", "running")));
      when(store.update(contains("state=state ||"), anyString(), eq(id))).thenReturn(1);
      when(store.one(contains("domain_id=? ORDER BY"), eq("domain")))
          .thenReturn(JSONObject.of("state", completed));

      assertEquals(completed, jobs.status(id.toString(), user));
      assertEquals(completed, jobs.latest(user));
      var reconciled = jobs.status(id.toString(), admin);
      assertEquals("interrupted", reconciled.getString("status"));
      assertNotNull(reconciled.getString("finishedAt"));
      assertEquals(completed, jobs.latest(admin));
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
