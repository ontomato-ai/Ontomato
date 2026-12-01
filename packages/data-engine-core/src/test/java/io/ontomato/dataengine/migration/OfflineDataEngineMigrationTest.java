package io.ontomato.dataengine.migration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.dao.BusinessConfigConnectionUpgrade;
import io.ontomato.dataengine.dao.BusinessConfigDao;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import io.ontomato.dataengine.service.FunctionPackage;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.ArgumentMatchers;
import org.springframework.boot.DefaultApplicationArguments;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.config.TaskManagementConfigUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

class OfflineDataEngineMigrationTest {
  private static final List<String> executed = new ArrayList<>();
  private static final List<String> assembled = new ArrayList<>();
  private static final Set<String> applied = new HashSet<>();

  @BeforeEach
  void clearLedger() {
    executed.clear();
    assembled.clear();
    applied.clear();
  }

  @Test
  void assemblesOnlyPendingSelectionsAndLeavesSchedulingOff() throws Exception {
    String app = Application.class.getName();
    var beans = OfflineDataEngineMigration.run(new String[] {app, "second=second"});
    assertFalse(beans.contains("runtimeCleanup"));
    assertFalse(beans.contains(TaskManagementConfigUtils.SCHEDULED_ANNOTATION_PROCESSOR_BEAN_NAME));
    assertEquals(List.of("second"), executed);
    assertEquals(List.of("second"), assembled);
    assertEquals(Set.of("second"), applied);

    OfflineDataEngineMigration.run(new String[] {app, "first=first", "second=second"});
    assertEquals(List.of("second", "first"), executed);
    assertEquals(List.of("second", "first"), assembled);
    assertEquals(Set.of("first", "second"), applied);
  }

  @Test
  void rejectsUnknownMigrationBeansBeforeRunningAnySelection() {
    String app = Application.class.getName();
    assertThrows(IllegalArgumentException.class,
        () -> OfflineDataEngineMigration.run(new String[] {app, "first=first", "other=missing"}));
    assertEquals(List.of(), executed);
    assertEquals(List.of(), assembled);
    assertEquals(Set.of(), applied);
  }

  @Test
  void rejectsABeanThatOwnsADifferentId() {
    assertThrows(IllegalArgumentException.class,
        () -> OfflineDataEngineMigration.run(new String[] {Application.class.getName(), "first=second"}));
    assertEquals(List.of("second"), assembled);
    assertEquals(List.of(), executed);
    assertEquals(Set.of(), applied);
  }

  @Test
  void normalStartupRunsTheMigrationListInIdOrder() {
    var application = new Application();
    var runner = new DataEngineMigrationRunner();
    ReflectionTestUtils.setField(runner, "jdbcTemplate", application.jdbcTemplate());
    ReflectionTestUtils.setField(runner, "transactions", application.transactions());
    ReflectionTestUtils.setField(runner, "migrations", List.of(application.third(), application.first()));
    runner.run(new DefaultApplicationArguments());
    assertEquals(List.of("first", "third"), executed);
    assertEquals(Set.of("first", "third"), applied);
  }

  @Test
  void connectionCheckWritesAReportWithoutAssemblingTheRuntimeDao(@TempDir Path output) throws Exception {
    var report = output.resolve("connections.json");
    var beans = OfflineDataEngineMigration.run(new String[] {
        Application.class.getName(), "connections", "check", report.toString()});
    assertFalse(beans.contains("runtimeCleanup"));
    assertFalse(beans.contains("businessConfigDao"));
    assertFalse(beans.contains("dataEngineMigrationRunner"));
    var result = JSON.parseObject(Files.readString(report));
    assertFalse(result.getBooleanValue("applied"));
    assertTrue(result.getJSONArray("domains").isEmpty());
    assertEquals(List.of(), executed);
  }

  @Test
  void functionCommandRemovesOnlyTheEmptyDomainRowWithoutStartingRuntime(@TempDir Path output)
      throws Exception {
    var input = output.resolve("functions.jsonl");
    var report = output.resolve("results.jsonl");
    Files.writeString(input, "{\"id\":\"no-domain\"}\n");

    var beans = OfflineDataEngineMigration.run(new String[] {
        Application.class.getName(), "functions", input.toString(), report.toString()});

    assertFalse(beans.contains("runtimeCleanup"));
    assertFalse(beans.contains("businessConfigDao"));
    assertEquals("removed", JSON.parseObject(Files.readString(report)).getString("status"));
  }

  @Test
  void placeholderPreservesTheOriginalFileAndWithdrawsItsMetric() {
    JdbcTemplate jdbc = mock(JdbcTemplate.class);
    var original = function("legacy", "domain-a");
    var retired = new Parameter();
    retired.setName("upload");
    retired.setType("TYPE_VECTOR");
    original.setParameters(List.of(retired));
    when(jdbc.query(startsWith("SELECT id,"), ArgumentMatchers.<RowMapper<Function>>any(), eq("legacy")))
        .thenReturn(List.of(original));
    when(jdbc.update(startsWith("INSERT INTO function"), any(Object[].class))).thenReturn(1);
    when(jdbc.queryForObject(startsWith("SELECT status"), eq(String.class), eq("metric"),
        eq("domain-a"), eq("legacy"))).thenReturn(MetricView.STATUS_PUBLISHED);
    when(jdbc.queryForObject(startsWith("UPDATE metric_view"), eq(Boolean.class),
        eq(MetricView.STATUS_UNUSED), anyLong(), isNull(), eq(MetricView.STATUS_PUBLISHED),
        eq(false), eq("metric"), eq("domain-a"))).thenReturn(true);
    String script = "print('legacy output')\n";
    String originalParameters = "[{\"name\":\"upload\",\"type\":\"TYPE_VECTOR\"}]";

    var result = new OfflineFunctionUpgrade(jdbc, new Application().transactions()).apply(
        JSONObject.of("id", "legacy", "domainId", "domain-a", "reason", "无法确认旧取数调用",
            "originalCode", script, "classDefs", new JSONArray(), "metricIds", JSONArray.of("metric"),
            "placeholderParameters", new JSONArray(), "originalParametersJson", originalParameters));

    assertEquals("placeholder", result.getString("status"));
    assertEquals(MetricView.STATUS_UNUSED, result.getJSONArray("metrics").getJSONObject(0).getString("status"));
    assertFalse(original.isPublished());
    assertFalse(FunctionPackage.isExplanationReady(original));
    assertEquals(script, FunctionPackage.findFile(original.getFiles(), "legacy/original.py").getContent());
    assertTrue(original.getParameters().isEmpty());
    assertEquals(originalParameters, FunctionPackage.findFile(original.getFiles(), "legacy/parameters.json").getContent());
    assertTrue(FunctionPackage.entryContent(original.getFiles()).startsWith("# ontomato-python:2\nraise RuntimeError"));
    assertFalse(FunctionPackage.entryContent(original.getFiles()).contains("legacy/original.py"));
    verify(jdbc).queryForObject(startsWith("UPDATE metric_view"), eq(Boolean.class),
        eq(MetricView.STATUS_UNUSED), anyLong(), isNull(), eq(MetricView.STATUS_PUBLISHED),
        eq(false), eq("metric"), eq("domain-a"));
  }

  @Test
  void convertedFileDefinitionUsesTheOwnerWriter() {
    JdbcTemplate jdbc = mock(JdbcTemplate.class);
    var original = function("file-action", "domain-a");
    original.setOperation(Function.OPERATION_WRITE);
    var retired = new Parameter();
    retired.setName("upload");
    retired.setType("TYPE_VECTOR");
    original.setParameters(List.of(retired));
    when(jdbc.query(startsWith("SELECT id,"), ArgumentMatchers.<RowMapper<Function>>any(), eq("file-action")))
        .thenReturn(List.of(original));
    when(jdbc.update(startsWith("INSERT INTO function"), any(Object[].class))).thenReturn(1);

    var result = new OfflineFunctionUpgrade(jdbc, new Application().transactions()).apply(
        JSONObject.of("id", "file-action", "domainId", "domain-a", "classDefs", new JSONArray(),
            "queries", new JSONArray(), "files", JSONArray.of(JSONObject.of(
                "path", "main.py", "content", "# ontomato-python:2\nprint(parameters['upload']['path'])\n")),
            "parameters", JSONArray.of(JSONObject.of("name", "upload", "type", Parameter.TYPE_FILE))));

    assertEquals("converted", result.getString("status"));
    assertEquals(Parameter.TYPE_FILE, original.getParameters().getFirst().getType());
  }

  private static Function function(String id, String domain) {
    var function = new Function();
    function.setId(id);
    function.setDomainId(domain);
    function.setOperation(Function.OPERATION_READ);
    return function;
  }

  @Configuration(proxyBeanMethods = false)
  @EnableScheduling
  @Import({DataEngineMigrationRunner.class, BusinessConfigConnectionUpgrade.class})
  static class Application {
    @Bean
    @Lazy(false)
    Object runtimeCleanup() {
      throw new IllegalStateException("Runtime cleanup must not be assembled offline");
    }

    @Bean
    BusinessConfigDao businessConfigDao() {
      throw new IllegalStateException("Runtime DAO must not be assembled during a connection check");
    }

    @Bean
    ConnectionSecretCodec connectionSecretCodec() {
      return mock(ConnectionSecretCodec.class);
    }

    @Bean
    JdbcTemplate jdbcTemplate() {
      JdbcTemplate db = mock(JdbcTemplate.class);
      when(db.query(startsWith("SELECT id,"), ArgumentMatchers.<RowMapper<Function>>any(), eq("no-domain")))
          .thenReturn(List.of(function("no-domain", null)));
      when(db.queryForObject(startsWith("SELECT count(*)"), eq(Integer.class), anyString()))
          .thenAnswer(call -> applied.contains(call.getArgument(2)) ? 1 : 0);
      when(db.update(startsWith("INSERT INTO " + DataEngineMigrationRunner.TABLE), anyString()))
          .thenAnswer(call -> applied.add(call.getArgument(1)) ? 1 : 0);
      return db;
    }

    @Bean
    TransactionTemplate transactions() {
      var manager = mock(PlatformTransactionManager.class);
      when(manager.getTransaction(any())).thenAnswer(call -> new SimpleTransactionStatus());
      return new TransactionTemplate(manager);
    }

    @Bean
    DataEngineMigration first() {
      return migration("first");
    }

    @Bean
    DataEngineMigration third() {
      return migration("third");
    }

    @Bean
    DataEngineMigration second() {
      return migration("second");
    }

    private DataEngineMigration migration(String id) {
      assembled.add(id);
      return new DataEngineMigration() {
        @Override
        public String id() {
          return id;
        }

        @Override
        public void run() {
          executed.add(id);
        }
      };
    }
  }
}
