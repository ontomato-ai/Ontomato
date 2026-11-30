package io.ontomato.dataengine.controller;

import static io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.subject;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.security.CaseExecutionGuard;
import io.ontomato.dataengine.service.ActionExecutionFiles;
import io.ontomato.dataengine.service.ActionService;
import io.ontomato.dataengine.service.ActionTrialService;
import io.ontomato.dataengine.service.ActionTrialStore;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.SandboxPermissionService;
import io.ontomato.dataengine.service.SubjectDirectory;
import io.ontomato.dataengine.service.agent.AgentExecutionScope;
import io.ontomato.dataengine.service.agent.OntologyAgentAccess;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SpringBeanUtil;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class ActionFileUploadEndpointTest {
  private final ActionTrialService actionTrials = mock(ActionTrialService.class);
  private final ActionTrialStore actionTrialStore = mock(ActionTrialStore.class);
  private final ActionService actionService = mock(ActionService.class);
  private final LangService langService = mock(LangService.class);
  private final CaseExecutionGuard caseExecutionGuard = new CaseExecutionGuard("");
  private final ActionAuthorization authorization = mock(ActionAuthorization.class);
  private final BusinessConfigService businessConfigService = mock(BusinessConfigService.class);
  private final SandboxPermissionService sandboxPermissions = mock(SandboxPermissionService.class);
  private final IdentityService identityService = mock(IdentityService.class);
  private final AgentExecutionScope agentExecutionScope = mock(AgentExecutionScope.class);
  private final ActionController controller = new ActionController(agentExecutionScope);

  private static Action fileAction(String id) {
    var docParam = new Parameter();
    docParam.setName("doc");
    docParam.setType(Parameter.TYPE_FILE);
    docParam.setDescription("Document to parse");

    var noteParam = new Parameter();
    noteParam.setName("note");
    noteParam.setType(Parameter.TYPE_STRING);
    noteParam.setDescription("Optional note");

    var fn = new Function();
    fn.setId("fn-" + id);
    fn.setDomainId("domain");
    fn.setOperation(Function.OPERATION_WRITE);
    fn.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')\n")));
    fn.setParameters(List.of(docParam, noteParam));

    var action = new Action();
    action.setId(id);
    action.setName("Parse Document");
    action.setDomainId("domain");
    action.setStatus(Action.STATUS_PUBLISHED);
    action.setDefinition(new JSONObject());
    action.setFunction(fn);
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
    ReflectionTestUtils.setField(controller, "subjectDirectory", mock(SubjectDirectory.class));
    ReflectionTestUtils.setField(controller, "objectMapper", new ObjectMapper());
    ReflectionTestUtils.setField(controller, "actionTrials", actionTrials);
    ReflectionTestUtils.setField(controller, "actionTrialStore", actionTrialStore);
    when(langService.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
  }

  @Test
  void executionDefinitionFindAndTrialInputExposeFileCapabilities() throws Exception {
    var action = fileAction("a-file");
    when(actionService.queryById("a-file")).thenReturn(action);
    when(actionService.find(anyString(), isNull(), eq("domain"))).thenReturn(List.of(action));
    when(authorization.standalone(any(), eq(action), eq(ExecutionTarget.LIVE)))
        .thenReturn(new io.ontomato.dataengine.service.CapabilityGrantLookup.Admission(true, List.of()));

    JSONObject execDef = ActionController.executionDefinition(action);
    assertEquals(Boolean.FALSE, execDef.getBoolean("agentAvailable"));
    assertEquals(ActionExecutionFiles.AGENT_UNAVAILABLE_REASON, execDef.getString("agentUnavailableReason"));
    assertEquals(ActionExecutionFiles.MAX_FILE_BYTES, execDef.getLongValue("maxFileBytes"));

    var trialInput = (JSONObject) controller.actionPanelTrialInput().handler()
        .read(subject("domain", "user-1"), Map.of("primaryKey", "a-file"));
    assertEquals(ActionExecutionFiles.MAX_FILE_BYTES, trialInput.getLongValue("maxFileBytes"));
    assertEquals(2, trialInput.getList("parameters", JSONObject.class).size());

    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var findRes = mvc.perform(post("/action/find")
            .header(ControllerConst.LANG_HEADER_KEY, "en")
            .contentType(MediaType.APPLICATION_JSON)
            .content("{\"question\":\"parse\"}"))
        .andExpect(status().isOk()).andReturn().getResponse();
    var findBody = JSON.parseObject(findRes.getContentAsString());
    assertTrue(findBody.getBooleanValue("success"));
    JSONObject found = findBody.getJSONArray("data").getJSONObject(0);
    assertEquals(Boolean.FALSE, found.getBoolean("agentAvailable"));
    assertEquals(ActionExecutionFiles.AGENT_UNAVAILABLE_REASON, found.getString("agentUnavailableReason"));
    assertEquals(ActionExecutionFiles.MAX_FILE_BYTES, found.getLongValue("maxFileBytes"));
  }

  @Test
  void executeRefusesAgentExecutionHeaderOnFileActions() throws Exception {
    var action = fileAction("a-file");
    when(actionService.queryById("a-file")).thenReturn(action);

    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var res = mvc.perform(post("/action/execute")
            .header(ControllerConst.LANG_HEADER_KEY, "en")
            .header(OntologyAgentAccess.AGENT_EXECUTION_HEADER, "run-1")
            .param("id", "a-file")
            .param("param", "{\"note\":\"hi\"}"))
        .andExpect(status().isOk()).andReturn().getResponse();
    var body = JSON.parseObject(res.getContentAsString());
    assertFalse(body.getBooleanValue("success"));
    assertEquals("AGENT_UPLOAD_UNSUPPORTED", body.getString("code"));
    verify(actionService, never()).execute(anyString(), any(), anyString(), any(), any(), anyInt(), any(), any(), any());
    verify(actionService, never()).execute(anyString(), any(), anyString(), any(), any(), anyInt(), any(), any(), any(), anyList());
  }

  @Test
  @SuppressWarnings("unchecked")
  void executeMultipartForwardsSanitizedMetadataAndBase64Uploads() throws Exception {
    var action = fileAction("a-file");
    when(actionService.queryById("a-file")).thenReturn(action);
    var execResult = new PythonExecuteResult();
    execResult.setResult("{\"summary\":\"ok\"}");
    when(actionService.execute(eq("a-file"), any(), eq("en"), any(), any(), anyInt(), any(), any(), any(), anyList()))
        .thenReturn(execResult);

    byte[] bytes = "invoice body".getBytes(StandardCharsets.UTF_8);
    var file = new MockMultipartFile("file", "invoice.txt", "text/plain", bytes);

    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var res = mvc.perform(multipart("/action/execute")
            .file(file)
            .header(ControllerConst.LANG_HEADER_KEY, "en")
            .param("id", "a-file")
            .param("param", "{\"note\":\"check\"}")
            .param("fileMap", "{\"doc\":0}"))
        .andExpect(status().isOk()).andReturn().getResponse();
    var body = JSON.parseObject(res.getContentAsString());
    assertTrue(body.getBooleanValue("success"));

    var paramsCaptor = ArgumentCaptor.forClass(JSONObject.class);
    var filesCaptor = ArgumentCaptor.forClass(List.class);
    verify(actionService).execute(eq("a-file"), paramsCaptor.capture(), eq("en"), any(), any(), anyInt(),
        any(), any(), any(), filesCaptor.capture());

    JSONObject passedParams = paramsCaptor.getValue();
    assertEquals("check", passedParams.getString("note"));
    assertEquals("_uploads/doc/invoice.txt", passedParams.getJSONObject("doc").getString("path"));
    assertEquals(bytes.length, passedParams.getJSONObject("doc").getLongValue("size"));

    List<ActionExecutionFiles.UploadedFile> uploads = filesCaptor.getValue();
    assertEquals(1, uploads.size());
    assertEquals("_uploads/doc/invoice.txt", uploads.get(0).path());
    assertEquals(Base64.getEncoder().encodeToString(bytes), uploads.get(0).base64Content());
  }

  @Test
  @SuppressWarnings("unchecked")
  void trialMultipartForwardsUploadsToActionTrialService() throws Exception {
    var action = fileAction("a-file");
    when(actionService.queryById("a-file")).thenReturn(action);
    when(actionTrials.trialSavedAction(eq("a-file"), any(), any(), eq("en"), any(), any(), anyInt(), any(), anyList()))
        .thenReturn(JSONObject.of("trialId", "t1", "passed", true));

    byte[] bytes = "sample pdf".getBytes(StandardCharsets.UTF_8);
    var file = new MockMultipartFile("file", "sample.pdf", "application/pdf", bytes);

    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    var res = mvc.perform(multipart("/action/trial")
            .file(file)
            .header(ControllerConst.LANG_HEADER_KEY, "en")
            .param("id", "a-file")
            .param("sample", "{\"objDatas\":[],\"relDatas\":[],\"vectorDatas\":[]}")
            .param("parameters", "{\"note\":\"dry-run\"}")
            .param("fileMap", "{\"doc\":0}"))
        .andExpect(status().isOk()).andReturn().getResponse();
    var body = JSON.parseObject(res.getContentAsString());
    assertTrue(body.getBooleanValue("success"));
    assertTrue(body.getJSONObject("data").getBooleanValue("passed"));

    var paramsCaptor = ArgumentCaptor.forClass(JSONObject.class);
    var filesCaptor = ArgumentCaptor.forClass(List.class);
    verify(actionTrials).trialSavedAction(eq("a-file"), any(), paramsCaptor.capture(), eq("en"),
        any(), any(), anyInt(), any(), filesCaptor.capture());

    assertEquals("_uploads/doc/sample.pdf", paramsCaptor.getValue().getJSONObject("doc").getString("path"));
    List<ActionExecutionFiles.UploadedFile> uploads = filesCaptor.getValue();
    assertEquals(1, uploads.size());
    assertEquals(Base64.getEncoder().encodeToString(bytes), uploads.get(0).base64Content());
  }
}
