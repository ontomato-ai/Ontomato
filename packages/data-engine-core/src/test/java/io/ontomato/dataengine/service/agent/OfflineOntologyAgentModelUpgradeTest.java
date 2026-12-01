package io.ontomato.dataengine.service.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.startsWith;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.migration.OfflineDataEngineMigration;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.config.TaskManagementConfigUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

class OfflineOntologyAgentModelUpgradeTest {

  private static TransactionTemplate transactions() {
    var manager = mock(PlatformTransactionManager.class);
    when(manager.getTransaction(any())).thenAnswer(call -> new SimpleTransactionStatus());
    return new TransactionTemplate(manager);
  }

  @Test
  void writesNonDefaultOverridesWithoutOverwritingExistingRows() {
    JdbcTemplate jdbc = mock(JdbcTemplate.class);
    String retrievalId = OntologyAgentStore.RETRIEVER;
    String describeId = OntologyGenerationService.agentId("describe");
    String qualityId = OntologyGenerationService.agentId("quality");
    String actionId = OntologyGenerationService.agentId("action");
    String metricId = OntologyGenerationService.agentId("metric");
    String explainId = OntologyGenerationService.agentId("explain");

    when(jdbc.update(
        startsWith("INSERT INTO ontology_agent_settings"),
        eq("domain-a"),
        anyString(),
        anyString())).thenAnswer(call -> {
          String agentId = call.getArgument(2);
          return agentId.equals(explainId) ? 0 : 1;
        });
    when(jdbc.queryForList(
        startsWith("SELECT model_selection FROM ontology_agent_settings"),
        eq("domain-a"),
        eq(explainId)))
        .thenReturn(List.of(Map.of("model_selection", "{\"modelId\":\"existing-explainer\"}")));

    var input = JSONObject.of("domains", JSONArray.of(JSONObject.of(
        "domainId", "domain-a",
        "overrides", JSONArray.of(
            JSONObject.of("kind", "retrieval", "modelId", "qwen-query"),
            JSONObject.of("kind", "describe", "modelId", "qwen-query"),
            JSONObject.of("kind", "quality", "modelId", "qwen-query"),
            JSONObject.of("kind", "action", "modelId", "deepseek-coder"),
            JSONObject.of("kind", "metric", "modelId", "deepseek-coder"),
            JSONObject.of("kind", "explain", "modelId", "deepseek-coder")))));

    JSONObject report = new OfflineOntologyAgentModelUpgrade(jdbc, transactions()).apply(input);

    verify(jdbc).execute(startsWith("CREATE TABLE IF NOT EXISTS ontology_agent_settings"));
    verify(jdbc).update(
        startsWith("INSERT INTO ontology_agent_settings(domain_id,agent_id,model_selection,model_reference_migrated) VALUES(?,?::uuid,?::jsonb,true) ON CONFLICT(domain_id,agent_id) DO NOTHING"),
        eq("domain-a"),
        eq(retrievalId),
        eq("{\"modelId\":\"qwen-query\"}"));
    verify(jdbc).update(
        startsWith("INSERT INTO ontology_agent_settings"),
        eq("domain-a"),
        eq(describeId),
        eq("{\"modelId\":\"qwen-query\"}"));
    verify(jdbc).update(
        startsWith("INSERT INTO ontology_agent_settings"),
        eq("domain-a"),
        eq(qualityId),
        eq("{\"modelId\":\"qwen-query\"}"));
    verify(jdbc).update(
        startsWith("INSERT INTO ontology_agent_settings"),
        eq("domain-a"),
        eq(actionId),
        eq("{\"modelId\":\"deepseek-coder\"}"));
    verify(jdbc).update(
        startsWith("INSERT INTO ontology_agent_settings"),
        eq("domain-a"),
        eq(metricId),
        eq("{\"modelId\":\"deepseek-coder\"}"));

    JSONArray slots = report.getJSONArray("domains").getJSONObject(0).getJSONArray("slots");
    assertEquals(6, slots.size());
    assertEquals("written", slots.getJSONObject(0).getString("status"));
    assertEquals("qwen-query", slots.getJSONObject(0).getString("modelId"));
    JSONObject preserved = slots.getJSONObject(5);
    assertEquals("explain", preserved.getString("kind"));
    assertEquals("preserved_existing", preserved.getString("status"));
    assertEquals("deepseek-coder", preserved.getString("requestedModelId"));
    assertEquals("existing-explainer", preserved.getString("existingModelId"));
  }

  @Test
  void rejectsUnknownAgentKindAndBlankModelId() {
    JdbcTemplate jdbc = mock(JdbcTemplate.class);
    var upgrade = new OfflineOntologyAgentModelUpgrade(jdbc, transactions());

    assertThrows(IllegalArgumentException.class, () -> upgrade.apply(JSONObject.of(
        "domains", JSONArray.of(JSONObject.of(
            "domainId", "domain-a",
            "overrides", JSONArray.of(JSONObject.of("kind", "unknown-slot", "modelId", "qwen")))))));

    assertThrows(IllegalArgumentException.class, () -> upgrade.apply(JSONObject.of(
        "domains", JSONArray.of(JSONObject.of(
            "domainId", "domain-a",
            "overrides", JSONArray.of(JSONObject.of("kind", "explain", "modelId", "   ")))))));
  }

  @Test
  void dispatchesThroughOfflineDataEngineMigrationWithoutRuntimeBeans(@TempDir Path dir) throws Exception {
    Path input = dir.resolve("input.json");
    Path report = dir.resolve("report.json");
    Files.writeString(input, JSONObject.of("domains", JSONArray.of(JSONObject.of(
        "domainId", "domain-cli",
        "overrides", JSONArray.of(JSONObject.of("kind", "explain", "modelId", "coder-model"))))).toJSONString());

    @SuppressWarnings("unchecked")
    List<String> beans = (List<String>) ReflectionTestUtils.invokeMethod(
        OfflineDataEngineMigration.class,
        "run",
        (Object) new String[] {
            OfflineTestApp.class.getName(),
            "ontology-agent-models",
            input.toString(),
            report.toString()
        });

    assertFalse(beans.contains("runtimeService"));
    assertFalse(beans.contains(TaskManagementConfigUtils.SCHEDULED_ANNOTATION_PROCESSOR_BEAN_NAME));
    JSONObject parsed = JSON.parseObject(Files.readString(report));
    JSONObject slot = parsed.getJSONArray("domains").getJSONObject(0).getJSONArray("slots").getJSONObject(0);
    assertEquals("explain", slot.getString("kind"));
    assertEquals("written", slot.getString("status"));
    assertEquals("coder-model", slot.getString("modelId"));
    assertNull(slot.getString("existingModelId"));
  }

  @Configuration(proxyBeanMethods = false)
  @EnableScheduling
  static class OfflineTestApp {
    @Bean
    @Lazy(false)
    Object runtimeService() {
      throw new IllegalStateException("Runtime services must not be assembled offline");
    }

    @Bean
    JdbcTemplate jdbcTemplate() {
      JdbcTemplate db = mock(JdbcTemplate.class);
      when(db.update(startsWith("INSERT INTO ontology_agent_settings"), anyString(), anyString(), anyString()))
          .thenReturn(1);
      return db;
    }

    @Bean
    TransactionTemplate transactions() {
      return OfflineOntologyAgentModelUpgradeTest.transactions();
    }
  }
}
