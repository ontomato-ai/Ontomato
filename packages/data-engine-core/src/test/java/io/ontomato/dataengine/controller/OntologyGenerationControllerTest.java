package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.agent.*;
import io.ontomato.dataengine.service.impl.ActionDraftService;
import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

class OntologyGenerationControllerTest {
  private static List<Map<String, Object>> dslFiles() {
    var file = new LinkedHashMap<String, Object>();
    file.put("path", "query.json");
    file.put("content", "{\"answer\":{\"steps\":[{\"graph\":{\"patterns\":[]},\"output\":{\"to_user\":true,\"fields\":[]}}]}}");
    return List.of(file);
  }

  private static Map<String, Object> historicalRun() {
    var run = new LinkedHashMap<String, Object>();
    run.put("hostId", "workbench");
    run.put("sessionId", "11111111-1111-1111-1111-111111111111");
    run.put("runId", "22222222-2222-2222-2222-222222222222");
    run.put("ownerId", "user-1");
    run.put("executionUserId", "user-1");
    run.put("domainId", "domain-1");
    run.put("classNames", List.of("person"));
    run.put("expiresAt", 1_900_000_000_000L);
    return run;
  }

  private static Map<String, Object> hostRun() {
    var run = new LinkedHashMap<String, Object>(historicalRun());
    run.put("target", Map.of("kind", "live"));
    return run;
  }

  @Test
  void authoringAdoptAcceptsUnifiedFunctionFilesAndAutoWrapsPureDsl() throws Exception {
    var access = mock(OntologyAgentAccess.class);
    var platform = mock(PlatformAuthoringService.class);
    var controller = new OntologyGenerationController(
        mock(OntologyGenerationService.class),
        mock(GenerationOperations.class),
        access,
        mock(OntologyAgentStore.class),
        mock(AgentRuntimeClient.class),
        mock(ActionDraftService.class));
    ReflectionTestUtils.setField(controller, "platform", platform);

    var fn = new LinkedHashMap<String, Object>();
    fn.put("name", "Headcount");
    fn.put("operation", Function.OPERATION_READ);
    fn.put("files", dslFiles());
    fn.put("sourceArtifact", null);

    var definition = new LinkedHashMap<String, Object>();
    definition.put("id", "metric-1");
    definition.put("name", "Headcount");
    definition.put("description", "Draft description");
    definition.put("function", fn);

    var requestBody = new LinkedHashMap<String, Object>();
    requestBody.put("run", historicalRun());
    requestBody.put("input", Map.of("definition", definition));

    when(platform.operate(eq("metric-view"), eq("adopt"), any(), any(), eq("zh-CN")))
        .thenReturn(JSONObject.of("ok", true));

    controller.authoring("metric-view", "adopt", requestBody, "zh-CN", mock(HttpServletRequest.class));

    var inputCaptor = ArgumentCaptor.forClass(JSONObject.class);
    verify(platform).operate(eq("metric-view"), eq("adopt"), any(), inputCaptor.capture(), eq("zh-CN"));
    JSONObject receivedDefinition = inputCaptor.getValue().getJSONObject("definition");

    Function parsed = Function.fromAsset(receivedDefinition);
    var accepted = FunctionPackage.accept(parsed.getFiles(), parsed.getParameters(), "zh-CN");
    assertTrue(FunctionPackage.isPureDsl(accepted, parsed.getParameters()));
    assertEquals(2, accepted.size());
  }

  @Test
  void authoringAndExternalTestAcceptUnifiedFilesAndColumnLabels() throws Exception {
    var access = mock(OntologyAgentAccess.class);
    var platform = mock(PlatformAuthoringService.class);
    var caller = mock(OntologyAgentAccess.Context.class);
    when(access.current(any())).thenReturn(caller);

    var controller = new OntologyGenerationController(
        mock(OntologyGenerationService.class),
        mock(GenerationOperations.class),
        access,
        mock(OntologyAgentStore.class),
        mock(AgentRuntimeClient.class),
        mock(ActionDraftService.class));
    ReflectionTestUtils.setField(controller, "platform", platform);

    var testInput = new LinkedHashMap<String, Object>();
    testInput.put("files", dslFiles());
    testInput.put("columnLabels", Map.of("count", "Count"));

    var platformBody = new LinkedHashMap<String, Object>();
    platformBody.put("run", hostRun());
    platformBody.put("input", testInput);

    when(platform.operate(eq("metric-view"), eq("test"), any(), any(), eq("en")))
        .thenReturn(JSONObject.of("ok", true));
    when(platform.operateExternal(anyString(), eq("metric-view"), eq("test"), any(), eq(caller)))
        .thenReturn(JSONObject.of("ok", true));

    controller.authoring("metric-view", "test", platformBody, "en", mock(HttpServletRequest.class));
    controller.externalAuthoring(
        "22222222-2222-2222-2222-222222222222", "metric-view", "test", testInput, mock(HttpServletRequest.class));

    var platformCaptor = ArgumentCaptor.forClass(JSONObject.class);
    verify(platform).operate(eq("metric-view"), eq("test"), any(), platformCaptor.capture(), eq("en"));
    assertEquals("query.json", platformCaptor.getValue().getJSONArray("files").getJSONObject(0).getString("path"));

    var externalCaptor = ArgumentCaptor.forClass(JSONObject.class);
    verify(platform).operateExternal(
        eq("22222222-2222-2222-2222-222222222222"), eq("metric-view"), eq("test"), externalCaptor.capture(), eq(caller));
    assertEquals("query.json", externalCaptor.getValue().getJSONArray("files").getJSONObject(0).getString("path"));
  }

  @Test
  void authoringFilesWorkThroughTheJacksonRequestBoundary() throws Exception {
    var platform = mock(PlatformAuthoringService.class);
    var controller = new OntologyGenerationController(mock(OntologyGenerationService.class),
        mock(GenerationOperations.class), mock(OntologyAgentAccess.class), mock(OntologyAgentStore.class),
        mock(AgentRuntimeClient.class), mock(ActionDraftService.class));
    ReflectionTestUtils.setField(controller, "platform", platform);
    var mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(controller).build();
    var input = Map.of("files", List.of(Map.of("path", "main.py", "content", "# ontomato-python:2\npass\n")));
    mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders
        .post("/ontology/ai/generation/platform/metric-view/test")
        .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
        .content(new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsString(
            Map.of("run", hostRun(), "input", input))))
        .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.status().isOk());
    var received = ArgumentCaptor.forClass(JSONObject.class);
    verify(platform).operate(eq("metric-view"), eq("test"), any(), received.capture(), eq("en"));
    assertEquals("main.py", received.getValue().getJSONArray("files").getJSONObject(0).getString("path"));
  }
}
