package io.ontomato.dataengine.migration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.alibaba.fastjson2.JSON;
import io.ontomato.dataengine.dao.BusinessConfigConnectionUpgrade;
import io.ontomato.dataengine.dao.BusinessConfigDao;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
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
