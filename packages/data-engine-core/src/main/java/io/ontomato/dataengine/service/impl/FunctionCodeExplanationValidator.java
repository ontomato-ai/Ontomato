package io.ontomato.dataengine.service.impl;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class FunctionCodeExplanationValidator {
  private static final Set<String> KINDS = Set.of(
      "QUERY", "CREATE_OBJECT", "UPDATE_OBJECT", "DELETE_OBJECT", "CREATE_EDGE", "DELETE_EDGE",
      "APPEND_VECTOR", "UPDATE_VECTOR", "DELETE_VECTOR", "COMPUTE", "EXTERNAL_CALL",
      "BRANCH", "LOOP", "TRY_CATCH", "ERROR_HANDLING", "CUSTOM");

  public record Accepted(JSONArray codeSegments, BusinessMeaning businessMeaning, JSONObject sourceAnalysis) {}

  private FunctionCodeExplanationValidator() {}

  public static Accepted validate(String operation, List<FunctionFile> files, JSONObject result,
      JSONObject columnLabels, List<Map<String, Object>> classDefs) {
    requireOperation(operation);
    if (result == null) throw new IllegalArgumentException("Expected a function explanation object");
    JSONObject graph;
    try {
      var columns = result.get("outputColumns");
      boolean read = Function.OPERATION_READ.equals(operation);
      var output = columns == null && !read ? new JSONArray() : array(columns, "outputColumns");
      graph = output.isEmpty() && !read ? null : sourceAnalysis(output, columnLabels, classDefs);
    } catch (IllegalArgumentException invalid) {
      throw new OwnerRefusal("FUNCTION_EXPLANATION_SOURCE_INVALID", invalid.getMessage());
    }
    BusinessMeaning meaning;
    try {
      if (result.get("operations") == null || result.get("negativeEffect") == null)
        throw new IllegalArgumentException("operations and negativeEffect are required");
      meaning = ActionCodeExplanationValidator.businessMeaning(result);
      if (meaning == null) {
        meaning = new BusinessMeaning();
        meaning.setOperations(List.of());
        meaning.setNegativeEffect("");
      }
    } catch (IllegalArgumentException invalid) {
      throw new OwnerRefusal("FUNCTION_EXPLANATION_BUSINESS_MEANING_INVALID", invalid.getMessage());
    }
    return new Accepted(verifiedSegments(files, result.get("segs")), meaning, graph);
  }

  public static JSONArray verifiedSegments(List<FunctionFile> files, Object value) {
    try {
      return segments(files, value);
    } catch (IllegalArgumentException invalid) {
      return null;
    }
  }

  static JSONObject sourceAnalysis(JSONArray output, JSONObject labels, List<Map<String, Object>> classDefs) {
    for (int i = 0; i < output.size(); i++) {
      String path = "outputColumns[" + i + "]";
      var column = object(output.get(i), path);
      text(column.get("key"), path + ".key");
      text(column.get("transform"), path + ".transform");
      var sources = array(column.get("sources"), path + ".sources");
      for (int j = 0; j < sources.size(); j++) {
        String sourcePath = path + ".sources[" + j + "]";
        var source = object(sources.get(j), sourcePath);
        for (String field : List.of("className", "attrName", "use"))
          text(source.get(field), sourcePath + "." + field);
      }
    }
    return FunctionPackage.toSourceAnalysis(output, labels, classDefs);
  }

  public static boolean ready(Function function) {
    return FunctionPackage.isExplanationReady(function);
  }

  public static void requireReady(Function function, List<Map<String, Object>> classDefs) {
    FunctionPackage.requireExplanationReady(function, null);
    try {
      var returns = function.getReturnDef();
      if (returns != null && returns.getSourceAnalysis() != null)
        FunctionPackage.validateSourcesExistInSchema(returns.getSourceAnalysis(), classDefs);
    } catch (IllegalArgumentException invalid) {
      throw new OwnerRefusal("FUNCTION_EXPLANATION_REQUIRED", invalid.getMessage());
    }
  }

  static void requireOperation(String operation) {
    if (!Function.OPERATION_READ.equals(operation) && !Function.OPERATION_WRITE.equals(operation))
      throw new IllegalArgumentException("Expected OPERATION_READ or OPERATION_WRITE");
  }

  private static JSONArray segments(List<FunctionFile> files, Object value) {
    if (!(value instanceof List<?> values) || values.isEmpty())
      throw new IllegalArgumentException("segs: expected a non-empty array");
    var segments = JSON.parseArray(JSON.toJSONString(values));
    var lines = new HashMap<String, Integer>();
    files.forEach(file -> lines.put(file.getPath(), FunctionPackage.countLines(file.getContent())));
    validateSegments(segments, "segs", null, lines);
    return segments;
  }

  private static void validateSegments(JSONArray segments, String path, String parentFile, Map<String, Integer> lines) {
    for (int i = 0; i < segments.size(); i++) {
      String location = path + "[" + i + "]";
      var segment = object(segments.get(i), location);
      String file = text(segment.getOrDefault("file", parentFile), location + ".file");
      if (!lines.containsKey(file))
        throw new IllegalArgumentException(location + ".file: unknown package file " + file);
      segment.put("file", file);
      if (!KINDS.contains(text(segment.get("kind"), location + ".kind")))
        throw new IllegalArgumentException(location + ".kind: unknown segment kind " + segment.get("kind"));
      text(segment.get("title"), location + ".title");

      var range = object(segment.get("codeRange"), location + ".codeRange");
      long start = line(range.get("start"), location + ".codeRange.start");
      long end = line(range.get("end"), location + ".codeRange.end");
      if (start < 1 || start > end || end > lines.get(file))
        throw new IllegalArgumentException(location + ".codeRange: expected 1 <= start <= end <= "
            + lines.get(file) + " for " + file);

      for (String key : List.of("children", "segs", "trySegs")) {
        if (segment.containsKey(key))
          validateSegments(array(segment.get(key), location + "." + key), location + "." + key, file, lines);
      }
      for (String key : List.of("branchArms", "catchs")) {
        if (!segment.containsKey(key)) continue;
        var arms = array(segment.get(key), location + "." + key);
        for (int j = 0; j < arms.size(); j++) {
          String armPath = location + "." + key + "[" + j + "]";
          var arm = object(arms.get(j), armPath);
          validateSegments(array(arm.get("segs"), armPath + ".segs"), armPath + ".segs", file, lines);
        }
      }
    }
  }

  private static JSONObject object(Object value, String path) {
    if (value instanceof JSONObject object) return object;
    throw new IllegalArgumentException(path + ": expected an object");
  }

  private static JSONArray array(Object value, String path) {
    if (value instanceof JSONArray array) return array;
    throw new IllegalArgumentException(path + ": expected an array");
  }

  private static String text(Object value, String path) {
    if (value instanceof String text && !text.isBlank()) return text;
    throw new IllegalArgumentException(path + ": expected non-empty text");
  }

  private static long line(Object value, String path) {
    if (value instanceof Integer || value instanceof Long) return ((Number) value).longValue();
    throw new IllegalArgumentException(path + ": expected an integer");
  }
}
