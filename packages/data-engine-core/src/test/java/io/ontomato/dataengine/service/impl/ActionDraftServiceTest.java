package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Saving uses the snapshot without waiting on the code explainer. */
class ActionDraftServiceTest {
  OntologyAgentStore store;
  AgentRuntimeClient runtime;
  AdminService admin;
  ActionServiceImpl actions;
  LangService lang;
  IdentityService identity;
  FunctionDao functions;
  ActionDao actionDao;
  ActionDraftService service;
  final String code = "# ontomato-python:2\nprint('ok')\n";

  @BeforeEach
  void setup() {
    store = mock(OntologyAgentStore.class);
    when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
    runtime = mock(AgentRuntimeClient.class);
    admin = mock(AdminService.class);
    actions = mock(ActionServiceImpl.class);
    lang = mock(LangService.class);
    identity = mock(IdentityService.class);
    functions = mock(FunctionDao.class);
    actionDao = mock(ActionDao.class);
    service =
        new ActionDraftService(store, runtime, admin, actions, lang, identity, actionDao);
    org.springframework.test.util.ReflectionTestUtils.setField(service, "authorization", mock(ActionAuthorization.class));
    User user = mock(User.class);
    when(user.getId()).thenReturn("fixture-user");
    when(user.getDomainId()).thenReturn("fixture-domain");
    when(identity.getCurrentUser()).thenReturn(user);
  }

  private Action actionWith(String source) {
    Function function = new Function();
    function.setName("ship order");
    function.setOperation(Function.OPERATION_WRITE);
    List<FunctionFile> files = List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, source));
    function.setFiles(files);
    Action action = new Action();
    action.setName("ship order");
    action.setOrigin(Action.ORIGIN_USER);
    action.setDomainId("fixture-domain");
    action.setFunction(function);
    action.setCodeSegments(JSONArray.of(JSONObject.of("id", "compute", "kind", "COMPUTE",
        "title", "Print result", "codeRange", JSONObject.of("start", 1, "end", 2))));
    action.setCodeHash(FunctionPackage.hash(files));
    action.setExplanationVersion(Function.EXPLANATION_VERSION);
    return action;
  }

  private JSONObject row(Action action, String program, String expiresAt, String consumedAt) {
    return JSONObject.of(
        "id", UUID.randomUUID().toString(),
        "action", action,
        "program", program,
        "code_hash", FunctionPackage.hash(List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, program))),
        "expires_at", expiresAt,
        "consumed_at", consumedAt);
  }

  @Test
  void saveUsesTheStoredSnapshotWithoutExplainingAgain() throws Exception {
    Action action = actionWith(code);
    var target = new io.ontomato.dataengine.bean.action.ActionTarget("Order", "order_id");
    action.setTarget(target);
    JSONObject row = row(action, code, Instant.now().plusSeconds(3600).toString(), null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);
    when(actions.persistDraft(any(), anyString())).thenAnswer(call -> call.getArgument(0));

    Action saved = service.save(UUID.randomUUID().toString(), "en");

    assertEquals(target, saved.getTarget());
    verify(actions, never()).explainForDraft(any(), any());
    verify(actions).persistDraft(any(), eq("en"));
  }

  @Test
  void savesTheSnapshotWhenExplanationFailed() throws Exception {
    Action action = actionWith(code);
    action.setCodeSegments(null);
    action.setCodeHash(null);
    action.setExplanationVersion(null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(
        row(action, code, Instant.now().plusSeconds(3600).toString(), null));
    when(actions.persistDraft(any(), anyString())).thenAnswer(call -> call.getArgument(0));

    Action saved = service.save(UUID.randomUUID().toString(), "en");

    assertNull(saved.getCodeSegments());
    verify(actions, never()).explainForDraft(any(), any());
    verify(actions).completeDraftInBackground(eq(saved), any(), eq("en"));
  }

  @Test
  void saveRejectsAReadFunctionBeforeWritingTheSnapshot() {
    Action action = actionWith(code);
    action.getFunction().setOperation(Function.OPERATION_READ);
    when(store.one(anyString(), any(), any(), any())).thenReturn(
        row(action, code, Instant.now().plusSeconds(3600).toString(), null));
    when(lang.get("en", "Action.unsupportedFunction")).thenReturn("Action requires a write Function");
    var error = assertThrows(IllegalArgumentException.class,
        () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("Function.operation=OPERATION_READ: Action requires a write Function", error.getMessage());
    verifyNoInteractions(functions, actionDao);
  }

  @Test
  void saveRejectsAConsumedDraft() {
    Action action = actionWith(code);
    JSONObject row =
        row(action, code, Instant.now().plusSeconds(3600).toString(), Instant.now().toString());
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);

    AgentHttpException error =
        assertThrows(AgentHttpException.class, () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("DRAFT_CONSUMED", error.code());
  }

  @Test
  void saveRejectsAnExpiredDraft() {
    Action action = actionWith(code);
    JSONObject row = row(action, code, Instant.now().minusSeconds(1).toString(), null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);

    AgentHttpException error =
        assertThrows(AgentHttpException.class, () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("DRAFT_EXPIRED", error.code());
  }

  @Test
  void saveRejectsAProgramThatNoLongerMatchesTheDraftCode() throws Exception {
    Action action = actionWith(code);
    JSONObject row =
        row(action, code + "# changed\n", Instant.now().plusSeconds(3600).toString(), null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);

    AgentHttpException error =
        assertThrows(AgentHttpException.class, () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("DRAFT_CHANGED", error.code());
    verify(actions, never()).explainForDraft(any(), any());
  }

  @Test
  void createReturnsNoDraftWhenTheTurnDidNotWriteAResult() throws Exception {
    when(store.run(anyString(), anyString(), any())).thenReturn(JSONObject.of("id", "run"));
    when(store.one(anyString(), any())).thenReturn(JSONObject.of("run_id", "run"));
    when(runtime.run(anyString(), anyString()))
        .thenReturn(JSONObject.of("run", JSONObject.of("status", "stopped", "stopReason", "stop")));
    when(runtime.json(any(), anyString(), anyString(), anyString(), any(), any()))
        .thenReturn(JSONObject.of("artifacts", List.of()));

    JSONObject result =
        service.create(UUID.randomUUID().toString(), UUID.randomUUID().toString(), "en");

    assertTrue(result.getBooleanValue("noDraft"));
    assertNull(result.get("draftId"));
    verify(actions, never()).explainForDraft(any(), any());
  }

  @Test
  void explainLatestReplacesTheNewestDraftDefinition() throws Exception {
    Action action = actionWith(code);
    action.setCodeSegments(new JSONArray());
    String draftId = UUID.randomUUID().toString();
    JSONObject row =
        JSONObject.of(
            "id", draftId,
            "program", code,
            "result", JSONObject.of("name", "fixture"),
            "action", action,
            "definition", JSONObject.of("version", 1),
            "explanation_missing", true);
    when(store.rows(anyString(), any(), any(), any())).thenReturn(List.of(row));
    when(store.update(anyString(), any(), any(), any(), any())).thenReturn(1);

    JSONObject result =
        service.explainLatest(
            UUID.randomUUID().toString(),
            "en",
            new OntologyAgentStore.Owner("fixture-user", "fixture-domain"));

    assertEquals(draftId, result.getString("draftId"));
    verify(actions).explainForDraft(any(), eq("en"));
  }

  @Test
  void targetRequiresAnExistingClassWithOneKeyAndAStringParameter() {
    var action = actionWith(code);
    var parameter = new io.ontomato.dataengine.bean.function.Parameter();
    parameter.setName("doc"); parameter.setType("TYPE_STRING");
    action.getFunction().setParameters(List.of(parameter));
    var target = new io.ontomato.dataengine.bean.action.ActionTarget("Order", "doc");
    var rule = JSONObject.of("classDef", JSONArray.of(JSONObject.of("className", "Order", "attrs",
        JSONArray.of(JSONObject.of("name", "number", "primaryKey", true)))));
    target.validate(action, rule);
    assertEquals("0001", target.key(JSONObject.of("doc", "0001")));
    assertThrows(IllegalArgumentException.class, () -> target.key(new JSONObject()));
    parameter.setType("TYPE_NUMBER");
    assertThrows(IllegalArgumentException.class, () -> target.validate(action, rule));
    assertThrows(IllegalArgumentException.class, () -> target.definition(JSONObject.of("classDef", new JSONArray())));
  }
}
