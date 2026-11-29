package io.ontomato.dataengine.service.agent;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.RuntimeCodeClient;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient.SkillVersion;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class OntologyAgentDefinitionsTest {
  private final AgentRuntimeClient runtime = mock(AgentRuntimeClient.class);
  private final RuntimeCodeClient code = mock(RuntimeCodeClient.class);
  private final OntologyAgentModelSettings models = mock(OntologyAgentModelSettings.class);
  private final OntologyAgentDefinitions definitions = new OntologyAgentDefinitions(runtime, code, models);
  private final List<List<Map<String, String>>> publications = new ArrayList<>();

  @BeforeEach
  void setup() throws Exception {
    String digest = "a".repeat(64);
    when(code.registerSkill()).thenReturn(new SkillVersion(RuntimeCodeClient.SKILL, digest));
    when(runtime.publishSkill(anyString(), anyMap(), anyList()))
        .thenAnswer(
            call -> {
              publications.add(call.getArgument(2));
              return new SkillVersion(call.getArgument(1), digest);
            });
  }

  private static List<String> names(List<SkillVersion> skills) {
    return skills.stream().map(skill -> skill.skill().get("name").toString()).toList();
  }

  @Test
  void retrievalPublishesOntologyQueryAndDataRetrieval() throws Exception {
    var skills = definitions.publish();

    assertEquals(List.of("ontology-query", "data-retrieval"), names(skills));
    assertEquals(1, publications.size());
    var paths = publications.getFirst().stream().map(file -> file.get("path")).toList();
    assertEquals(
        List.of(
            "SKILL.md",
            "scripts/dataset.mjs",
            "references/query-package.md"),
        paths);
  }

  @Test
  void generationAgentsUseOntologyQueryAndTheirGenerationSkill() throws Exception {
    assertEquals(
        List.of("ontology-query", "ontology-generation"), names(definitions.publishGeneration()));
    assertEquals(
        List.of("ontology-query", "metricview-generation"), names(definitions.publishMetricView()));
    assertEquals(
        List.of("ontology-query", "ontology-generation"), names(definitions.publishActionCreation()));
  }

  @Test
  void agentDefinitionsMarkOnlyTheirOwnPreloadSkills() {
    when(models.selection(eq("d"), anyString())).thenReturn(JSONObject.of("modelId", null));
    var retrieval = definitions.definition("d", "en", 1000, List.of(
        new SkillVersion(RuntimeCodeClient.SKILL, "a".repeat(64)),
        new SkillVersion(OntologyAgentDefinitions.DATASET_SKILL, "b".repeat(64))));
    var retrievalSkills = retrieval.getList("skills", SkillVersion.class);
    assertTrue(retrievalSkills.get(0).preload());
    assertTrue(retrievalSkills.get(1).preload());
    assertFalse(retrieval.containsKey("openingKnowledgeLimit"));

    var generationSkills = List.of(
        new SkillVersion(OntologyAgentDefinitions.DATASET_SKILL, "a".repeat(64)),
        new SkillVersion(OntologyAgentDefinitions.GENERATION_SKILL, "b".repeat(64)));
    var generation = definitions.generation("d", "action", "prompt", "en", 1000, generationSkills)
        .getList("skills", SkillVersion.class);
    assertFalse(generation.get(0).preload());
    assertTrue(generation.get(1).preload());

    var metric = definitions.metricView("d", "prompt", "en", 1000,
        List.of(new SkillVersion(OntologyAgentDefinitions.METRICVIEW_SKILL, "c".repeat(64))))
        .getList("skills", SkillVersion.class);
    assertTrue(metric.getFirst().preload());
    assertFalse(definitions.generation("d", "action", "prompt", "en", 1000, generationSkills)
        .getString("systemPrompt").contains("name: ontology-generation"));
  }

  @Test
  void openingPromptIncludesCompleteDslObjectsAcceptedByTheQueryEntry() {
    when(models.selection(eq("d"), anyString())).thenReturn(new JSONObject());
    var permission = new UserDataPermission();
    permission.setFullData(true);
    var access = new QueryAccessService.Access(
        new QueryAccessService.GrantUser("reader", "d"), permission, null, null, null);
    var admin = mock(AdminService.class);
    when(admin.getJSONRule("d")).thenReturn(Map.of(
        "classDef", List.of(
            JSONObject.of("className", "person", "attrs", List.of()),
            JSONObject.of("className", "department", "attrs", List.of()),
            JSONObject.of("className", "/Record", "attrs", List.of(
                JSONObject.of("name", "metrics", "type", "bucket"))),
            JSONObject.of("className", "/Collection", "attrs", List.of())),
        "relationship_rule", JSONObject.of(
            "belongs_to", JSONObject.of("fromclass", "person", "toclass", "department"),
            "record_collection", JSONObject.of("fromclass", "/Record", "toclass", "/Collection"))));
    var queries = new OntologyQueryService(admin, null, null, null);
    var prompt = definitions.definition("d", "en", 1000, List.of()).getString("systemPrompt");
    var examples = Pattern.compile("```json\\R((?s:.*?))\\R```").matcher(prompt).results()
        .map(match -> JSONObject.parseObject(match.group(1))).toList();

    assertEquals(4, examples.size());
    examples.forEach(example -> queries.validateQuery(example, access));
  }

}
