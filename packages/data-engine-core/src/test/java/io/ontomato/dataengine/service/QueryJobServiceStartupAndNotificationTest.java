package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.sun.net.httpserver.HttpServer;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.service.agent.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.SimpleTransactionStatus;

class QueryJobServiceStartupAndNotificationTest {
  private static final User USER = new QueryAccessService.GrantUser("user-a", "domain-a");
  private static final OntologyAgentStore.Owner OWNER =
      new OntologyAgentStore.Owner("user-a", "domain-a");

  private static int unreachablePort() throws IOException {
    try (var socket = new ServerSocket(0)) {
      return socket.getLocalPort();
    }
  }

  private static PlatformTransactionManager noopTransactions() {
    var tx = mock(PlatformTransactionManager.class);
    when(tx.getTransaction(any(TransactionDefinition.class)))
        .thenAnswer(call -> new SimpleTransactionStatus());
    return tx;
  }

  @Test
  void startupSucceedsWithRunningQualityJobWhenWorkbenchAndRuntimeAreUnreachable()
      throws Exception {
    int deadWorkbench = unreachablePort();
    int deadRuntime = unreachablePort();
    String jobId = UUID.randomUUID().toString();
    String replyRunId = UUID.randomUUID().toString();
    var jobs = new JobLedger();
    jobs.putRunning(jobId, USER, "quality", "node-a");

    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("node-a");
    var store = mock(OntologyAgentStore.class);
    when(store.rows(contains("quality_adoption"), any()))
        .thenReturn(List.of(JSONObject.of("domain_id", "domain-a", "reply", replyRunId)));

    var runtime =
        new AgentRuntimeClient(
            "http://127.0.0.1:" + deadRuntime, "runtime-token", "http://127.0.0.1:18087");
    var runtimeCode = new RuntimeCodeClient(runtime);
    var changes =
        new AgentChannelChanges(store, runtime, "http://127.0.0.1:" + deadWorkbench, "svc-token");

    var sandboxJdbc = mock(JdbcTemplate.class);
    when(sandboxJdbc.queryForList("SELECT id FROM business_config", String.class))
        .thenReturn(List.of());
    var deployment = mock(SandboxDeployment.class);
    when(deployment.tag()).thenReturn("dep001");
    when(deployment.scanLock()).thenReturn(new java.util.concurrent.locks.ReentrantLock());
    var vectors = mock(VectorResourceDao.class);
    var grants = mock(QueryGrantService.class);
    var sandboxes =
        new DataSandboxService(
            sandboxJdbc, null, null, mock(BusinessConfigService.class), grants, runtimeCode, deployment);
    ReflectionTestUtils.setField(sandboxes, "dataAdapterRegistry", mock(DataAdapterRegistry.class));
    ReflectionTestUtils.setField(sandboxes, "vectorResourceDao", vectors);

    try (var context = new AnnotationConfigApplicationContext()) {
      context.registerBean("jdbcInitDb", Object.class, Object::new);
      context.registerBean(JdbcTemplate.class, () -> jobs);
      context.registerBean(SessionRegistryService.class, () -> sessions);
      context.registerBean(RuntimeCodeClient.class, () -> runtimeCode);
      context.registerBean(PlatformTransactionManager.class, QueryJobServiceStartupAndNotificationTest::noopTransactions);
      context.registerBean(AgentChannelChanges.class, () -> changes);
      context.registerBean(QueryJobService.class);

      assertDoesNotThrow(context::refresh);
      assertDoesNotThrow(sandboxes::recoverInterruptedSandboxes);

      var state = context.getBean(QueryJobService.class).get(jobId, USER, "quality");
      assertEquals("interrupted", state.getString("status"));
      assertEquals("JOB_INTERRUPTED", state.getJSONObject("error").getString("code"));
      verify(store, never()).rows(contains("quality_adoption"), any());
      verify(grants, never()).revokeContext(anyString());
    }
  }

  @Test
  void startupMakesZeroRequestsToWorkbenchWhenInterruptingRunningQualityJobs() throws Exception {
    var workbenchRequests = new AtomicInteger();
    var workbench = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    workbench.createContext(
        "/",
        exchange -> {
          workbenchRequests.incrementAndGet();
          exchange.sendResponseHeaders(204, -1);
          exchange.close();
        });
    workbench.start();
    try {
      String jobId = UUID.randomUUID().toString();
      var jobs = new JobLedger();
      jobs.putRunning(jobId, USER, "quality", "node-a");
      var sessions = mock(SessionRegistryService.class);
      when(sessions.getNodeId()).thenReturn("node-a");
      var store = mock(OntologyAgentStore.class);
      when(store.rows(contains("quality_adoption"), any()))
          .thenReturn(
              List.of(
                  JSONObject.of("domain_id", "domain-a", "reply", UUID.randomUUID().toString())));
      var runtime =
          new AgentRuntimeClient(
              "http://127.0.0.1:" + unreachablePort(), "runtime-token", "http://127.0.0.1:18087");
      var changes =
          new AgentChannelChanges(
              store,
              runtime,
              "http://127.0.0.1:" + workbench.getAddress().getPort(),
              "svc-token");
      var service =
          new QueryJobService(
              jobs, sessions, new RuntimeCodeClient(runtime), noopTransactions(), changes);
      try {
        service.initialize();
        assertEquals("interrupted", service.get(jobId, USER, "quality").getString("status"));
        assertEquals(0, workbenchRequests.get());
      } finally {
        service.close();
      }
    } finally {
      workbench.stop(0);
    }
  }

  @Test
  void workbenchNotificationFailureDoesNotBreakJobCompletionCandidateCompletionOrCancel()
      throws Exception {
    int deadRuntime = unreachablePort();
    var workbenchHits = new AtomicInteger();
    var qualityNotified = new CountDownLatch(1);
    var candidateNotified = new CountDownLatch(1);
    var failingWorkbench = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    String qualityReply = UUID.randomUUID().toString();
    String candidateReply = UUID.randomUUID().toString();
    failingWorkbench.createContext(
        "/",
        exchange -> {
          workbenchHits.incrementAndGet();
          String path = exchange.getRequestURI().getPath();
          exchange.sendResponseHeaders(500, -1);
          exchange.close();
          if (path.contains(qualityReply)) qualityNotified.countDown();
          if (path.contains(candidateReply)) candidateNotified.countDown();
        });
    failingWorkbench.start();
    try {
      var store = mock(OntologyAgentStore.class);
      when(store.rows(contains("quality_adoption"), any()))
          .thenReturn(List.of(JSONObject.of("domain_id", "domain-a", "reply", qualityReply)));
      var runtime =
          new AgentRuntimeClient(
              "http://127.0.0.1:" + deadRuntime, "runtime-token", "http://127.0.0.1:18087");
      var changes =
          new AgentChannelChanges(
              store,
              runtime,
              "http://127.0.0.1:" + failingWorkbench.getAddress().getPort(),
              "svc-token");

      var jobs = new JobLedger();
      var sessions = mock(SessionRegistryService.class);
      when(sessions.getNodeId()).thenReturn("node-a");
      var service =
          new QueryJobService(
              jobs, sessions, new RuntimeCodeClient(runtime), noopTransactions(), changes);
      try {
        String qualityId = UUID.randomUUID().toString();
        service.start(qualityId, USER, "quality", Map.of("q", 1), sid -> Map.of("score", 95));
        assertTrue(qualityNotified.await(5, TimeUnit.SECONDS));
        assertEquals("completed", service.get(qualityId, USER, "quality").getString("status"));

        String candidateId = UUID.randomUUID().toString();
        OntologyGenerationService.asSourceRun(
            candidateReply,
            () ->
                service.start(
                    candidateId,
                    USER,
                    "candidate",
                    Map.of("c", 1),
                    sid -> Map.of("created", true)));
        assertTrue(candidateNotified.await(5, TimeUnit.SECONDS));
        assertEquals("completed", service.get(candidateId, USER, "candidate").getString("status"));
        assertTrue(workbenchHits.get() >= 2);
      } finally {
        service.close();
      }
    } finally {
      failingWorkbench.stop(0);
    }

    int deadWorkbench = unreachablePort();
    var store = mock(OntologyAgentStore.class);
    when(store.rows(contains("quality_adoption"), any()))
        .thenReturn(List.of(JSONObject.of("domain_id", "domain-a", "reply", qualityReply)));
    var runtime =
        new AgentRuntimeClient(
            "http://127.0.0.1:" + deadRuntime, "runtime-token", "http://127.0.0.1:18087");
    var unreachableChanges =
        new AgentChannelChanges(store, runtime, "http://127.0.0.1:" + deadWorkbench, "svc-token");
    var jobs = new JobLedger();
    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("node-a");
    var service =
        new QueryJobService(
            jobs, sessions, new RuntimeCodeClient(runtime), noopTransactions(), unreachableChanges);
    try {
      String cancelId = UUID.randomUUID().toString();
      jobs.putRunning(cancelId, USER, "quality", "node-a");
      var cancelled = assertDoesNotThrow(() -> service.cancel(cancelId, USER, "quality"));
      assertEquals("cancelled", cancelled.getString("status"));
    } finally {
      service.close();
    }
  }

  @Test
  void workbenchNotificationFailureDoesNotBreakAdoptQualityOrReplyHttpErrors() throws Exception {
    var failingWorkbench = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    failingWorkbench.createContext(
        "/",
        exchange -> {
          exchange.sendResponseHeaders(500, -1);
          exchange.close();
        });
    failingWorkbench.start();
    try {
      var store = mock(OntologyAgentStore.class);
      var runtime =
          new AgentRuntimeClient(
              "http://127.0.0.1:" + unreachablePort(), "runtime-token", "http://127.0.0.1:18087");
      var changes =
          new AgentChannelChanges(
              store,
              runtime,
              "http://127.0.0.1:" + failingWorkbench.getAddress().getPort(),
              "svc-token");
      assertDoesNotThrow(() -> changes.reply("domain-a", UUID.randomUUID().toString()));

      String retrievalId = UUID.randomUUID().toString();
      String runId = UUID.randomUUID().toString();
      String replyRunId = UUID.randomUUID().toString();
      String outputId = UUID.randomUUID().toString();
      var dataset =
          JSONObject.of(
              "title",
              "Revenue",
              "question",
              "Total sales",
              "recipe",
              JSONObject.of(
                  "kind",
                  "dsl",
                  "files",
                  List.of(JSONObject.of("path", "query.dsl", "content", "SELECT 1"))),
              "provenance",
              JSONObject.of("classNames", List.of("/sales")));
      when(store.caller(replyRunId, OWNER, false)).thenReturn(JSONObject.of("id", replyRunId));
      when(store.run(retrievalId, runId, OWNER))
          .thenReturn(
              JSONObject.of("language", "en", "request", JSONObject.of("userQuotes", List.of())));
      when(store.one(contains("FROM ontology_retrieval_outputs WHERE id=? AND run_id=?"), any(), any()))
          .thenReturn(JSONObject.of("id", outputId));
      when(store.one(contains("FROM ontology_retrieval_outputs WHERE id=? AND run_id=?"), any()))
          .thenReturn(JSONObject.of("id", outputId, "dataset_digest", "d1", "data", dataset));
      when(store.one(contains("FROM ontology_retrieval_outputs WHERE"), any(), any(), any()))
          .thenReturn(JSONObject.of("id", outputId, "dataset_digest", "d1", "data", dataset));
      when(store.retrieval(retrievalId, OWNER))
          .thenReturn(
              JSONObject.of(
                  "input",
                  JSONObject.of("question", "Total sales", "classNames", List.of("/sales")),
                  "decisions",
                  new JSONArray()));
      var admitted = new AtomicBoolean(false);
      when(store.update(contains("SET qc_id=?,quality_adoption=?::jsonb"), any(), any(), any()))
          .thenReturn(1);
      when(store.update(contains("SET qc_admitted=true"), any()))
          .thenAnswer(
              call -> {
                admitted.set(true);
                return 1;
              });

      var quality = mock(QueryQualityService.class);
      var service =
          new OntologyRetrievalService(
              store,
              runtime,
              mock(OntologyAgentDefinitions.class),
              mock(OntologyQueryService.class),
              mock(QueryGrantService.class),
              mock(QueryOutputService.class),
              mock(QueryJobService.class),
              quality,
              mock(OntologyAgentAccess.class),
              mock(RetrievalResults.class),
              mock(AgentChannelRuns.class),
              changes,
              mock(RetrieverAccess.class)) {
            @Override
            public JSONObject output(
                String id, String run, String outId, OntologyAgentStore.Owner owner) {
              return JSONObject.of("dataset", dataset);
            }
          };

      assertDoesNotThrow(
          () -> service.adoptQuality(retrievalId, runId, replyRunId, List.of(outputId), OWNER));
      assertTrue(admitted.get());
      verify(quality).start(any(JSONObject.class), any(User.class), eq("en"), eq(true));
    } finally {
      failingWorkbench.stop(0);
    }
  }

  @Test
  void runtimeRunChangeDoesNotThrowWhenRuntimeIsUnreachable() throws Exception {
    int deadRuntime = unreachablePort();
    var store = mock(OntologyAgentStore.class);
    String sessionId = UUID.randomUUID().toString();
    String runId = UUID.randomUUID().toString();
    when(store.run(sessionId, runId, OWNER))
        .thenReturn(JSONObject.of("request", JSONObject.of("agentChannel", true)));
    var runtime =
        new AgentRuntimeClient(
            "http://127.0.0.1:" + deadRuntime, "runtime-token", "http://127.0.0.1:18087");
    var changes =
        new AgentChannelChanges(
            store, runtime, "http://127.0.0.1:" + unreachablePort(), "svc-token");

    assertDoesNotThrow(() -> changes.run(sessionId, runId, OWNER, "delivery"));
    verify(store, never()).update(contains("pending_change_kind=NULL"), any(), any());
  }

  private static final class JobLedger extends JdbcTemplate {
    private record Row(String domainId, String userId, String kind, String ownerNode, JSONObject state) {}

    private final Map<String, Row> rows = new ConcurrentHashMap<>();
    private final Map<String, Runnable> terminalHooks = new ConcurrentHashMap<>();

    void putRunning(String id, User user, String kind, String ownerNode) {
      rows.put(
          id,
          new Row(
              user.getDomainId(),
              user.getId(),
              kind,
              ownerNode,
              JSONObject.of("id", id, "status", "running")));
    }

    void onTerminal(String id, Runnable hook) {
      terminalHooks.put(id, hook);
    }

    @Override
    public void afterPropertiesSet() {}

    @Override
    public void execute(String sql) {}

    @Override
    public int update(String sql, Object... args) {
      if (sql.contains("SET state=state ||") && sql.contains("JOB_INTERRUPTED")) {
        String node = (String) args[0];
        int updated = 0;
        for (var entry : rows.entrySet()) {
          var row = entry.getValue();
          if (node.equals(row.ownerNode()) && "running".equals(row.state().getString("status"))) {
            var next = JSON.parseObject(row.state().toJSONString());
            next.put("status", "interrupted");
            next.put(
                "error",
                JSONObject.of(
                    "code",
                    "JOB_INTERRUPTED",
                    "message",
                    "Ontology service restarted; unknown work was not replayed"));
            entry.setValue(
                new Row(row.domainId(), row.userId(), row.kind(), row.ownerNode(), next));
            updated++;
          }
        }
        return updated;
      }
      if (sql.startsWith("INSERT INTO ontology_query_jobs")) {
        String id = args[0].toString();
        var next =
            new Row(
                (String) args[1],
                (String) args[2],
                (String) args[3],
                (String) args[6],
                JSON.parseObject((String) args[5]));
        return rows.putIfAbsent(id, next) == null ? 1 : 0;
      }
      if (sql.startsWith("UPDATE ontology_query_jobs SET state=?::jsonb")) {
        String id = args[1].toString();
        var current = rows.get(id);
        if (current == null || !"running".equals(current.state().getString("status"))) return 0;
        var nextState = JSON.parseObject((String) args[0]);
        rows.put(
            id,
            new Row(
                current.domainId(),
                current.userId(),
                current.kind(),
                current.ownerNode(),
                nextState));
        var hook = terminalHooks.remove(id);
        if (hook != null) hook.run();
        return 1;
      }
      throw new AssertionError("Unexpected SQL: " + sql);
    }

    @Override
    public <T> List<T> query(String sql, RowMapper<T> rowMapper, Object... args) {
      String id = args[0].toString();
      var row = rows.get(id);
      if (row == null
          || !row.domainId().equals(args[1])
          || !row.userId().equals(args[2])
          || !row.kind().equals(args[3])) {
        return List.of();
      }
      var rs = mock(java.sql.ResultSet.class);
      try {
        when(rs.getString(1)).thenReturn(row.state().toJSONString());
        return List.of(rowMapper.mapRow(rs, 0));
      } catch (Exception e) {
        throw new IllegalStateException(e);
      }
    }
  }
}
