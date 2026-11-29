package io.ontomato.dataengine.migration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anySet;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgramOutKeyRef;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.JSONRuleDao;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.DefaultApplicationArguments;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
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
  private static final Map<String, Function> stored = new HashMap<>();
  private static final List<Function> saved = new ArrayList<>();
  private static final List<String> retired = new ArrayList<>();

  @BeforeEach
  void clearLedger() {
    executed.clear();
    assembled.clear();
    applied.clear();
    stored.clear();
    saved.clear();
    retired.clear();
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
  void savesAnEquivalentDslThroughTheOwnerWithPerRecordResults(@TempDir Path directory) throws Exception {
    var old = oldReadFunction("old");
    var outputRef = new ABCHarnessProgramOutKeyRef();
    outputRef.setKey("salary");
    var definition = new ReturnDef();
    definition.setOutKeyRefs(List.of(outputRef));
    old.setReturnDef(definition);
    var needsBindings = oldReadFunction("parameters");
    needsBindings.setParameters(List.of(new Parameter()));
    var missingRule = oldReadFunction("missing-rule");
    missingRule.setDomainId("missing");
    stored.put(old.getId(), old);
    stored.put(needsBindings.getId(), needsBindings);
    stored.put(missingRule.getId(), missingRule);
    var dsl = JSON.parseObject("""
        {"problem":"employee salaries","answer":{"steps":[{"graph":{"patterns":[{"objects":[
        {"idx":0,"variable":"e","class":"/Employee"}]}]},"output":{"to_user":true,"fields":[
        {"variable":"e","field":"salary","as":"salary"}]}}]}}
        """);
    Path input = directory.resolve("input.jsonl");
    Path output = directory.resolve("result.jsonl");
    Files.write(input, List.of(
        JSONObject.of("id", "old", "domainId", "domain", "dsl", dsl).toJSONString(),
        JSONObject.of("id", "parameters", "domainId", "domain", "dsl", dsl).toJSONString(),
        JSONObject.of("id", "missing-rule", "domainId", "missing", "dsl", dsl).toJSONString()));

    OfflineDataEngineMigration.run(new String[] {Application.class.getName(), "read-functions",
        input.toString(), output.toString()});

    var results = Files.readAllLines(output).stream().map(JSON::parseObject).toList();
    assertEquals(List.of("converted", "unconvertible", "unconvertible"),
        results.stream().map(record -> record.getString("status")).toList(), results.toString());
    assertEquals("Function parameters require explicit bindings", results.get(1).getString("reason"));
    assertEquals("The source domain has no stored ontology rule", results.get(2).getString("reason"));
    assertEquals(List.of(old), saved);
    assertEquals("old", old.getId());
    assertEquals("domain", old.getDomainId());
    assertEquals("creator", old.getCreatedBy());
    assertTrue(old.isPublished());
    assertNull(old.getCode());
    assertEquals("salary", old.getReturnDef().getColumnLabels().getString("salary"));
    assertTrue(old.getReturnDef().getSourceAnalysis().toJSONString().contains("salary"));
  }

  private static Function oldReadFunction(String id) {
    var function = new Function();
    function.setId(id);
    function.setDomainId("domain");
    function.setOperation(Function.OPERATION_READ);
    function.setCode("old code");
    function.setCreatedBy("creator");
    function.setPublished(true);
    return function;
  }

  @Test
  void retiresOnlyTheOldReadFunctionFromItsSourceDomain(@TempDir Path directory) throws Exception {
    var old = oldReadFunction("old");
    var converted = oldReadFunction("converted");
    converted.setQueryPackage(new JSONObject());
    stored.put("old", old);
    stored.put("converted", converted);
    Path input = directory.resolve("retire.jsonl");
    String app = Application.class.getName();

    Files.writeString(input, JSONObject.of("id", "converted", "domainId", "domain").toJSONString());
    assertThrows(IllegalArgumentException.class,
        () -> OfflineDataEngineMigration.run(new String[] {app, "retire-read-functions", input.toString()}));
    Files.writeString(input, JSONObject.of("id", "old", "domainId", "other").toJSONString());
    assertThrows(IllegalArgumentException.class,
        () -> OfflineDataEngineMigration.run(new String[] {app, "retire-read-functions", input.toString()}));
    assertEquals(List.of(), retired);

    Files.writeString(input, JSONObject.of("id", "old", "domainId", "domain").toJSONString());
    var beans = OfflineDataEngineMigration.run(new String[] {app, "retire-read-functions", input.toString()});
    assertEquals(List.of("old"), retired);
    assertFalse(beans.contains("ontology"));
  }

  @Configuration(proxyBeanMethods = false)
  @EnableScheduling
  @Import(DataEngineMigrationRunner.class)
  static class Application {
    @Bean
    @Lazy(false)
    Object runtimeCleanup() {
      throw new IllegalStateException("Runtime cleanup must not be assembled offline");
    }

    @Bean
    JdbcTemplate jdbcTemplate() {
      JdbcTemplate db = mock(JdbcTemplate.class);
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
    FunctionDao functions() {
      var dao = mock(FunctionDao.class);
      when(dao.queryByIds(anySet())).thenReturn(stored);
      when(dao.save(any(Function.class), anyString())).thenAnswer(call -> {
        Function function = call.getArgument(0);
        FunctionDao.requireSupported(function, call.getArgument(1));
        saved.add(function);
        return function;
      });
      doAnswer(call -> {
        retired.add(call.getArgument(0));
        return null;
      }).when(dao).delete(anyString());
      return dao;
    }

    @Bean
    JSONRuleDao ontology() {
      var dao = mock(JSONRuleDao.class);
      when(dao.query("domain")).thenReturn(Map.of("classDef", List.of(
          JSONObject.of("className", "/Employee", "attrs",
              JSONArray.of(JSONObject.of("name", "salary", "type", "number"))))));
      when(dao.query("missing")).thenReturn(null);
      return dao;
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
