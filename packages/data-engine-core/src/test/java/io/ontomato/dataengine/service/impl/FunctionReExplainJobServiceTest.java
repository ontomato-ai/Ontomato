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
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QueryAccessService.GrantUser;
import io.ontomato.dataengine.service.SessionRegistryService;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.dao.AuditLogDao;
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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class FunctionReExplainJobServiceTest {
  @Test
  void domainWideJobSkipsUneditableFunctionsAndReexplainsStaleVersion() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var capabilities = mock(CapabilityDefinitions.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class), dao, explanations,
        capabilities, mock(AuditLogDao.class));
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
      succeeds.setExplanationVersion(Function.EXPLANATION_VERSION - 1);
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
    var store = jobStore();
    var functions = mock(FunctionDao.class);
    var capabilities = mock(CapabilityDefinitions.class);
    var audit = mock(AuditLogDao.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class),
        functions, mock(FunctionCodeExplanationService.class), capabilities, audit);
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
      verifyNoInteractions(store, audit);
    } finally {
      jobs.stop();
    }
  }

  @Test
  void statusAndLatestScopeByUserAndDomainAndReconcileAbandonedLocalJobs() {
    var store = jobStore();
    var capabilities = mock(CapabilityDefinitions.class);
    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("local");
    var jobs = new FunctionReExplainJobServiceImpl(store, sessions, mock(FunctionDao.class),
        mock(FunctionCodeExplanationService.class), capabilities, mock(AuditLogDao.class));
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
      when(store.one(contains("job_id=? AND state->>'mode' IS DISTINCT FROM 'system-backfill' AND domain_id=? AND user_id=?"), eq(id), eq("domain"), eq("author")))
          .thenReturn(JSONObject.of("state", completed));
      when(store.one(contains("domain_id=? AND user_id=? ORDER BY"), eq("domain"), eq("author")))
          .thenReturn(JSONObject.of("state", completed));
      when(store.one(contains("job_id=? AND state->>'mode' IS DISTINCT FROM 'system-backfill' AND domain_id=?"), eq(id), eq("domain")))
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

  @Test
  void backfillUsesTheExecutionGateAndRechecksUnderLock() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var audit = mock(AuditLogDao.class);
    var capabilities = mock(CapabilityDefinitions.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class),
        dao, explanations, capabilities, audit);
    try {
      var graph = FunctionPackage.toSourceAnalysis(JSONArray.of(column("avg", "salary")), null, SCHEMA);
      var accepted = new ExplainedFunction(null, JSONArray.of(segment("main.py", 2)), null, graph,
          FunctionPackage.hash(FILES), Function.EXPLANATION_VERSION);
      var meaning = new io.ontomato.dataengine.bean.action.BusinessMeaning();
      meaning.setOperations(List.of());
      meaning.setNegativeEffect("");
      var partial = new ExplainedFunction(null, null, meaning, graph, accepted.codeHash(), accepted.explanationVersion());
      var ready = function("ready");
      ready.setCodeSegments(accepted.codeSegments());
      ready.setCodeHash(accepted.codeHash());
      ready.setExplanationVersion(accepted.explanationVersion());
      var returns = new ReturnDef();
      returns.setSourceAnalysis(graph);
      ready.setReturnDef(returns);
      var old = function("old");
      old.setCodeSegments(accepted.codeSegments());
      old.setExplanationVersion(Function.EXPLANATION_VERSION - 1);
      var concurrent = function("concurrent");
      var invalid = function("invalid-sources");
      var concurrentReady = function("concurrent");
      concurrentReady.setCodeSegments(accepted.codeSegments());
      concurrentReady.setCodeHash(accepted.codeHash());
      concurrentReady.setExplanationVersion(accepted.explanationVersion());
      concurrentReady.setReturnDef(returns);
      when(dao.queryExecutableByDomain("domain")).thenReturn(List.of(ready, old, concurrent, invalid));
      when(dao.queryById("ready")).thenReturn(ready);
      when(dao.queryById("old")).thenReturn(old);
      when(dao.queryById("invalid-sources")).thenReturn(invalid);
      when(dao.queryById("concurrent")).thenReturn(concurrent, concurrentReady);
      when(explanations.hasConfiguredModel("domain")).thenReturn(true);
      when(explanations.explainFunction(old, "en")).thenReturn(partial);
      when(explanations.explainFunction(concurrent, "en")).thenReturn(partial);
      when(explanations.explainFunction(invalid, "en")).thenThrow(
          new OwnerRefusal("FUNCTION_EXPLANATION_SOURCE_INVALID", "Unknown source field"));
      when(dao.updateExplanation(eq("old"), eq("domain"), isNull(), eq(meaning), any(), anyString(), anyString(), anyInt()))
          .thenReturn(1);
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var completed = new CompletableFuture<JSONObject>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state="), any(), any())).thenAnswer(call -> {
        JSONObject state = JSONObject.parseObject(call.getArgument(1, String.class));
        if (!"running".equals(state.getString("status"))) completed.complete(state);
        return 1;
      });
      jobs.startBackfill(List.of("domain"), "superAdmin", "Operator", "en");

      var state = completed.get(5, TimeUnit.SECONDS);
      assertEquals(1, state.getIntValue("succeeded"));
      assertEquals(2, state.getIntValue("skipped"));
      assertEquals(1, state.getIntValue("failed"));
      assertEquals("FUNCTION_EXPLANATION_SOURCE_INVALID",
          state.getJSONArray("failures").getJSONObject(0).getString("code"));
      assertEquals("completed_with_failures", state.getString("status"));
      verifyNoInteractions(capabilities);
      verify(explanations).explainFunction(invalid, "en");
      verify(explanations, never()).explainFunction(eq(ready), anyString());
      verify(dao, never()).updateExplanation(eq("concurrent"), anyString(), any(), any(), any(),
          anyString(), anyString(), anyInt());
      var writes = inOrder(dao, audit);
      writes.verify(dao).updateExplanation(eq("old"), eq("domain"), isNull(), eq(meaning), any(), anyString(),
          anyString(), anyInt());
      writes.verify(audit).save(argThat(event -> "superAdmin".equals(event.getUserId())
          && "applied".equals(JSONObject.parseObject(event.getParamter()).getString("outcome"))), eq("domain"));
      var warnings = state.getJSONArray("warnings");
      assertEquals("saved_without_segments", warnings.getJSONObject(0).getString("outcome"));
      assertEquals("preserved_previous", warnings.getJSONObject(1).getString("outcome"));
      verify(audit).save(argThat(event -> {
        var warning = JSONObject.parseObject(event.getParamter()).getJSONObject("warning");
        return warning != null && "preserved_previous".equals(warning.getString("outcome"));
      }), eq("domain"));
      verify(audit).save(argThat(event -> "FUNCTION_EXPLANATION_SOURCE_INVALID".equals(
          JSONObject.parseObject(event.getParamter()).getString("code"))), eq("domain"));
    } finally {
      jobs.stop();
    }
  }

  @Test
  void backfillReportsUnconfiguredDomainWithoutExplainingItsFunctions() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var audit = mock(AuditLogDao.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class),
        dao, explanations, mock(CapabilityDefinitions.class), audit);
    try {
      when(dao.queryExecutableByDomain("domain")).thenReturn(List.of(function("missing")));
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var completed = new CompletableFuture<JSONObject>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state="), any(), any())).thenAnswer(call -> {
        completed.complete(JSONObject.parseObject(call.getArgument(1, String.class)));
        return 1;
      });
      jobs.startBackfill(List.of("domain"), "superAdmin", "Operator", "en");

      var state = completed.get(5, TimeUnit.SECONDS);
      assertEquals("skipped", state.getString("status"));
      assertEquals("MODEL_NOT_CONFIGURED", state.getString("reason"));
      assertEquals(1, state.getIntValue("skipped"));
      verify(explanations, never()).explainFunction(any(), anyString());
      verify(dao, never()).queryById(anyString());
    } finally {
      jobs.stop();
    }
  }

  @Test
  void jobSavesPartialResultsOnlyWhenNoValidExplanationExists() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class), dao, explanations,
        mock(CapabilityDefinitions.class), mock(AuditLogDao.class));
    try {
      var missing = function("missing");
      var keep = function("keep");
      var invalid = function("invalid");
      var graph = FunctionPackage.toSourceAnalysis(JSONArray.of(column("avg", "salary")), null, SCHEMA);
      var returns = new ReturnDef();
      returns.setSourceAnalysis(graph);
      keep.setReturnDef(returns);
      keep.setCodeHash(FunctionPackage.hash(FILES));
      keep.setExplanationVersion(Function.EXPLANATION_VERSION);
      keep.setCodeSegments(JSONArray.of(segment("main.py", 2)));
      var meaning = new io.ontomato.dataengine.bean.action.BusinessMeaning();
      meaning.setOperations(List.of());
      meaning.setNegativeEffect("");
      var partial = new ExplainedFunction(null, null, meaning, graph, FunctionPackage.hash(FILES),
          Function.EXPLANATION_VERSION);
      for (var candidate : List.of(missing, keep, invalid)) when(dao.queryById(candidate.getId())).thenReturn(candidate);
      when(explanations.explainFunction(missing, "en")).thenReturn(partial);
      when(explanations.explainFunction(keep, "en")).thenReturn(partial);
      when(explanations.explainFunction(invalid, "en")).thenThrow(
          new OwnerRefusal("FUNCTION_EXPLANATION_SOURCE_INVALID", "Unknown source field"));
      when(dao.updateExplanation(eq("missing"), eq("domain"), isNull(), eq(meaning), any(), anyString(),
          eq(partial.codeHash()), eq(partial.explanationVersion()))).thenReturn(1);
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var completed = new CompletableFuture<JSONObject>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state="), any(), any())).thenAnswer(call -> {
        JSONObject state = JSONObject.parseObject(call.getArgument(1, String.class));
        if (!"running".equals(state.getString("status"))) completed.complete(state);
        return 1;
      });

      jobs.start(List.of("missing", "keep", "invalid"), false, new GrantUser("author", "domain"), "en");
      var state = completed.get(5, TimeUnit.SECONDS);
      assertEquals(1, state.getIntValue("succeeded"));
      assertEquals(1, state.getIntValue("skipped"));
      assertEquals(1, state.getIntValue("failed"));
      assertEquals("saved_without_segments", state.getJSONArray("warnings").getJSONObject(0).getString("outcome"));
      assertEquals("preserved_previous", state.getJSONArray("warnings").getJSONObject(1).getString("outcome"));
      assertEquals("FUNCTION_EXPLANATION_SOURCE_INVALID", state.getJSONArray("failures").getJSONObject(0).getString("code"));
      verify(dao, times(1)).updateExplanation(anyString(), anyString(), any(), any(), any(), anyString(), anyString(), anyInt());
    } finally {
      jobs.stop();
    }
  }

  @Test
  void anActiveLocalJobStillStartsAndCompletesAfterWaitingPastTheStaleThreshold() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("local");
    var holdWorker = new CountDownLatch(1);
    var checkStarted = new CountDownLatch(1);
    var jobs = new FunctionReExplainJobServiceImpl(store, sessions, dao, explanations,
        mock(CapabilityDefinitions.class), mock(AuditLogDao.class));
    try {
      when(dao.queryExecutableByDomain("first")).thenReturn(List.of());
      when(explanations.hasConfiguredModel("first")).thenAnswer(call -> {
        checkStarted.countDown();
        assertTrue(holdWorker.await(5, TimeUnit.SECONDS));
        return false;
      });
      var waiting = function("waiting");
      waiting.setDomainId("second");
      when(dao.queryExecutableByDomain("second")).thenReturn(List.of(waiting));
      when(dao.queryById("waiting")).thenReturn(waiting);
      when(explanations.hasConfiguredModel("second")).thenReturn(true);
      var graph = FunctionPackage.toSourceAnalysis(JSONArray.of(column("avg", "salary")), null, SCHEMA);
      when(explanations.explainFunction(waiting, "en")).thenReturn(new ExplainedFunction(
          null, JSONArray.of(segment("main.py", 2)), null, graph, FunctionPackage.hash(FILES), Function.EXPLANATION_VERSION));
      when(dao.updateExplanation(eq("waiting"), eq("second"), any(), isNull(), any(), anyString(),
          anyString(), anyInt())).thenReturn(1);
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var terminal = new CompletableFuture<JSONObject>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state="), any(), any())).thenAnswer(call -> {
        var state = JSONObject.parseObject(call.getArgument(1, String.class));
        if ("second".equals(state.getString("domainId")) && "completed".equals(state.getString("status")))
          terminal.complete(state);
        return 1;
      });

      var started = jobs.startBackfill(List.of("first", "second"), "superAdmin", "Operator", "en");
      assertTrue(checkStarted.await(5, TimeUnit.SECONDS));
      var queued = started.get(1);
      var id = UUID.fromString(queued.getString("jobId"));
      when(store.one(contains("state->>'mode'='system-backfill'"), eq(id), eq("superAdmin")))
          .thenReturn(JSONObject.of("job_id", id.toString(), "owner_node", "local", "stale", true, "state", queued));
      assertEquals("queued", jobs.backfillStatus(id.toString(), "superAdmin").getString("status"));
      assertNull(queued.getString("startedAt"));
      assertNotNull(queued.getString("queuedAt"));
      verify(explanations, never()).explainFunction(any(), anyString());

      holdWorker.countDown();
      var completed = terminal.get(5, TimeUnit.SECONDS);
      assertEquals("completed", completed.getString("status"));
      assertEquals(1, completed.getIntValue("succeeded"));
      assertNotNull(completed.getString("startedAt"));
      verify(explanations).explainFunction(waiting, "en");
    } finally {
      holdWorker.countDown();
      jobs.stop();
    }
  }

  @Test
  void staleRemoteJobMarkedInterruptedCannotWriteThePendingResult() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var ownerNode = mock(SessionRegistryService.class);
    when(ownerNode.getNodeId()).thenReturn("owner");
    var otherNode = mock(SessionRegistryService.class);
    when(otherNode.getNodeId()).thenReturn("other");
    var capabilities = mock(CapabilityDefinitions.class);
    var audit = mock(AuditLogDao.class);
    var worker = new FunctionReExplainJobServiceImpl(store, ownerNode, dao, explanations, capabilities, audit);
    var reader = new FunctionReExplainJobServiceImpl(store, otherNode, dao, explanations, capabilities, audit);
    var enteredModel = new CountDownLatch(1);
    var releaseModel = new CountDownLatch(1);
    var interrupted = new AtomicBoolean();
    try {
      var pending = function("pending");
      when(dao.queryExecutableByDomain("domain")).thenReturn(List.of(pending));
      when(dao.queryById("pending")).thenReturn(pending);
      when(explanations.hasConfiguredModel("domain")).thenReturn(true);
      when(explanations.explainFunction(pending, "en")).thenAnswer(call -> {
        enteredModel.countDown();
        assertTrue(releaseModel.await(5, TimeUnit.SECONDS));
        return new ExplainedFunction(null, null, null, null, FunctionPackage.hash(FILES), Function.EXPLANATION_VERSION);
      });
      when(store.rows(startsWith("SELECT job_id FROM function_reexplain_jobs WHERE job_id=?"), any()))
          .thenAnswer(call -> interrupted.get() ? List.of() : List.of(JSONObject.of("job_id", call.getArgument(1))));
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var workerStopped = new CompletableFuture<Boolean>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state=?"), any(), any())).thenAnswer(call -> {
        if (interrupted.get()) {
          workerStopped.complete(true);
          return 0;
        }
        return 1;
      });
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state=state ||"), any(), any())).thenAnswer(call -> {
        interrupted.set(true);
        return 1;
      });

      var start = worker.startBackfill(List.of("domain"), "superAdmin", "Operator", "en").getFirst();
      assertTrue(enteredModel.await(5, TimeUnit.SECONDS));
      var id = UUID.fromString(start.getString("jobId"));
      when(store.one(contains("state->>'mode'='system-backfill'"), eq(id), eq("superAdmin")))
          .thenReturn(JSONObject.of("job_id", id.toString(), "owner_node", "owner", "stale", true,
              "state", JSONObject.of("status", "running")));
      assertEquals("interrupted", reader.backfillStatus(id.toString(), "superAdmin").getString("status"));

      releaseModel.countDown();
      assertTrue(workerStopped.get(5, TimeUnit.SECONDS));
      verify(dao, never()).updateExplanation(anyString(), anyString(), any(), any(), any(), anyString(), anyString(), anyInt());
    } finally {
      releaseModel.countDown();
      worker.stop();
      reader.stop();
    }
  }

  @Test
  void repeatedDomainModelFailureIsReportedOnceWithoutCallingTheRemainingFunctions() throws Exception {
    var store = jobStore();
    var dao = mock(FunctionDao.class);
    var explanations = mock(FunctionCodeExplanationService.class);
    var audit = mock(AuditLogDao.class);
    var jobs = new FunctionReExplainJobServiceImpl(store, mock(SessionRegistryService.class), dao,
        explanations, mock(CapabilityDefinitions.class), audit);
    try {
      var first = function("first");
      var second = function("second");
      var untouched = function("untouched");
      when(dao.queryExecutableByDomain("domain")).thenReturn(List.of(first, second, untouched));
      when(dao.queryById("first")).thenReturn(first);
      when(dao.queryById("second")).thenReturn(second);
      when(explanations.hasConfiguredModel("domain")).thenReturn(true);
      var noModel = new AgentHttpException(404, "MODEL_CHAT_FAILED", "Model not exist.");
      when(explanations.explainFunction(first, "en")).thenThrow(noModel);
      when(explanations.explainFunction(second, "en")).thenThrow(noModel);
      when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
      var terminal = new CompletableFuture<JSONObject>();
      when(store.update(startsWith("UPDATE function_reexplain_jobs SET state="), any(), any())).thenAnswer(call -> {
        JSONObject state = JSONObject.parseObject(call.getArgument(1, String.class));
        if (!"running".equals(state.getString("status"))) terminal.complete(state);
        return 1;
      });

      jobs.startBackfill(List.of("domain"), "superAdmin", "Operator", "en");
      var state = terminal.get(5, TimeUnit.SECONDS);
      assertEquals("model_unavailable", state.getString("status"));
      assertEquals(1, state.getIntValue("unprocessed"));
      assertEquals(2, state.getIntValue("failed"));
      assertTrue(state.getJSONArray("failures").isEmpty());
      assertEquals("MODEL_PROVIDER_NOT_FOUND", state.getJSONObject("modelFailure").getString("code"));
      assertEquals(2, state.getJSONObject("modelFailure").getIntValue("attempts"));
      verify(dao, never()).queryById("untouched");
      verify(explanations, never()).explainFunction(eq(untouched), anyString());
      verify(audit).save(argThat(event -> "model_unavailable".equals(
          JSONObject.parseObject(event.getParamter()).getString("outcome"))), eq("domain"));
    } finally {
      jobs.stop();
    }
  }

  private OntologyAgentStore jobStore() {
    var store = mock(OntologyAgentStore.class);
    when(store.rows(startsWith("SELECT job_id FROM function_reexplain_jobs WHERE job_id=?"), any()))
        .thenReturn(List.of(new JSONObject()));
    when(store.update(startsWith("UPDATE function_reexplain_jobs SET updated_at=now(), state="), any(), any()))
        .thenReturn(1);
    return store;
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
