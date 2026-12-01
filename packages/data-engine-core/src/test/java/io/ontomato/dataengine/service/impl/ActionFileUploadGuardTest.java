package io.ontomato.dataengine.service.impl;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.WorkflowDao;
import io.ontomato.dataengine.service.ActionExecutionFiles;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.PythonAuthority;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.RuntimeCodeClient;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport;
import io.ontomato.dataengine.service.scheduling.OntologyScheduleReferences;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

class ActionFileUploadGuardTest {

  @Test
  @SuppressWarnings("unchecked")
  void pythonExecuteServiceInjectsUploadedFilesWithBase64Encoding() throws Exception {
    var entrance = new io.ontomato.dataengine.service.BackendSessionEntrance();
    ReflectionTestUtils.setField(
        entrance, "sessionRegistryService", mock(io.ontomato.dataengine.service.SessionRegistryService.class));
    entrance.publishInstance();
    var runtime = mock(RuntimeCodeClient.class);
    var grants = mock(QueryGrantService.class);
    var service = new PythonExecuteServiceImpl(runtime, grants);

    when(runtime.pythonHelper()).thenReturn("# helper\n");
    when(runtime.ontologyUrl()).thenReturn("http://127.0.0.1:8080");
    when(runtime.execution(eq("d1"), anyString())).thenReturn(JSONObject.of(
        "status", "stopped",
        "exitCode", 0,
        "outputs", JSONArray.of(JSONObject.of("name", "stdout"))));
    when(runtime.output(eq("d1"), anyString(), eq("stdout"))).thenReturn("{\"pages\":3}");

    String b64 = Base64.getEncoder().encodeToString("hello".getBytes(StandardCharsets.UTF_8));
    var result = service.executeFiles(
        "sess-1",
        List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')\n")),
        1,
        "en",
        PythonAuthority.write("u1", "d1", null),
        JSONObject.of("doc", JSONObject.of("path", "_uploads/doc/sample.pdf", "name", "sample.pdf")),
        List.of(new ActionExecutionFiles.UploadedFile("_uploads/doc/sample.pdf", b64)));

    assertEquals("{\"pages\":3}", result.getResult());
    assertNull(result.getError());

    var bodyCaptor = ArgumentCaptor.forClass(Object.class);
    verify(runtime).request(eq("d1"), eq("sess-1"), eq("/v1/code-executions"), eq("POST"), bodyCaptor.capture(), anyString());
    Map<String, Object> body = (Map<String, Object>) bodyCaptor.getValue();
    List<Map<String, String>> files = (List<Map<String, String>>) body.get("files");
    var uploaded = files.stream()
        .filter(f -> "_uploads/doc/sample.pdf".equals(f.get("path")))
        .findFirst()
        .orElseThrow();
    assertEquals(b64, uploaded.get("content"));
    assertEquals("base64", uploaded.get("encoding"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void actionSaveRefusesAddingFileParameterWhenReferencedByTriggerOrWorkflow() throws Exception {
    var service = new ActionServiceImpl();
    var actionDao = mock(ActionDao.class);
    var functionDao = mock(FunctionDao.class);
    var workflowDao = mock(WorkflowDao.class);
    var scheduledReferences = mock(OntologyScheduleReferences.class);
    var store = mock(OntologyAgentStore.class);
    var authorization = mock(ActionAuthorization.class);
    var langService = mock(LangService.class);

    ReflectionTestUtils.setField(service, "actionDao", actionDao);
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    ReflectionTestUtils.setField(service, "workflowDao", workflowDao);
    ReflectionTestUtils.setField(service, "scheduledReferences", scheduledReferences);
    ReflectionTestUtils.setField(service, "store", store);
    ReflectionTestUtils.setField(service, "authorization", authorization);
    ReflectionTestUtils.setField(service, "langService", langService);

    when(store.transaction(any(Supplier.class))).thenAnswer(inv -> ((Supplier<?>) inv.getArgument(0)).get());
    when(authorization.subject("d1", "u1")).thenReturn(CapabilityDefinitionTestSupport.subject("d1", "u1"));

    var existingFn = new Function();
    existingFn.setId("fn-1");
    existingFn.setDomainId("d1");
    existingFn.setOperation(Function.OPERATION_WRITE);
    existingFn.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')\n")));
    existingFn.setParameters(List.of());

    var existing = new Action();
    existing.setId("act-1");
    existing.setDomainId("d1");
    existing.setOrigin(Action.ORIGIN_USER);
    existing.setStatus(Action.STATUS_PENDING_REVIEW);
    existing.setCreatedBy("u1");
    existing.setFunction(existingFn);

    when(actionDao.queryById("act-1")).thenReturn(new Object[]{existing, "fn-1"});
    when(functionDao.queryById("fn-1")).thenReturn(existingFn);

    var fileParam = new Parameter();
    fileParam.setName("doc");
    fileParam.setType(Parameter.TYPE_FILE);
    var updatedFn = new Function();
    updatedFn.setId("fn-1");
    updatedFn.setDomainId("d1");
    updatedFn.setOperation(Function.OPERATION_WRITE);
    updatedFn.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')\n")));
    updatedFn.setParameters(List.of(fileParam));

    var incoming = new Action();
    incoming.setId("act-1");
    incoming.setDomainId("d1");
    incoming.setName("Updated");
    incoming.setStatus(Action.STATUS_PENDING_REVIEW);
    incoming.setFunction(updatedFn);

    var owner = new OntologyAgentStore.Owner("u1", "d1");

    when(scheduledReferences.referencesAction("act-1")).thenReturn(true);
    when(workflowDao.referencesAction("d1", "act-1")).thenReturn(false);
    OwnerRefusal triggerRefusal = assertThrows(OwnerRefusal.class, () -> service.save(incoming, null, owner, "en"));
    assertEquals("ACTION_FILE_TRIGGER_UNSUPPORTED", triggerRefusal.code());

    when(scheduledReferences.referencesAction("act-1")).thenReturn(false);
    when(workflowDao.referencesAction("d1", "act-1")).thenReturn(true);
    OwnerRefusal workflowRefusal = assertThrows(OwnerRefusal.class, () -> service.save(incoming, null, owner, "en"));
    assertEquals("ACTION_FILE_WORKFLOW_UNSUPPORTED", workflowRefusal.code());
  }
}
