package io.ontomato.dataengine.controller;

import static io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.subject;

import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.security.CaseExecutionGuard;
import io.ontomato.dataengine.service.ActionService;
import io.ontomato.dataengine.service.ActionPreconditionService.CallerScopeDenied;
import io.ontomato.dataengine.service.DataSandboxService;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.FormFields;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerFieldRefusal;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SandboxPermissionPresentation;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.service.SubjectDirectory;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.service.agent.AgentExecutionScope;
import io.ontomato.dataengine.service.ActionTrialService;
import io.ontomato.dataengine.service.ActionTrialStore;
import io.ontomato.dataengine.service.ActionTrialStore.PublishBlock;
import io.ontomato.dataengine.service.ActionTrialStore.TrialSummary;
import java.time.Instant;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SpringBeanUtil;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.mockito.ArgumentCaptor;
import org.junit.jupiter.api.Test;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/** An Action save refused at a field keeps its field errors, and a draft's errors are a successful form read. */
class ActionPanelEndpointTest {
  private final ActionTrialService actionTrials = mock(ActionTrialService.class);
  private final ActionTrialStore actionTrialStore = mock(ActionTrialStore.class);
  private final ActionService actionService = mock(ActionService.class);
  private final LangService langService = mock(LangService.class);
  private final CaseExecutionGuard caseExecutionGuard = new CaseExecutionGuard("");
  private final ActionAuthorization authorization = mock(ActionAuthorization.class);
  private final BusinessConfigService businessConfigService = mock(BusinessConfigService.class);
  private final io.ontomato.dataengine.service.SandboxPermissionService sandboxPermissions =
      mock(io.ontomato.dataengine.service.SandboxPermissionService.class);
  private final IdentityService identityService = mock(IdentityService.class);
  private final AgentExecutionScope agentExecutionScope = mock(AgentExecutionScope.class);
  private final ActionController controller = new ActionController(agentExecutionScope);

  @Test
  void groupedScopedDescriptionsKeepAllowedButtonsAndSeparateOwnerRefusals() {
    var executor = subject("domain", "executor");
    var scope = new ExecutionTarget(null, null, List.of("Order"), Long.MAX_VALUE);
    var allowed = executionAction("allowed");
    var denied = executionAction("denied");
    var field = new io.ontomato.dataengine.bean.function.Parameter();
    field.setName("order_id");
    field.setType("TYPE_STRING");
    field.setDescription("Order key");
    field.setSample("Private sample");
    field.setValue("Private value");
    var function = new Function();
    function.setParameters(List.of(field));
    denied.setFunction(function);
    denied.setSubmissionCriteria(JSONObject.of("conditions", JSONArray.of(JSONObject.of("className", "Hidden"))));
    var hidden = executionAction("hidden");
    var precondition = executionAction("precondition");
    when(actionService.queryById("allowed")).thenReturn(allowed);
    when(actionService.queryById("denied")).thenReturn(denied);
    when(actionService.queryById("hidden")).thenReturn(hidden);
    when(actionService.queryById("precondition")).thenReturn(precondition);
    var grant = io.ontomato.dataengine.service.CapabilityGrantLookup.Admission.ALL;
    when(authorization.requireExecution(same(executor), any(), any(), same(scope))).thenReturn(grant);
    doThrow(new CallerScopeDenied())
        .when(actionService).requireExecutionForm(same(denied), any(), any(), anyString(), same(executor), same(grant), same(scope));
    doThrow(new ActionAuthorization.Denied("ACTION_TARGET_OUT_OF_SCOPE", "Outside action permission"))
        .when(actionService).requireExecutionForm(same(hidden), any(), any(), anyString(), same(executor), same(grant), same(scope));
    doThrow(new OwnerRefusal("ACTION_PRECONDITION_FAILED", "Order is closed"))
        .when(actionService).requireExecutionForm(same(precondition), any(), any(), anyString(), same(executor), same(grant), same(scope));

    var owner = controller.actionPanelExecutionDefinitions();
    var handler = (io.ontomato.dataengine.panelreads.WorkbenchPanelRead.CallerScopedHandler) owner.handler();
    var target = Map.of("className", "Order", "primaryKey", "O1");
    var results = (List<?>) handler.read(executor, Map.of("actions", List.of(
        Map.of("primaryKey", "allowed", "object", target), Map.of("primaryKey", "denied", "object", target),
        Map.of("primaryKey", "hidden", "object", target), Map.of("primaryKey", "precondition", "object", target))), scope);
    assertEquals("allowed", ((JSONObject) results.get(0)).getJSONObject("payload").getString("id"));
    var description = JSONObject.of("id", "denied", "name", "denied", "target", denied.getTarget(),
        "function", JSONObject.of("parameters", List.of(JSONObject.of("name", "order_id", "type", "TYPE_STRING", "description", "Order key"))));
    assertEquals(JSONObject.of("status", "forbidden", "code", "ACTION_TARGET_OUT_OF_SCOPE",
        "error", "超出本轮数据范围", "payload", description), results.get(1));
    assertEquals(JSONObject.of("status", "forbidden", "code", "ACTION_TARGET_OUT_OF_SCOPE",
        "error", "Outside action permission"), results.get(2));
    assertEquals(JSONObject.of("status", "error", "code", "ACTION_PRECONDITION_FAILED", "error", "Order is closed"), results.get(3));
    verify(actionService).requireExecutionForm(same(allowed), eq(JSONObject.of("order_id", "O1")),
        eq(List.of("order_id")), anyString(), same(executor), same(grant), same(scope));
  }

  private static Action executionAction(String id) {
    var action = new Action();
    action.setId(id);
    action.setName(id);
    action.setDomainId("domain");
    action.setStatus(Action.STATUS_PUBLISHED);
    action.setTarget(new io.ontomato.dataengine.bean.action.ActionTarget("Order", "order_id"));
    action.setDefinition(new JSONObject());
    return action;
  }

  @BeforeEach
  void setup() {
    User user = mock(User.class);
    when(user.getId()).thenReturn("user-1");
    when(user.getDomainId()).thenReturn("domain");
    when(identityService.getCurrentUser()).thenReturn(user);
    when(identityService.getCurrentUserDataPermission()).thenReturn(new UserDataPermission());
    BusinessConfig config = new BusinessConfig();
    config.setDslCookerTimeout(60000L);
    when(businessConfigService.get("domain")).thenReturn(config);
    when(agentExecutionScope.target(any(), any(), any(), any())).thenAnswer(call -> call.getArgument(3));
    GenericApplicationContext context = new GenericApplicationContext();
    context.registerBean(IdentityService.class, () -> identityService);
    context.refresh();
    new SpringBeanUtil().setApplicationContext(context);
    ReflectionTestUtils.setField(controller, "actionService", actionService);
    ReflectionTestUtils.setField(controller, "langService", langService);
    ReflectionTestUtils.setField(controller, "identityService", identityService);
    ReflectionTestUtils.setField(controller, "caseExecutionGuard", caseExecutionGuard);
    ReflectionTestUtils.setField(controller, "authorization", authorization);
    when(authorization.subject(user)).thenReturn(subject("domain", "user-1"));
    ReflectionTestUtils.setField(controller, "businessConfigService", businessConfigService);
    ReflectionTestUtils.setField(controller, "sandboxPermissions", sandboxPermissions);
    when(sandboxPermissions.read("domain")).thenReturn(JSONObject.of("status", "unchecked"));
    SubjectDirectory subjects = mock(SubjectDirectory.class);
    ReflectionTestUtils.setField(controller, "subjectDirectory", subjects);
    ReflectionTestUtils.setField(controller, "objectMapper", new ObjectMapper());
    ReflectionTestUtils.setField(controller, "actionTrials", actionTrials);
    ReflectionTestUtils.setField(controller, "actionTrialStore", actionTrialStore);
    when(actionTrialStore.statusCode(isNull())).thenReturn("notRun");
    when(langService.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
  }

  @Test
  void executeRefusesPreviewRequestsBeforeTheActionStarts() throws Exception {
    // The platform's catch-all advice is registered first: the preview refusal's own answer still wins.
    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setControllerAdvice(new io.ontomato.dataengine.config.BaseControllerAdvice(), new PreviewExecutionErrors())
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var response = mvc.perform(post("/action/execute")
            .header("X-Ontomato-Execution-Context", "preview")
            .header(ControllerConst.LANG_HEADER_KEY, "en")
            .param("id", "a1").param("param", "{}"))
        .andExpect(status().isUnprocessableEntity()).andReturn().getResponse();
    var body = JSON.parseObject(response.getContentAsString());
    assertFalse(body.getBooleanValue("success"));
    assertEquals("PREVIEW_WRITE_FORBIDDEN", body.getString("code"));
    assertEquals("预览里不执行写操作，动作的对错用动作试跑验", body.getString("message"));
    verifyNoInteractions(actionService);
  }

  @Test
  void executeWithoutThePreviewHeaderKeepsTheOrdinaryPath() throws Exception {
    when(actionService.execute(eq("a1"), any(), eq("en"), any(), any(), anyInt(), any(), any(), any()))
        .thenReturn(new PythonExecuteResult());
    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var response = mvc.perform(post("/action/execute")
            .header(ControllerConst.LANG_HEADER_KEY, "en")
            .param("id", "a1").param("param", "{}"))
        .andReturn().getResponse();
    var body = JSON.parseObject(response.getContentAsString());
    assertTrue(body.getBooleanValue("success"));
    verify(actionService).execute(eq("a1"), any(), eq("en"), any(), any(), anyInt(), any(), any(), any());
  }

  @Test
  void countsThroughTheSameListUrlWithoutReadingTheList() throws Exception {
    when(actionService.count(eq("PUBLISHED"), isNull(), eq("Device"), eq("domain"), any())).thenReturn(3L);

    JSONObject body = perform("/action/queryList", """
        {"countOnly":true,"status":"PUBLISHED","className":"Device"}""");

    assertTrue(body.getBooleanValue("success"));
    assertEquals(3, body.getJSONObject("data").getIntValue("total"));
    verify(actionService).count(eq("PUBLISHED"), isNull(), eq("Device"), eq("domain"), any());
    verify(actionService, never()).queryList(any(), any(), any(), any());
  }

  @Test
  void publishedStatusInASaveRequestIsRefusedAtTheHttpBoundary() throws Exception {
    JSONObject body = perform("/action/save", """
        {"status":"PUBLISHED","submittedFields":["/name"],"name":"Approve"}""");

    assertEquals("ACTION_STATUS_INVALID", body.getString("code"));
    assertEquals("/status", body.getJSONArray("errors").getJSONObject(0).getString("field"));
    verifyNoInteractions(actionService);
  }

  @Test
  void aSaveNamingItsSubmittedFieldsChangesOnlyThoseAndKeepsTheRestOfTheAction() throws Exception {
    Function function = new Function();
    function.setId("f1");
    function.setName("Write order");
    function.setOperation(Function.OPERATION_WRITE);
    function.setParameters(List.of());
    function.setFiles(List.of(new io.ontomato.dataengine.bean.function.FunctionFile("main.py", "# ontomato-python:2\nprint(1)")));
    function.setLogic("Approves the order");
    function.setDomainId("domain");
    Action stored = new Action();
    stored.setId("a1");
    stored.setName("Approve order");
    stored.setDescription("Approve a pending order");
    stored.setOrigin(Action.ORIGIN_USER);
    stored.setStatus(Action.STATUS_PUBLISHED);
    stored.setDomainId("domain");
    stored.setSubmissionCriteria(JSONObject.parseObject("""
        {"conditions":[{"objectParameter":"order_id","className":"Order","field":"status","operator":"=","value":"open"}]}"""));
    stored.setCreateTimestamp(1_700_000_000_000L);
    stored.setFunction(function);
    when(actionService.queryById("a1")).thenReturn(stored);
    ArgumentCaptor<Action> saved = ArgumentCaptor.forClass(Action.class);
    when(actionService.save(saved.capture(), isNull(), any(), eq("en"))).thenAnswer(call -> call.getArgument(0));

    // An agent's save sends only the field it wrote.
    JSONObject body = perform("/action/save", """
        {"id":"a1","name":"Approve open order","submittedFields":["/name"]}""");

    assertTrue(body.getBooleanValue("success"), body.toJSONString());
    Action action = saved.getValue();
    assertEquals("Approve open order", action.getName());
    assertEquals("Approve a pending order", action.getDescription());
    assertEquals(Action.ORIGIN_USER, action.getOrigin());
    assertNull(action.getStatus());
    assertEquals("open", action.getSubmissionCriteria().getJSONArray("conditions").getJSONObject(0).getString("value"));
    assertEquals(1_700_000_000_000L, action.getCreateTimestamp());
    assertEquals("f1", action.getFunction().getId());
    assertEquals("# ontomato-python:2\nprint(1)", io.ontomato.dataengine.service.FunctionPackage.entryContent(action.getFunction().getFiles()));
  }

  @Test
  void aSaveRefusedAtAFieldCarriesTheFieldError() throws Exception {
    String message = "Action.publishedIsFrozen";
    when(actionService.save(any(), isNull(), any(), eq("en"))).thenThrow(new OwnerFieldRefusal(
        "ACTION_PUBLISHED_FROZEN", "/function/files", "invalid_object", message));

    JSONObject body = perform("/action/save", """
        {"name":"Approve order","function":{"name":"Write order","operation":"OPERATION_WRITE","parameters":[],"returnDef":{"isVoid":true,"classNames":[]},"files":[{"path":"main.py","content":"# ontomato-python:2\\nprint(1)"}],"logic":""}}""");

    assertFalse(body.getBooleanValue("success"));
    assertEquals("ACTION_PUBLISHED_FROZEN", body.getString("code"));
    assertEquals(message, body.getString("message"));
    JSONArray errors = body.getJSONArray("errors");
    assertEquals(1, errors.size());
    assertEquals("/function/files", errors.getJSONObject(0).getString("field"));
    assertEquals("invalid_object", errors.getJSONObject(0).getString("code"));
    assertEquals(message, errors.getJSONObject(0).getString("message"));
  }

  @Test
  void aDraftsFieldErrorsAreASuccessfulFormRead() throws Exception {
    when(actionService.definitionForm(any(), eq("en"), any(SubjectContext.class))).thenReturn(JSONObject.of(
        "fields", new JSONArray(), "values", JSONObject.of("name", ""),
        "errors", List.of(FormFields.error("/function/operation", "invalid_option", "expected OPERATION_WRITE")),
        "save", JSONObject.of("path", "/action/save")));

    JSONObject body = perform("/action/definitionForm", """
        {"target":{"kind":"draft"},"values":{"name":""},"changedField":null}""");

    assertFalse(body.getJSONObject("data").containsKey("sandboxCapability"));
    verifyNoInteractions(sandboxPermissions);
    assertTrue(body.getBooleanValue("success"));
    JSONArray errors = body.getJSONObject("data").getJSONArray("errors");
    assertEquals(1, errors.size());
    assertEquals("/function/operation", errors.getJSONObject(0).getString("field"));
    assertEquals("invalid_option", errors.getJSONObject(0).getString("code"));
    assertEquals("expected OPERATION_WRITE", errors.getJSONObject(0).getString("message"));
  }

  @Test
  void sandboxCapabilityHasItsOwnReadEndpoint() throws Exception {
    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var response = mvc.perform(get("/action/sandboxCapability"))
        .andExpect(status().isOk()).andReturn().getResponse();
    var body = JSON.parseObject(response.getContentAsString());
    assertTrue(body.getBooleanValue("success"));
    assertEquals("unchecked", body.getJSONObject("data").getString("status"));
    verify(sandboxPermissions).read("domain");
    verifyNoMoreInteractions(sandboxPermissions);
  }

  @Test
  void sandboxPanelReadPresentsTheSubjectsPersistedCapabilityWithoutProbing() {
    var capability = JSONObject.of("status", "failed", "supported", true, "canCreateAndDrop", false,
        "reason", "CREATE TABLE denied", "probeNote", "Creates and drops a probe table");
    when(sandboxPermissions.read("reader-domain")).thenReturn(capability);
    ReflectionTestUtils.setField(controller, "sandboxPermissionPresentation",
        new SandboxPermissionPresentation(langService));
    when(langService.get("fr", "panels.dataAdapters.sandbox.failedDetail")).thenReturn("Raison : {reason}");
    var previousLocale = LocaleContextHolder.getLocaleContext();
    LocaleContextHolder.setLocale(Locale.FRENCH);
    try {
      var read = controller.actionPanelSandboxCapability();
      var record = (JSONObject) read.handler().read(subject("reader-domain", "reader"), Map.of());
      assertEquals("domain", record.getString("primaryKey"));
      assertEquals("Raison : CREATE TABLE denied", record.getJSONObject("fields").getString("sandboxDetail"));
      assertEquals("danger", record.getJSONObject("tones").getString("sandboxStatus"));
      assertEquals(JSONObject.of("sandboxStatus", "failed", "sandboxSupported", true, "sandboxCanCreateAndDrop", false,
          "sandboxReason", "CREATE TABLE denied", "sandboxProbeNote", "Creates and drops a probe table"),
          record.getJSONObject("outputs"));
    } finally {
      LocaleContextHolder.setLocaleContext(previousLocale);
    }
    verify(sandboxPermissions).read("reader-domain");
    verifyNoMoreInteractions(sandboxPermissions);
  }

  @Test
  void definitionAndExplanationReadsKeepTheOwnersFactsAndLocalizedKinds() {
    Action action = new Action();
    action.setId("a1");
    action.setName("Approve");
    action.setDomainId("domain");
    var function = new Function();
    function.setFiles(List.of(new io.ontomato.dataengine.bean.function.FunctionFile("main.py", "# ontomato-python:2")));
    action.setFunction(function);
    action.setCodeHash("a".repeat(64));
    action.setExplanationVersion(3);
    var meaning = new BusinessMeaning();
    meaning.setOperations(List.of("Approve the order"));
    meaning.setNegativeEffect("");
    action.setBusinessMeaning(meaning);
    action.setCodeSegments(JSONArray.parseArray("""
        [{"kind":"TRY_CATCH","trySegs":[{"kind":"UPDATE_OBJECT"}],
          "catchs":[{"error":"any","segs":[{"kind":"ERROR_HANDLING"}]}]},
         {"kind":"BRANCH","branchArms":[{"condition":"open","segs":[{"kind":"LOOP","segs":[{"kind":"QUERY"}]}]}]}]"""));
    action.setDefinition(JSONObject.parseObject("""
        {"version":1,"source":"DERIVED","verified":false,"name":"Approve",
         "effects":[{"kind":"UPDATE_OBJECT","className":"Order"}]}"""));
    when(actionService.queryById("a1")).thenReturn(action);

    var reader = subject("domain", "user-1");
    var target = Map.<String, Object>of("primaryKey", "a1");
    var explanation = (JsonNode) controller.actionPanelExplanation().handler().read(reader, target);
    var segments = explanation.path("codeSegments");
    assertEquals("ActionSegment.kind.TRY_CATCH", segments.at("/0/kindLabel").asText());
    assertEquals("ActionSegment.kind.UPDATE_OBJECT", segments.at("/0/trySegs/0/kindLabel").asText());
    assertEquals("ActionSegment.kind.ERROR_HANDLING", segments.at("/0/catchs/0/segs/0/kindLabel").asText());
    var loop = segments.at("/1/branchArms/0/segs/0");
    assertEquals("ActionSegment.kind.LOOP", loop.path("kindLabel").asText());
    assertEquals("ActionSegment.kind.QUERY", loop.at("/segs/0/kindLabel").asText());
    assertEquals(io.ontomato.dataengine.service.FunctionPackage.entryContent(function.getFiles()), explanation.path("code").asText());
    assertEquals(action.getCodeHash(), explanation.path("codeHash").asText());
    assertEquals(3, explanation.path("explanationVersion").asInt());
    assertEquals(meaning.getOperations().getFirst(), explanation.at("/businessMeaning/operations/0").asText());

    var definition = (JsonNode) controller.actionPanelDefinition().handler().read(reader, target);
    assertEquals(action.getName(), definition.path("name").asText());
    assertEquals("ActionSegment.kind.UPDATE_OBJECT", definition.at("/effects/0/kindLabel").asText());

    action.setCodeHash(null);
    action.setExplanationVersion(null);
    action.setCodeSegments(null);
    action.setBusinessMeaning(null);
    var unexplained = (JsonNode) controller.actionPanelExplanation().handler().read(reader, target);
    var expected = new ObjectMapper().createObjectNode();
    expected.putArray("files").addObject().put("path", "main.py").put("content", "# ontomato-python:2");
    expected.put("code", "# ontomato-python:2");
    expected.putArray("codeSegments");
    assertEquals(expected, unexplained);
  }

  @Test
  void derivedPanelReadsPreservePresentationAndCrossSectionReferences() throws Exception {
    var action = new Action();
    action.setId("approve-order");
    action.setDomainId("domain");
    var function = new Function();
    function.setFiles(List.of(new io.ontomato.dataengine.bean.function.FunctionFile("main.py", "# ontomato-python:2")));
    action.setFunction(function);
    var meaning = new BusinessMeaning();
    meaning.setOperations(List.of(" Approve the order ", "Notify billing"));
    meaning.setNegativeEffect(" Billing has started. ");
    action.setBusinessMeaning(meaning);
    action.setDefinition(JSONObject.parseObject("""
        {"name":"Approve order","description":" Approves and links an order ",
         "declaredTarget":{"className":"Order","keyParameter":"order_id"},"affects":["Order","AuditEntry"],
         "effects":[
           {"kind":"EXTERNAL_CALL","narrative":" Calls billing "},
           {"kind":"DELETE_VECTOR","attrName":"summary_vec","fileIdFrom":"order_id"},
           {"kind":"CREATE_EDGE","relation":"APPROVED_BY","sourceClass":"Order","targetClass":"Reviewer",
            "sourceObjectIdFrom":"order_id","targetObjectIdFrom":"reviewer_id"},
           {"kind":"DELETE_OBJECT","className":"Draft"},
           {"kind":"UPDATE_OBJECT","title":" Mark approved ","className":"Order","objectIdFrom":"order_id",
            "assignments":[{"field":"status","valueFrom":"approved"}],
            "guards":{"properties":{"operator":"logic","and":[
              {"field":"Order.status","operator":"=","value":"open"},
              {"field":"Order.id","operator":"=","value":"order_id"}]}}},
           {"kind":"CREATE_OBJECT","title":"Record audit","className":"AuditEntry"}],
         "parameters":[
           {"name":"order_id","type":"STRING","description":" Target order key ","sample":"ORD-1","objectTypes":["Order"],
            "required":null,"constraints":null},
           {"name":"order","type":"STRING","sample":{"state":"open"},"objectTypes":[]},
           {"name":"unused","type":"STRING"}],
         "submissionCriteria":{"operator":"oR","conditions":[
           {"objectParameter":"order_id","className":"Order","field":"status","operator":"=","value":"open",
            "message":"Order must be open"},
           {"objectParameter":"order_id","className":"Order","field":"status","operator":"=","value":"pending",
            "failureMessage":"Must be pending"}],
          "unrepresentable":[null,{"reason":""},{"description":"Reviewer has authority","reason":"Check helper for order_id"}]}}
        """));
    action.setCodeSegments(JSONArray.parseArray("""
        [{"id":"try-1","kind":"TRY_CATCH","title":"Protected approval","narrative":"Guard the write",
          "codeRange":{"start":1,"end":10},
          "trySegs":[{"id":"upd-1","kind":"UPDATE_OBJECT","title":"Mark approved","codeRange":{"start":2,"end":5},
            "class":"Order","objectIdFrom":"order_id","assignments":[{"field":"note","valueFrom":"concat(order_id, order)"}],
            "filters":{"objects":[{"alias":"o","class":"Order","conditions":"o.id == order_id"}],
                       "relationship":[{"from":"o","type":"HAS","to":"i"}]},
            "output":{"fields":["status"],"group_by":"status","sort":"created_at","limit":10}}],
          "branchArms":[{"condition":"order_id != ''","segs":[{"id":"loop-1","kind":"LOOP","title":"Iterate items",
            "codeRange":{"start":6,"end":7},"segs":[{"id":"query-1","kind":"QUERY","title":"Read item",
              "codeRange":{"start":7,"end":7},"expression":"order_id"}]}]}],
          "catchs":[{"error":"RuntimeError","segs":[{"id":"err-1","kind":"ERROR_HANDLING","title":"Handle failure",
            "codeRange":{"start":8,"end":8}}]}],
          "finallySegs":[{"id":"fin-1","kind":"CUSTOM","kindLabel":"Cleanup","title":"Release lock",
            "codeRange":{"start":9,"end":9},"expression":"order_id"}]}]
        """));
    when(actionService.queryById(action.getId())).thenReturn(action);
    var reader = subject("domain", "user-1");
    var target = Map.<String, Object>of("primaryKey", action.getId());
    var mapper = new ObjectMapper();
    var orderReference = mapper.readTree("""
        {"kind":"child-reference","parent":{"objectType":"platform:Action","primaryKey":"approve-order"},
         "collection":"parameters","primaryKey":"order_id","label":"order_id"}
        """);

    var summary = (JsonNode) controller.actionPanelDerivedSummary().handler().read(reader, target);
    assertEquals("Approves and links an order", summary.path("subtitle").asText());
    assertEquals("Order ← order_id", summary.at("/fields/declaredTarget").asText());
    assertEquals("Billing has started.", summary.at("/fields/negativeEffect").asText());
    assertEquals("warning", summary.at("/tones/negativeEffect").asText());
    assertEquals(mapper.readTree("[\"Order\",\"AuditEntry\"]"), summary.at("/tags/affects"));
    assertFalse(summary.path("fields").has("businessOperations"));
    assertFalse(summary.path("fields").has("affects"));

    var effects = (JsonNode) controller.actionPanelDerivedEffects().handler().read(reader, target);
    var effectKeys = new java.util.ArrayList<String>();
    var effectTones = new java.util.ArrayList<String>();
    effects.forEach(effect -> { effectKeys.add(effect.path("primaryKey").asText()); effectTones.add(effect.at("/tones/kind").asText()); });
    assertEquals(List.of("effect-create-0", "effect-update-0", "effect-delete-0", "effect-link-0", "effect-vector-0", "effect-other-0"), effectKeys);
    assertEquals(List.of("success", "info", "danger", "success", "danger", "warning"), effectTones);
    assertEquals("status ← approved", effects.at("/1/fields/fields").asText());
    assertEquals("Order.status = open panels.action.derived.and Order.id = ", effects.at("/1/fields/guards/0").asText());
    assertEquals(orderReference, effects.at("/1/fields/guards/1"));
    assertEquals(orderReference, effects.at("/1/fields/locate/1"));
    assertEquals("Order —APPROVED_BY→ Reviewer", effects.at("/3/fields/target").asText());
    assertEquals(orderReference, effects.at("/3/fields/locate/1"));
    assertEquals(" · panels.action.derived.targetTarget ← reviewer_id", effects.at("/3/fields/locate/2").asText());
    assertEquals("Calls billing", effects.at("/5/subtitle").asText());
    assertEquals("ActionSegment.kind.EXTERNAL_CALL", effects.at("/5/label").asText());

    var parameters = (JsonNode) controller.actionPanelDerivedParameters().handler().read(reader, target);
    assertEquals("Target order key", parameters.at("/0/subtitle").asText());
    assertEquals("Order", parameters.at("/0/tags/objectTypes/0").asText());
    assertEquals("", parameters.at("/0/fields/required").textValue());
    assertEquals("{\"state\":\"open\"}", parameters.at("/1/fields/sample").asText());
    assertEquals("", parameters.at("/2/fields/objectTypes").textValue());
    assertEquals("", parameters.at("/2/fields/constraints").textValue());
    assertFalse(parameters.get(2).path("fields").has("codeLocations"));
    var locations = parameters.at("/0/fields/codeLocations");
    var locationKeys = new java.util.ArrayList<String>();
    locations.forEach(location -> locationKeys.add(location.path("primaryKey").asText()));
    assertEquals(List.of("try-1", "upd-1", "query-1", "fin-1"), locationKeys);
    assertEquals(mapper.readTree("""
        {"kind":"child-reference","parent":{"objectType":"platform:Action","primaryKey":"approve-order"},
         "collection":"codeSegments","primaryKey":"upd-1","label":"Mark approved (L2–5)"}
        """), locations.get(1));

    var conditions = (JsonNode) controller.actionPanelDerivedConditions().handler().read(reader, target);
    assertEquals(3, conditions.size());
    assertEquals("panels.action.derived.or", conditions.at("/0/fields/join").asText());
    assertEquals(orderReference, conditions.at("/0/fields/expression/0"));
    assertEquals(" Order.status = open", conditions.at("/0/fields/expression/1").asText());
    assertEquals("Must be pending", conditions.at("/1/subtitle").asText());
    assertEquals("custom-0", conditions.at("/2/primaryKey").asText());
    assertEquals("warning", conditions.at("/2/tones/kind").asText());
    assertEquals(orderReference, conditions.at("/2/fields/detail/1"));

    var annotated = (JsonNode) controller.actionPanelAnnotatedExplanation().handler().read(reader, target);
    assertEquals(io.ontomato.dataengine.service.FunctionPackage.entryContent(function.getFiles()), annotated.path("code").asText());
    assertEquals("python", annotated.path("language").asText());
    var root = annotated.at("/segments/0");
    assertEquals("Guard the write", root.path("note").asText());
    assertEquals("warning", root.path("tone").asText());
    assertEquals(mapper.readTree("{\"start\":1,\"end\":10}"), root.path("lineRange"));
    assertEquals("ActionSegment.kind.UPDATE_OBJECT", root.at("/children/0/kindLabel").asText());
    assertEquals("accent", root.at("/children/0/tone").asText());
    assertEquals("info", root.at("/children/1/children/0/tone").asText());
    assertEquals("danger", root.at("/children/2/tone").asText());
    assertEquals("neutral", root.at("/children/3/tone").asText());
    var details = root.at("/children/0/details");
    assertEquals(mapper.readTree("""
        [{"text":"note ← concat("},{"text":"order_id","refKey":"order_id"},{"text":", "},
         {"text":"order","refKey":"order"},{"text":")"}]
        """), details.at("/1/parts"));
    assertEquals("o · Order", details.at("/3/parts/0/text").asText());
    assertEquals("order_id", details.at("/4/parts/1/refKey").asText());
    assertEquals("o —HAS→ i", details.at("/5/parts/0/text").asText());
    assertEquals("10", details.at("/9/parts/0/text").asText());
    assertEquals(" Approve the order ", annotated.at("/summary/0/items/0").asText());
    assertEquals(" Billing has started. ", annotated.at("/summary/1/text").asText());
    assertEquals("warning", annotated.at("/summary/1/tone").asText());

    action.setDefinition(JSONObject.of("name", "Approve order", "description", "  "));
    var withoutRules = (JsonNode) controller.actionPanelDerivedSummary().handler().read(reader, target);
    assertFalse(withoutRules.has("subtitle"));
    assertEquals("• Approve the order\n• Notify billing", withoutRules.at("/fields/businessOperations").asText());
    assertEquals("panels.action.derived.noTarget", withoutRules.at("/fields/declaredTarget").asText());
    assertEquals("panels.action.derived.noAffects", withoutRules.at("/fields/affects").asText());
    assertEquals(mapper.createArrayNode(), controller.actionPanelDerivedEffects().handler().read(reader, target));
    assertEquals(mapper.createArrayNode(), controller.actionPanelDerivedParameters().handler().read(reader, target));
    assertEquals(mapper.createArrayNode(), controller.actionPanelDerivedConditions().handler().read(reader, target));

    action.setCodeSegments(null);
    action.setBusinessMeaning(null);
    action.setFunction(null);
    var emptyExplanation = (JsonNode) controller.actionPanelAnnotatedExplanation().handler().read(reader, target);
    assertFalse(emptyExplanation.has("files"));
    assertEquals(mapper.createArrayNode(), emptyExplanation.path("segments"));
  }

  @Test
  void selectedActionReadsKeepMissingAndForeignActionsEmptyAndSameDomainRefusals() {
    var reader = subject("domain", "user-1");
    var action = executionAction("a1");
    when(actionService.queryById("a1")).thenReturn(action);
    var target = Map.<String, Object>of("primaryKey", "a1");
    var reads = List.of(controller.actionPanelRecord(), controller.actionPanelTrialSummary(),
        controller.actionPanelDefinition(), controller.actionPanelExplanation(),
        controller.actionPanelDerivedSummary(), controller.actionPanelDerivedEffects(), controller.actionPanelDerivedParameters(),
        controller.actionPanelDerivedConditions(), controller.actionPanelAnnotatedExplanation());
    var denied = new ActionAuthorization.Denied("ACTION_NOT_GRANTED", "Action definition not granted");
    doThrow(denied).when(authorization).requireDefinition(reader, action);
    for (WorkbenchPanelRead read : reads) {
      assertNull(read.handler().read(reader, Map.of("primaryKey", "missing")));
      assertNull(read.handler().read(subject("other-domain", "user-1"), target));
      assertSame(denied, assertThrows(ActionAuthorization.Denied.class, () -> read.handler().read(reader, target)));
    }
  }

  @Test
  void anUngrantedExecuteReturnsARefusalCode() throws Exception {
    when(actionService.execute(eq("a1"), any(JSONObject.class), eq("en"), any(), any(), anyInt(), any(), any(), any()))
        .thenThrow(new OwnerRefusal("ACTION_NOT_GRANTED", "No role grants this action"));

    JSONObject body = performExecute("a1", "{}");

    assertFalse(body.getBooleanValue("success"));
    assertEquals("ACTION_NOT_GRANTED", body.getString("code"));
    assertEquals("No role grants this action", body.getString("message"));
  }

  @Test
  void aPythonExecutionErrorStaysAnUncodedFailure() throws Exception {
    PythonExecuteResult result = new PythonExecuteResult();
    result.setError("program failed");
    when(actionService.execute(eq("a1"), any(JSONObject.class), eq("en"), any(), any(), anyInt(), any(), any(), any()))
        .thenReturn(result);

    JSONObject body = performExecute("a1", "{}");

    assertFalse(body.getBooleanValue("success"));
    assertFalse(body.containsKey("code"));
    assertEquals("program failed", body.getString("message"));
  }

  @Test
  void passesTheSignedInTokenToTheRuntimeOutsideBusinessParameters() throws Exception {
    PythonExecuteResult result = new PythonExecuteResult();
    result.setResult("{}");
    when(actionService.execute(eq("a1"), any(JSONObject.class), eq("en"), any(), any(), anyInt(), any(), any(),
        eq("caller-token"))).thenReturn(result);

    JSONObject body = performExecute("a1", "{}", "caller-token");

    assertTrue(body.getBooleanValue("success"));
    ArgumentCaptor<JSONObject> parameters = ArgumentCaptor.forClass(JSONObject.class);
    verify(actionService).execute(eq("a1"), parameters.capture(), eq("en"), any(), any(), anyInt(), any(), any(),
        eq("caller-token"));
    assertFalse(parameters.getValue().containsKey("callerToken"));
  }

  @Test
  void anUngrantedFormReturnsARefusalCode() throws Exception {
    when(actionService.form(any(), any(), any(), any(), eq("en"), any(), any(), any()))
        .thenThrow(new OwnerRefusal("ACTION_NOT_GRANTED", "No role grants this action"));

    JSONObject body = perform("/action/form", """
        {"id":"a1"}""");

    assertFalse(body.getBooleanValue("success"));
    assertEquals("ACTION_NOT_GRANTED", body.getString("code"));
    assertEquals("No role grants this action", body.getString("message"));
  }

  @Test
  void trialEndpointReturnsTheReceiptAndPreservesOwnerRefusals() throws Exception {
    var receipt = JSONObject.of("trialId", "t1", "actionId", "a1", "digest", "digest",
        "status", "FAILED", "passed", false, "result", null, "error", "invalid order", "spendTime", 32,
        "testedAt", Instant.EPOCH.toString(), "trialStatus", "failed", "trialStatusLabel", "Trial failed");
    when(actionTrials.trialSavedAction(eq("a1"), eq(JSONObject.of("objDatas", List.of(), "relDatas", List.of())),
        eq(JSONObject.of("orderId", "123")), eq("en"), any(), any(), eq(1), any()))
        .thenReturn(receipt).thenThrow(new OwnerRefusal("ACTION_TRIAL_FORBIDDEN", "Action execution permission is required"));
    String request = """
        {"id":"a1","sample":{"objDatas":[],"relDatas":[]},"parameters":{"orderId":"123"}}""";

    var response = perform("/action/trial", request);
    assertTrue(response.getBooleanValue("success"));
    assertEquals(receipt, response.getJSONObject("data"));
    var refused = perform("/action/trial", request);
    assertFalse(refused.getBooleanValue("success"));
    assertEquals("ACTION_TRIAL_FORBIDDEN", refused.getString("code"));
  }

  @Test
  void trialEndpointPassesTheSignedInTokenToTheTrialRuntime() throws Exception {
    var receipt = JSONObject.of("trialId", "t1", "actionId", "a1", "digest", "digest",
        "status", "PASSED", "passed", true, "result", "{}", "error", null, "spendTime", 1,
        "testedAt", Instant.EPOCH.toString(), "trialStatus", "passed", "trialStatusLabel", "Trial passed");
    when(actionTrials.trialSavedAction(eq("a1"), any(), any(), eq("en"), any(), any(), eq(1),
        eq("trial-caller-token"))).thenReturn(receipt);

    JSONObject body = perform("/action/trial", """
        {"id":"a1","sample":{"objDatas":[],"relDatas":[],"vectorDatas":[]}}""",
        "trial-caller-token");

    assertTrue(body.getBooleanValue("success"));
    verify(actionTrials).trialSavedAction(eq("a1"), any(), any(), eq("en"), any(), any(), eq(1),
        eq("trial-caller-token"));
  }

  @Test
  void trialEndpointRejectsMalformedRequestFieldsBeforeExecution() throws Exception {
    for (String body : List.of("{\"id\":7}", "{\"id\":\" \"}", "{\"id\":\"a1\",\"sample\":[]}",
        "{\"id\":\"a1\",\"parameters\":\"{}\"}")) {
      assertEquals("ACTION_TRIAL_INVALID", perform("/action/trial", body).getString("code"));
    }
    verifyNoInteractions(actionTrials);
  }

  @Test
  void actionPanelRecordsAndPublicationReviewIncludeTrialAndPublicationFields() throws Exception {
    Action failed = new Action();
    failed.setId("a1");
    failed.setName("Approve order");
    failed.setDomainId("domain");
    failed.setStatus(Action.STATUS_PENDING_REVIEW);
    failed.setOrigin(Action.ORIGIN_USER);
    failed.setDescription("\u00a0Approve a pending order\uFEFF");
    failed.setModifyTimestamp(Instant.parse("2026-11-20T08:30:00Z").toEpochMilli());
    failed.setCreatedBy("u1");
    var function = new Function();
    function.setName("approve_order");
    failed.setFunction(function);
    Action untested = new Action();
    untested.setId("a2");
    untested.setName("Legacy order");
    untested.setDomainId("domain");
    untested.setStatus(Action.STATUS_UNUSED);
    untested.setDescription("  ");
    Action published = new Action();
    published.setId("a3");
    published.setName("Published order");
    published.setDomainId("domain");
    published.setStatus(Action.STATUS_PUBLISHED);
    var actions = List.of(failed, untested, published);
    var subjects = (SubjectDirectory) ReflectionTestUtils.getField(controller, "subjectDirectory");
    when(subjects.displayNamesInDomain(eq("domain"), anySet())).thenReturn(new HashMap<>(Map.of("u1", "Alice")));
    var trial = new TrialSummary("t1", "FAILED", null, "invalid order", 32L, Instant.EPOCH);
    when(actionService.queryById("a1")).thenReturn(failed);
    var reader = subject("domain", "user-1");
    when(actionService.listVisibleDefinitions(same(reader), isNull(), isNull())).thenReturn(actions);
    when(actionTrialStore.latest(failed)).thenReturn(trial);
    when(actionTrialStore.latestByActions("domain", actions)).thenReturn(Map.of("a1", trial));
    when(actionTrialStore.statusCode(trial)).thenReturn("failed");
    when(actionTrialStore.publishBlock(same(failed), same(trial), anyString())).thenReturn(new PublishBlock("ACTION_TRIAL_FAILED", "Try again"));

    var detail = perform("/action/queryById", """
        {"id":"a1","purpose":"publication-review"}""").getJSONObject("data");
    assertTrialDisplay(detail);
    assertEquals(detail.getString("trialStatusLabel"), detail.getString("sandboxTrialLabel"));
    assertEquals("Action.explanationMissing", detail.getString("explanationMissingLabel"));

    var target = Map.<String, Object>of("primaryKey", "a1");
    when(langService.get("fr", "panels.action.fields.status")).thenReturn("Statut");
    var previousLocale = LocaleContextHolder.getLocaleContext();
    LocaleContextHolder.setLocale(Locale.FRENCH);
    try {
      var record = (JsonNode) controller.actionPanelRecord().handler().read(reader, target);
      var list = (JsonNode) controller.actionPanelList().handler().read(reader, Map.of());
      assertEquals(record, list.get(0));
      assertEquals("a1", record.path("primaryKey").asText());
      assertEquals("Approve order", record.path("label").asText());
      assertEquals("Approve a pending order", record.path("subtitle").asText());
      assertEquals("Statut", record.at("/fieldLabels/status").asText());
      assertEquals("PanelForm.status.pendingReview", record.at("/fields/status").asText());
      assertEquals("PanelForm.origin.user", record.at("/fields/origin").asText());
      assertEquals("Alice", record.at("/fields/createdBy").asText());
      assertEquals("", record.at("/fields/reviewedBy").asText());
      assertEquals("approve_order", record.at("/fields/function").asText());
      assertEquals("2026-11-20T08:30:00.000Z", record.at("/fields/updatedAt").asText());
      assertEquals("warning", record.at("/tones/status").asText());
      assertEquals("info", list.at("/1/tones/status").asText());
      assertEquals("success", list.at("/2/tones/status").asText());

      var summary = (JsonNode) controller.actionPanelTrialSummary().handler().read(reader, target);
      assertEquals(record.path("outputs"), summary.path("outputs"));
      assertEquals("invalid order", summary.at("/fields/trialDetail").asText());
      assertEquals("danger", summary.at("/tones/trialStatus").asText());
      assertEquals("PENDING_REVIEW", record.at("/outputs/actionStatus").asText());
      assertFalse(record.path("outputs").has("status"));
      assertTrialDisplay(JSON.parseObject(record.path("outputs").toString()));

      var noTrial = list.get(1);
      assertEquals("a2", noTrial.path("primaryKey").asText());
      assertFalse(noTrial.has("subtitle"));
      assertEquals("", noTrial.at("/fields/updatedAt").asText());
      assertEquals("notRun", noTrial.at("/outputs/trialStatus").asText());
      assertTrue(noTrial.at("/outputs/lastTrialAt").isNull());
      assertTrue(noTrial.at("/outputs/lastTrialError").isNull());
    } finally {
      LocaleContextHolder.setLocaleContext(previousLocale);
    }
    verify(actionTrialStore, never()).latest(untested);
    verify(actionTrialStore).latestByActions("domain", actions);
  }

  private void assertTrialDisplay(JSONObject item) {
    assertEquals("failed", item.getString("trialStatus"));
    assertEquals("Action.sandboxTrial.failed", item.getString("trialStatusLabel"));
    assertEquals(Instant.EPOCH.toString(), item.getString("lastTrialAt"));
    assertEquals("invalid order", item.getString("lastTrialError"));
    assertEquals("ACTION_TRIAL_FAILED", item.getString("publishBlockedCode"));
    assertEquals("Try again", item.getString("publishBlockedReason"));
  }

  private JSONObject performExecute(String id, String param) throws Exception {
    return performExecute(id, param, null);
  }

  private JSONObject performExecute(String id, String param, String token) throws Exception {
    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var request = post("/action/execute")
            .header("Accept-Language", "en")
            .param("id", id)
            .param("param", param);
    if (token != null) request.header("tk", token);
    var response = mvc.perform(request)
        .andExpect(status().isOk()).andReturn().getResponse();
    return JSON.parseObject(response.getContentAsString());
  }

  private JSONObject perform(String path, String body) throws Exception {
    return perform(path, body, null);
  }

  private JSONObject perform(String path, String body, String token) throws Exception {
    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var request = post(path)
            .header("Accept-Language", "en")
            .contentType(MediaType.APPLICATION_JSON)
            .content(body);
    if (token != null) request.header("tk", token);
    var response = mvc.perform(request)
        .andExpect(status().isOk()).andReturn().getResponse();
    return JSON.parseObject(response.getContentAsString());
  }
}
