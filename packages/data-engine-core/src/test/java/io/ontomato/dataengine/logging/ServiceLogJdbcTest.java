package io.ontomato.dataengine.logging;

import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import io.ontomato.dataengine.core.db.jdbc.JdbcProps;
import io.ontomato.dataengine.test.PostgresTestDatabase;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import javax.sql.DataSource;
import org.apache.logging.log4j.Level;
import org.apache.logging.log4j.core.appender.db.jdbc.AbstractConnectionSource;
import org.apache.logging.log4j.core.config.DefaultConfiguration;
import org.apache.logging.log4j.core.impl.Log4jLogEvent;
import org.apache.logging.log4j.message.SimpleMessage;
import org.apache.logging.log4j.message.StringMapMessage;
import org.apache.logging.log4j.util.SortedArrayStringMap;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

class ServiceLogJdbcTest {
  private static final List<String> COLUMNS = List.of("id", "time", "level", "module", "instance_id",
    "correlation_id", "domain_id", "user_id", "run_id", "session_id", "line");
  private static final List<String> FIELDS = List.of("id", "time", "level", "module", "instanceId",
    "correlationId", "domainId", "userId", "runId", "sessionId", "line");
  private static final String LOG_TABLE = "ontology_service_log";

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void bufferedWritesBindEveryColumnIncludingMissingContext(boolean endOfBatch) throws Exception {
    RecordingJdbc database = new RecordingJdbc();
    var appender = ServiceLogStore.createJdbcAppender(new DefaultConfiguration(), "ontology_service_log", database);
    int count = endOfBatch ? 2 : ServiceLogFormat.DEFAULTS.getJSONObject("postgres").getIntValue("batchRows");
    List<Map<Integer, Object>> expected = new ArrayList<>();
    appender.start();
    try {
      for (int row = 0; row < count; row++) {
        var context = new SortedArrayStringMap();
        if (row % 2 == 0) {
          for (String field : List.of("correlationId", "domainId", "userId", "runId", "sessionId"))
            context.putValue(field, field + "-" + row);
        }
        var event = ServiceLogPolicy.create().rewrite(Log4jLogEvent.newBuilder()
          .setLoggerName("jdbc.binding").setLevel(Level.WARN).setTimeMillis(1793232000000L + row)
          .setContextData(context).setMessage(new SimpleMessage("diagnostic line\n第二行 " + row)).build());
        var message = (StringMapMessage) event.getMessage();
        Map<Integer, Object> values = new LinkedHashMap<>();
        for (int column = 0; column < FIELDS.size(); column++) values.put(column + 1, message.get(FIELDS.get(column)));
        expected.add(values);
        event.setEndOfBatch(endOfBatch && row == count - 1);
        appender.append(event);
      }
      // Both a full buffer and the async appender's end-of-batch signal must flush all bindings.
      // Explicit SQL NULL entries must also exist, so missing bindings cannot pass as null values.
      assertEquals(expected, database.executedRows);
    } finally {
      appender.stop();
    }
  }

  @Test
  void upgradingAnExistingTableDoesNotBackfillAndKeepsItInTimeQueries() throws Exception {
    withDatabase(database -> {
      String schema = database.schema();
      UUID legacyId = UUID.randomUUID();
      Instant legacyTime = Instant.now().minusSeconds(3600);
      try (Connection connection = database.connection(); Statement statement = connection.createStatement()) {
        ServiceLogStore.createLogTable(statement, schema, LOG_TABLE);
        insertLegacyLog(connection, LOG_TABLE, legacyId, legacyTime, "existing unnumbered row");
      }
      ServiceLogStore store = newStore(database);
      try {
        store.initializeStorage();
        store.initializeStorage();
        ReflectionTestUtils.setField(store, "ready", true);

        assertEquals("YES", database.jdbcTemplate().queryForObject(
          "SELECT is_nullable FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? AND column_name='resume_seq'",
          String.class, LOG_TABLE));
        assertNull(database.jdbcTemplate().queryForObject("SELECT resume_seq FROM " + LOG_TABLE + " WHERE id=?", Long.class, legacyId));
        assertEquals(1, database.jdbcTemplate().queryForObject(
          "SELECT count(*) FROM pg_indexes WHERE schemaname=current_schema() AND tablename=? AND indexname=?",
          Integer.class, LOG_TABLE, LOG_TABLE + "_resume_seq"));
        assertEquals(1L, database.jdbcTemplate().queryForObject(
          "SELECT cache_size FROM pg_sequences WHERE schemaname=current_schema() AND sequencename=?",
          Long.class, LOG_TABLE + "_resume_sequence"));
        assertEquals(1, database.jdbcTemplate().queryForObject(
          "SELECT count(*) FROM pg_trigger trg JOIN pg_class tbl ON tbl.oid=trg.tgrelid JOIN pg_namespace nsp ON nsp.oid=tbl.relnamespace " +
            "WHERE nsp.nspname=current_schema() AND tbl.relname=? AND trg.tgname=?",
          Integer.class, LOG_TABLE, LOG_TABLE + "_assign_resume_seq"));
        assertEquals(0L, database.jdbcTemplate().queryForObject("SELECT max_deleted_resume_seq FROM " + LOG_TABLE + "_cleanup", Long.class));

        long numbered = insertNumberedLog(database, Instant.now(), "new numbered row").sequence();
        assertEquals(1L, numbered);
        Map<String, Object> page = store.query(Map.of(
          "from", ServiceLogFormat.time(legacyTime.minusSeconds(1).toEpochMilli()),
          "to", ServiceLogFormat.time(legacyTime.plusSeconds(1).toEpochMilli())));
        assertTrue(((List<?>) page.get("records")).stream().anyMatch(row -> legacyId.toString().equals(((Map<?, ?>) row).get("id"))));
      } finally {
        store.close();
      }
    });
  }

  @Test
  void initializationWaitsPastTheNormalStatementTimeoutWithoutLeakingDdlSettings() throws Exception {
    withDatabase(database -> {
      try (Connection connection = database.connection(); Statement statement = connection.createStatement()) {
        ServiceLogStore.createLogTable(statement, database.schema(), LOG_TABLE);
      }
      ServiceLogStore store = newStore(database);
      AtomicReference<Throwable> failure = new AtomicReference<>();
      CountDownLatch done = new CountDownLatch(1);
      try {
        try (Connection locker = database.connection()) {
          locker.setAutoCommit(false);
          try (Statement lock = locker.createStatement()) {
            lock.execute("LOCK TABLE " + LOG_TABLE + " IN ACCESS EXCLUSIVE MODE");
          }
          Thread initializer = new Thread(() -> {
            try {
              store.initializeStorage();
            } catch (Throwable error) {
              failure.set(error);
            } finally {
              done.countDown();
            }
          }, "service-log-initialization-ddl-test");
          initializer.start();
          await().atMost(5, TimeUnit.SECONDS).until(() -> database.jdbcTemplate().queryForObject(
            "SELECT count(*) FROM pg_locks locks JOIN pg_class tbl ON tbl.oid=locks.relation JOIN pg_namespace nsp ON nsp.oid=tbl.relnamespace " +
              "WHERE nsp.nspname=current_schema() AND tbl.relname=? AND NOT locks.granted",
            Integer.class, LOG_TABLE) > 0);
          Thread.sleep(2600);
          locker.commit();
          assertTrue(done.await(10, TimeUnit.SECONDS));
          initializer.join(5000);
        }
        if (failure.get() != null) throw new AssertionError(failure.get());
        DataSource pool = (DataSource) ReflectionTestUtils.getField(store, "pool");
        try (Connection pooled = pool.getConnection()) {
          assertEquals(2000, pooled.getNetworkTimeout());
          assertEquals(2000, queryInt(pooled, "SELECT setting::int FROM pg_settings WHERE name='statement_timeout'"));
          assertEquals(0, queryInt(pooled, "SELECT setting::int FROM pg_settings WHERE name='lock_timeout'"));
        }
        assertEquals(1, database.jdbcTemplate().queryForObject(
          "SELECT count(*) FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? AND column_name='resume_seq'",
          Integer.class, LOG_TABLE));
      } finally {
        store.close();
      }
    });
  }

  @Test
  void writeTransactionsCannotTakeLaterSequencesBeforeEarlierTransactionsCommit() throws Exception {
    withStore((database, store) -> {
      UUID firstId = UUID.randomUUID(), secondId = UUID.randomUUID();
      try (Connection first = database.connection(); Connection second = database.connection()) {
        first.setAutoCommit(false); second.setAutoCommit(false);
        long firstSequence = insertNumberedLog(first, LOG_TABLE, firstId, Instant.now(), "first transaction");
        AtomicReference<Integer> secondPid = new AtomicReference<>();
        AtomicReference<Long> secondSequence = new AtomicReference<>();
        AtomicReference<Throwable> failure = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        Thread writer = new Thread(() -> {
          try {
            secondPid.set(queryInt(second, "SELECT pg_backend_pid()"));
            secondSequence.set(insertNumberedLog(second, LOG_TABLE, secondId, Instant.now(), "second transaction"));
            second.commit();
          } catch (Throwable error) {
            failure.set(error);
          } finally {
            done.countDown();
          }
        }, "service-log-resume-ordering-test");
        writer.start();
        await().atMost(5, TimeUnit.SECONDS).until(() -> secondPid.get() != null);
        await().atMost(5, TimeUnit.SECONDS).until(() -> database.jdbcTemplate().queryForObject(
          "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND pid=? AND NOT granted",
          Integer.class, secondPid.get()) > 0);
        assertEquals(1, done.getCount());
        first.commit();
        assertTrue(done.await(5, TimeUnit.SECONDS));
        writer.join(5000);
        if (failure.get() != null) throw new AssertionError(failure.get());
        assertTrue(firstSequence < secondSequence.get());
      }
    });
  }

  @Test
  void firstOpenKeepsTheShortLookbackAcrossBatches() throws Exception {
    withStore((database, store) -> {
      InsertedLog first = insertNumberedLog(database, Instant.now(), "first recent");
      InsertedLog second = insertNumberedLog(database, Instant.now(), "second recent");
      insertNumberedLog(database, Instant.now().minusSeconds(60), "outside the initial lookback");
      InsertedLog third = insertNumberedLog(database, Instant.now(), "third recent");

      ServiceLogStore.ResumeBatch initial = store.readResumeBatch(null, 2, Map.of());
      assertEquals(List.of(first.id().toString(), second.id().toString()), rowIds(initial));
      assertTrue(initial.hasMore());

      ServiceLogStore.ResumeBatch reopened = store.readResumeBatch(initial.consumablePosition(), 10, Map.of());
      assertEquals(List.of(third.id().toString()), rowIds(reopened));
      assertFalse(reopened.hasMore());

      InsertedLog afterSnapshot = insertNumberedLog(database, Instant.now(), "after the initial snapshot");
      ServiceLogStore.ResumeBatch continuation = store.readResumeBatch(reopened.consumablePosition(), 10, Map.of());
      assertEquals(List.of(afterSnapshot.id().toString()), rowIds(continuation));
    });
  }

  @Test
  void rowsWithEarlierEventTimeStillReadAfterTheirResumePosition() throws Exception {
    withStore((database, store) -> {
      insertNumberedLog(database, Instant.now(), "first row");
      ServiceLogStore.ResumeBatch initial = store.readResumeBatch(null, 10, Map.of());
      String position = initial.consumablePosition();

      InsertedLog lateCommit = insertNumberedLog(database, Instant.now().minusSeconds(3 * 24 * 3600), "old event committed later");
      ServiceLogStore.ResumeBatch continuation = store.readResumeBatch(position, 10, Map.of());
      assertNull(continuation.gap());
      assertEquals(List.of(lateCommit.id().toString()), rowIds(continuation));
    });
  }

  @Test
  void positionsAboveTheVisibleOwnerUpperBoundAreRejectedWhileAClearedTablePositionStaysLegal() throws Exception {
    withStore((database, store) -> {
      insertNumberedLog(database, Instant.now(), "first row later cleared");
      InsertedLog last = insertNumberedLog(database, Instant.now(), "last row later cleared");
      ServiceLogStore.ResumeBatch initial = store.readResumeBatch(null, 10, Map.of());
      String consumed = initial.consumablePosition();

      database.jdbcTemplate().update("UPDATE " + LOG_TABLE + " SET time=now()-interval '8 days'");
      ReflectionTestUtils.invokeMethod(store, "cleanup");
      assertEquals(0, database.jdbcTemplate().queryForObject("SELECT count(*) FROM " + LOG_TABLE, Integer.class));
      assertEquals(last.sequence(), database.jdbcTemplate().queryForObject("SELECT max_deleted_resume_seq FROM " + LOG_TABLE + "_cleanup", Long.class));

      ServiceLogStore.ResumeBatch cleared = store.readResumeBatch(consumed, 10, Map.of());
      assertTrue(cleared.rows().isEmpty());
      assertNull(cleared.gap());

      String tooHigh = new ServiceLogStore.ResumePosition(last.sequence() + 1, 0).encode();
      ServiceLogStore.QueryException error = assertThrows(ServiceLogStore.QueryException.class,
        () -> store.readResumeBatch(tooHigh, 10, Map.of()));
      assertEquals(400, error.status);
      assertEquals("INVALID_LOG_QUERY", error.code);
    });
  }

  @Test
  void rollbackSequenceGapsDoNotReadAsRetentionGapsAndEmptyBatchesHaveNoConsumablePosition() throws Exception {
    withStore((database, store) -> {
      InsertedLog first = insertNumberedLog(database, Instant.now(), "before rollback");
      ServiceLogStore.ResumeBatch initial = store.readResumeBatch(null, 10, Map.of());
      String position = initial.consumablePosition();

      long rolledBack;
      try (Connection transaction = database.connection()) {
        transaction.setAutoCommit(false);
        rolledBack = insertNumberedLog(transaction, LOG_TABLE, UUID.randomUUID(), Instant.now(), "rolled back row");
        transaction.rollback();
      }
      InsertedLog afterRollback = insertNumberedLog(database, Instant.now(), "after rollback");
      assertEquals(first.sequence() + 1, rolledBack);
      assertEquals(first.sequence() + 2, afterRollback.sequence());

      ServiceLogStore.ResumeBatch batch = store.readResumeBatch(position, 10, Map.of());
      assertNull(batch.gap());
      assertEquals(List.of(afterRollback.id().toString()), rowIds(batch));
      ServiceLogStore.ResumeBatch empty = store.readResumeBatch(batch.consumablePosition(), 10, Map.of());
      assertTrue(empty.rows().isEmpty());
      assertNull(empty.gap());
      assertNull(empty.consumablePosition());
      assertNotNull(empty.nextPosition());
    });
  }

  @Test
  void deletingAMiddleRowWarnsOnceAndStillReadsRetainedRows() throws Exception {
    withStore((database, store) -> {
      InsertedLog first = insertNumberedLog(database, Instant.now(), "first retained");
      InsertedLog second = insertNumberedLog(database, Instant.now(), "second retained");
      InsertedLog deleted = insertNumberedLog(database, Instant.now().minusSeconds(8L * 24 * 3600), "deleted in the middle");
      InsertedLog fourth = insertNumberedLog(database, Instant.now(), "fourth retained");
      ServiceLogStore.ResumeBatch initial = store.readResumeBatch(null, 1, Map.of());
      String afterFirst = initial.consumablePosition();

      ReflectionTestUtils.invokeMethod(store, "cleanup");
      assertEquals(deleted.sequence(), database.jdbcTemplate().queryForObject("SELECT max_deleted_resume_seq FROM " + LOG_TABLE + "_cleanup", Long.class));
      assertEquals(3, database.jdbcTemplate().queryForObject("SELECT count(*) FROM " + LOG_TABLE, Integer.class));

      ServiceLogStore.ResumeBatch warningBatch = store.readResumeBatch(afterFirst, 10, Map.of());
      assertTrue(warningBatch.rows().isEmpty());
      assertNotNull(warningBatch.gap());
      assertEquals(warningBatch.gap().position(), warningBatch.consumablePosition());
      ServiceLogStore.ResumePosition warning = ServiceLogStore.ResumePosition.parse(warningBatch.gap().position());
      assertEquals(first.sequence(), warning.sequence());
      assertEquals(deleted.sequence(), warning.cleanupAcknowledged());
      assertNotNull(store.readResumeBatch(afterFirst, 10, Map.of()).gap());

      ServiceLogStore.ResumeBatch retained = store.readResumeBatch(warningBatch.nextPosition(), 10, Map.of());
      assertNull(retained.gap());
      assertEquals(List.of(second.id().toString(), fourth.id().toString()), rowIds(retained));

      ServiceLogStore.ResumeBatch warningConsumed = store.readResumeBatch(warningBatch.gap().position(), 10, Map.of());
      assertNull(warningConsumed.gap());
      assertEquals(List.of(second.id().toString(), fourth.id().toString()), rowIds(warningConsumed));

      ServiceLogStore.ResumeBatch batchConsumed = store.readResumeBatch(retained.consumablePosition(), 10, Map.of());
      assertNull(batchConsumed.gap());
      assertTrue(batchConsumed.rows().isEmpty());
    });
  }

  @Test
  void concurrentBatchWriteComparisonReportsTheSameWorkload() throws Exception {
    withDatabase(database -> {
      String schema = database.schema();
      try (Connection connection = database.connection(); Statement statement = connection.createStatement()) {
        ServiceLogStore.createLogTable(statement, schema, "bench_unlocked");
        ServiceLogStore.createLogTable(statement, schema, "bench_locked");
        ServiceLogStore.upgradeStorage(statement, schema, "bench_locked");
      }
      int writers = 4, batchesPerWriter = 5, rounds = 4, warmupBatchesPerWriter = 1;
      int batchRows = ServiceLogFormat.DEFAULTS.getJSONObject("postgres").getIntValue("batchRows");
      measureBatchWrites(database, "bench_unlocked", writers, warmupBatchesPerWriter, batchRows);
      measureBatchWrites(database, "bench_locked", writers, warmupBatchesPerWriter, batchRows);
      List<Long> unlockedDurations = new ArrayList<>(), lockedDurations = new ArrayList<>();
      for (int round = 0; round < rounds; round++) {
        if (round % 2 == 0) {
          unlockedDurations.addAll(measureBatchWrites(database, "bench_unlocked", writers, batchesPerWriter, batchRows));
          lockedDurations.addAll(measureBatchWrites(database, "bench_locked", writers, batchesPerWriter, batchRows));
        } else {
          lockedDurations.addAll(measureBatchWrites(database, "bench_locked", writers, batchesPerWriter, batchRows));
          unlockedDurations.addAll(measureBatchWrites(database, "bench_unlocked", writers, batchesPerWriter, batchRows));
        }
      }
      Measurement unlocked = Measurement.of(unlockedDurations), locked = Measurement.of(lockedDurations);
      int measuredRows = writers * batchesPerWriter * batchRows * rounds;
      int warmupRows = writers * warmupBatchesPerWriter * batchRows;
      int samples = writers * batchesPerWriter * rounds;
      assertEquals(measuredRows + warmupRows, database.jdbcTemplate().queryForObject("SELECT count(*) FROM bench_unlocked", Integer.class));
      assertEquals(measuredRows + warmupRows, database.jdbcTemplate().queryForObject("SELECT count(*) FROM bench_locked", Integer.class));
      assertEquals(samples, unlocked.samples());
      assertEquals(samples, locked.samples());
      System.out.printf(Locale.ROOT,
        "SERVICE_LOG_RESUME_BENCHMARK writers=%d batchesPerWriter=%d batchRows=%d rounds=%d samples=%d unlockedP50Ms=%.3f unlockedP95Ms=%.3f lockedP50Ms=%.3f lockedP95Ms=%.3f%n",
        writers, batchesPerWriter, batchRows, rounds, samples, unlocked.p50Millis(), unlocked.p95Millis(), locked.p50Millis(), locked.p95Millis());
    });
  }

  private static void withDatabase(ThrowingConsumer<IsolatedPostgres> test) throws Exception {
    IsolatedPostgres database = new IsolatedPostgres();
    database.open();
    try {
      test.accept(database);
    } finally {
      database.close();
    }
  }

  private static void withStore(ThrowingBiConsumer<IsolatedPostgres, ServiceLogStore> test) throws Exception {
    IsolatedPostgres database = new IsolatedPostgres();
    database.open();
    ServiceLogStore store = newStore(database);
    try {
      store.initializeStorage();
      ReflectionTestUtils.setField(store, "ready", true);
      test.accept(database, store);
    } finally {
      store.close();
      database.close();
    }
  }

  private static ServiceLogStore newStore(IsolatedPostgres database) {
    JdbcProps props = new JdbcProps();
    String url = System.getenv("ONTOMATO_TEST_POSTGRES_URL");
    String separator = url.contains("?") ? "&" : "?";
    props.setUrl(url + separator + "currentSchema=" + database.schema());
    props.setUsername(System.getenv("ONTOMATO_TEST_POSTGRES_USER"));
    props.setPassword(System.getenv("ONTOMATO_TEST_POSTGRES_PASSWORD"));
    return new ServiceLogStore(props);
  }

  private static List<String> rowIds(ServiceLogStore.ResumeBatch batch) {
    return batch.rows().stream().map(row -> (String) row.record().get("id")).toList();
  }

  private record InsertedLog(UUID id, long sequence) {}

  private static void insertLegacyLog(Connection connection, String table, UUID id, Instant time, String line) throws SQLException {
    try (PreparedStatement insert = connection.prepareStatement("INSERT INTO " + table + " (id,time,level,module,line) VALUES (?,?,?,?,?)")) {
      insert.setObject(1, id); insert.setTimestamp(2, Timestamp.from(time));
      insert.setString(3, "INFO"); insert.setString(4, "test"); insert.setString(5, line);
      insert.executeUpdate();
    }
  }

  private static InsertedLog insertNumberedLog(IsolatedPostgres database, Instant time, String line) throws SQLException {
    UUID id = UUID.randomUUID();
    try (Connection connection = database.connection()) {
      return new InsertedLog(id, insertNumberedLog(connection, LOG_TABLE, id, time, line));
    }
  }

  private static long insertNumberedLog(Connection connection, String table, UUID id, Instant time, String line) throws SQLException {
    try (PreparedStatement insert = connection.prepareStatement("INSERT INTO " + table + " (id,time,level,module,line) VALUES (?,?,?,?,?) RETURNING resume_seq")) {
      insert.setObject(1, id); insert.setTimestamp(2, Timestamp.from(time));
      insert.setString(3, "INFO"); insert.setString(4, "test"); insert.setString(5, line);
      try (ResultSet rows = insert.executeQuery()) {
        rows.next();
        return rows.getLong(1);
      }
    }
  }

  private static int queryInt(Connection connection, String sql) throws SQLException {
    try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery(sql)) {
      rows.next();
      return rows.getInt(1);
    }
  }

  private static List<Long> measureBatchWrites(IsolatedPostgres database, String table, int writers, int batchesPerWriter, int batchRows) throws Exception {
    ExecutorService executor = Executors.newFixedThreadPool(writers);
    CountDownLatch ready = new CountDownLatch(writers), start = new CountDownLatch(1);
    List<Future<List<Long>>> futures = new ArrayList<>();
    try {
      for (int writer = 0; writer < writers; writer++) {
        int writerIndex = writer;
        futures.add(executor.submit(() -> {
          List<Long> durations = new ArrayList<>();
          try (Connection connection = database.connection()) {
            connection.setAutoCommit(false);
            try (PreparedStatement insert = connection.prepareStatement("INSERT INTO " + table + " (id,time,level,module,line) VALUES (?,?,?,?,?)")) {
              ready.countDown();
              start.await();
              for (int batch = 0; batch < batchesPerWriter; batch++) {
                for (int row = 0; row < batchRows; row++) {
                  insert.setObject(1, UUID.randomUUID());
                  insert.setTimestamp(2, Timestamp.from(Instant.now()));
                  insert.setString(3, "INFO");
                  insert.setString(4, "benchmark");
                  insert.setString(5, "writer " + writerIndex + " batch " + batch + " row " + row);
                  insert.addBatch();
                }
                long started = System.nanoTime();
                insert.executeBatch();
                connection.commit();
                durations.add(System.nanoTime() - started);
                insert.clearBatch();
              }
            }
          }
          return durations;
        }));
      }
      assertTrue(ready.await(10, TimeUnit.SECONDS));
      start.countDown();
      List<Long> durations = new ArrayList<>();
      for (Future<List<Long>> future : futures) durations.addAll(future.get(30, TimeUnit.SECONDS));
      return durations;
    } finally {
      executor.shutdownNow();
    }
  }

  private record Measurement(int samples, double p50Millis, double p95Millis) {
    static Measurement of(List<Long> durationsNanos) {
      List<Long> sorted = new ArrayList<>(durationsNanos);
      sorted.sort(Long::compareTo);
      return new Measurement(sorted.size(), percentile(sorted, 0.50), percentile(sorted, 0.95));
    }
    private static double percentile(List<Long> sorted, double fraction) {
      int index = (int) Math.ceil(sorted.size() * fraction) - 1;
      return sorted.get(index) / 1_000_000.0;
    }
  }

  @FunctionalInterface
  private interface ThrowingConsumer<T> {
    void accept(T value) throws Exception;
  }

  @FunctionalInterface
  private interface ThrowingBiConsumer<A, B> {
    void accept(A first, B second) throws Exception;
  }

  private static final class IsolatedPostgres extends PostgresTestDatabase {
    void open() { openSchema(); }
    void close() { closeSchema(); }
    JdbcTemplate jdbcTemplate() { return jdbc; }
    Connection connection() throws SQLException { return dataSource.getConnection(); }
    String schema() { return jdbc.queryForObject("SELECT current_schema()", String.class); }
  }

  private static final class RecordingJdbc extends AbstractConnectionSource {
    private final Connection connection = mock(Connection.class);
    private final List<Map<Integer, Object>> executedRows = new ArrayList<>();

    RecordingJdbc() throws SQLException {
      DatabaseMetaData databaseMetaData = mock(DatabaseMetaData.class);
      when(connection.getMetaData()).thenReturn(databaseMetaData);
      when(databaseMetaData.supportsBatchUpdates()).thenReturn(true);
      PreparedStatement insert = mock(PreparedStatement.class);
      PreparedStatement metadataQuery = mock(PreparedStatement.class);
      when(connection.prepareStatement(startsWith("insert into "))).thenReturn(insert);
      when(connection.prepareStatement(startsWith("select "))).thenReturn(metadataQuery);
      ResultSetMetaData columns = mock(ResultSetMetaData.class);
      when(metadataQuery.getMetaData()).thenReturn(columns);
      when(columns.getColumnCount()).thenReturn(COLUMNS.size());
      for (int column = 0; column < COLUMNS.size(); column++) {
        int index = column + 1;
        when(columns.getColumnName(index)).thenReturn(COLUMNS.get(column));
        when(columns.getColumnType(index)).thenReturn(column == 0 ? Types.OTHER : column == 1 ? Types.TIMESTAMP_WITH_TIMEZONE : Types.VARCHAR);
        when(columns.getPrecision(index)).thenReturn(Integer.MAX_VALUE);
      }

      Map<Integer, Object> parameters = new LinkedHashMap<>();
      List<Map<Integer, Object>> batch = new ArrayList<>();
      doAnswer(call -> { parameters.clear(); return null; }).when(insert).clearParameters();
      doAnswer(call -> { parameters.put(call.getArgument(0), call.getArgument(1)); return null; })
        .when(insert).setObject(anyInt(), any());
      doAnswer(call -> { parameters.put(call.getArgument(0), null); return null; })
        .when(insert).setNull(anyInt(), anyInt());
      doAnswer(call -> { batch.add(new LinkedHashMap<>(parameters)); return null; }).when(insert).addBatch();
      when(insert.executeBatch()).thenAnswer(call -> {
        executedRows.addAll(batch);
        int[] counts = new int[batch.size()];
        Arrays.fill(counts, 1);
        batch.clear();
        return counts;
      });
    }

    @Override public Connection getConnection() { return connection; }
    @Override public String toString() { return "Recording service log JDBC connection"; }
  }
}
