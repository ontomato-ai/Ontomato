package io.ontomato.dataengine.migration;

import java.util.Arrays;
import java.util.Set;
import org.springframework.boot.LazyInitializationBeanFactoryPostProcessor;
import org.springframework.boot.context.config.ConfigDataEnvironmentPostProcessor;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.scheduling.config.TaskManagementConfigUtils;

/** Run the target application's migrations without starting its server or scheduled jobs. */
public final class OfflineDataEngineMigration {
  private OfflineDataEngineMigration() {}

  public static void main(String[] args) {
    int status = 0;
    try {
      run(args);
    } catch (Exception failure) {
      failure.printStackTrace(System.err);
      status = 1;
    }
    System.exit(status);
  }

  static void run(String[] args) throws ClassNotFoundException {
    if (args.length < 2 || (args[1].equals("--all") && args.length != 2)) {
      throw new IllegalArgumentException(
          "Usage: OfflineDataEngineMigration <application-class> (--all | <migration-id>...)");
    }
    boolean all = args[1].equals("--all");
    Class<?> application = Class.forName(args[0]);
    try (var context = new AnnotationConfigApplicationContext()) {
      ConfigDataEnvironmentPostProcessor.applyTo(context.getEnvironment());
      context.register(application);
      context.addBeanFactoryPostProcessor(new LazyInitializationBeanFactoryPostProcessor());
      // The edition's application class imports @EnableScheduling. Keep its bean assembly
      // while omitting the processor that starts scheduled work on context refresh.
      context.addBeanFactoryPostProcessor(factory ->
          context.removeBeanDefinition(TaskManagementConfigUtils.SCHEDULED_ANNOTATION_PROCESSOR_BEAN_NAME));
      context.refresh();
      var runner = context.getBean(DataEngineMigrationRunner.class);
      if (all) {
        runner.runAll();
      } else {
        runner.runSelected(Set.of(Arrays.copyOfRange(args, 1, args.length)));
      }
      System.out.println("Offline assembled beans: " + String.join(",",
          Arrays.stream(context.getBeanFactory().getSingletonNames()).sorted().toList()));
    }
  }
}
