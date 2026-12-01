package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.service.agent.AgentHttpException;
import io.ontomato.dataengine.service.agent.OntologyGenerationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Create;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Kind;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import java.util.List;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

/** Regression tests for unified function dataset settlement, outputs/ path resolution, and pre-model fail-fast checks. */
class MetricSettlementServiceTest {
  private MetricViewService metrics;
  private OntologyQueryService ontology;
  private OntologyGenerationService generation;
  private SubjectValueResolver subjects;
  private CapabilityDefinitions definitions;
  private MetricSettlementService service;
  private User user;

  private static final String MAIN_PY = "# ontomato-python:2\nimport json\nprint(json.dumps({\"answer\": [{\"value\": 1291}]}))\n";
  private static final String QUERY_JSON = "{\"answer\":{\"steps\":[{\"graph\":{\"patterns\":[]}}]}}";

  @BeforeEach
  void setup() {
    metrics = mock(MetricViewService.class);
    ontology = mock(OntologyQueryService.class);
    generation = mock(OntologyGenerationService.class);
    subjects = new SubjectValueResolver(mock(SubjectAttributeLookup.class));
    definitions = mock(CapabilityDefinitions.class);
    service = new MetricSettlementService(metrics, ontology, generation, subjects);
    ReflectionTestUtils.setField(service, "definitions", definitions);
    user = mock(User.class);
    when(user.getId()).thenReturn("u-1");
    when(user.getDomainId()).thenReturn("domain-a");
  }

  @Test
  void resolveOutputFileAcceptsBothPrefixedAndPackageRelativePathsPinnedUnderOutputs() {
    var prefixed = OntologyGenerationService.resolveOutputFile("outputs/main.py");
    assertEquals("main.py", prefixed.packagePath());
    assertEquals("outputs/main.py", prefixed.artifactPath());

    var nestedPrefixed = OntologyGenerationService.resolveOutputFile("outputs/queries/org_all.json");
    assertEquals("queries/org_all.json", nestedPrefixed.packagePath());
    assertEquals("outputs/queries/org_all.json", nestedPrefixed.artifactPath());

    var bare = OntologyGenerationService.resolveOutputFile("main.py");
    assertEquals("main.py", bare.packagePath());
    assertEquals("outputs/main.py", bare.artifactPath());

    var nestedBare = OntologyGenerationService.resolveOutputFile("queries/org_all.json");
    assertEquals("queries/org_all.json", nestedBare.packagePath());
    assertEquals("outputs/queries/org_all.json", nestedBare.artifactPath());
  }

  @Test
  void resolveOutputFileRejectsTraversalAbsoluteReservedAndEmptyPathsWith422() {
    for (Object invalid : new Object[] {
        null, "", "   ", 123, "outputs/", "/etc/passwd", "../secret.py",
        "outputs/../secret.py", "./main.py", "outputs/./main.py",
        "query_runtime.py", "outputs/query_runtime.py", "_uploads/a.txt", "outputs/_uploads/a.txt"
    }) {
      AgentHttpException ex = assertThrows(
          AgentHttpException.class,
          () -> OntologyGenerationService.resolveOutputFile(invalid),
          "Expected 422 for " + invalid);
      assertEquals(422, ex.status());
      assertEquals("INVALID_RESULT_PATH", ex.code());
    }
  }

  @Test
  void settlesUnifiedFilesDatasetIntoAdoptedMetricCandidate() throws Exception {
    var delivered = mock(OntologyGenerationService.Generation.class);
    when(delivered.result()).thenReturn(JSONObject.of(
        "kind", "create",
        "name", "Active Staff By College",
        "logic", "Count active staff grouped by college",
        "parameters", new JSONArray(),
        "columnLabels", JSONObject.of("value", "Active Staff"),
        "files", JSONArray.of(
            JSONObject.of("path", "main.py", "content", MAIN_PY),
            JSONObject.of("path", "queries/org_all.json", "content", QUERY_JSON))));
    when(delivered.settle(any())).thenAnswer(call -> {
      OntologyGenerationService.Work<?> work = call.getArgument(0);
      return work.run();
    });
    var promptCaptor = ArgumentCaptor.forClass(String.class);
    when(generation.settleMetricView(eq("biz-1"), promptCaptor.capture(), eq("zh-CN"), eq("domain-a")))
        .thenReturn(delivered);

    when(metrics.generateFromFunction(any())).thenAnswer(call -> {
      Function fn = call.getArgument(0);
      MetricView mv = new MetricView();
      mv.setName(fn.getName());
      mv.setFunction(fn);
      mv.setDomainId(fn.getDomainId());
      mv.setStatus(MetricView.STATUS_PENDING_REVIEW);
      return mv;
    });
    when(metrics.saveAdoptedCandidate(any(), eq(user), eq("zh-CN"))).thenAnswer(call -> {
      MetricView mv = call.getArgument(0);
      mv.setId("metric-adopted-1");
      return mv;
    });

    JSONObject input = JSONObject.of(
        "question", "Count active staff by college",
        "recipe", JSONObject.of(
            "kind", "files",
            "files", JSONArray.of(
                JSONObject.of("path", "main.py", "content", MAIN_PY),
                JSONObject.of("path", "queries/org_all.json", "content", QUERY_JSON)),
            "parameters", new JSONObject()),
        "outputShape", JSONObject.of("cardKind", "metric"));

    JSONObject settled = service.settle("biz-1", input, user, "zh-CN", true, null, work -> work.run());

    assertEquals("metric-adopted-1", settled.getString("metricId"));
    assertEquals(MetricView.STATUS_PENDING_REVIEW, settled.getString("status"));
    assertEquals("Active Staff By College", settled.getString("name"));
    assertTrue(promptCaptor.getValue().contains("outputs/main.py"),
        "Settlement prompt must explicitly show outputs/ prefix for filePaths");
    verify(definitions).require(any(), eq(new Create(Kind.METRIC)));
    verify(metrics).saveAdoptedCandidate(any(), eq(user), eq("zh-CN"));
    verify(delivered).close();
  }

  @Test
  void failsFastBeforeModelWhenMetricCreatePermissionIsDenied() {
    doThrow(new AgentHttpException(403, "CREATE_FORBIDDEN", "Create forbidden"))
        .when(definitions).require(any(), eq(new Create(Kind.METRIC)));

    JSONObject input = JSONObject.of(
        "question", "Count active staff by college",
        "recipe", JSONObject.of(
            "kind", "files",
            "files", JSONArray.of(JSONObject.of("path", "main.py", "content", MAIN_PY)),
            "parameters", new JSONObject()));

    AgentHttpException denied = assertThrows(AgentHttpException.class, () ->
        service.settle("biz-2", input, user, "zh-CN", true, null, work -> work.run()));
    assertEquals(403, denied.status());
    assertEquals("CREATE_FORBIDDEN", denied.code());
    verifyNoInteractions(generation);
  }

  @Test
  void failsFastBeforeModelWhenRecipeIsInvalid() {
    JSONObject blankPython = JSONObject.of(
        "question", "Count staff",
        "recipe", JSONObject.of("kind", "python", "code", "   "));
    assertThrows(IllegalArgumentException.class, () ->
        service.settle("biz-3", blankPython, user, "zh-CN", true, null, work -> work.run()));

    JSONObject emptyFiles = JSONObject.of(
        "question", "Count staff",
        "recipe", JSONObject.of("kind", "files", "files", new JSONArray()));
    assertThrows(IllegalArgumentException.class, () ->
        service.settle("biz-4", emptyFiles, user, "zh-CN", true, null, work -> work.run()));

    JSONObject missingMetricId = JSONObject.of(
        "question", "Count staff",
        "recipe", JSONObject.of("kind", "metric", "revision", "r1", "parameters", new JSONObject()));
    assertThrows(AgentHttpException.class, () ->
        service.settle("biz-5", missingMetricId, user, "zh-CN", true, null, work -> work.run()));

    verifyNoInteractions(generation, ontology);
  }
}
