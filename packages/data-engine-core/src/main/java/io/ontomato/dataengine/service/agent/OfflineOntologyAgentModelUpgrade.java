package io.ontomato.dataengine.service.agent;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Offline release-upgrade writer for non-default ontology agent model overrides.
 * Reuses OntologyAgentModelSettings' schema and agent catalog without assembling runtime services,
 * and never overwrites an existing slot selection.
 */
public final class OfflineOntologyAgentModelUpgrade {
  private final JdbcTemplate jdbc;
  private final TransactionTemplate transactions;

  public OfflineOntologyAgentModelUpgrade(JdbcTemplate jdbc, TransactionTemplate transactions) {
    this.jdbc = jdbc;
    this.transactions = transactions;
  }

  public void run(Path inputPath, Path reportPath) throws IOException {
    JSONObject input = JSON.parseObject(Files.readString(inputPath));
    JSONObject report = apply(input);
    try (var writer = Files.newBufferedWriter(reportPath, StandardOpenOption.CREATE_NEW,
        StandardOpenOption.WRITE)) {
      writer.write(report.toJSONString(JSONWriter.Feature.WriteMapNullValue));
      writer.newLine();
    }
  }

  public JSONObject apply(JSONObject input) {
    if (input == null) {
      throw new IllegalArgumentException("Expected a JSON object input");
    }
    JSONArray domains = input.getJSONArray("domains");
    if (domains == null) {
      throw new IllegalArgumentException("Expected domains array in input");
    }
    Map<String, OntologyAgentModelSettings.Agent> catalogByKind = new LinkedHashMap<>();
    for (var agent : OntologyAgentModelSettings.availableAgents()) {
      catalogByKind.put(agent.kind(), agent);
    }

    OntologyAgentModelSettings.ensureSchema(jdbc);
    JSONArray domainReports = new JSONArray();
    for (int i = 0; i < domains.size(); i++) {
      JSONObject domainInput = domains.getJSONObject(i);
      if (domainInput == null) {
        throw new IllegalArgumentException("Domain entry must be an object");
      }
      String domainId = requireNonBlank(domainInput.getString("domainId"), "domainId");
      JSONArray overrides = domainInput.getJSONArray("overrides");
      if (overrides == null) {
        throw new IllegalArgumentException("Domain overrides must be an array");
      }
      JSONArray slotReports = new JSONArray();
      transactions.executeWithoutResult(status -> {
        for (int j = 0; j < overrides.size(); j++) {
          JSONObject override = overrides.getJSONObject(j);
          if (override == null) {
            throw new IllegalArgumentException("Override entry must be an object");
          }
          String kind = requireNonBlank(override.getString("kind"), "kind");
          String modelId = requireNonBlank(override.getString("modelId"), "modelId");
          var agent = catalogByKind.get(kind);
          if (agent == null) {
            throw new IllegalArgumentException("Unknown ontology agent kind: " + kind);
          }
          JSONObject selection = JSONObject.of("modelId", modelId);
          int inserted = jdbc.update(
              "INSERT INTO ontology_agent_settings(domain_id,agent_id,model_selection,model_reference_migrated) "
                  + "VALUES(?,?::uuid,?::jsonb,true) ON CONFLICT(domain_id,agent_id) DO NOTHING",
              domainId,
              agent.id(),
              selection.toJSONString(JSONWriter.Feature.WriteMapNullValue));
          if (inserted > 0) {
            slotReports.add(JSONObject.of(
                "kind", kind,
                "agentId", agent.id(),
                "modelId", modelId,
                "status", "written"));
          } else {
            String existingModelId = readExistingModelId(domainId, agent.id());
            JSONObject preserved = new JSONObject();
            preserved.put("kind", kind);
            preserved.put("agentId", agent.id());
            preserved.put("requestedModelId", modelId);
            preserved.put("existingModelId", existingModelId);
            preserved.put("status", "preserved_existing");
            slotReports.add(preserved);
          }
        }
      });
      domainReports.add(JSONObject.of("domainId", domainId, "slots", slotReports));
    }
    return JSONObject.of("domains", domainReports);
  }

  private String readExistingModelId(String domainId, String agentId) {
    var rows = jdbc.queryForList(
        "SELECT model_selection FROM ontology_agent_settings WHERE domain_id=? AND agent_id=?::uuid",
        domainId,
        agentId);
    if (rows.isEmpty() || rows.getFirst().get("model_selection") == null) {
      return null;
    }
    JSONObject stored = JSON.parseObject(rows.getFirst().get("model_selection").toString());
    return stored == null ? null : stored.getString("modelId");
  }

  private static String requireNonBlank(String value, String field) {
    if (value == null || value.isBlank()) {
      throw new IllegalArgumentException(field + " must not be blank");
    }
    return value.trim();
  }
}
