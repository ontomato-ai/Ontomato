package io.ontomato.dataengine.service.impl;


import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.service.ABCProgramService;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.OwnerFieldRefusal;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SystemUtils;
import io.ontomato.dataengine.util.ZipBundleUtil;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.util.ReflectionTestUtils;

class ActionFunctionAdmissionTest {
  // Every entry point refuses with the same language entry; the wording itself belongs to the language file.
  private String message;
  private final FunctionDao functions = mock(FunctionDao.class);
  private final ActionDao actions = mock(ActionDao.class);
  private final ABCProgramService programs = mock(ABCProgramService.class);
  private final ActionServiceImpl service = spy(new ActionServiceImpl());
  private final QueryAccessService.GrantUser user = new QueryAccessService.GrantUser("user-a", "domain-a");

  @BeforeEach
  void setup() throws Exception {
    var messages = new LangServiceImpl();
    var english = JSON.parseArray(Files.readString(Path.of("conf-defaults/lang/en.json")));
    for (int i = 0; i < english.size(); i++)
      if ("Action.unsupportedFunction".equals(english.getJSONObject(i).getString("key")))
        message = english.getJSONObject(i).getString("value");
    ReflectionTestUtils.setField(messages, "langMap", Map.of("en", english));
    ReflectionTestUtils.setField(service, "langService", messages);
    ReflectionTestUtils.setField(service, "functionDao", functions);
    ReflectionTestUtils.setField(service, "authorization", mock(ActionAuthorization.class));
    ReflectionTestUtils.setField(service, "actionDao", actions);
    ReflectionTestUtils.setField(service, "abcProgramService", programs);
  }

  private Action action(String operation) {
    var function = new Function();
    function.setOperation(operation);
    function.setDomainId("domain-a");
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')")));
    var action = new Action();
    action.setDomainId("domain-a");
    action.setStatus(Action.STATUS_PUBLISHED);
    action.setFunction(function);
    return action;
  }

  private Action draft(String operation) {
    var action = action(operation);
    action.setStatus(Action.STATUS_PENDING_REVIEW);
    return action;
  }

  @ParameterizedTest
  @ValueSource(strings = {Function.OPERATION_READ, Function.OPERATION_PRODUCT})
  void saveRejectsNonWriteFunctionsBeforePersisting(String operation) {
    var error = assertThrows(OwnerFieldRefusal.class, () -> service.save(draft(operation), null, null, "en"));
    assertEquals("ACTION_FUNCTION_INVALID", error.code());
    assertTrue(error.getMessage().endsWith(message));
    assertEquals("/function", error.errors().get(0).get("field").asText());
    assertEquals("invalid_object", error.errors().get(0).get("code").asText());
    verifyNoInteractions(functions, actions);
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void existingIdIsJudgedByTheSubmittedOperation(boolean filesPresent) {
    var submitted = draft(Function.OPERATION_READ);
    if (!filesPresent) submitted.getFunction().setFiles(null);
    submitted.getFunction().setId("function-a");
    var stored = new Function();
    stored.setOperation(Function.OPERATION_WRITE);
    stored.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')")));
    when(functions.queryById("function-a")).thenReturn(stored);
    var error = assertThrows(OwnerFieldRefusal.class, () -> service.save(submitted, null, null, "en"));
    assertEquals("ACTION_FUNCTION_INVALID", error.code());
    assertTrue(error.getMessage().endsWith(message));
    assertEquals("/function", error.errors().get(0).get("field").asText());
    verify(functions, never()).save(any(), anyString());
    verifyNoInteractions(actions);
  }

  @ParameterizedTest
  @ValueSource(strings = {Function.OPERATION_READ, Function.OPERATION_PRODUCT})
  void formAndExecutionRejectStoredInvalidAssetsWithTheSameMessage(String operation) throws Exception {
    doReturn(action(operation)).when(service).queryById("action-a");
    var formError = assertThrows(OwnerRefusal.class,
        () -> service.form("action-a", new JSONObject(), null, List.of(), "en", user, new UserDataPermission(), io.ontomato.dataengine.service.ExecutionTarget.LIVE));
    var executionError = assertThrows(OwnerRefusal.class,
        () -> service.execute("action-a", new JSONObject(), "en", user, new UserDataPermission(), 1));
    assertEquals("ACTION_NOT_EXECUTABLE", formError.code());
    assertEquals("ACTION_NOT_EXECUTABLE", executionError.code());
    assertTrue(formError.getMessage().endsWith(message));
    assertTrue(executionError.getMessage().endsWith(message));
    verifyNoInteractions(programs);
  }

  @ParameterizedTest
  @ValueSource(strings = {Function.OPERATION_READ, Function.OPERATION_PRODUCT})
  void importRejectsInvalidFunctionsBeforeSaving(String operation) throws Exception {
    var action = action(operation);
    action.getFunction().setId("function-a");
    byte[] bundle = ZipBundleUtil.zip("actions.json",
        JSON.toJSONBytes(List.of(action), Feature.WriteMapNullValue));
    try (var system = mockStatic(SystemUtils.class)) {
      system.when(SystemUtils::getCurUser).thenReturn(user);
      var result = service.importActions(bundle, "en");
      assertFalse(result.getBooleanValue("success"));
      assertEquals(0, result.getIntValue("successCount"));
      assertTrue(result.getJSONArray("failures").getJSONObject(0).getString("message").endsWith(message));
    }
    verifyNoInteractions(functions, actions);
  }
}
