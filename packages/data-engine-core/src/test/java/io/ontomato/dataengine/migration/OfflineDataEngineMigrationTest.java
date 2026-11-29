package io.ontomato.dataengine.migration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.config.TaskManagementConfigUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

class OfflineDataEngineMigrationTest {
  private static final List<String> executed = new ArrayList<>();
  private static final Set<String> applied = new HashSet<>();

  @BeforeEach
  void clearLedger() {
    executed.clear();
    applied.clear();
  }

  @Test
  void runsSelectedThenRemainingWithTheSameLedgerAndWithoutScheduling() throws Exception {
    String app = Application.class.getName();
    OfflineDataEngineMigration.main(new String[] {app, "second"});
    assertEquals(List.of("second"), executed);
    assertEquals(Set.of("second"), applied);

    OfflineDataEngineMigration.main(new String[] {app, "--all"});
    assertEquals(List.of("second", "first", "third"), executed);
    assertEquals(Set.of("first", "second", "third"), applied);
  }

  @Test
  void rejectsUnknownIdsBeforeRunningAnySelectedMigration() {
    String app = Application.class.getName();
    assertThrows(IllegalArgumentException.class,
        () -> OfflineDataEngineMigration.main(new String[] {app, "first", "--all"}));
    assertEquals(List.of(), executed);
    assertEquals(Set.of(), applied);
  }

  @Configuration(proxyBeanMethods = false)
  @EnableScheduling
  @Import(DataEngineMigrationRunner.class)
  static class Application {
    @Bean
    @Lazy(false)
    SmartInitializingSingleton checkScheduling(ApplicationContext context) {
      return () -> assertFalse(context.containsBean(
          TaskManagementConfigUtils.SCHEDULED_ANNOTATION_PROCESSOR_BEAN_NAME));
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
