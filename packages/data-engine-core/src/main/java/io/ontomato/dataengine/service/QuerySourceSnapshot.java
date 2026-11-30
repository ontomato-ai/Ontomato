package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgram;
import io.ontomato.dataengine.bean.function.FunctionFile;
import java.util.List;

/** Normalize stored source file bundles at dataset and saved-program read boundaries. */
public final class QuerySourceSnapshot {
  private QuerySourceSnapshot() {}

  public static JSONArray filesJson(List<FunctionFile> files) {
    if (files == null || files.isEmpty()) {
      throw new IllegalArgumentException("Stored query files are missing");
    }
    List<FunctionFile> canonical = FunctionPackage.normalize(files);
    JSONArray array = new JSONArray(canonical.size());
    for (FunctionFile file : canonical) {
      array.add(JSONObject.of("path", file.getPath(), "content", file.getContent()));
    }
    return array;
  }

  public static JSONArray fromProgram(ABCHarnessProgram program) {
    return filesJson(program.getFiles());
  }

  public static JSONObject fromDataset(JSONObject dataset) {
    JSONObject recipe = dataset.getJSONObject("recipe");
    if (recipe == null) {
      throw new IllegalArgumentException("Dataset has no frozen query recipe");
    }
    List<FunctionFile> files;
    if ("workbench.dataset.v1".equals(dataset.getString("schema"))) {
      files = readV1(recipe);
    } else {
      Object rawFiles = recipe.get("files");
      if (rawFiles == null) {
        throw new IllegalArgumentException("Dataset has no frozen query files");
      }
      files = FunctionPackage.normalize(FunctionPackage.parseFilesInput(rawFiles));
    }
    JSONObject params = recipe.getJSONObject("parameters");
    return JSONObject.of(
        "question", dataset.getString("question"),
        "files", filesJson(files),
        "parameterValues", params == null ? new JSONObject() : copyObject(params),
        "sourceAnalysis", dataset.get("sourceAnalysis"));
  }

  private static List<FunctionFile> readV1(JSONObject recipe) {
    return switch (recipe.getString("kind")) {
      case "dsl" -> FunctionPackage.fromDsl(recipe.getJSONObject("dsl"));
      case "python" -> List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, recipe.getString("code")));
      case "metric" -> List.of(new FunctionFile(FunctionPackage.ENTRY_PATH, recipe.getString("executedCode")));
      default -> throw new IllegalArgumentException("Unknown historical recipe");
    };
  }

  public static JSONObject input(ABCHarnessProgram program) {
    if (program.getFiles() == null || program.getFiles().isEmpty()) {
      throw new IllegalArgumentException("Complete query files are required");
    }
    JSONObject params = program.getParameterValues();
    return JSONObject.of(
        "files", filesJson(program.getFiles()),
        "parameters", params == null ? new JSONObject() : copyObject(params));
  }

  private static JSONObject copyObject(JSONObject source) {
    return JSON.parseObject(JSON.toJSONString(source, JSONWriter.Feature.WriteMapNullValue));
  }
}
