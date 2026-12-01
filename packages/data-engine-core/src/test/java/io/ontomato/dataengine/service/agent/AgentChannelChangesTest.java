package io.ontomato.dataengine.service.agent;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.sun.net.httpserver.HttpServer;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.QueryJobService;
import io.ontomato.dataengine.service.QueryOutputService;
import io.ontomato.dataengine.service.QueryQualityService;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class AgentChannelChangesTest {
  private static final Owner OWNER = new Owner("user-1", "domain-1");

  @Test
  void reconcileRevokesGrantAndPersistsDeliveryWhenRuntimeFailsThenRecoverRedelivers() throws Exception {
    var store = new InMemoryRunStore();
    var runtime = mock(AgentRuntimeClient.class);
    var clock = new MutableClock(1_000_000L);
    var changes = new AgentChannelChanges(store, runtime, "http://127.0.0.1:1", "svc-token",
        clock, 10, 3_000L, 2_000L, 30_000L, 180_000L);
    var results = new RetrievalResults(store, changes);
    var grants = mock(QueryGrantService.class);
    var service = new OntologyRetrievalService(
        store,
        runtime,
        mock(OntologyAgentDefinitions.class),
        mock(OntologyQueryService.class),
        grants,
        mock(QueryOutputService.class),
        mock(QueryJobService.class),
        mock(QueryQualityService.class),
        mock(OntologyAgentAccess.class),
        results,
        mock(AgentChannelRuns.class),
        changes,
        mock(RetrieverAccess.class));

    try {
      String sessionId = UUID.randomUUID().toString();
      String runId = UUID.randomUUID().toString();
      store.putRun(sessionId, runId, OWNER.domainId(), true, null);

      when(runtime.json(eq(OWNER.domainId()), eq(runId), eq("/v1/channel/runs/" + runId + "/changed"),
          eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull()))
          .thenThrow(new IOException("Connection refused"))
          .thenReturn(JSONObject.of("accepted", true));

      var stoppedSnapshot = JSONObject.of(
          "run", JSONObject.of("id", runId, "status", "stopped", "stopReason", "stop", "answerMessageId", "m1"),
          "messages", JSONArray.of(JSONObject.of("id", "m1", "message",
              JSONObject.of("role", "assistant", "content", JSONArray.of(JSONObject.of("type", "text", "text", "Done"))))),
          "artifacts", new JSONArray());

      assertDoesNotThrow(() -> service.reconcile(sessionId, runId, OWNER, stoppedSnapshot));
      verify(grants).revoke(OWNER.domainId(), runId);
      assertEquals("delivery", store.pendingKind(runId));

      // Before backoff elapses, recover skips retry.
      clock.advanceMillis(1_500L);
      service.recover();
      assertEquals("delivery", store.pendingKind(runId));
      verify(runtime, times(1)).json(eq(OWNER.domainId()), eq(runId),
          eq("/v1/channel/runs/" + runId + "/changed"), eq("POST"), any(), isNull());

      // Once backoff elapses and runtime is back, recover redelivers and clears pending_change_kind.
      clock.advanceMillis(600L);
      service.recover();
      assertNull(store.pendingKind(runId));
      verify(runtime, times(2)).json(eq(OWNER.domainId()), eq(runId),
          eq("/v1/channel/runs/" + runId + "/changed"), eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull());
    } finally {
      service.shutdown();
    }
  }

  @ParameterizedTest
  @ValueSource(ints = {401, 403, 409, 500, 503})
  void non404HttpErrorsKeepPendingChangeForRetry(int status) throws Exception {
    var store = new InMemoryRunStore();
    var runtime = mock(AgentRuntimeClient.class);
    var clock = new MutableClock(1_000_000L);
    var changes = new AgentChannelChanges(store, runtime, "http://127.0.0.1:1", "svc-token",
        clock, 10, 3_000L, 2_000L, 30_000L, 180_000L);

    String sessionId = UUID.randomUUID().toString();
    String runId = UUID.randomUUID().toString();
    store.putRun(sessionId, runId, OWNER.domainId(), true, "delivery");

    when(runtime.json(eq(OWNER.domainId()), eq(runId), eq("/v1/channel/runs/" + runId + "/changed"),
        eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull()))
        .thenThrow(new AgentHttpException(status, "ERR", "status " + status));

    assertDoesNotThrow(() -> changes.run(sessionId, runId, OWNER, "delivery"));
    assertEquals("delivery", store.pendingKind(runId));

    clock.advanceMillis(2_000L);
    changes.deliverPendingRunChanges();
    assertEquals("delivery", store.pendingKind(runId));
    verify(runtime, times(2)).json(eq(OWNER.domainId()), eq(runId),
        eq("/v1/channel/runs/" + runId + "/changed"), eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull());
  }

  @Test
  void only404ClearsPendingChangeAndStopsRetrying() throws Exception {
    var store = new InMemoryRunStore();
    var runtime = mock(AgentRuntimeClient.class);
    var clock = new MutableClock(1_000_000L);
    var changes = new AgentChannelChanges(store, runtime, "http://127.0.0.1:1", "svc-token",
        clock, 10, 3_000L, 2_000L, 30_000L, 180_000L);

    String sessionId = UUID.randomUUID().toString();
    String runId = UUID.randomUUID().toString();
    store.putRun(sessionId, runId, OWNER.domainId(), true, "delivery");

    when(runtime.json(eq(OWNER.domainId()), eq(runId), eq("/v1/channel/runs/" + runId + "/changed"),
        eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull()))
        .thenThrow(new AgentHttpException(404, "NOT_FOUND", "Run not found"));

    assertDoesNotThrow(() -> changes.deliverPendingRunChanges());
    assertNull(store.pendingKind(runId));

    clock.advanceMillis(60_000L);
    changes.deliverPendingRunChanges();
    verify(runtime, times(1)).json(eq(OWNER.domainId()), eq(runId),
        eq("/v1/channel/runs/" + runId + "/changed"), eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull());
  }

  @Test
  void progressNeverOverwritesOrClearsDelivery() throws Exception {
    var store = new InMemoryRunStore();
    var runtime = mock(AgentRuntimeClient.class);
    var clock = new MutableClock(1_000_000L);
    var changes = new AgentChannelChanges(store, runtime, "http://127.0.0.1:1", "svc-token",
        clock, 10, 3_000L, 2_000L, 30_000L, 180_000L);
    var results = new RetrievalResults(store, changes);

    String sessionId = UUID.randomUUID().toString();
    String runId = UUID.randomUUID().toString();
    store.putRun(sessionId, runId, OWNER.domainId(), true, "progress");

    // Delivery supersedes an earlier pending progress signal, even when the immediate delivery call fails.
    when(runtime.json(eq(OWNER.domainId()), eq(runId), eq("/v1/channel/runs/" + runId + "/changed"),
        eq("POST"), eq(JSONObject.of("kind", "delivery")), isNull()))
        .thenThrow(new IOException("temporary error"))
        .thenReturn(JSONObject.of("accepted", true));
    when(runtime.json(eq(OWNER.domainId()), eq(runId), eq("/v1/channel/runs/" + runId + "/changed"),
        eq("POST"), eq(JSONObject.of("kind", "progress")), isNull()))
        .thenReturn(JSONObject.of("accepted", true))
        .thenThrow(new AgentHttpException(404, "NOT_FOUND", "late progress"));

    results.publish(sessionId, runId, OWNER, JSONObject.of("answer", "ok", "run", null, "datasets", new JSONArray()));
    assertEquals("delivery", store.pendingKind(runId));

    // A late progress success or 404 must not clear pending_change_kind='delivery'.
    changes.run(sessionId, runId, OWNER, "progress");
    assertEquals("delivery", store.pendingKind(runId));
    changes.run(sessionId, runId, OWNER, "progress");
    assertEquals("delivery", store.pendingKind(runId));

    // Only delivering 'delivery' clears it.
    clock.advanceMillis(2_000L);
    changes.deliverPendingRunChanges();
    assertNull(store.pendingKind(runId));
  }

  @Test
  void enforcesBatchLimitAndExponentialBackoffSchedule() throws Exception {
    var store = new InMemoryRunStore();
    var runtime = mock(AgentRuntimeClient.class);
    var clock = new MutableClock(1_000_000L);
    var changes = new AgentChannelChanges(store, runtime, "http://127.0.0.1:1", "svc-token",
        clock, 10, 3_000L, 2_000L, 30_000L, 180_000L);

    // 1. Batch limit: 15 pending runs -> at most 10 attempted in a single recovery pass.
    List<String> runs = new ArrayList<>();
    for (int i = 0; i < 15; i++) {
      String sessionId = UUID.randomUUID().toString();
      String runId = UUID.randomUUID().toString();
      runs.add(runId);
      store.putRun(sessionId, runId, OWNER.domainId(), true, "delivery");
    }
    when(runtime.json(any(), any(), any(), eq("POST"), any(), isNull()))
        .thenThrow(new IOException("down"));

    changes.deliverPendingRunChanges();
    verify(runtime, times(10)).json(any(), any(), any(), eq("POST"), any(), isNull());

    // Immediately next pass skips the 10 backed-off runs and picks up the remaining 5.
    clock.advanceMillis(500L);
    changes.deliverPendingRunChanges();
    verify(runtime, times(15)).json(any(), any(), any(), eq("POST"), any(), isNull());

    // 2. Exponential backoff sequence for a single run: 2s -> 4s -> 8s -> 16s -> 30s -> 30s.
    var singleStore = new InMemoryRunStore();
    var singleRuntime = mock(AgentRuntimeClient.class);
    var singleClock = new MutableClock(10_000_000L);
    var singleChanges = new AgentChannelChanges(singleStore, singleRuntime, "http://127.0.0.1:1", "svc-token",
        singleClock, 10, 3_000L, 2_000L, 30_000L, 180_000L);
    String runId = UUID.randomUUID().toString();
    singleStore.putRun(UUID.randomUUID().toString(), runId, OWNER.domainId(), true, "delivery");
    when(singleRuntime.json(any(), eq(runId), any(), eq("POST"), any(), isNull()))
        .thenThrow(new IOException("down"));

    long[] expectedDelays = {2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L};
    int attempts = 0;
    singleChanges.deliverPendingRunChanges();
    attempts++;
    verify(singleRuntime, times(attempts)).json(any(), eq(runId), any(), eq("POST"), any(), isNull());

    for (long delay : expectedDelays) {
      singleClock.advanceMillis(delay - 1);
      singleChanges.deliverPendingRunChanges();
      verify(singleRuntime, times(attempts)).json(any(), eq(runId), any(), eq("POST"), any(), isNull());

      singleClock.advanceMillis(1);
      singleChanges.deliverPendingRunChanges();
      attempts++;
      verify(singleRuntime, times(attempts)).json(any(), eq(runId), any(), eq("POST"), any(), isNull());
    }

    // Advance past 3-minute escalation window without throwing, then recover.
    singleClock.advanceMillis(180_000L);
    singleChanges.deliverPendingRunChanges();
    attempts++;
    verify(singleRuntime, times(attempts)).json(any(), eq(runId), any(), eq("POST"), any(), isNull());

    reset(singleRuntime);
    when(singleRuntime.json(any(), eq(runId), any(), eq("POST"), any(), isNull()))
        .thenReturn(JSONObject.of("accepted", true));
    singleClock.advanceMillis(30_000L);
    singleChanges.deliverPendingRunChanges();
    assertNull(singleStore.pendingKind(runId));
  }

  @Test
  void boundsSingleRecoveryPassWhenRuntimeHangs() throws Exception {
    var release = new CountDownLatch(1);
    var requests = new AtomicInteger();
    var executor = Executors.newCachedThreadPool();
    var slowRuntime = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    slowRuntime.setExecutor(executor);
    slowRuntime.createContext("/v1/channel/runs/", exchange -> {
      requests.incrementAndGet();
      try {
        release.await(10, TimeUnit.SECONDS);
      } catch (InterruptedException ignored) {
        Thread.currentThread().interrupt();
      }
      byte[] body = "{\"accepted\":true}".getBytes(StandardCharsets.UTF_8);
      try {
        exchange.sendResponseHeaders(200, body.length);
        exchange.getResponseBody().write(body);
      } catch (IOException ignored) {
      } finally {
        exchange.close();
      }
    });
    slowRuntime.start();
    try {
      var store = new InMemoryRunStore();
      List<String> runs = new ArrayList<>();
      for (int i = 0; i < 5; i++) {
        String runId = UUID.randomUUID().toString();
        runs.add(runId);
        store.putRun(UUID.randomUUID().toString(), runId, OWNER.domainId(), true, "delivery");
      }
      var runtime = new AgentRuntimeClient(
          "http://127.0.0.1:" + slowRuntime.getAddress().getPort(),
          "runtime-token",
          "http://127.0.0.1:18087");
      var changes = new AgentChannelChanges(store, runtime, "http://127.0.0.1:1", "svc-token");

      long started = System.nanoTime();
      changes.deliverPendingRunChanges();
      long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started);

      // First attempt hits the 3s per-request timeout and immediately exhausts the 3s pass budget.
      assertEquals(1, requests.get(), "Budget should stop the pass after the first 3s timeout");
      assertTrue(elapsedMs < 5_000L, "Recovery pass exceeded time budget: " + elapsedMs + "ms");
      assertEquals("delivery", store.pendingKind(runs.getFirst()));
    } finally {
      release.countDown();
      slowRuntime.stop(0);
      executor.shutdownNow();
    }
  }

  private static final class MutableClock extends Clock {
    private long millis;

    MutableClock(long initialMillis) {
      this.millis = initialMillis;
    }

    void advanceMillis(long delta) {
      this.millis += delta;
    }

    @Override
    public ZoneId getZone() {
      return ZoneOffset.UTC;
    }

    @Override
    public Clock withZone(ZoneId zone) {
      return this;
    }

    @Override
    public Instant instant() {
      return Instant.ofEpochMilli(millis);
    }

    @Override
    public long millis() {
      return millis;
    }
  }

  private static final class InMemoryRunStore extends OntologyAgentStore {
    private static final class RunEntry {
      final String sessionId;
      final String runId;
      final String domainId;
      final boolean agentChannel;
      String pendingChangeKind;
      boolean delivered;

      RunEntry(String sessionId, String runId, String domainId, boolean agentChannel, String pendingChangeKind) {
        this.sessionId = sessionId;
        this.runId = runId;
        this.domainId = domainId;
        this.agentChannel = agentChannel;
        this.pendingChangeKind = pendingChangeKind;
      }
    }

    private final Map<String, RunEntry> runs = new LinkedHashMap<>();

    InMemoryRunStore() {
      super(null, null);
    }

    void putRun(String sessionId, String runId, String domainId, boolean agentChannel, String pendingChangeKind) {
      runs.put(runId, new RunEntry(sessionId, runId, domainId, agentChannel, pendingChangeKind));
    }

    String pendingKind(String runId) {
      return runs.get(runId).pendingChangeKind;
    }

    @Override
    public <T> T transaction(Supplier<T> operation) {
      return operation.get();
    }

    @Override
    public JSONObject run(String sessionId, String runId, Owner owner) {
      var entry = runs.get(runId);
      if (entry == null || !entry.sessionId.equals(sessionId)) throw AgentHttpException.missing();
      var row = JSONObject.of(
          "id", entry.runId,
          "session_id", entry.sessionId,
          "request", JSONObject.of("agentChannel", entry.agentChannel),
          "dataset_ids", new JSONArray(),
          "observed_state", null,
          "open", true,
          "external", false,
          "runtime_admitted", true);
      row.put("pending_change_kind", entry.pendingChangeKind);
      return row;
    }

    @Override
    public JSONObject one(String sql, Object... values) {
      return JSONObject.of("id", values[0].toString());
    }

    @Override
    public List<JSONObject> rows(String sql, Object... values) {
      if (sql.contains("pending_change_kind IS NOT NULL")) {
        List<JSONObject> result = new ArrayList<>();
        for (var entry : runs.values()) {
          if (entry.pendingChangeKind != null) {
            result.add(JSONObject.of(
                "id", entry.runId,
                "pending_change_kind", entry.pendingChangeKind,
                "domain_id", entry.domainId));
          }
        }
        return result;
      }
      return List.of();
    }

    @Override
    public int update(String sql, Object... values) {
      if (sql.contains("INSERT INTO ontology_retrieval_deliveries")) {
        var entry = runs.get(values[0].toString());
        if (entry == null || entry.delivered) return 0;
        entry.delivered = true;
        return 1;
      }
      if (sql.contains("SET pending_change_kind='delivery'")) {
        var entry = runs.get(values[0].toString());
        if (entry == null) return 0;
        entry.pendingChangeKind = "delivery";
        return 1;
      }
      if (sql.contains("SET pending_change_kind=NULL WHERE id=? AND pending_change_kind=?")) {
        var entry = runs.get(values[0].toString());
        String expected = (String) values[1];
        if (entry != null && expected.equals(entry.pendingChangeKind)) {
          entry.pendingChangeKind = null;
          return 1;
        }
        return 0;
      }
      return 1;
    }
  }
}
