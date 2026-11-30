package io.ontomato.dataengine.schedules;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.service.ActionService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.WorkflowService;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import java.util.List;
import org.junit.jupiter.api.Test;

class TriggerFileActionRefusalTest {

  private static Action publishedAction(String id, Parameter... params) {
    Function function = new Function();
    function.setId("fn-" + id);
    function.setDomainId("d1");
    function.setOperation(Function.OPERATION_WRITE);
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('ok')\n")));
    function.setParameters(List.of(params));

    Action action = new Action();
    action.setId(id);
    action.setName("Action " + id);
    action.setDomainId("d1");
    action.setStatus(Action.STATUS_PUBLISHED);
    action.setFunction(function);
    return action;
  }

  @Test
  void verifyTargetRefusesFileActionsAndTargetsListFiltersThemOut() {
    var actions = mock(ActionService.class);
    var actionAccess = mock(ActionAuthorization.class);
    var workflows = mock(WorkflowService.class);
    var definitions = mock(CapabilityDefinitions.class);
    var capabilities = new TriggerCapabilities(actions, actionAccess, workflows, definitions, "http://127.0.0.1:18600");

    var fileParam = new Parameter();
    fileParam.setName("doc");
    fileParam.setType(Parameter.TYPE_FILE);
    var fileAction = publishedAction("a-file", fileParam);
    var textParam = new Parameter();
    textParam.setName("note");
    textParam.setType(Parameter.TYPE_STRING);
    var plainAction = publishedAction("a-plain", textParam);

    when(actions.queryById("a-file")).thenReturn(fileAction);
    when(actions.queryList(Action.STATUS_PUBLISHED, null, null, "d1"))
        .thenReturn(List.of(fileAction, plainAction));
    when(workflows.queryList(any(), eq("d1"))).thenReturn(List.of());
    when(actionAccess.standalone(any(), any(), eq(ExecutionTarget.LIVE)))
        .thenReturn(new io.ontomato.dataengine.service.CapabilityGrantLookup.Admission(true, List.of()));

    var def = new TaskDefinition(
        "t1", null, ScheduleJson.object("parameters", ScheduleJson.object()), "1",
        ScheduleJson.object(), "UTC", null, "", "action", "a-file");
    var error = assertThrows(ScheduleException.class, () -> capabilities.verifyTarget(def, "d1", "en"));
    assertEquals(422, error.getStatusCode().value());
    assertEquals("TARGET_UNAVAILABLE", error.code);

    var subject = CapabilityDefinitionTestSupport.subject("d1", "u1");
    var listed = capabilities.targets(subject).path("actions");
    assertEquals(1, listed.size());
    assertEquals("a-plain", listed.get(0).path("id").asText());
  }
}
