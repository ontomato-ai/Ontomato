package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

class FunctionPackageTest {

  private static List<Map<String, Object>> classDefs() {
    return List.of(Map.of(
        "className", "Employee",
        "showName", "员工",
        "attrs", List.of(
            Map.of("name", "id", "showName", "工号", "enable", true),
            Map.of("name", "dept", "showName", "部门", "enable", true),
            Map.of("name", "salary", "showName", "薪资", "enable", true),
            Map.of("name", "disabled_col", "showName", "禁用列", "enable", false))));
  }

  private static String sampleDsl() {
    return JSONObject.of(
        "problem", "List employees",
        "answer", JSONObject.of("steps", JSONArray.of(JSONObject.of(
            "graph", JSONObject.of("patterns", JSONArray.of(JSONObject.of(
                "objects", JSONArray.of(JSONObject.of("idx", 0, "variable", "e", "class", "Employee"))))),
            "output", JSONObject.of("to_user", true, "fields", JSONArray.of(
                JSONObject.of("variable", "e", "field", "dept", "as", "dept"),
                JSONObject.of("variable", "e", "field", "salary", "as", "salary"))))))).toJSONString();
  }

  @Test
  void acceptsSingleDslJsonAndAlwaysNamesItQueryJsonWithStandardMainPy() {
    List<FunctionFile> accepted = FunctionPackage.accept(
        List.of(new FunctionFile("custom_name.json", sampleDsl())), List.of(), "en");
    assertEquals(2, accepted.size());
    assertEquals("main.py", accepted.get(0).getPath());
    assertEquals(FunctionPackage.STANDARD_PURE_DSL_MAIN_PY, accepted.get(0).getContent());
    assertEquals("query.json", accepted.get(1).getPath());
    assertTrue(FunctionPackage.isPureDsl(accepted, List.of()));
    assertFalse(FunctionPackage.isPureDsl(accepted, List.of(new Parameter())));
  }

  @Test
  void allowsUnreferencedNestedPythonFilesForLegacyMigrationPlaceholders() {
    List<FunctionFile> accepted = FunctionPackage.accept(List.of(
        new FunctionFile("legacy/original.py", "def old():\n    pass\n"),
        new FunctionFile("main.py", "# ontomato-python:2\nraise RuntimeError('not migrated')\n")),
        List.of(), "en");
    assertEquals(List.of("legacy/original.py", "main.py"),
        accepted.stream().map(FunctionFile::getPath).toList());
    assertFalse(FunctionPackage.isPureDsl(accepted, List.of()));
  }

  @Test
  void rejectsReservedRuntimeFilenamesAndPathTraversal() {
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.path("query_runtime.py"));
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.path("parameters.json"));
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.path("_uploads"));
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.path("_uploads/doc.pdf"));
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.path("../escape.py"));
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.path("/abs.py"));
  }

  @Test
  void hashIsOrderIndependentAndChangesWhenAnyFileChanges() {
    FunctionFile a = new FunctionFile("helpers.py", "X = 1\n");
    FunctionFile b = new FunctionFile("main.py", "# ontomato-python:2\nimport helpers\n");
    String h1 = FunctionPackage.hash(List.of(a, b));
    String h2 = FunctionPackage.hash(List.of(b, a));
    assertEquals(h1, h2);
    assertEquals(64, h1.length());
    String h3 = FunctionPackage.hash(List.of(new FunctionFile("helpers.py", "X = 2\n"), b));
    assertNotEquals(h1, h3);
  }

  @Test
  void convertsOutputColumnsToSingleSourceAnalysisWithExactMaskingUsesAndTransform() {
    JSONArray cols = JSONArray.of(
        JSONObject.of("key", "dept", "label", "部门",
            "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "dept", "use", "group")),
            "transform", "按部门分组"),
        JSONObject.of("key", "avg_salary", "label", "平均薪资",
            "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "salary", "use", "aggregate")),
            "transform", "计算各部门薪资平均值"),
        JSONObject.of("key", "ratio_detail",
            "sources", JSONArray.of(
                JSONObject.of("className", "Employee", "attrName", "id", "use", "detail"),
                JSONObject.of("className", "Employee", "attrName", "salary", "use", "aggregate")),
            "transform", "员工工号与部门平均薪资拼接"),
        JSONObject.of("key", "unit", "sources", new JSONArray(), "transform", "固定常量 CNY"));

    JSONObject graph = FunctionPackage.toSourceAnalysis(cols, null, classDefs());
    Map<String, Set<QueryPermissions.Source>> sources = QueryPermissions.sources(graph);
    assertEquals(Set.of(new QueryPermissions.Source("Employee", "dept", QueryPermissions.Use.GROUP)), sources.get("dept"));
    assertEquals(Set.of(new QueryPermissions.Source("Employee", "salary", QueryPermissions.Use.AGGREGATE)), sources.get("avg_salary"));
    assertEquals(Set.of(
        new QueryPermissions.Source("Employee", "id", QueryPermissions.Use.DETAIL),
        new QueryPermissions.Source("Employee", "salary", QueryPermissions.Use.AGGREGATE)), sources.get("ratio_detail"));
    assertEquals(Set.of(), sources.get("unit"));

    JSONArray projected = FunctionPackage.projectOutputColumns(graph);
    assertEquals(4, projected.size());
    assertEquals("计算各部门薪资平均值", projected.getJSONObject(1).getString("transform"));
  }

  @Test
  void rejectsUnknownOrDisabledSchemaAttributesInOutputColumns() {
    JSONArray bad = JSONArray.of(JSONObject.of("key", "x",
        "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "disabled_col", "use", "detail")),
        "transform", "直接输出"));
    assertThrows(IllegalArgumentException.class, () -> FunctionPackage.toSourceAnalysis(bad, null, classDefs()));
  }

  @Test
  void buildsDeterministicExplanationForPureDslWithoutLlm() {
    List<FunctionFile> files = FunctionPackage.fromDsl(sampleDsl());
    FunctionPackage.DeterministicExplanation exp = FunctionPackage.buildPureDslExplanation(
        files, JSONObject.of("dept", "部门", "salary", "薪资"), classDefs(), "zh-CN");
    assertEquals(Function.EXPLANATION_VERSION, exp.explanationVersion());
    assertEquals(FunctionPackage.hash(files), exp.codeHash());
    assertEquals(2, exp.codeSegments().size());
    assertEquals("main.py", exp.codeSegments().getJSONObject(0).getString("file"));
    assertEquals("query.json", exp.codeSegments().getJSONObject(1).getString("file"));
    assertEquals(List.of("dept", "salary"), QuerySourceAnalysis.outputKeys(exp.sourceAnalysis()));
  }
}
