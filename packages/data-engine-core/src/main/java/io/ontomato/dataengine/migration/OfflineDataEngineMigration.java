package io.ontomato.dataengine.migration;

import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.JSONRuleDao;
import java.io.IOException;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import org.springframework.boot.context.config.ConfigDataEnvironmentPostProcessor;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.scheduling.config.TaskManagementConfigUtils;
import org.springframework.transaction.support.TransactionTemplate;

/** Run the target application's migrations without starting its server or scheduled jobs. */
public final class OfflineDataEngineMigration {
  private OfflineDataEngineMigration() {}

  public static void main(String[] args) {
    int status = 0;
    try {
      System.out.println("Offline assembled beans: " + String.join(",", run(args)));
    } catch (Exception failure) {
      failure.printStackTrace(System.err);
      status = 1;
    }
    System.exit(status);
  }

  static List<String> run(String[] args) throws ClassNotFoundException, IOException {
    if (args.length < 2
        || (args[1].equals("read-functions") && args.length != 4)
        || (args[1].equals("retire-read-functions") && args.length != 3)) {
      throw new IllegalArgumentException(
          "Usage: OfflineDataEngineMigration <application-class> "
              + "(<migration-id>=<bean-name>... | read-functions <input.jsonl> <results.jsonl>"
              + " | retire-read-functions <input.jsonl>)");
    }
    Class<?> application = Class.forName(args[0]);
    try (var context = new AnnotationConfigApplicationContext()) {
      ConfigDataEnvironmentPostProcessor.applyTo(context.getEnvironment());
      context.register(application);
      context.addBeanFactoryPostProcessor(factory -> {
        // Offline assembly needs selected beans and their dependencies, irrespective of how
        // eagerly each definition is configured for a normal server start.
        for (String name : factory.getBeanDefinitionNames()) {
          factory.getBeanDefinition(name).setLazyInit(true);
        }
        context.removeBeanDefinition(TaskManagementConfigUtils.SCHEDULED_ANNOTATION_PROCESSOR_BEAN_NAME);
      });
      context.refresh();
      if (args[1].equals("read-functions") || args[1].equals("retire-read-functions")) {
        var functions = new OfflineReadFunctionUpgrade(
            context.getBean(FunctionDao.class), context.getBean(TransactionTemplate.class));
        if (args[1].equals("read-functions")) {
          functions.run(Path.of(args[2]), Path.of(args[3]), context.getBean(JSONRuleDao.class));
        } else {
          functions.retire(Path.of(args[2]));
        }
      } else {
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
      return Arrays.stream(context.getBeanFactory().getSingletonNames()).sorted().toList();
    }
  }
}
