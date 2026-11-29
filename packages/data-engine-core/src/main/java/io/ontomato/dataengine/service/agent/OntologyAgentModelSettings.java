package io.ontomato.dataengine.service.agent;

import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import jakarta.annotation.PostConstruct;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** Ontology owns the selection of its concrete agents; runtime owns the model library. */
@Service
public class OntologyAgentModelSettings {
  private final JdbcTemplate jdbc;
  private final AgentRuntimeClient runtime;

  public OntologyAgentModelSettings(JdbcTemplate jdbc, AgentRuntimeClient runtime) {
    this.jdbc = jdbc;
    this.runtime = runtime;
  }

  @PostConstruct
  public void initialize() {
    jdbc.execute("CREATE TABLE IF NOT EXISTS ontology_agent_settings (domain_id text NOT NULL, agent_id uuid NOT NULL, model_selection jsonb NOT NULL, PRIMARY KEY(domain_id,agent_id))");
    jdbc.execute("ALTER TABLE ontology_agent_settings ADD COLUMN IF NOT EXISTS model_reference_migrated boolean NOT NULL DEFAULT false");
    jdbc.execute("ALTER TABLE ontology_agent_settings ALTER COLUMN model_reference_migrated SET DEFAULT true");
  }

  public record Agent(String id, String kind, String name) {}

  public List<Agent> catalog() {
    var agents = new ArrayList<Agent>();
    agents.add(new Agent(OntologyAgentStore.RETRIEVER, "retrieval", "Data retrieval"));
    agents.add(new Agent(ActionCreationService.AGENT, "actionCreation", "Action creation conversation"));
    for (String kind : OntologyGenerationService.KINDS.stream().sorted().toList())
      agents.add(new Agent(OntologyGenerationService.agentId(kind), kind, "Generate " + kind));
    return agents;
  }

  private Agent agent(String id) {
    return catalog().stream().filter(item -> item.id().equals(id)).findFirst().orElseThrow(AgentHttpException::missing);
  }

  public JSONObject selection(String domain, String agent) {
    var rows = jdbc.queryForList("SELECT model_selection FROM ontology_agent_settings WHERE domain_id=? AND agent_id=?::uuid", domain, agent);
    return rows.isEmpty() ? JSONObject.of("modelId", null)
        : JSONObject.parseObject(rows.getFirst().get("model_selection").toString());
  }

  private JSONObject view(String domain, Agent agent) {
    return JSONObject.of("id", agent.id(), "kind", agent.kind(), "name", agent.name(),
        "applicationId", null, "modelSelection", selection(domain, agent.id()));
  }

  public JSONObject list(String domain, boolean retrieverVisible) {
    return JSONObject.of("agents", catalog().stream()
        .filter(agent -> retrieverVisible || !OntologyAgentStore.RETRIEVER.equals(agent.id()))
        .map(agent -> view(domain, agent)).toList());
  }

  public JSONObject read(String domain, String id) {
    return view(domain, agent(id));
  }

  public JSONObject save(String domain, String id, JSONObject input) throws Exception {
    var agent = agent(id);
    AgentJson.fields(input, "modelSelection");
    Object raw = input.get("modelSelection");
    if (!(raw instanceof Map<?, ?> fields)) throw AgentHttpException.invalid("modelSelection must be an object");
    var selection = input.getJSONObject("modelSelection");
    AgentJson.fields(selection, "modelId", "reasoningLevel");
    Object value = fields.get("modelId");
    if (value != null && (!(value instanceof String name) || name.isBlank()))
      throw AgentHttpException.invalid("modelId must be a nonempty string or null");
    String model = value == null ? null : ((String) value).trim();
    Object level = fields.get("reasoningLevel");
    if (fields.containsKey("reasoningLevel") && !(level instanceof String))
      throw AgentHttpException.invalid("reasoningLevel must be a string");
    boolean needsLevels = level != null && !"default".equals(level);
    if (model != null || needsLevels) {
      var options = runtime.json(domain, "agent-model-selection", "/v1/models/options", "GET", null, null);
      String name = model == null ? options.getString("defaultModel") : model;
      var option = options.getJSONArray("models").stream()
          .map(JSONObject.class::cast)
          .filter(item -> "chat".equals(item.getString("type")) && item.getString("name").equals(name))
          .findFirst();
      if (model != null && option.isEmpty())
        throw AgentHttpException.invalid("The selected model does not exist in this domain");
      if (needsLevels && option.map(item -> item.getJSONArray("levels")).filter(levels -> levels.contains(level)).isEmpty())
        throw AgentHttpException.invalid("The selected model does not support this reasoning level");
    }
    selection.put("modelId", model);
    jdbc.update("INSERT INTO ontology_agent_settings(domain_id,agent_id,model_selection) VALUES(?,?::uuid,?::jsonb) ON CONFLICT(domain_id,agent_id) DO UPDATE SET model_selection=EXCLUDED.model_selection,model_reference_migrated=true",
        domain, id, selection.toJSONString(JSONWriter.Feature.WriteMapNullValue));
    return view(domain, agent);
  }
}
