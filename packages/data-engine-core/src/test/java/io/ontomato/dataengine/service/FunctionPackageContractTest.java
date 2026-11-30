package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.function.*;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.service.sys.bean.permission.*;
import java.util.*;
import org.junit.jupiter.api.Test;

/** Cross-boundary unified FunctionPackage invariants without a database, runtime, model or network. */
class FunctionPackageContractTest {
  private static final String PURE_DSL = """
      {"problem":"Employee headcount","answer":{"steps":[{
        "graph":{"patterns":[{"objects":[{"idx":0,"variable":"e","class":"/Employee"}]}]},
        "output":{"to_user":true,"fields":[{"variable":"e","field":"*","function":"COUNT","as":"headcount"}]}
      }]}}
      """;

  private List<Map<String, Object>> definitions() {
    return List.of(JSONObject.of("className", "/Employee", "attrs",
        JSONArray.of(JSONObject.of("name", "salary", "type", "number", "enable", true))));
  }

  private UserDataPermission permission() {
    var p = new UserDataPermission();
    var fields = new FieldPermission("/Employee");
    fields.getGroupableColumns().add("salary");
    p.addFieldPermission(fields);
    return p;
  }

  private QueryAccessService.Access access() {
    return new QueryAccessService.Access(
        new QueryAccessService.GrantUser("reader", "domain"), permission(), null, null, null, List.of("/Employee"));
  }

  @Test
  void pureDslDeliveryFreezesFilesWithoutRunningPython() throws Exception {
    var ontology = mock(OntologyQueryService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", definitions()));
    when(ontology.execute(any(), any())).thenReturn(Map.of("data",
        List.of(Map.of("answer", List.of(Map.of("headcount", 2))))));
    var python = mock(PythonExecuteService.class);
    var recipe = JSONObject.of(
        "kind", "files",
        "files", JSONArray.of(JSONObject.of("path", "query.json", "content", PURE_DSL)),
        "parameters", new JSONObject(),
        "columnLabels", JSONObject.of("headcount", "Employees"));
    var result = new QueryOutputService(
        python, null, ontology, null,
        new SubjectValueResolver(mock(SubjectAttributeLookup.class)))
        .execute(UUID.randomUUID().toString(), recipe, null, access(), "en");
    assertEquals(2, result.getJSONArray("rows").getJSONObject(0).get("headcount"));
    assertEquals(2, result.getJSONObject("recipe").getJSONArray("files").size());
    assertFalse(result.getJSONObject("recipe").getString("filesSha256").isEmpty());
    assertNotNull(result.getJSONObject("recipe").getString("executionInputSha256"));
    verifyNoInteractions(python);
  }

  @Test
  void functionHasOneDefinitionBindingsDoNotMutateItAndRevisionTracksEveryFile() {
    var function = new Function();
    function.setOperation(Function.OPERATION_READ);
    var p = new Parameter();
    p.setName("threshold");
    p.setType(Parameter.TYPE_NUMBER);
    p.setValue(20);
    function.setParameters(List.of(p));
    function.setFiles(List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nimport helper\nprint('{}')\n"),
        new FunctionFile("helper.py", "FACTOR = 1\n")));
    var before = FunctionPackage.hash(function.getFiles());
    var execution = MetricViewBindings.executionFunction(function, JSONObject.of("threshold", 40));
    assertEquals(40, execution.getParameters().get(0).getValue());
    assertEquals(20, function.getParameters().get(0).getValue());
    assertEquals(before, FunctionPackage.hash(function.getFiles()));

    var metric = new MetricView();
    metric.setId("m1");
    metric.setFunction(function);
    String revision = OntologyQueryService.revision(metric);
    // Changing a helper file (not just main.py) must invalidate the metric revision.
    function.setFiles(List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nimport helper\nprint('{}')\n"),
        new FunctionFile("helper.py", "FACTOR = 2\n")));
    assertNotEquals(revision, OntologyQueryService.revision(metric));
  }

  @Test
  void columnLabelMismatchListsMissingAndExtraOutputs() {
    var graph = JSONObject.of("nodes", JSONArray.of(
        JSONObject.of("kind", "output", "key", "total"), JSONObject.of("kind", "output", "key", "count")));
    var error = assertThrows(IllegalArgumentException.class,
        () -> FunctionPackage.applyLabels(graph, JSONObject.of("total", "Total", "legacy", "Legacy")));
    assertTrue(error.getMessage().contains("missing labels for [count]"), error.getMessage());
    assertTrue(error.getMessage().contains("extra labels for [legacy]"), error.getMessage());
  }

  @Test
  void retiredCodeAndQueryPackageFieldsAreRejectedAtFunctionInputBoundary() {
    assertThrows(IllegalArgumentException.class, () -> Function.fromInput(JSONObject.of(
        "name", "Legacy", "operation", Function.OPERATION_WRITE, "code", "# ontomato-python:2\npass")));
    assertThrows(IllegalArgumentException.class, () -> Function.fromInput(JSONObject.of(
        "name", "Legacy", "operation", Function.OPERATION_READ, "queryPackage", JSONObject.of())));
  }
}
