package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.agent.AgentJson;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.util.CodeHashUtil;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

/** Saving uses the snapshot without waiting on the code explainer. */
class ActionDraftServiceTest {
  OntologyAgentStore store;
  AgentRuntimeClient runtime;
  AdminService admin;
  ActionServiceImpl actions;
  LangService lang;
  IdentityService identity;
  ActionDao actionDao;
  ActionDraftService service;
  final String code = "# ontomato-python:2\nfrom helpers.calc import value\nprint(value)\n";
  final String helper = "value = 'ok'\n";
  final List<FunctionFile> files = FunctionPackage.normalize(List.of(
      new FunctionFile("main.py", code), new FunctionFile("helpers/calc.py", helper)));

  @BeforeEach
  void setup() {
    store = mock(OntologyAgentStore.class);
    when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
    runtime = mock(AgentRuntimeClient.class);
    admin = mock(AdminService.class);
    actions = mock(ActionServiceImpl.class);
    lang = mock(LangService.class);
    identity = mock(IdentityService.class);
    actionDao = mock(ActionDao.class);
    service =
        new ActionDraftService(store, runtime, admin, actions, lang, identity, actionDao);
    org.springframework.test.util.ReflectionTestUtils.setField(service, "authorization", mock(ActionAuthorization.class));
    User user = mock(User.class);
    when(user.getId()).thenReturn("fixture-user");
    when(user.getDomainId()).thenReturn("fixture-domain");
    when(identity.getCurrentUser()).thenReturn(user);
  }

  private Action actionWith() {
    Function function = new Function();
    function.setName("ship order");
    function.setOperation(Function.OPERATION_WRITE);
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

  private JSONObject row(Action action, String expiresAt, String consumedAt) {
    return JSONObject.of(
        "id", UUID.randomUUID().toString(),
        "action", action,
        "program", code,
        "code_hash", FunctionPackage.hash(files),
        "expires_at", expiresAt,
        "consumed_at", consumedAt);
  }

  @Test
  void saveUsesTheStoredSnapshotWithoutExplainingAgain() throws Exception {
    Action action = actionWith();
    var target = new io.ontomato.dataengine.bean.action.ActionTarget("Order", "order_id");
    action.setTarget(target);
    JSONObject row = row(action, Instant.now().plusSeconds(3600).toString(), null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);
    when(actions.persistDraft(any(), anyString())).thenAnswer(call -> call.getArgument(0));

    Action saved = service.save(UUID.randomUUID().toString(), "en");

    assertEquals(target, saved.getTarget());
    assertEquals(files, saved.getFunction().getFiles());
    verify(actions, never()).explainForDraft(any(), any());
    verify(actions).persistDraft(any(), eq("en"));
  }

  @Test
  void savesTheSnapshotWhenExplanationFailed() throws Exception {
    Action action = actionWith();
    action.setCodeSegments(null);
    action.setCodeHash(null);
    action.setExplanationVersion(null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(
        row(action, Instant.now().plusSeconds(3600).toString(), null));
    when(actions.persistDraft(any(), anyString())).thenAnswer(call -> call.getArgument(0));

    Action saved = service.save(UUID.randomUUID().toString(), "en");

    assertNull(saved.getCodeSegments());
    verify(actions, never()).explainForDraft(any(), any());
    verify(actions).completeDraftInBackground(eq(saved), any(), eq("en"));
  }

  @Test
  void saveRejectsAReadFunctionBeforeWritingTheSnapshot() {
    Action action = actionWith();
    action.getFunction().setOperation(Function.OPERATION_READ);
    when(store.one(anyString(), any(), any(), any())).thenReturn(
        row(action, Instant.now().plusSeconds(3600).toString(), null));
    when(lang.get("en", "Action.unsupportedFunction")).thenReturn("Action requires a write Function");
    var error = assertThrows(IllegalArgumentException.class,
        () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("Function.operation=OPERATION_READ: Action requires a write Function", error.getMessage());
    verifyNoInteractions(actions, actionDao);
  }

  @Test
  void saveRejectsAConsumedDraft() {
    Action action = actionWith();
    JSONObject row =
        row(action, Instant.now().plusSeconds(3600).toString(), Instant.now().toString());
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);

    AgentHttpException error =
        assertThrows(AgentHttpException.class, () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("DRAFT_CONSUMED", error.code());
  }

  @Test
  void saveRejectsAnExpiredDraft() {
    Action action = actionWith();
    JSONObject row = row(action, Instant.now().minusSeconds(1).toString(), null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);

    AgentHttpException error =
        assertThrows(AgentHttpException.class, () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("DRAFT_EXPIRED", error.code());
  }

  @Test
  void saveRejectsAnEditedHelperEvenIfTheEntryPointIsUnchanged() {
    Action action = actionWith();
    action.getFunction().setFiles(List.of(
        new FunctionFile("main.py", code), new FunctionFile("helpers/calc.py", "value = 'changed'\n")));
    JSONObject row = row(action, Instant.now().plusSeconds(3600).toString(), null);
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);

    AgentHttpException error =
        assertThrows(AgentHttpException.class, () -> service.save(UUID.randomUUID().toString(), "en"));
    assertEquals("DRAFT_CHANGED", error.code());
    verifyNoInteractions(actions);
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
  void createsRefreshesAndSavesTheSameMultiFileSnapshot() throws Exception {
    String session = UUID.randomUUID().toString();
    String run = UUID.randomUUID().toString();
    var owner = new OntologyAgentStore.Owner("fixture-user", "fixture-domain");
    var delivered = JSONObject.of(
        "name", "Ship order",
        "logic", "Print order",
        "classNames", List.of("Order"),
        "filePaths", List.of("outputs/main.py", "outputs/helpers/calc.py"),
        "parameters", List.of(JSONObject.of("name", "order", "type", "TYPE_STRING", "value", "0001")));
    when(admin.getJSONRule(owner.domainId())).thenReturn(JSONObject.of("classDef", List.of()));
    when(runtime.run(owner.domainId(), run))
        .thenReturn(JSONObject.of("run", JSONObject.of("status", "stopped")));
    artifact(owner, session, run, "outputs%2Fresult.json", "result", delivered.toJSONString());
    artifact(owner, session, run, "outputs%2Fmain.py", "main", code);
    artifact(owner, session, run, "outputs%2Fhelpers%2Fcalc.py", "helper", helper);
    var segments = JSONArray.of(JSONObject.of("id", "helper", "file", "helpers/calc.py",
        "kind", "COMPUTE", "title", "Read value", "codeRange", JSONObject.of("start", 1, "end", 1)));
    doThrow(new IllegalStateException("Explain unavailable")).doAnswer(call -> {
      Action action = call.getArgument(0);
      action.getFunction().setCodeSegments(segments);
      return null;
    }).when(actions).explainForDraft(any(), eq("en"));

    JSONObject created = service.create(session, run, "en");

    var draftId = created.getString("draftId");
    var action = created.getObject("action", Action.class);
    assertTrue(created.getBooleanValue("explanationMissing"));
    assertEquals(files, action.getFunction().getFiles());
    assertEquals("order", action.getFunction().getParameters().getFirst().getName());
    String codeHash = FunctionPackage.hash(files);
    String draftHash = CodeHashUtil.sha256(codeHash + "\n" + AgentJson.canonical(delivered));
    var storedAction = ArgumentCaptor.forClass(String.class);
    verify(store).update(startsWith("INSERT INTO action_drafts"), eq(UUID.fromString(draftId)),
        eq(owner.domainId()), eq(owner.userId()), eq(UUID.fromString(session)), eq(UUID.fromString(run)),
        eq(codeHash), eq(draftHash), eq(code), any(), any(), any(), storedAction.capture(), any(), eq(true), any());
    var row = row(action, Instant.now().plusSeconds(3600).toString(), null);
    row.put("id", draftId);
    row.put("result", delivered);
    row.put("action", storedAction.getValue());
    when(store.rows(startsWith("SELECT * FROM action_drafts WHERE session_id="), any(), any(), any()))
        .thenReturn(List.of(row));
    var refreshedAction = ArgumentCaptor.forClass(String.class);

    JSONObject refreshed = service.explainLatest(session, "en", owner);

    assertEquals(draftId, refreshed.getString("draftId"));
    assertFalse(refreshed.getBooleanValue("explanationMissing"));
    verify(store).update(startsWith("UPDATE action_drafts SET action"), refreshedAction.capture(),
        any(), eq(draftHash), eq(UUID.fromString(draftId)));
    Function refreshedFunction = JSON.parseObject(refreshedAction.getValue(), Action.class).getFunction();
    assertEquals(files, refreshedFunction.getFiles());
    assertEquals(codeHash, refreshedFunction.getCodeHash());
    assertEquals(Function.EXPLANATION_VERSION, refreshedFunction.getExplanationVersion());
    assertEquals(segments, refreshedFunction.getCodeSegments());

    row.put("action", refreshedAction.getValue());
    when(store.one(anyString(), any(), any(), any())).thenReturn(row);
    when(actions.persistDraft(any(), eq("en"))).thenAnswer(call -> call.getArgument(0));

    assertEquals(files, service.save(draftId, "en").getFunction().getFiles());
    verify(actions, times(2)).explainForDraft(any(), eq("en"));
  }

  private void artifact(OntologyAgentStore.Owner owner, String session, String run,
      String path, String id, String content) throws Exception {
    when(runtime.json(eq(owner.domainId()), eq(run), endsWith("?path=" + path), eq("GET"), isNull(), isNull()))
        .thenReturn(JSONObject.of("artifacts", List.of(JSONObject.of("id", id, "runId", run, "sessionId", session))));
    when(runtime.bytes(owner.domainId(), run, "/v1/artifacts/" + id + "/content"))
        .thenReturn(content.getBytes(StandardCharsets.UTF_8));
  }

  @Test
  void targetRequiresAnExistingClassWithOneKeyAndAStringParameter() {
    var action = actionWith();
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

  @Test
  void createAcceptsPackageRelativeFilePathsUnderOutputsAndRejectsTraversal() throws Exception {
    var owner = new OntologyAgentStore.Owner("fixture-user", "fixture-domain");
    String session = UUID.randomUUID().toString(), run = UUID.randomUUID().toString();
    var relativeDelivered = JSONObject.of(
        "name", "ship order",
        "logic", "Mark order shipped",
        "classNames", List.of("Order"),
        "filePaths", List.of("main.py", "helpers/calc.py"),
        "parameters", List.of());
    when(admin.getJSONRule(owner.domainId())).thenReturn(JSONObject.of("classDef", List.of()));
    when(runtime.run(owner.domainId(), run))
        .thenReturn(JSONObject.of("run", JSONObject.of("status", "stopped")));
    artifact(owner, session, run, "outputs%2Fresult.json", "result", relativeDelivered.toJSONString());
    artifact(owner, session, run, "outputs%2Fmain.py", "main", code);
    artifact(owner, session, run, "outputs%2Fhelpers%2Fcalc.py", "helper", helper);

    JSONObject created = service.create(session, run, "en");
    assertEquals(files, created.getObject("action", Action.class).getFunction().getFiles());

    var traversalDelivered = JSONObject.of(
        "name", "ship order",
        "logic", "Mark order shipped",
        "classNames", List.of("Order"),
        "filePaths", List.of("../secret.py"),
        "parameters", List.of());
    artifact(owner, session, run, "outputs%2Fresult.json", "result-bad", traversalDelivered.toJSONString());
    AgentHttpException rejected = assertThrows(AgentHttpException.class, () -> service.create(session, run, "en"));
    assertEquals(422, rejected.status());
    assertEquals("INVALID_RESULT_PATH", rejected.code());
  }
}
