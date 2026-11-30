package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Single owner of the unified Function file bundle shape, pure-DSL constant/detection,
 * canonical package hashing, and deterministic outputColumns -> QuerySubgraph conversion.
 */
public final class FunctionPackage {
  private FunctionPackage() {}

  public static final String ENTRY_PATH = "main.py";
  public static final String PURE_DSL_QUERY_PATH = "query.json";
  public static final String UPLOADS_DIR = "_uploads";
  public static final String UPLOADS_PREFIX = UPLOADS_DIR + "/";
  public static final Set<String> RESERVED_PATHS =
      Set.of("query_runtime.py", "parameters.json", "identity.json", "query-status.json");
  public static final int MAX_FILES = 64;
  public static final int MAX_TOTAL_BYTES = 1024 * 1024;

  /**
   * The single standard entrypoint constant used both when generating a pure-DSL function
   * from one DSL JSON file and when recognizing whether a function is pure DSL.
   */
  public static final String STANDARD_PURE_DSL_MAIN_PY =
      "# ontomato-python:2\n"
          + "import json\n"
          + "from pathlib import Path\n"
          + "from query_runtime import query\n\n"
          + "print(json.dumps({\"answer\": query(json.loads(Path(\"query.json\").read_text(encoding=\"utf-8\")))}, ensure_ascii=False))\n";

  public record DeterministicExplanation(
      JSONArray codeSegments,
      BusinessMeaning businessMeaning,
      JSONObject sourceAnalysis,
      String codeHash,
      int explanationVersion) {}

  public static String path(String name) {
    if (name == null || name.isBlank() || name.startsWith("/") || name.contains("\\") || name.contains(":"))
      throw new IllegalArgumentException("Expected a package-relative file path: " + name);
    for (int i = 0; i < name.length(); i++) {
      char c = name.charAt(i);
      if (c < 0x20 || c == 0x7f)
        throw new IllegalArgumentException("Control characters are not allowed in package path: " + name);
    }
    for (String part : name.split("/", -1))
      if (part.isEmpty() || part.equals(".") || part.equals(".."))
        throw new IllegalArgumentException("Expected a package-relative file path: " + name);
    if (RESERVED_PATHS.contains(name))
      throw new IllegalArgumentException("Reserved runtime filename is not allowed in package: " + name);
    if (UPLOADS_DIR.equals(name) || name.startsWith(UPLOADS_PREFIX))
      throw new IllegalArgumentException("Reserved upload directory is not allowed in package: " + name);
    return name;
  }

  /** Validate paths, uniqueness, non-null contents, size limits, and sort canonically by path. */
  public static List<FunctionFile> normalize(List<FunctionFile> input) {
    if (input == null || input.isEmpty())
      throw new IllegalArgumentException("Function.files must contain at least one file");
    if (input.size() > MAX_FILES)
      throw new IllegalArgumentException("Function.files exceeds maximum file count (" + MAX_FILES + ")");
    Set<String> seen = new HashSet<>();
    List<FunctionFile> normalized = new ArrayList<>(input.size());
    int totalBytes = 0;
    for (int i = 0; i < input.size(); i++) {
      FunctionFile item = input.get(i);
      if (item == null) throw new IllegalArgumentException("Function.files[" + i + "] must not be null");
      String cleanPath = path(item.getPath());
      if (!seen.add(cleanPath))
        throw new IllegalArgumentException("Duplicate file path in Function.files: " + cleanPath);
      if (item.getContent() == null)
        throw new IllegalArgumentException("Function.files[" + cleanPath + "].content must be a string");
      totalBytes += item.getContent().getBytes(StandardCharsets.UTF_8).length;
      if (totalBytes > MAX_TOTAL_BYTES)
        throw new IllegalArgumentException("Function.files exceeds maximum total size (" + MAX_TOTAL_BYTES + " bytes)");
      normalized.add(new FunctionFile(cleanPath, item.getContent()));
    }
    normalized.sort((a, b) -> Arrays.compareUnsigned(
        a.getPath().getBytes(StandardCharsets.UTF_8),
        b.getPath().getBytes(StandardCharsets.UTF_8)));
    return List.copyOf(normalized);
  }

  /**
   * Accept an authored file bundle. If a single parameterless DSL JSON file is submitted without main.py,
   * always normalize its filename to query.json and inject STANDARD_PURE_DSL_MAIN_PY as main.py.
   */
  public static List<FunctionFile> accept(List<FunctionFile> input, List<Parameter> parameters, String lang) {
    List<FunctionFile> normalized = normalize(input);
    boolean hasParameters = parameters != null && !parameters.isEmpty();
    if (normalized.size() == 1 && !ENTRY_PATH.equals(normalized.get(0).getPath())) {
      FunctionFile only = normalized.get(0);
      if (hasParameters)
        throw new IllegalArgumentException("Function with parameters must provide an explicit main.py entrypoint");
      if (!only.getPath().endsWith(".json"))
        throw new IllegalArgumentException("Function.files must include main.py (or a single DSL .json file)");
      parseSingleDslObject(only.getContent());
      return fromDsl(only.getContent());
    }
    FunctionFile entry = findFile(normalized, ENTRY_PATH);
    if (entry == null)
      throw new IllegalArgumentException("Function.files must include " + ENTRY_PATH);
    PythonProgramProtocol.requireSupported(entry.getContent(), lang);
    return normalized;
  }

  public static List<FunctionFile> fromDsl(String dslJson) {
    parseSingleDslObject(dslJson);
    return normalize(List.of(
        new FunctionFile(ENTRY_PATH, STANDARD_PURE_DSL_MAIN_PY),
        new FunctionFile(PURE_DSL_QUERY_PATH, dslJson)));
  }

  public static List<FunctionFile> fromDsl(JSONObject dsl) {
    if (dsl == null || dsl.isEmpty())
      throw new IllegalArgumentException("DSL must be a single non-empty JSON object");
    return fromDsl(dsl.toJSONString(Feature.WriteMapNullValue));
  }

  public static JSONObject parseSingleDslObject(String dslJson) {
    if (dslJson == null || dslJson.isBlank())
      throw new IllegalArgumentException("DSL query file must contain a single non-empty JSON object");
    Object parsed;
    try {
      parsed = JSON.parse(dslJson);
    } catch (Exception error) {
      throw new IllegalArgumentException("Invalid DSL JSON: " + error.getMessage());
    }
    if (!(parsed instanceof JSONObject dsl) || dsl.isEmpty())
      throw new IllegalArgumentException("DSL must be a single non-empty JSON object, not an array");
    JSONObject answer = dsl.getJSONObject("answer");
    JSONArray steps = answer == null ? null : answer.getJSONArray("steps");
    if (steps == null || steps.isEmpty())
      throw new IllegalArgumentException("DSL object must contain a non-empty answer.steps array");
    return dsl;
  }

  /**
   * True iff this bundle has no parameters, contains exactly main.py (equal to STANDARD_PURE_DSL_MAIN_PY)
   * and query.json, and query.json parses as a single valid DSL object.
   */
  public static boolean isPureDsl(List<FunctionFile> files, List<Parameter> parameters) {
    if (parameters != null && !parameters.isEmpty()) return false;
    if (files == null || files.size() != 2) return false;
    FunctionFile main = findFile(files, ENTRY_PATH);
    FunctionFile query = findFile(files, PURE_DSL_QUERY_PATH);
    if (main == null || query == null) return false;
    if (!STANDARD_PURE_DSL_MAIN_PY.equals(main.getContent())) return false;
    try {
      parseSingleDslObject(query.getContent());
      return true;
    } catch (IllegalArgumentException ignored) {
      return false;
    }
  }

  public static JSONObject pureDslQuery(List<FunctionFile> files, List<Parameter> parameters) {
    if (!isPureDsl(files, parameters))
      throw new IllegalArgumentException("Function is not a pure DSL package");
    return parseSingleDslObject(findFile(files, PURE_DSL_QUERY_PATH).getContent());
  }

  public static FunctionFile findFile(List<FunctionFile> files, String path) {
    if (files == null || path == null) return null;
    for (FunctionFile file : files)
      if (file != null && path.equals(file.getPath())) return file;
    return null;
  }

  public static String entryContent(List<FunctionFile> files) {
    FunctionFile entry = findFile(files, ENTRY_PATH);
    return entry == null ? null : entry.getContent();
  }

  public static String hash(List<FunctionFile> files) {
    List<FunctionFile> canonical = normalize(files);
    JSONArray payload = new JSONArray(canonical.size());
    for (FunctionFile file : canonical)
      payload.add(JSONObject.of("path", file.getPath(), "content", file.getContent()));
    return OntologyQueryService.digest(payload);
  }

  public static List<FunctionFile> parseFilesInput(Object raw) {
    if (raw == null) return null;
    if (!(raw instanceof List<?> list))
      throw new IllegalArgumentException("Function.files: expected an array of {path, content} file objects");
    List<FunctionFile> files = new ArrayList<>(list.size());
    for (int i = 0; i < list.size(); i++) {
      if (!(list.get(i) instanceof Map<?, ?> item))
        throw new IllegalArgumentException("Function.files[" + i + "]: expected an object with path and content");
      Object p = item.get("path"), c = item.get("content");
      if (!(p instanceof String pathText))
        throw new IllegalArgumentException("Function.files[" + i + "].path: expected a string");
      if (!(c instanceof String contentText))
        throw new IllegalArgumentException("Function.files[" + i + "].content: expected a string");
      for (Object key : item.keySet())
        if (!"path".equals(key) && !"content".equals(key))
          throw new IllegalArgumentException("Function.files[" + i + "]: unexpected property " + key);
      files.add(new FunctionFile(pathText, contentText));
    }
    return files;
  }

  /**
   * Convert validated explainer outputColumns into a single-source ontomato.query-subgraph.v1 graph.
   * Every class and attribute is checked against the domain schema; transform text is stored on
   * the output column's upstream operation node so no second output_columns store is needed.
   */
  public static JSONObject toSourceAnalysis(
      JSONArray outputColumns,
      JSONObject columnLabels,
      List<Map<String, Object>> classDefs) {
    if (outputColumns == null || outputColumns.isEmpty())
      throw new IllegalArgumentException("outputColumns: expected a non-empty array of output column declarations");
    Map<String, JSONObject> schema = schemaMap(classDefs);
    JSONArray queries = JSONArray.of(JSONObject.of("id", "python-explain", "label", "Function output sources"));
    JSONArray nodes = new JSONArray();
    JSONArray edges = new JSONArray();
    JSONArray filters = new JSONArray();
    Map<String, String> classNodeIds = new LinkedHashMap<>();
    Map<String, String> fieldNodeIds = new LinkedHashMap<>();
    Set<String> outputKeys = new LinkedHashSet<>();
    int[] seq = {0};

    for (int i = 0; i < outputColumns.size(); i++) {
      Object raw = outputColumns.get(i);
      if (!(raw instanceof Map<?, ?>))
        throw new IllegalArgumentException("outputColumns[" + i + "]: expected an object");
      JSONObject col = JSONObject.from(raw);
      String key = col.getString("key");
      if (key == null || key.isBlank())
        throw new IllegalArgumentException("outputColumns[" + i + "].key: expected a non-empty column key");
      if (!outputKeys.add(key))
        throw new IllegalArgumentException("outputColumns[" + i + "].key: duplicate output key '" + key + "'");
      String transform = col.getString("transform");
      if (transform == null || transform.isBlank())
        throw new IllegalArgumentException("outputColumns[" + i + "].transform: expected a non-empty transform description");
      transform = transform.strip();

      String label = columnLabels != null && columnLabels.getString(key) != null && !columnLabels.getString(key).isBlank()
          ? columnLabels.getString(key).strip()
          : (col.getString("label") != null && !col.getString("label").isBlank() ? col.getString("label").strip() : key);

      JSONArray sources = col.getJSONArray("sources");
      if (sources == null) sources = new JSONArray();

      record ValidSource(String fieldNodeId, String use) {}
      List<ValidSource> validSources = new ArrayList<>();
      Set<String> distinctUses = new LinkedHashSet<>();
      Set<String> dedupSourceKeys = new HashSet<>();

      for (int j = 0; j < sources.size(); j++) {
        Object sRaw = sources.get(j);
        if (!(sRaw instanceof Map<?, ?>))
          throw new IllegalArgumentException("outputColumns[" + i + "].sources[" + j + "]: expected an object");
        JSONObject src = JSONObject.from(sRaw);
        String className = src.getString("className");
        String attrName = src.getString("attrName");
        String use = src.getString("use");
        if (className == null || className.isBlank())
          throw new IllegalArgumentException("outputColumns[" + i + "].sources[" + j + "].className: required");
        if (attrName == null || attrName.isBlank())
          throw new IllegalArgumentException("outputColumns[" + i + "].sources[" + j + "].attrName: required");
        if (use == null || !Set.of("detail", "group", "aggregate").contains(use.toLowerCase(Locale.ROOT)))
          throw new IllegalArgumentException("outputColumns[" + i + "].sources[" + j + "].use: expected detail, group, or aggregate");
        String normalizedUse = use.toLowerCase(Locale.ROOT);
        JSONObject classDef = requireSchemaClass(schema, className, "outputColumns[" + i + "].sources[" + j + "]");
        String attrLabel = requireSchemaAttr(classDef, className, attrName, "outputColumns[" + i + "].sources[" + j + "]");

        if (!dedupSourceKeys.add(className + "\0" + attrName + "\0" + normalizedUse)) continue;

        String classNodeId = classNodeIds.computeIfAbsent(className, name -> {
          String id = "node-" + (++seq[0]);
          String classLabel = showLabel(classDef.get("showName"), name);
          nodes.add(JSONObject.of("id", id, "kind", "class", "label", classLabel,
              "queryId", "python-explain", "className", name, "variable", "c" + classNodeIds.size()));
          return id;
        });
        String fieldNodeId = fieldNodeIds.computeIfAbsent(className + "\0" + attrName, ignored -> {
          String id = "node-" + (++seq[0]);
          nodes.add(JSONObject.of("id", id, "kind", "field", "label", attrLabel, "attrName", attrName));
          edges.add(JSONObject.of("id", "edge-" + (++seq[0]), "kind", "contains", "source", classNodeId, "target", id));
          return id;
        });
        validSources.add(new ValidSource(fieldNodeId, normalizedUse));
        distinctUses.add(normalizedUse);
      }

      String opNodeId = "node-" + (++seq[0]);
      String opKind;
      if (validSources.isEmpty()) {
        opKind = "constant";
      } else if (distinctUses.size() == 1) {
        String singleUse = distinctUses.iterator().next();
        opKind = switch (singleUse) {
          case "aggregate" -> "aggregate";
          case "group" -> "group";
          default -> "calculate";
        };
      } else {
        opKind = "calculate";
      }
      nodes.add(JSONObject.of("id", opNodeId, "kind", "operation", "label", transform,
          "queryId", null, "operation", opKind, "expression", transform));

      if (distinctUses.size() == 1) {
        String role = "group".equals(distinctUses.iterator().next()) ? "group" : "value";
        for (ValidSource src : validSources)
          edges.add(JSONObject.of("id", "edge-" + (++seq[0]), "kind", "dependency",
              "source", src.fieldNodeId(), "target", opNodeId, "role", role, "label", ""));
      } else if (distinctUses.size() > 1) {
        for (ValidSource src : validSources) {
          if ("aggregate".equals(src.use())) {
            String aggId = "node-" + (++seq[0]);
            nodes.add(JSONObject.of("id", aggId, "kind", "operation", "label", "aggregate",
                "queryId", null, "operation", "aggregate", "expression", "aggregate"));
            edges.add(JSONObject.of("id", "edge-" + (++seq[0]), "kind", "dependency",
                "source", src.fieldNodeId(), "target", aggId, "role", "value", "label", ""));
            edges.add(JSONObject.of("id", "edge-" + (++seq[0]), "kind", "dependency",
                "source", aggId, "target", opNodeId, "role", "value", "label", ""));
          } else {
            String role = "group".equals(src.use()) ? "group" : "value";
            edges.add(JSONObject.of("id", "edge-" + (++seq[0]), "kind", "dependency",
                "source", src.fieldNodeId(), "target", opNodeId, "role", role, "label", ""));
          }
        }
      }

      String outNodeId = "node-" + (++seq[0]);
      nodes.add(JSONObject.of("id", outNodeId, "kind", "output", "label", label, "key", key));
      edges.add(JSONObject.of("id", "edge-" + (++seq[0]), "kind", "dependency",
          "source", opNodeId, "target", outNodeId, "role", "value", "label", ""));
    }

    JSONObject graph = JSONObject.of("schema", "ontomato.query-subgraph.v1",
        "queries", queries, "nodes", nodes, "edges", edges, "filters", filters);
    return QuerySubgraphContract.validate(graph);
  }

  /** Validate that every class and field referenced in a QuerySubgraph exists and is enabled in classDefs. */
  public static void validateSourcesExistInSchema(JSONObject graph, List<Map<String, Object>> classDefs) {
    QuerySubgraphContract.validate(graph);
    Map<String, JSONObject> schema = schemaMap(classDefs);
    Map<String, JSONObject> nodes = new HashMap<>();
    for (Object item : graph.getJSONArray("nodes")) {
      JSONObject n = JSONObject.from(item);
      nodes.put(n.getString("id"), n);
      if ("class".equals(n.getString("kind"))) {
        String className = n.getString("className");
        requireSchemaClass(schema, className, "sourceAnalysis");
      }
    }
    for (Object item : graph.getJSONArray("edges")) {
      JSONObject e = JSONObject.from(item);
      if (!"contains".equals(e.getString("kind"))) continue;
      JSONObject owner = nodes.get(e.getString("source"));
      JSONObject field = nodes.get(e.getString("target"));
      String className = owner.getString("className");
      String attrName = field.getString("attrName");
      requireSchemaAttr(schema.get(className), className, attrName, "sourceAnalysis");
    }
  }

  /** Apply columnLabels onto a QuerySubgraph's output nodes (if labels is non-null). */
  public static void applyLabels(JSONObject graph, JSONObject labels) {
    if (labels == null || labels.isEmpty()) return;
    Set<String> outputs = new LinkedHashSet<>(QuerySourceAnalysis.outputKeys(graph));
    Set<String> declared = labels.keySet();
    if (!outputs.equals(declared)) {
      Set<String> missing = new LinkedHashSet<>(outputs);
      missing.removeAll(declared);
      Set<String> extra = new LinkedHashSet<>(declared);
      extra.removeAll(outputs);
      throw new IllegalArgumentException("Column labels must match outputs; missing labels for "
          + missing + "; extra labels for " + extra);
    }
    for (Object item : graph.getJSONArray("nodes")) {
      JSONObject node = (JSONObject) item;
      if ("output".equals(node.getString("kind"))) {
        String label = labels.getString(node.getString("key"));
        if (label == null || label.isBlank())
          throw new IllegalArgumentException("Column labels must not be blank");
        node.put("label", label.strip());
      }
    }
  }

  public static JSONObject extractLabels(JSONObject graph) {
    JSONObject result = new JSONObject();
    if (graph == null || graph.getJSONArray("nodes") == null) return result;
    for (Object item : graph.getJSONArray("nodes")) {
      JSONObject node = JSONObject.from(item);
      if ("output".equals(node.getString("kind")))
        result.put(node.getString("key"), node.getString("label"));
    }
    return result;
  }

  public static List<String> sourceClasses(JSONObject graph) {
    if (graph == null || graph.getJSONArray("nodes") == null) return List.of();
    return graph.getJSONArray("nodes").stream().map(JSONObject::from)
        .filter(n -> "class".equals(n.getString("kind")))
        .map(n -> n.getString("className"))
        .distinct()
        .toList();
  }

  /**
   * Project single-source returnDef.sourceAnalysis into UI-friendly output column summaries
   * [{key, label, sources: [{className, attrName, use}], transform}].
   */
  public static JSONArray projectOutputColumns(JSONObject graph) {
    JSONArray rows = new JSONArray();
    if (graph == null) return rows;
    Map<String, Set<QueryPermissions.Source>> sourcesByKey = QueryPermissions.sources(graph);
    Map<String, JSONObject> nodes = new HashMap<>();
    Map<String, List<JSONObject>> incoming = new HashMap<>();
    for (Object item : graph.getJSONArray("nodes")) {
      JSONObject n = JSONObject.from(item);
      nodes.put(n.getString("id"), n);
    }
    for (Object item : graph.getJSONArray("edges")) {
      JSONObject e = JSONObject.from(item);
      incoming.computeIfAbsent(e.getString("target"), ignored -> new ArrayList<>()).add(e);
    }
    for (Object item : graph.getJSONArray("nodes")) {
      JSONObject node = JSONObject.from(item);
      if (!"output".equals(node.getString("kind"))) continue;
      String key = node.getString("key");
      String label = node.getString("label");
      String transform = "";
      List<JSONObject> deps = incoming.getOrDefault(node.getString("id"), List.of());
      for (JSONObject dep : deps) {
        if ("dependency".equals(dep.getString("kind"))) {
          JSONObject upstream = nodes.get(dep.getString("source"));
          if (upstream != null && "operation".equals(upstream.getString("kind"))) {
            String expr = upstream.getString("expression");
            transform = expr != null && !expr.isBlank() ? expr : Objects.toString(upstream.getString("label"), "");
          }
        }
      }
      JSONArray srcArray = new JSONArray();
      for (QueryPermissions.Source src : sourcesByKey.getOrDefault(key, Set.of())) {
        srcArray.add(JSONObject.of(
            "className", src.className(),
            "attrName", src.attrName(),
            "use", src.use().name().toLowerCase(Locale.ROOT)));
      }
      rows.add(JSONObject.of("key", key, "label", label, "sources", srcArray, "transform", transform));
    }
    return rows;
  }

  /** Deterministically explain a pure-DSL function without any LLM call. */
  public static DeterministicExplanation buildPureDslExplanation(
      List<FunctionFile> files,
      JSONObject columnLabels,
      List<Map<String, Object>> classDefs,
      String lang) {
    JSONObject dsl = pureDslQuery(files, List.of());
    boolean zh = lang != null && lang.toLowerCase(Locale.ROOT).startsWith("zh");
    String title = zh ? "执行本体查询并返回结果" : "Execute ontology query and return results";
    String problem = dsl.getString("problem");
    String narrative = (problem != null && !problem.isBlank())
        ? problem.strip()
        : (zh ? "读取 query.json 中的本体查询定义并按当前调用人权限直接返回查询结果。"
            : "Read the ontology DSL query in query.json and return results under the caller's permissions.");
    return buildPlatformGeneratedExplanation(files, dsl, columnLabels, classDefs, title, narrative, lang);
  }

  /**
   * Deterministically build explanation and sourceAnalysis (strictly via QuerySourceAnalysis.fromDsl)
   * for pure-DSL and platform-generated functions (such as workflow pending / detail metrics).
   */
  public static DeterministicExplanation buildPlatformGeneratedExplanation(
      List<FunctionFile> files,
      JSONObject dsl,
      JSONObject columnLabels,
      List<Map<String, Object>> classDefs,
      String title,
      String narrative,
      String lang) {
    List<FunctionFile> canonical = normalize(files);
    JSONObject graph = QuerySourceAnalysis.fromDsl(dsl, classDefs);
    if (columnLabels != null && !columnLabels.isEmpty()) applyLabels(graph, columnLabels);
    String mainContent = entryContent(canonical);
    int mainLines = Math.max(1, countLines(mainContent));
    JSONArray segs = JSONArray.of(JSONObject.of(
        "id", "s1",
        "file", ENTRY_PATH,
        "kind", "QUERY",
        "title", title,
        "narrative", narrative,
        "codeRange", JSONObject.of("start", 1, "end", mainLines)));
    FunctionFile queryFile = findFile(canonical, PURE_DSL_QUERY_PATH);
    if (queryFile != null) {
      int qLines = Math.max(1, countLines(queryFile.getContent()));
      boolean zh = lang != null && lang.toLowerCase(Locale.ROOT).startsWith("zh");
      segs.add(JSONObject.of(
          "id", "s2",
          "file", PURE_DSL_QUERY_PATH,
          "kind", "QUERY",
          "title", zh ? "本体查询定义" : "Ontology DSL definition",
          "narrative", narrative,
          "codeRange", JSONObject.of("start", 1, "end", qLines)));
    }
    BusinessMeaning meaning = new BusinessMeaning();
    meaning.setOperations(List.of());
    meaning.setNegativeEffect("");
    return new DeterministicExplanation(segs, meaning, graph, hash(canonical), Function.EXPLANATION_VERSION);
  }

  public enum ExplanationWrite {
    SAVED(true, null),
    SAVED_WITHOUT_SEGMENTS(true, "saved_without_segments"),
    PRESERVED(false, "preserved_previous"),
    SKIPPED(false, null);

    private final boolean saved;
    private final String segmentOutcome;

    ExplanationWrite(boolean saved, String segmentOutcome) {
      this.saved = saved;
      this.segmentOutcome = segmentOutcome;
    }

    public boolean saved() {
      return saved;
    }

    public JSONObject warning(String id) {
      return segmentOutcome == null ? null : JSONObject.of("id", id,
          "code", "FUNCTION_EXPLANATION_SEGMENTS_INVALID", "outcome", segmentOutcome);
    }
  }

  public static boolean keepExistingExplanation(Function current, String codeHash, JSONArray newSegments) {
    return newSegments == null && isExplanationReady(current) && codeHash.equals(current.getCodeHash());
  }

  public static boolean isExplanationReady(Function function) {
    if (function == null || function.getFiles() == null || function.getFiles().isEmpty()) return false;
    // Earlier v2 explanations stored validated empty business meaning as SQL NULL.
    if (function.getBusinessMeaning() == null
        && (function.getCodeSegments() == null || function.getCodeSegments().isEmpty())) return false;
    if (!Integer.valueOf(Function.EXPLANATION_VERSION).equals(function.getExplanationVersion())) return false;
    try {
      if (!Objects.equals(hash(function.getFiles()), function.getCodeHash())) return false;
    } catch (IllegalArgumentException invalid) {
      return false;
    }
    boolean read = Function.OPERATION_READ.equals(function.getOperation());
    var returns = function.getReturnDef();
    var graph = returns == null ? null : returns.getSourceAnalysis();
    if (graph == null) return !read;
    try {
      QuerySubgraphContract.validate(graph);
      if (read && QuerySourceAnalysis.outputKeys(graph).isEmpty()) return false;
    } catch (IllegalArgumentException invalid) {
      return false;
    }
    return true;
  }

  public static void requireExplanationReady(Function function, String message) {
    if (!isExplanationReady(function))
      throw new OwnerRefusal("FUNCTION_EXPLANATION_REQUIRED",
          message == null || message.isBlank()
              ? "Function has not been explained for its current files and cannot be published or executed."
              : message);
  }

  public static int countLines(String content) {
    if (content == null || content.isEmpty()) return 1;
    int lines = 1;
    int end = content.endsWith("\n") ? content.length() - 1 : content.length();
    for (int i = 0; i < end; i++) if (content.charAt(i) == '\n') lines++;
    return lines;
  }

  private static Map<String, JSONObject> schemaMap(List<Map<String, Object>> classDefs) {
    Map<String, JSONObject> schema = new HashMap<>();
    if (classDefs != null)
      for (Map<String, Object> def : classDefs) {
        Object name = def.get("className");
        if (name instanceof String text) schema.put(text, JSONObject.from(def));
      }
    return schema;
  }

  private static JSONObject requireSchemaClass(Map<String, JSONObject> schema, String className, String path) {
    JSONObject def = schema.get(className);
    if (def == null)
      throw new IllegalArgumentException(path + ": unknown object class '" + className + "'");
    return def;
  }

  private static String requireSchemaAttr(JSONObject classDef, String className, String attrName, String path) {
    JSONArray attrs = classDef == null ? null : classDef.getJSONArray("attrs");
    if (attrs != null) {
      for (Object item : attrs) {
        JSONObject attr = JSONObject.from(item);
        if (attrName.equals(attr.getString("name")) && !Boolean.FALSE.equals(attr.getBoolean("enable")))
          return showLabel(attr.get("showName"), attrName);
      }
    }
    throw new IllegalArgumentException(path + ": unknown or disabled attribute '" + className + "." + attrName + "'");
  }

  private static String showLabel(Object showName, String fallback) {
    if (showName instanceof String s && !s.isBlank()) return s;
    if (showName instanceof Map<?, ?> map) {
      for (Object v : map.values())
        if (v instanceof String s && !s.isBlank()) return s;
    }
    return fallback;
  }
}
