package io.ontomato.dataengine.migration;

import com.alibaba.fastjson2.JSON;
import io.ontomato.dataengine.dao.BusinessConfigConnectionUpgrade;
import io.ontomato.dataengine.service.agent.OfflineOntologyAgentModelUpgrade;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.boot.context.config.ConfigDataEnvironmentPostProcessor;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.scheduling.config.TaskManagementConfigUtils;

/** Run the target application's migrations without starting its server or scheduled jobs. */
public final class OfflineDataEngineMigration {
  private static final int BLOCKED = 2;

  private OfflineDataEngineMigration() {}

  public static void main(String[] args) {
    int status = 0;
    try {
      System.out.println("Offline assembled beans: " + String.join(",", run(args)));
    } catch (ConnectionsBlocked conflict) {
      System.err.println("Connection upgrade is blocked by conflicts. See the domain report.");
      status = BLOCKED;
    } catch (Exception failure) {
      failure.printStackTrace(System.err);
      status = 1;
    }
    System.exit(status);
  }

  static List<String> run(String[] args) throws ClassNotFoundException, IOException {
    if (args.length < 2) {
      throw new IllegalArgumentException(
          "Usage: OfflineDataEngineMigration <application-class> "
              + "(<migration-id>=<bean-name>... | connections <check|apply> <report.json>"
              + " | functions <input.jsonl> <report.jsonl>"
              + " | ontology-agent-models <input.json> <report.json>)");
    }
    try (var context = offlineContext(args[0])) {
      context.refresh();
      if (args[1].equals("connections")) {
        runConnections(context, args);
      } else if (args[1].equals("functions")) {
        if (args.length != 4) {
          throw new IllegalArgumentException("Expected functions <input.jsonl> <report.jsonl>");
        }
        new OfflineFunctionUpgrade(context.getBean(JdbcTemplate.class),
            context.getBean(TransactionTemplate.class)).run(Path.of(args[2]), Path.of(args[3]));
      } else if (args[1].equals("ontology-agent-models")) {
        if (args.length != 4) {
          throw new IllegalArgumentException("Expected ontology-agent-models <input.json> <report.json>");
        }
        new OfflineOntologyAgentModelUpgrade(context.getBean(JdbcTemplate.class),
            context.getBean(TransactionTemplate.class)).run(Path.of(args[2]), Path.of(args[3]));
      } else {
        runMigrations(context, args);
      }
      return Arrays.stream(context.getBeanFactory().getSingletonNames()).sorted().toList();
    }
  }

  /** The caller refreshes and closes this context around exactly the offline beans it needs. */
  public static AnnotationConfigApplicationContext offlineContext(String applicationClass)
      throws ClassNotFoundException {
    Class<?> application = Class.forName(applicationClass);
    var context = new AnnotationConfigApplicationContext();
    ConfigDataEnvironmentPostProcessor.applyTo(context.getEnvironment());
    context.register(application);
    context.addBeanFactoryPostProcessor(factory -> {
      for (String name : factory.getBeanDefinitionNames()) {
        factory.getBeanDefinition(name).setLazyInit(true);
      }
      context.removeBeanDefinition(TaskManagementConfigUtils.SCHEDULED_ANNOTATION_PROCESSOR_BEAN_NAME);
    });
    return context;
  }

  private static void runMigrations(AnnotationConfigApplicationContext context, String[] args) {
    var migrationNames = Set.of(context.getBeanNamesForType(DataEngineMigration.class, true, false));
    var selection = Arrays.stream(args, 1, args.length).map(argument -> {
      String[] pair = argument.split("=", 2);
      if (pair.length != 2 || pair[0].isBlank() || !migrationNames.contains(pair[1])) {
        throw new IllegalArgumentException("Expected a migration ID and an existing migration bean name");
      }
      return new DataEngineMigrationRunner.Selection(pair[0],
          () -> context.getBean(pair[1], DataEngineMigration.class));
    }).toList();
    context.getBean(DataEngineMigrationRunner.class).runSelected(selection);
  }

  private static void runConnections(AnnotationConfigApplicationContext context, String[] args)
      throws IOException {
    if (args.length != 4 || !(args[2].equals("check") || args[2].equals("apply"))) {
      throw new IllegalArgumentException("Expected connections <check|apply> <report.json>");
    }
    try (var report = Files.newBufferedWriter(Path.of(args[3]), StandardOpenOption.CREATE_NEW,
        StandardOpenOption.WRITE)) {
      var upgrade = context.getBean(BusinessConfigConnectionUpgrade.class);
      var result = args[2].equals("apply") ? upgrade.apply() : upgrade.check();
      report.write(JSON.toJSONString(result));
      report.newLine();
      if (result.blocked()) {
        throw new ConnectionsBlocked();
      }
    }
  }

  static final class ConnectionsBlocked extends RuntimeException {}
}
