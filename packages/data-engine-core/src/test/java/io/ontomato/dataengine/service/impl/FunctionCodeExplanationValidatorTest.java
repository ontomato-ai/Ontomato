package io.ontomato.dataengine.service.impl;

import static org.junit.jupiter.api.Assertions.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.QueryPermissions;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

class FunctionCodeExplanationValidatorTest {
  static final List<FunctionFile> FILES = List.of(
      new FunctionFile("main.py", "# ontomato-python:2\nimport helpers\n"),
      new FunctionFile("helpers.py", "pass\n"));
  static final List<Map<String, Object>> SCHEMA = List.of(Map.of("className", "Employee", "attrs",
      List.of(Map.of("name", "salary", "enable", true))));

  static JSONObject segment(String file, int end) {
    var segment = JSONObject.of("id", "s1", "kind", "COMPUTE", "title", "Calculate salary",
        "codeRange", JSONObject.of("start", 1, "end", end));
    if (file != null) segment.put("file", file);
    return segment;
  }

  static JSONObject column(String key, String attr) {
    return JSONObject.of("key", key, "transform", "Calculate the mean",
        "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", attr, "use", "aggregate")));
  }

  @Test
  void checksEachNestedFileRangeAndPersistsInheritedFile() {
    var parent = segment("main.py", 2);
    var child = segment(null, 2);
    var helper = segment("helpers.py", 2);
    parent.put("children", JSONArray.of(child, helper));
    var result = JSONObject.of("segs", JSONArray.of(parent));
    var invalid = assertThrows(IllegalArgumentException.class, () ->
        FunctionCodeExplanationValidator.validate(Function.OPERATION_WRITE, FILES, result, null, SCHEMA));
    assertTrue(invalid.getMessage().contains("segs[0].children[1].codeRange"));

    helper.getJSONObject("codeRange").put("end", 1);
    var verified = FunctionCodeExplanationValidator.validate(Function.OPERATION_WRITE, FILES, result, null, SCHEMA);
    var children = verified.codeSegments().getJSONObject(0).getJSONArray("children");
    assertEquals("main.py", children.getJSONObject(0).getString("file"));
    assertEquals("helpers.py", children.getJSONObject(1).getString("file"));
    assertNull(verified.sourceAnalysis());
  }

  @Test
  void requiresReadLineageAndRevalidatesStoredGraphAgainstCurrentSchema() {
    var result = JSONObject.of("segs", JSONArray.of(segment("main.py", 2)));
    assertThrows(IllegalArgumentException.class, () ->
        FunctionCodeExplanationValidator.validate(Function.OPERATION_READ, FILES, result, null, SCHEMA));
    result.put("outputColumns", JSONArray.of(column("avg", "missing")));
    assertThrows(IllegalArgumentException.class, () ->
        FunctionCodeExplanationValidator.validate(Function.OPERATION_READ, FILES, result, null, SCHEMA));

    result.put("outputColumns", JSONArray.of(column("avg", "salary")));
    var verified = FunctionCodeExplanationValidator.validate(Function.OPERATION_READ, FILES, result, null, SCHEMA);
    assertEquals(Set.of(new QueryPermissions.Source("Employee", "salary", QueryPermissions.Use.AGGREGATE)),
        QueryPermissions.sources(verified.sourceAnalysis()).get("avg"));

    var function = new Function();
    function.setOperation(Function.OPERATION_READ);
    function.setFiles(FILES);
    function.setCodeSegments(verified.codeSegments());
    function.setCodeHash(FunctionPackage.hash(FILES));
    function.setExplanationVersion(Function.EXPLANATION_VERSION);
    var returns = new ReturnDef();
    returns.setSourceAnalysis(verified.sourceAnalysis());
    function.setReturnDef(returns);
    assertTrue(FunctionCodeExplanationValidator.ready(function));
    assertDoesNotThrow(() -> FunctionCodeExplanationValidator.requireReady(function, SCHEMA));
    assertEquals("FUNCTION_EXPLANATION_REQUIRED", assertThrows(OwnerRefusal.class,
        () -> FunctionCodeExplanationValidator.requireReady(function, List.of())).code());
  }
}
