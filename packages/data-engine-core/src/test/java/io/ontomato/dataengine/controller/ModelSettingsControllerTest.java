package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import io.ontomato.dataengine.service.sys.bean.UserDetail;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.alibaba.fastjson2.JSONObject;
import static io.ontomato.dataengine.service.authorization.AuthorizationService.*;
import static io.ontomato.dataengine.service.authorization.AuthorizationTypes.*;

import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationPolicies;
import io.ontomato.dataengine.service.authorization.AuthorizationStore;
import io.ontomato.dataengine.service.agent.*;
import io.ontomato.dataengine.service.identity.AgentExecutionSettings;
import io.ontomato.dataengine.service.identity.AgentExecutionIdentity;
import io.ontomato.dataengine.dao.VectorRebuildStateDao;
import io.ontomato.dataengine.service.ai.EmbeddingSelection;
import io.ontomato.dataengine.service.ai.EmbeddingService;
import io.ontomato.dataengine.service.vector.VectorRebuildService;
import io.ontomato.dataengine.service.vector.VectorRebuildTracker;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;

class ModelSettingsControllerTest {
  private final AgentRuntimeClient runtime = mock(AgentRuntimeClient.class);
  private final OntologyAgentAccess access = mock(OntologyAgentAccess.class);
  private final OntologyAgentModelSettings agents = mock(OntologyAgentModelSettings.class);
  private final ManagementRequestAccess management = mock(ManagementRequestAccess.class);
  private final AuthorizationService authorization = mock(AuthorizationService.class);
  private final RetrieverAccess retrieverAccess = new RetrieverAccess(authorization);
  private final VerifiedIdentity viewer = new VerifiedIdentity("verified-domain", "user", CredentialLimit.UNRESTRICTED);
  private final SubjectContext subject = new SubjectContext(viewer, null, null, null, null);

  private void permit(Verb verb, boolean allowed) {
    when(authorization.resolveSubject(viewer)).thenReturn(subject);
    when(authorization.decide(subject, new ObjectAccess(
        new ObjectTarget("verified-domain", Kind.AGENT, OntologyAgentStore.RETRIEVER), verb,
        new OwnerFacts(null, DefinitionState.PUBLISHED))))
        .thenReturn(new Decision(allowed, "OBJECT_FORBIDDEN", "Agent permission is required"));
  }
  private final ModelSettingsController controller = new ModelSettingsController(runtime, access, agents, retrieverAccess, management);

  private void identity() {
    var user = new UserDetail();
    user.setId("user");
    user.setDomainId("verified-domain");
    when(management.require(anyString())).thenReturn(user);
    when(access.authenticated(any())).thenReturn(new OntologyAgentAccess.Context(
        new OntologyAgentStore.Owner("user", "verified-domain"), null, null, null, "en", null, null));
  }

  @Test void modelUsageFormKeepsAnUnavailableReasoningLevelWhenTheDraftDefaultChanges() throws Exception {
    permit(Verb.VIEW, true);
    permit(Verb.EDIT, true);
    when(runtime.json("verified-domain", "model-settings", "/v1/models/settings", "GET", null, null))
        .thenReturn(JSONObject.parseObject("""
            {"models":{"chat":{"connection":"one","model":"chat","type":"chat"},
              "next":{"connection":"two","model":"next","type":"chat"}},"defaultModel":"chat",
              "descriptions":{"chat":{"levels":["high"]},"next":{"levels":["low"]}}}
            """));
    when(agents.list("verified-domain", true)).thenReturn(JSONObject.parseObject("""
        {"agents":[{"id":"retriever","kind":"retrieval","modelSelection":{"modelId":"chat"}}]}
        """));
    when(runtime.checkChatModelSelections("verified-domain", List.of(new AgentRuntimeClient.ChatModelSelection("next", null))))
        .thenReturn(List.of(new AgentRuntimeClient.ChatModelSelectionCheck(true, true)));
    var panel = new ModelUsagePanelReads((language, key) -> key);
    var draft = Map.of("defaultModel", "next", "defaultReasoningLevel", "high",
        "taskModels", Map.of("retrieval", "@default"), "taskReasoningLevels", Map.of("retrieval", "high"));
    var form = (JSONObject) controller.modelUsagePanelForm(panel).handler().read(subject,
        Map.of("primaryKey", "domain", "values", draft));
    var fields = form.getJSONArray("fields").toJavaList(JSONObject.class);
    for (var path : List.of("/defaultReasoningLevel", "/taskReasoningLevels/retrieval")) {
      var field = fields.stream().filter(candidate -> path.equals(candidate.getString("path"))).findFirst().orElseThrow();
      assertNotNull(field.getString("warning"));
      var choices = field.getJSONObject("control").getJSONArray("options").toJavaList(JSONObject.class);
      assertEquals(List.of("default", "low"), choices.stream().map(choice -> choice.getString("value")).toList());
    }
    assertEquals("high", form.getJSONObject("values").getJSONObject("taskReasoningLevels").getString("retrieval"));
    var invalid = assertThrows(io.ontomato.dataengine.service.OwnerRefusal.class,
        () -> controller.modelUsagePanelForm(panel).handler().read(subject,
            Map.of("primaryKey", "domain", "values", Map.of("taskModels", Map.of("retrieval", false)))));
    assertEquals("PANEL_READ_OWNER_RESPONSE_INVALID", invalid.code());
  }

  @Test void modelLibraryReadsReturnRecordsFromRuntimeFacts() throws Exception {
    when(runtime.json("verified-domain", "model-settings", "/v1/models/settings", "GET", null, null))
        .thenReturn(JSONObject.parseObject("""
            {
              "connections":{"api":{"provider":"openai","apiKey":"******1234"}},
              "models":{"chat":{"connection":"api","model":"upstream","type":"chat"}},
              "descriptions":{},"defaultModel":"chat","embeddingModel":null,
              "providers":{"openai":{"requiresApiBase":true,"supportsEmbeddings":false}},
              "defaultContextWindow":3072
            }
            """));
    var panel = new ModelLibraryPanelReads((language, key) -> key);
    var target = Map.<String, Object>of("primaryKey", "api");
    var record = (Map<?, ?>) controller.modelConnectionPanelRecord(panel).handler().read(subject, target);
    assertEquals(false, ((Map<?, ?>) record.get("outputs")).get("supportsEmbeddings"));
    assertEquals("incomplete", ((Map<?, ?>) record.get("fields")).get("status"));
    assertEquals(List.of(record), controller.modelConnectionPanelList(panel).handler().read(subject, Map.of()));
    var model = controller.modelEntryPanelRecord(panel).handler().read(subject, Map.of("primaryKey", "chat"));
    assertTrue(model.toString().contains("text=3K"));
    assertEquals("chat", ((Map<?, ?>) ((List<?>) controller.modelConnectionPanelModels(panel)
        .handler().read(subject, target)).getFirst()).get("primaryKey"));
    verify(management, times(4)).require(subject, "settings.models.read");
    assertFalse(record.toString().contains("******1234"));
  }

  @Test void modelOptionReadsReturnTheDomainDefaultAndResolveRequestedChoicesInOrder() throws Exception {
    when(runtime.json("verified-domain", "model-options", "/v1/models/options", "GET", null, null))
        .thenReturn(JSONObject.parseObject("""
            {"models":[{"name":"embed","type":"embedding"},{"name":"chat","type":"chat"}],"defaultModel":"chat"}
            """));
    var panel = new ModelOptionPanelReads((language, key) -> key);
    var items = ((JSONObject) controller.modelOptionPanelOptions(panel).handler().read(subject, Map.of())).getJSONArray("options");
    assertEquals(List.of("@default", "chat"), items.stream().map(item -> ((JSONObject) item).getString("primaryKey")).toList());
    assertNull(items.getJSONObject(0).get("value"));
    var selected = (JSONObject) controller.modelOptionPanelResolve(panel).handler().read(subject,
        Map.of("values", java.util.Arrays.asList("gone", " chat ", null, "chat")));
    var options = selected.getJSONArray("options");
    assertEquals(List.of("gone", "chat", "@default", "chat"),
        options.stream().map(item -> ((JSONObject) item).getString("primaryKey")).toList());
    assertTrue(options.getJSONObject(0).containsKey("unavailable"));
  }

  @Test void agentDefinitionFormsUseTheCurrentCreateViewEditAndExecutionIdentityFacts() {
    var roles = new RoleResolution(Set.of(), Set.of(), List.of(), Set.of(), Map.of(), true);
    var admin = new SubjectContext(viewer, roles, Map.of(), Set.of(), Set.of());
    var createGate = new Create(Kind.AGENT);
    var create = controller.agentDefinitionPanelCreateForm(authorization, mock(AgentExecutionSettings.class));
    when(authorization.decide(admin, createGate)).thenReturn(new Decision(true, null, null))
        .thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "Creation revoked"));
    assertEquals(JSONObject.of("canSetExecutionUser", true), create.handler().read(admin, Map.of()));
    assertEquals("Creation revoked",
        assertThrows(AgentHttpException.class, () -> create.handler().read(admin, Map.of())).getMessage());

    var form = controller.agentDefinitionPanelForm(authorization, mock(AgentExecutionSettings.class));
    var target = new ObjectTarget("verified-domain", Kind.AGENT, "local");
    var owner = new OwnerFacts("author", DefinitionState.PUBLISHED);
    var params = Map.<String, Object>of("primaryKey", "local", "ownerId", "author");
    when(authorization.decide(admin, new ObjectAccess(target, Verb.VIEW, owner)))
        .thenReturn(new Decision(true, null, null), new Decision(false, "OBJECT_FORBIDDEN", "View revoked"));
    when(authorization.decide(admin, new ObjectAccess(target, Verb.EDIT, owner))).thenReturn(new Decision(false, null, null));
    assertEquals(JSONObject.of("editable", false, "canSetExecutionUser", true), form.handler().read(admin, params));
    assertEquals("View revoked",
        assertThrows(AgentHttpException.class, () -> form.handler().read(admin, params)).getMessage());
    verifyNoInteractions(agents, runtime);
  }

  @Test void agentDefinitionFormReadsRetrieverFactsWithItsOwnViewAndEditPolicy() {
    permit(Verb.VIEW, true);
    permit(Verb.EDIT, false);
    when(agents.read("verified-domain", OntologyAgentStore.RETRIEVER))
        .thenReturn(JSONObject.of("id", OntologyAgentStore.RETRIEVER, "modelSelection", JSONObject.of("modelId", "owner-model")));
    var form = controller.agentDefinitionPanelForm(authorization, mock(AgentExecutionSettings.class));
    var facts = (JSONObject) form.handler().read(subject, Map.of("primaryKey", OntologyAgentStore.RETRIEVER));
    assertFalse(facts.getJSONObject("retriever").getBooleanValue("editable"));
    assertEquals("owner-model", facts.getJSONObject("retriever").getJSONObject("modelSelection").getString("modelId"));
    permit(Verb.VIEW, false);
    assertThrows(AgentHttpException.class, () -> form.handler().read(subject, Map.of("primaryKey", OntologyAgentStore.RETRIEVER)));
    verify(agents).read("verified-domain", OntologyAgentStore.RETRIEVER);
  }

  @Test void agentFormValidationUsesTheSameIdentityAndModelOwnersInOrder() throws Exception {
    var roles = new RoleResolution(Set.of(), Set.of(), List.of(), Set.of(), Map.of(), true);
    var admin = new SubjectContext(viewer, roles, Map.of(), Set.of(), Set.of());
    var executions = mock(AgentExecutionIdentity.class);
    var settings = new AgentExecutionSettings(executions, null, null);
    when(authorization.decide(admin, new Create(Kind.AGENT))).thenReturn(new Decision(true, null, null));
    when(executions.requireTarget("verified-domain", "invalid"))
        .thenThrow(new AgentHttpException(403, "EXECUTION_USER_INVALID", "Member no longer active"));
    var read = controller.agentDefinitionPanelCreateForm(authorization, settings);
    Map<String, Object> invalid = Map.of("validation",
        JSONObject.of("oldExecutionUserId", null, "executionUserId", "invalid", "modelId", "owner-model"));
    assertEquals(JSONObject.of("canSetExecutionUser", true, "executionError", "Member no longer active"),
        read.handler().read(admin, invalid));
    verifyNoInteractions(runtime);

    when(runtime.checkChatModelSelection("verified-domain", "owner-model", null)).thenCallRealMethod();
    when(runtime.checkChatModelSelections("verified-domain",
        List.of(new AgentRuntimeClient.ChatModelSelection("owner-model", null)))).thenCallRealMethod();
    var modelCheckRequest = Map.of("selections", List.of(JSONObject.of("modelId", "owner-model")));
    when(runtime.json("verified-domain", "agent-model-selection", "/v1/models/chat-selection/check", "POST", modelCheckRequest, null))
        .thenReturn(JSONObject.of("results", List.of(JSONObject.of("modelAllowed", true, "reasoningAllowed", true))));
    Map<String, Object> valid = Map.of("validation",
        JSONObject.of("oldExecutionUserId", null, "executionUserId", "member", "modelId", "owner-model"));
    assertEquals(JSONObject.of("canSetExecutionUser", true, "modelAllowed", true), read.handler().read(admin, valid));
    verify(executions).requireTarget("verified-domain", "member");
    verify(runtime).json("verified-domain", "agent-model-selection", "/v1/models/chat-selection/check", "POST", modelCheckRequest, null);
  }

  @Test void describesTheUnmodifiedDraftInTheVerifiedDomainAfterPermission() throws Exception {
    var converter = new org.springframework.http.converter.json.MappingJackson2HttpMessageConverter();
    var input = new org.springframework.mock.http.MockHttpInputMessage(
        """
        {"domainId":"other","model":{"additionalRequestParameters":{"thinking":{"budget":null},"stop":[false,null]}}}
        """.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    input.getHeaders().setContentType(MediaType.APPLICATION_JSON);
    @SuppressWarnings("unchecked")
    var draft = (Map<String, Object>) converter.read(Map.class, input);
    assertInstanceOf(Map.class, draft.get("model"));
    var model = (Map<?, ?>) draft.get("model");
    var patch = (Map<?, ?>) model.get("additionalRequestParameters");
    assertInstanceOf(List.class, patch.get("stop"));
    var result = JSONObject.of("preview", List.of(Map.of("after", Map.of("thinking", false))));
    when(runtime.json("verified-domain", "model-describe", "/v1/models/describe", "POST", draft, null))
        .thenReturn(result);
    var handler = controller.modelSettingsDescribe().handler();
    assertEquals(result, handler.read(subject, draft));
    var order = inOrder(management, runtime);
    order.verify(management).require(subject, "settings.models.test");
    order.verify(runtime).json(eq("verified-domain"), eq("model-describe"), eq("/v1/models/describe"),
        eq("POST"), same(draft), isNull());

    clearInvocations(runtime);
    doThrow(new ResponseStatusException(org.springframework.http.HttpStatus.FORBIDDEN))
        .when(management).require(subject, "settings.models.test");
    assertThrows(ResponseStatusException.class, () -> handler.read(subject, draft));
    verifyNoInteractions(runtime);
  }

  @Test void forwardsOnlyTheVerifiedDomainAndKeepsRuntimeErrors() throws Exception {
    identity();
    var vectorState = mock(VectorRebuildStateDao.class);
    var vectors = new VectorRebuildService();
    ReflectionTestUtils.setField(vectors, "stateDao", vectorState);
    ReflectionTestUtils.setField(vectors, "rebuildTracker", new VectorRebuildTracker());
    var embeddings = mock(EmbeddingService.class);
    when(embeddings.selection("verified-domain")).thenReturn(new EmbeddingSelection("old", 2));
    ReflectionTestUtils.setField(vectors, "embeddingService", embeddings);
    ReflectionTestUtils.setField(controller, "vectors", vectors);
    when(runtime.json(eq("verified-domain"), anyString(), eq("/v1/models/settings"), eq("PUT"), any(), isNull()))
        .thenThrow(new AgentHttpException(400, "INVALID_REQUEST", "Default references a missing model"));
    var mvc = MockMvcBuilders.standaloneSetup(controller).build();
    mvc.perform(post("/model-settings/save").header("X-Domain-Id", "attacker-domain")
        .contentType(MediaType.APPLICATION_JSON).content("{\"models\":{},\"connections\":{},\"defaultModel\":\"missing\"}"))
        .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    verify(runtime).json(eq("verified-domain"), anyString(), eq("/v1/models/settings"), eq("PUT"), any(), isNull());
    verify(vectorState, never()).save(anyString(), any());
  }

  @Test void optionsUseOnlyTheOwnersMinimalProjection() throws Exception {
    identity();
    when(runtime.json(eq("verified-domain"), anyString(), eq("/v1/models/options"), eq("GET"), isNull(), isNull()))
        .thenReturn(JSONObject.of("models", java.util.List.of(JSONObject.of("name", "qwen-main", "type", "chat")), "defaultModel", "qwen-main", "embeddingModel", null));
    MockMvcBuilders.standaloneSetup(controller).build().perform(get("/model-options"))
        .andExpect(status().isOk()).andExpect(jsonPath("$.data.models[0].name").value("qwen-main"))
        .andExpect(jsonPath("$.data.models[0].apiKeys").doesNotExist());
  }

  @Test void requiresCurrentIdentityBeforeReadingOptions() throws Exception {
    when(access.authenticated(any())).thenThrow(new AgentHttpException(401,"UNAUTHENTICATED","Current identity required"));
    MockMvcBuilders.standaloneSetup(controller).build().perform(get("/model-options"))
        .andExpect(status().isUnauthorized());
    verifyNoInteractions(runtime);
  }

  @Test void asyncTestKeepsTheSafeErrorCode() throws Exception {
    identity();
    when(runtime.testModel(eq("verified-domain"),any())).thenReturn(java.util.concurrent.CompletableFuture.failedFuture(
        new AgentHttpException(502,"MODEL_TEST_FAILED","Model test failed")));
    var mvc=MockMvcBuilders.standaloneSetup(controller).build();
    var result=mvc.perform(post("/model-settings/test").contentType(MediaType.APPLICATION_JSON).content("{\"model\":{}}"))
        .andExpect(request().asyncStarted()).andReturn();
    mvc.perform(asyncDispatch(result)).andExpect(status().isBadGateway()).andExpect(jsonPath("$.code").value("MODEL_TEST_FAILED"));
  }

  @Test void asyncTestReturnsTheRuntimeResult() throws Exception {
    identity();
    when(runtime.testModel(eq("verified-domain"),any())).thenReturn(java.util.concurrent.CompletableFuture.completedFuture(
        JSONObject.of("type","chat","content","pong")));
    var mvc=MockMvcBuilders.standaloneSetup(controller).build();
    var result=mvc.perform(post("/model-settings/test").contentType(MediaType.APPLICATION_JSON).content("{\"model\":{}}"))
        .andExpect(request().asyncStarted()).andReturn();
    mvc.perform(asyncDispatch(result)).andExpect(status().isOk())
        .andExpect(jsonPath("$.success").value(true)).andExpect(jsonPath("$.data.content").value("pong"));
  }

  @Test void retrieverModelReadRequiresViewAndReportsEditability() throws Exception {
    identity();
    var mvc = MockMvcBuilders.standaloneSetup(controller).build();
    permit(Verb.VIEW, false);
    mvc.perform(get("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER))
        .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("OBJECT_FORBIDDEN"));
    verifyNoInteractions(agents);

    permit(Verb.VIEW, true);
    permit(Verb.EDIT, false);
    when(agents.read("verified-domain", OntologyAgentStore.RETRIEVER))
        .thenReturn(JSONObject.of("id", OntologyAgentStore.RETRIEVER, "kind", "retrieval"));
    mvc.perform(get("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER).header("X-Domain-Id", "untrusted-domain"))
        .andExpect(status().isOk()).andExpect(jsonPath("$.data.id").value(OntologyAgentStore.RETRIEVER))
        .andExpect(jsonPath("$.data.editable").value(false));
    permit(Verb.EDIT, true);
    mvc.perform(get("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER))
        .andExpect(status().isOk()).andExpect(jsonPath("$.data.editable").value(true));
  }


  @Test void mvcModelReadExposesSystemLevelApplicationIdAsJsonNull() throws Exception {
    identity();
    when(jdbc.queryForList(anyString(), eq("verified-domain"), eq(OntologyAgentStore.RETRIEVER)))
        .thenReturn(java.util.List.of(java.util.Map.of("model_selection", "{\"modelId\":null}")));
    permit(Verb.VIEW, true);
    permit(Verb.EDIT, false);
    var service = new OntologyAgentModelSettings(jdbc, runtime);
    var mvc = MockMvcBuilders.standaloneSetup(new ModelSettingsController(runtime, access, service, retrieverAccess, management))
        .setMessageConverters(new org.springframework.http.converter.json.MappingJackson2HttpMessageConverter()).build();
    var result = mvc.perform(get("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.data.applicationId").value(org.hamcrest.Matchers.nullValue()))
        .andReturn();
    assertTrue(result.getResponse().getContentAsString().contains("\"applicationId\":null"), result.getResponse().getContentAsString());
  }

  @Test void panelCountContributesOnlyTheVisibleRetrieverWithoutReadingItsModelSettings() {
    var read = controller.agentDefinitionPanelCount();
    permit(Verb.VIEW, false);
    assertEquals(0, read.handler().read(subject, java.util.Map.of()));
    permit(Verb.VIEW, true);
    assertEquals(1, read.handler().read(subject, java.util.Map.of()));
    verifyNoInteractions(agents, runtime);
  }

  @Test void panelListContributesTheRetrieverOnlyWhenTheBatchSubjectMayViewIt() {
    var applications = mock(ApplicationCatalog.class);
    var names = Map.of("agents", "Agents", "ops", "Operations");
    when(applications.catalogueApplicationNames(eq(subject), any())).thenReturn(names);
    var read = controller.agentDefinitionPanelList(applications);
    permit(Verb.VIEW, false);
    var denied = (JSONObject) read.handler().read(subject, java.util.Map.of());
    assertTrue(denied.containsKey("retriever"));
    assertNull(denied.get("retriever"));
    assertEquals(names, denied.get("applicationNames"));
    verifyNoInteractions(agents, access, management);

    permit(Verb.VIEW, true);
    permit(Verb.EDIT, false);
    when(agents.read("verified-domain", OntologyAgentStore.RETRIEVER))
        .thenReturn(JSONObject.of("id", OntologyAgentStore.RETRIEVER, "modelSelection", JSONObject.of("modelId", "retriever-model")));
    var model = ((JSONObject) read.handler().read(subject, java.util.Map.of())).getJSONObject("retriever");
    assertEquals("retriever-model", model.getJSONObject("modelSelection").getString("modelId"));
    assertFalse(model.getBooleanValue("editable"));
    verify(agents).read("verified-domain", OntologyAgentStore.RETRIEVER);
    verifyNoInteractions(access, management, runtime);

    var directoryFailure = new IllegalStateException("Directory unavailable");
    when(applications.catalogueApplicationNames(eq(subject), any())).thenThrow(directoryFailure);
    assertSame(directoryFailure, assertThrows(IllegalStateException.class, () -> read.handler().read(subject, Map.of())));
  }

  @Test void panelRecordRequiresViewAndReadsSharingOnlyForEditorsOfTheStoredTarget() {
    var policies = mock(AuthorizationPolicies.class);
    var applications = mock(ApplicationCatalog.class);
    var read = controller.agentDefinitionPanelRecord(authorization, policies, applications);
    var id = "11111111-1111-4111-8111-111111111111";
    var parameters = Map.<String, Object>of("primaryKey", id, "ownerId", "stored-author", "applicationId", "agents");
    var target = new ObjectTarget("verified-domain", Kind.AGENT, id);
    var facts = new OwnerFacts("stored-author", DefinitionState.PUBLISHED);
    var view = new ObjectAccess(target, Verb.VIEW, facts);
    var edit = new ObjectAccess(target, Verb.EDIT, facts);
    when(authorization.decide(subject, view)).thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "View required"));

    var denied = assertThrows(AgentHttpException.class, () -> read.handler().read(subject, parameters));
    assertEquals("View required", denied.getMessage());
    verify(authorization, never()).decide(subject, edit);
    verifyNoInteractions(policies, applications);

    when(authorization.decide(subject, view)).thenReturn(new Decision(true, null, null));
    when(authorization.decide(subject, edit)).thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "Edit required"));
    when(applications.catalogueApplicationName(eq("agents"), eq(subject), any())).thenReturn("Agents");
    var readOnly = (JSONObject) read.handler().read(subject, parameters);
    assertFalse(readOnly.getBooleanValue("editable"));
    assertFalse(readOnly.containsKey("shared"));
    assertEquals("Agents", readOnly.getString("applicationName"));
    verifyNoInteractions(policies);

    when(authorization.decide(subject, edit)).thenReturn(new Decision(true, null, null));
    when(policies.agentAccess(subject, target, facts)).thenReturn(new AuthorizationPolicies.AgentAccess(true, List.of()));
    var edited = (JSONObject) read.handler().read(subject, parameters);
    assertTrue(edited.getBooleanValue("editable"));
    assertTrue(edited.getBooleanValue("shared"));
    assertEquals("Agents", edited.getString("applicationName"));
    verify(policies).agentAccess(subject, target, facts);
    verifyNoInteractions(agents, access, management, runtime);

    var refusal = new OwnerRefusal(null, "Application unavailable");
    when(applications.catalogueApplicationName(eq("agents"), eq(subject), any())).thenThrow(refusal);
    assertSame(refusal, assertThrows(OwnerRefusal.class, () -> read.handler().read(subject, parameters)));
    var invalid = Map.<String, Object>of("primaryKey", id, "ownerId", "stored-author", "applicationId", List.of("agents"));
    assertEquals(400, assertThrows(AgentHttpException.class, () -> read.handler().read(subject, invalid)).status());
  }

  @Test void panelRetrieverRecordUsesTheVerifiedDomainAndKeepsSharingSeparateFromTheModel() {
    var policies = mock(AuthorizationPolicies.class);
    var applications = mock(ApplicationCatalog.class);
    var read = controller.agentDefinitionPanelRecord(authorization, policies, applications);
    var id = OntologyAgentStore.RETRIEVER;
    var parameters = Map.<String, Object>of("primaryKey", id);
    permit(Verb.VIEW, false);
    assertThrows(AgentHttpException.class, () -> read.handler().read(subject, parameters));
    verifyNoInteractions(agents, policies);

    permit(Verb.VIEW, true);
    permit(Verb.EDIT, true);
    when(agents.read("verified-domain", id))
        .thenReturn(JSONObject.of("id", id, "modelSelection", JSONObject.of("modelId", "retriever-model")));
    when(policies.agentAccess(subject, new ObjectTarget("verified-domain", Kind.AGENT, id),
        new OwnerFacts(null, DefinitionState.PUBLISHED))).thenReturn(new AuthorizationPolicies.AgentAccess(false, List.of()));
    var result = (JSONObject) read.handler().read(subject, parameters);
    assertEquals(false, result.getBoolean("shared"));
    assertTrue(result.getJSONObject("retriever").getBooleanValue("editable"));
    assertFalse(result.getJSONObject("retriever").containsKey("shared"));
    assertFalse(result.containsKey("applicationName"));
    verify(agents).read("verified-domain", id);
    verifyNoInteractions(access, management, runtime, applications);
  }

  @Test void agentDeletionAvailabilityUsesOnlyEditOnTheStoredAgentInTheVerifiedDomain() {
    var read = controller.agentDefinitionDeleteAvailability(authorization);
    var id = "11111111-1111-4111-8111-111111111111";
    var parameters = Map.<String, Object>of("primaryKey", id, "ownerId", "stored-author");
    var edit = new ObjectAccess(new ObjectTarget("verified-domain", Kind.AGENT, id), Verb.EDIT,
        new OwnerFacts("stored-author", DefinitionState.PUBLISHED));
    when(authorization.decide(subject, edit)).thenReturn(
        new Decision(false, "OBJECT_FORBIDDEN", "Edit required"), new Decision(true, null, null));

    assertEquals(false, read.handler().read(subject, parameters));
    assertEquals(true, read.handler().read(subject, parameters));
    var invalid = Map.<String, Object>of("primaryKey", id, "ownerId", " ");
    assertEquals(400, assertThrows(AgentHttpException.class, () -> read.handler().read(subject, invalid)).status());
    verify(authorization, times(2)).decide(subject, edit);
    verifyNoMoreInteractions(authorization);
    verifyNoInteractions(agents, access, management, runtime);
  }

  @Test void panelAgentGrantsAndRowsKeepTheOwnerEditGateAndTheRetrieverViewPrerequisite() {
    var store = mock(AuthorizationStore.class);
    var policies = new AuthorizationPolicies(store, null, authorization, null, null, null, null, null);
    var read = controller.agentDefinitionPanelGrants(policies);
    var messages = mock(LangService.class);
    when(messages.get(anyString(), anyString())).thenAnswer(call -> Map.of(
        "panels.productCatalog.grantView", "View",
        "panels.productCatalog.application.grantUse", "Use",
        "panels.productCatalog.application.grantEdit", "Maintain",
        "panels.productCatalog.application.grantVerb", "Permission",
        "panels.productCatalog.application.grantDomain", "Domain members").get(call.getArgument(1)));
    var rows = controller.agentDefinitionPanelGrantRows(policies, messages);
    var id = "11111111-1111-4111-8111-111111111111";
    var facts = new OwnerFacts("stored-author", DefinitionState.PUBLISHED);
    var target = new ObjectTarget("verified-domain", Kind.AGENT, id);
    var params = Map.<String, Object>of("primaryKey", id, "ownerId", "stored-author");
    var edit = new ObjectAccess(target, Verb.EDIT, facts);

    when(authorization.decide(subject, edit)).thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "Edit required"));
    assertEquals(403, assertThrows(ResponseStatusException.class,
        () -> read.handler().read(subject, params)).getStatusCode().value());
    assertEquals(403, assertThrows(ResponseStatusException.class,
        () -> rows.handler().read(subject, params)).getStatusCode().value());
    verifyNoInteractions(store, messages);

    when(authorization.decide(subject, edit)).thenReturn(new Decision(true, null, null));
    when(store.domainPolicy("verified-domain")).thenReturn(new PolicyRef("member", "default", PolicyKind.OBJECT));
    var editor = new AgentPolicyGrant("team", "Team", Verb.EDIT);
    var viewer = new AgentPolicyGrant("viewers", "Viewers", Verb.VIEW);
    var operator = new AgentPolicyGrant("operators", "Operators", Verb.USE);
    when(store.objectGrants(target, Verb.USE, Set.of("default")))
        .thenReturn(List.of(new ObjectGrant("default", target, Verb.USE, null)));
    when(store.agentPolicyGrants(target)).thenReturn(List.of(
        new AgentPolicyGrant("default", "Members", Verb.USE), editor, viewer, operator));
    assertEquals(new AuthorizationPolicies.AgentAccess(true, List.of(editor, viewer, operator)), read.handler().read(subject, params));
    var className = "platform:AgentDefinition";
    var fieldLabels = Map.of("levelLabel", "Permission", "verbLabel", "Permission");
    assertEquals(List.of(
        Map.of("primaryKey", "team", "className", className, "label", "Team", "fieldLabels", fieldLabels,
            "fields", Map.of("policyId", "team", "level", "edit", "levelLabel", "Maintain", "verb", "edit", "verbLabel", "Maintain", "revocable", true),
            "tones", Map.of("levelLabel", "warning")),
        Map.of("primaryKey", "viewers", "className", className, "label", "Viewers", "fieldLabels", fieldLabels,
            "fields", Map.of("policyId", "viewers", "level", "view", "levelLabel", "View", "verb", "view", "verbLabel", "View", "revocable", true),
            "tones", Map.of("levelLabel", "info")),
        Map.of("primaryKey", "operators", "className", className, "label", "Operators", "fieldLabels", fieldLabels,
            "fields", Map.of("policyId", "operators", "level", "use", "levelLabel", "Use", "verb", "use", "verbLabel", "Use", "revocable", true),
            "tones", Map.of("levelLabel", "default")),
        Map.of("primaryKey", "domain", "className", className, "label", "Domain members",
            "fields", Map.of("level", "use", "levelLabel", "Use", "revocable", false))
    ), rows.handler().read(subject, params));
    verify(authorization, never()).decide(subject, new ObjectAccess(target, Verb.VIEW, facts));

    var retriever = new ObjectTarget("verified-domain", Kind.AGENT, OntologyAgentStore.RETRIEVER);
    var retrieverParams = Map.<String, Object>of("primaryKey", retriever.id());
    permit(Verb.VIEW, false);
    permit(Verb.EDIT, true);
    assertEquals(403, assertThrows(AgentHttpException.class, () -> read.handler().read(subject, retrieverParams)).status());
    assertEquals(403, assertThrows(AgentHttpException.class, () -> rows.handler().read(subject, retrieverParams)).status());
    verify(store, never()).agentPolicyGrants(retriever);

    permit(Verb.VIEW, true);
    when(store.agentPolicyGrants(retriever)).thenReturn(List.of(editor));
    assertEquals(new AuthorizationPolicies.AgentAccess(false, List.of(editor)), read.handler().read(subject, retrieverParams));
    verifyNoInteractions(agents, access, management, runtime);
  }

  @Test void modelingTasksRemainAvailableWithoutRetrieverView() throws Exception {
    identity();
    var mvc = MockMvcBuilders.standaloneSetup(controller).build();
    permit(Verb.VIEW, false);
    when(agents.list("verified-domain", false)).thenReturn(JSONObject.of("agents", java.util.List.of()));
    when(agents.save(eq("verified-domain"), eq(ActionCreationService.AGENT), any()))
        .thenReturn(JSONObject.of("id", ActionCreationService.AGENT));
    mvc.perform(get("/ontology/ai/agent-models")).andExpect(status().isOk());
    verify(agents).list("verified-domain", false);
    clearInvocations(authorization);
    mvc.perform(put("/ontology/ai/agent-models/" + ActionCreationService.AGENT)
        .contentType(MediaType.APPLICATION_JSON).content("{\"modelSelection\":{\"modelId\":null}}"))
        .andExpect(status().isOk());
    verifyNoInteractions(authorization);
  }

  @Test void retrieverModelWriteRequiresEditEvenWithView() throws Exception {
    identity();
    permit(Verb.VIEW, true);
    permit(Verb.EDIT, false);
    MockMvcBuilders.standaloneSetup(controller).build()
        .perform(put("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER)
            .contentType(MediaType.APPLICATION_JSON).content("{\"modelSelection\":{\"modelId\":null}}"))
        .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("OBJECT_FORBIDDEN"));
    verifyNoInteractions(agents);
  }

  private final JdbcTemplate jdbc = mock(JdbcTemplate.class);

  private MockMvc selectionMvc(String storedSelection) throws Exception {
    identity();
    when(runtime.checkChatModelSelection("verified-domain", "alt1", "low"))
        .thenReturn(new AgentRuntimeClient.ChatModelSelectionCheck(true, true));
    when(runtime.checkChatModelSelection("verified-domain", null, "high"))
        .thenReturn(new AgentRuntimeClient.ChatModelSelectionCheck(true, false));
    when(runtime.checkChatModelSelection("verified-domain", "missing", null))
        .thenReturn(new AgentRuntimeClient.ChatModelSelectionCheck(false, true));
    when(jdbc.queryForList(anyString(), eq("verified-domain"), eq(OntologyAgentStore.RETRIEVER)))
        .thenReturn(java.util.List.of(java.util.Map.of("model_selection", storedSelection)));
    permit(Verb.EDIT, true);
    // Exercise MVC deserialization and the real selection service, mocking only its dependencies.
    var service = new OntologyAgentModelSettings(jdbc, runtime);
    return MockMvcBuilders.standaloneSetup(new ModelSettingsController(runtime, access, service, retrieverAccess, management)).build();
  }

  @Test void mvcSavesAnExistingModelUsingTheVerifiedDomain() throws Exception {
    selectionMvc("{\"modelId\":\"alt1\",\"reasoningLevel\":\"low\"}")
        .perform(put("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER)
            .header("X-Domain-Id", "untrusted-domain")
            .contentType(MediaType.APPLICATION_JSON).content("{\"modelSelection\":{\"modelId\":\"alt1\",\"reasoningLevel\":\"low\"}}"))
        .andExpect(status().isOk()).andExpect(jsonPath("$.data.modelSelection.modelId").value("alt1"))
        .andExpect(jsonPath("$.data.modelSelection.reasoningLevel").value("low"));
    var saved = ArgumentCaptor.forClass(String.class);
    verify(jdbc).update(anyString(), eq("verified-domain"), eq(OntologyAgentStore.RETRIEVER), saved.capture());
    assertEquals("alt1", JSONObject.parseObject(saved.getValue()).getString("modelId"));
    assertEquals("low", JSONObject.parseObject(saved.getValue()).getString("reasoningLevel"));
  }

  @Test void mvcSavesNullAsTheDomainDefault() throws Exception {
    selectionMvc("{\"modelId\":null}")
        .perform(put("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER)
            .contentType(MediaType.APPLICATION_JSON).content("{\"modelSelection\":{\"modelId\":null}}"))
        .andExpect(status().isOk()).andExpect(jsonPath("$.data.modelSelection.modelId").value(org.hamcrest.Matchers.nullValue()));
    var saved = ArgumentCaptor.forClass(String.class);
    verify(jdbc).update(anyString(), eq("verified-domain"), eq(OntologyAgentStore.RETRIEVER), saved.capture());
    assertTrue(JSONObject.parseObject(saved.getValue()).containsKey("modelId"), saved.getValue());
    assertNull(JSONObject.parseObject(saved.getValue()).getString("modelId"), saved.getValue());
    assertFalse(JSONObject.parseObject(saved.getValue()).containsKey("reasoningLevel"));
    verifyNoInteractions(runtime);
  }

  @Test void mvcRejectsUnsupportedReasoningForTheDomainDefaultBeforeWriting() throws Exception {
    selectionMvc("{\"modelId\":null}")
        .perform(put("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER)
            .contentType(MediaType.APPLICATION_JSON)
            .content("{\"modelSelection\":{\"modelId\":null,\"reasoningLevel\":\"high\"}}"))
        .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    verifyNoInteractions(jdbc);
  }

  @Test void mvcRejectsAMissingModelBeforeWriting() throws Exception {
    selectionMvc("{\"modelId\":null}")
        .perform(put("/ontology/ai/agent-models/" + OntologyAgentStore.RETRIEVER)
            .contentType(MediaType.APPLICATION_JSON).content("{\"modelSelection\":{\"modelId\":\"missing\"}}"))
        .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    verifyNoInteractions(jdbc);
  }

  @Test void mvcRejectsAnUnknownAgentBeforeReadingModels() throws Exception {
    selectionMvc("{\"modelId\":null}")
        .perform(put("/ontology/ai/agent-models/00000000-0000-4000-8000-000000000000")
            .contentType(MediaType.APPLICATION_JSON).content("{\"modelSelection\":{\"modelId\":\"alt1\"}}"))
        .andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value("NOT_FOUND"));
    verifyNoInteractions(jdbc, runtime);
  }

  @Test void mvcModelTestPreservesTheDraftTimeoutThroughDeserialization() throws Exception {
    identity();
    var transport = mock(java.net.http.HttpClient.class);
    @SuppressWarnings("unchecked")
    var response = (java.net.http.HttpResponse<String>) mock(java.net.http.HttpResponse.class);
    when(response.statusCode()).thenReturn(200);
    when(response.body()).thenReturn("{\"content\":\"connected\"}");
    when(transport.sendAsync(any(java.net.http.HttpRequest.class), org.mockito.ArgumentMatchers.<java.net.http.HttpResponse.BodyHandler<String>>any()))
        .thenReturn(java.util.concurrent.CompletableFuture.completedFuture(response));
    var client = new AgentRuntimeClient("http://runtime.invalid", "fixture-host-token", "http://ontology.invalid");
    ReflectionTestUtils.setField(client, "http", transport);
    var mvc = MockMvcBuilders.standaloneSetup(new ModelSettingsController(client, access, agents, retrieverAccess, management)).build();
    var result = mvc.perform(post("/model-settings/test").contentType(MediaType.APPLICATION_JSON)
        .content("{\"model\":{\"type\":\"chat\",\"timeoutSeconds\":25,\"maxRetries\":0}}"))
        .andExpect(request().asyncStarted()).andReturn();
    mvc.perform(asyncDispatch(result)).andExpect(status().isOk()).andExpect(jsonPath("$.data.content").value("connected"));
    var sent = org.mockito.ArgumentCaptor.forClass(java.net.http.HttpRequest.class);
    verify(transport).sendAsync(sent.capture(), org.mockito.ArgumentMatchers.<java.net.http.HttpResponse.BodyHandler<String>>any());
    assertEquals(java.time.Duration.ofSeconds(35), sent.getValue().timeout().orElseThrow());
  }
}
