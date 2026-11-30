package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerFieldRefusal;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import java.util.function.Supplier;
import io.ontomato.dataengine.service.scheduling.OntologyScheduleReferences;
import io.ontomato.dataengine.util.CodeHashUtil;
import io.ontomato.dataengine.util.SystemUtils;
import io.ontomato.dataengine.util.ZipBundleUtil;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import io.ontomato.dataengine.service.authorization.AuthorizationService.CredentialLimit;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

/** The action owner names its own business refusals; execution failures keep no code. */
class ActionRefusalTest {
  private static final String CODE = "# ontomato-python:2\nprint('ok')";

  private final ActionServiceImpl service = new ActionServiceImpl();
  private final ActionDao actionDao = mock(ActionDao.class);
  private final FunctionDao functionDao = mock(FunctionDao.class);
  private final LangService langService = mock(LangService.class);
  private final OntologyGenerationService generationService = mock(OntologyGenerationService.class);
  private final OntologyScheduleReferences scheduledReferences = mock(OntologyScheduleReferences.class);

  @BeforeEach
  void setup() {
    OntologyAgentStore store = mock(OntologyAgentStore.class);
    when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
    ReflectionTestUtils.setField(service, "store", store);
    ReflectionTestUtils.setField(service, "authorization", mock(ActionAuthorization.class));
    ReflectionTestUtils.setField(service, "actionDao", actionDao);
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    ReflectionTestUtils.setField(service, "langService", langService);
    ReflectionTestUtils.setField(service, "generationService", generationService);
    ReflectionTestUtils.setField(service, "scheduledReferences", scheduledReferences);
    when(langService.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
    when(scheduledReferences.referencesAction(anyString())).thenReturn(false);
  }

  @Test
  void refusesPublicationThroughSaveBeforeWriting() {
    var submitted = action(null, Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    var refusal = assertThrows(OwnerFieldRefusal.class, () -> service.save(submitted, null, new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner("author", "domain-a"), "en"));
    assertEquals("ACTION_STATUS_INVALID", refusal.code());
    verifyNoInteractions(actionDao, functionDao, generationService);
  }

  @Test
  void zipImportReportsTheActionAndInvalidStatusAndSavesTheValidAction() throws Exception {
    var invalid = action("invalid", Action.ORIGIN_USER, "DELETED");
    var published = action("published", Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    byte[] bundle = ZipBundleUtil.zip("actions.json", JSON.toJSONBytes(List.of(invalid, published)));

    JSONObject result;
    try (var system = mockStatic(SystemUtils.class)) {
      system.when(SystemUtils::getCurUser).thenReturn(new QueryAccessService.GrantUser("author", "domain-a"));
      result = service.importActions(bundle, "en");
    }

    assertFalse(result.getBooleanValue("success"));
    assertEquals(1, result.getIntValue("successCount"));
    assertEquals(1, result.getIntValue("failureCount"));
    var failed = result.getJSONArray("failures").getJSONObject(0);
    assertEquals(0, failed.getIntValue("index"));
    assertEquals("invalid", failed.getString("id"));
    assertTrue(failed.getString("message").contains("received \"DELETED\""));
    verify(actionDao).saveWithFunction(
        argThat(saved -> "published".equals(saved.getId()) && Action.STATUS_PUBLISHED.equals(saved.getStatus())),
        eq("en"));
    verify(actionDao, times(1)).saveWithFunction(any(), anyString());
  }

  @Test
  void domainRestoreRejectsAnUnknownStatusBeforeWriting() {
    var submitted = action("a1", Action.ORIGIN_USER, "DELETED");

    var refusal = assertThrows(OwnerFieldRefusal.class,
        () -> service.insertDomainConfig(submitted, null, null, "en"));

    assertEquals("ACTION_STATUS_INVALID", refusal.code());
    assertEquals("/status", refusal.errors().getFirst().get("field").asText());
    verifyNoInteractions(actionDao, functionDao, generationService);
  }

  @Test
  void domainRestoreRejectsAReadFunctionBeforeWriting() {
    var submitted = action("a1", Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    submitted.getFunction().setOperation(Function.OPERATION_READ);

    var refusal = assertThrows(OwnerFieldRefusal.class,
        () -> service.insertDomainConfig(submitted, null, null, "en"));

    assertEquals("ACTION_FUNCTION_INVALID", refusal.code());
    assertEquals("/function", refusal.errors().getFirst().get("field").asText());
    verifyNoInteractions(actionDao, functionDao, generationService);
  }

  @Test
  void domainRestoreRejectsAFunctionFromAnotherDomainBeforeWriting() {
    var submitted = action("a1", Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    submitted.getFunction().setDomainId("domain-b");

    var refusal = assertThrows(OwnerFieldRefusal.class,
        () -> service.insertDomainConfig(submitted, null, null, "en"));

    assertEquals("ACTION_FUNCTION_INVALID", refusal.code());
    assertEquals("/function", refusal.errors().getFirst().get("field").asText());
    verifyNoInteractions(actionDao, functionDao, generationService);
  }

  @Test
  void domainRestoreUsesTheOwnersDefinitionValidation() {
    var dao = new ActionDao();
    var jdbc = mock(JdbcTemplate.class);
    ReflectionTestUtils.setField(dao, "jdbcTemplate", jdbc);
    ReflectionTestUtils.setField(service, "actionDao", dao);
    var submitted = action("a1", Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    submitted.setApprovalMode("unknown");

    var refusal = assertThrows(OwnerFieldRefusal.class,
        () -> service.insertDomainConfig(submitted, null, null, "en"));

    assertEquals("ACTION_DEFINITION_INVALID", refusal.code());
    assertEquals("/approvalMode", refusal.errors().getFirst().get("field").asText());
    verifyNoInteractions(jdbc);
  }

  @Test
  void domainRestoreReportsAnOccupiedActionIdAtTheIdField() {
    var dao = new ActionDao();
    var jdbc = mock(JdbcTemplate.class);
    ReflectionTestUtils.setField(dao, "jdbcTemplate", jdbc);
    ReflectionTestUtils.setField(service, "actionDao", dao);
    when(jdbc.update(anyString(), any(Object[].class))).thenReturn(0);
    var submitted = action("occupied", Action.ORIGIN_USER, Action.STATUS_PENDING_REVIEW);

    var refusal = assertThrows(OwnerFieldRefusal.class,
        () -> service.insertDomainConfig(submitted, null, null, "en"));

    assertEquals("ACTION_ID_CONFLICT", refusal.code());
    assertEquals("/id", refusal.errors().getFirst().get("field").asText());
  }

  @Test
  void refusesToModifyASystemAction() {
    Action stored = action("a1", Action.ORIGIN_SYSTEM, Action.STATUS_PENDING_REVIEW);
    when(actionDao.queryById("a1")).thenReturn(new Object[] {stored, "f-a1"});

    OwnerRefusal error = assertThrows(OwnerRefusal.class,
        () -> service.save(action("a1", Action.ORIGIN_USER, Action.STATUS_PENDING_REVIEW), null, new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner("author", "domain-a"), "en"));

    assertEquals("ACTION_SYSTEM", error.code());
    assertEquals("Action.cannotModifySystem", error.getMessage());
  }

  @Test
  void renamingAPublishedActionPreservesItsPublicationAndExplanation() throws Exception {
    Action stored = action("a1", Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    stored.setCodeSegments(JSONArray.of(JSONObject.of("id", "compute")));
    stored.setCodeHash(FunctionPackage.hash(stored.getFunction().getFiles()));
    stored.setExplanationVersion(Function.EXPLANATION_VERSION);
    stored.setReviewedBy("reviewer");
    when(actionDao.queryById("a1")).thenReturn(new Object[] {stored, "f-a1"});
    when(functionDao.queryById("f-a1")).thenReturn(stored.getFunction());
    when(actionDao.saveDraft(any(), eq("en"))).thenAnswer(call -> call.getArgument(0));

    Action submitted = action("a1", Action.ORIGIN_USER, null);
    submitted.setName("Approve the order");
    Action saved = service.save(submitted, null, new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner("author", "domain-a"), "en");

    assertEquals("Approve the order", saved.getName());
    assertEquals(Action.STATUS_PUBLISHED, saved.getStatus());
    assertEquals(stored.getCodeHash(), saved.getCodeHash());
    assertEquals("reviewer", saved.getReviewedBy());
    verify(actionDao).saveDraft(argThat(item -> Action.STATUS_PUBLISHED.equals(item.getStatus())), eq("en"));
  }

  @Test
  void refusesToChangeTheCodeOfAPublishedAction() {
    Action stored = action("a1", Action.ORIGIN_USER, Action.STATUS_PUBLISHED);
    stored.getFunction().setFiles(List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, "# ontomato-python:2\nprint('old')")));
    when(actionDao.queryById("a1")).thenReturn(new Object[] {stored, "f-a1"});
    when(functionDao.queryById("f-a1")).thenReturn(stored.getFunction());
    Action submitted = action("a1", Action.ORIGIN_USER, Action.STATUS_PENDING_REVIEW);
    submitted.getFunction().setFiles(List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, "# ontomato-python:2\nprint('new')")));

    OwnerFieldRefusal error = assertThrows(OwnerFieldRefusal.class,
        () -> service.save(submitted, null, new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner("author", "domain-a"), "en"));

    assertEquals("ACTION_PUBLISHED_FROZEN", error.code());
    assertEquals("Action.publishedIsFrozen", error.getMessage());
    assertEquals("/function/files", error.errors().get(0).get("field").asText());
    assertEquals("invalid_object", error.errors().get(0).get("code").asText());
    JSONObject envelope = new JSONObject();
    error.writeTo(envelope);
    assertFalse(envelope.getBooleanValue("success"));
    assertEquals("ACTION_PUBLISHED_FROZEN", envelope.getString("code"));
    @SuppressWarnings("unchecked")
    List<ObjectNode> envelopeErrors = (List<ObjectNode>) envelope.get("errors");
    assertEquals("/function/files", envelopeErrors.get(0).get("field").asText());
  }

  @Test
  void refusesToDeleteAnActionReferencedByAScheduledTask() {
    when(scheduledReferences.referencesAction("a1")).thenReturn(true);
    when(actionDao.queryById("a1")).thenReturn(new Object[] {action("a1", Action.ORIGIN_USER, Action.STATUS_PUBLISHED), "f-a1"});

    OwnerRefusal error = assertThrows(OwnerRefusal.class, () -> service.delete("a1", "en", new io.ontomato.dataengine.service.QueryAccessService.GrantUser("author", "domain-a")));

    assertEquals("ACTION_REFERENCED", error.code());
    assertEquals("Action is referenced by a scheduled task", error.getMessage());
    verify(actionDao, never()).delete("a1");
  }

  @Test
  void refusesToDeleteASystemAction() {
    Action stored = action("a1", Action.ORIGIN_SYSTEM, Action.STATUS_PENDING_REVIEW);
    when(actionDao.queryById("a1")).thenReturn(new Object[] {stored, "f-a1"});

    var sameDomain = new SubjectContext(new VerifiedIdentity("domain-a", "author", CredentialLimit.UNRESTRICTED),
        null, Map.of(), Set.of(), Set.of());
    var otherDomain = new SubjectContext(new VerifiedIdentity("domain-b", "author", CredentialLimit.UNRESTRICTED),
        null, Map.of(), Set.of(), Set.of());
    assertEquals("Action.cannotDeleteSystem", service.deleteRefusal("a1", "en", sameDomain));
    assertEquals("ACTION_NOT_FOUND", assertThrows(OwnerRefusal.class,
        () -> service.deleteRefusal("a1", "en", otherDomain)).code());
    OwnerRefusal error = assertThrows(OwnerRefusal.class, () -> service.delete("a1", "en", new io.ontomato.dataengine.service.QueryAccessService.GrantUser("author", "domain-a")));

    assertEquals("ACTION_SYSTEM", error.code());
    assertEquals("Action.cannotDeleteSystem", error.getMessage());
  }

  @Test
  void refusesAnInvalidDefinitionBeforeExplaining() {
    Action draft = action("new", Action.ORIGIN_USER, Action.STATUS_PENDING_REVIEW);
    draft.setId(null);
    draft.getFunction().setId(null);
    doThrow(new OwnerFieldRefusal("ACTION_DEFINITION_INVALID", "/target", "invalid_object",
        "Action.target.className requires one primary key: /Order"))
        .when(actionDao).saveDraft(any(), eq("en"));

    OwnerFieldRefusal error = assertThrows(OwnerFieldRefusal.class,
        () -> service.save(draft, null, new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner("author", "domain-a"), "en"));

    assertEquals("ACTION_DEFINITION_INVALID", error.code());
    assertEquals("Action.target.className requires one primary key: /Order", error.getMessage());
    assertEquals("/target", error.errors().get(0).get("field").asText());
    assertEquals("invalid_object", error.errors().get(0).get("code").asText());
    verifyNoInteractions(generationService);

  }

  @Test
  void refusesAnEmptyFunctionAtTheFunctionField() {
    Action draft = action("new", Action.ORIGIN_USER, Action.STATUS_PENDING_REVIEW);
    draft.setId(null);
    draft.setFunction(null);

    OwnerFieldRefusal error = assertThrows(OwnerFieldRefusal.class,
        () -> service.save(draft, null, new io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner("author", "domain-a"), "en"));

    assertEquals("ACTION_FUNCTION_INVALID", error.code());
    assertEquals("Function.cannotBeEmpty", error.getMessage());
    assertEquals("/function", error.errors().get(0).get("field").asText());
    assertEquals("required", error.errors().get(0).get("code").asText());
  }

  private static Action action(String id, String origin, String status) {
    Function function = new Function();
    function.setId("f-" + id);
    function.setName("Write order");
    function.setOrigin(Function.ORIGIN_USER);
    function.setOperation(Function.OPERATION_WRITE);
    function.setDomainId("domain-a");
    function.setFiles(List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, CODE)));
    function.setParameters(new ArrayList<>());
    ReturnDef returnDef = new ReturnDef();
    returnDef.setIsVoid(true);
    function.setReturnDef(returnDef);
    Action action = new Action();
    action.setId(id);
    action.setName("Approve order");
    action.setOrigin(origin);
    action.setStatus(status);
    action.setDomainId("domain-a");
    action.setFunction(function);
    return action;
  }
}
