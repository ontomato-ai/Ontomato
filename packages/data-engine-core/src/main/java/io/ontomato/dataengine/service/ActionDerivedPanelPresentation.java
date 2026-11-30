package io.ontomato.dataengine.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fasterxml.jackson.databind.node.TextNode;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import java.util.stream.StreamSupport;

/** Presents the Action owner's displayed definition and saved explanation in the action-detail panel. */
public final class ActionDerivedPanelPresentation {
  private static final JsonNodeFactory JSON = JsonNodeFactory.instance;
  private static final String DERIVED = "panels.action.derived.";
  private static final String EXPLANATION = "panels.action.explanation.";
  private static final Pattern TRIM = Pattern.compile("^[\\s\\p{Z}\\uFEFF]+|[\\s\\p{Z}\\uFEFF]+\\z");
  private static final List<String> EFFECT_GROUPS = List.of("create", "update", "delete", "link", "vector", "other");
  private record EffectLocator(String field, String word) {}

  private static final List<EffectLocator> EFFECT_LOCATORS = List.of(
      new EffectLocator("objectIdFrom", "targetObject"), new EffectLocator("sourceObjectIdFrom", "targetSource"),
      new EffectLocator("targetObjectIdFrom", "targetTarget"), new EffectLocator("textFrom", "targetText"),
      new EffectLocator("fileIdFrom", "targetFile"));

  private final ObjectNode action;
  private final JsonNode definition;
  private final String primaryKey;
  private final Function<String, String> translate;

  public ActionDerivedPanelPresentation(ObjectNode action, Function<String, String> translate) {
    this.action = action;
    this.definition = action.path("definition");
    this.primaryKey = action.path("id").asText("");
    this.translate = translate;
  }

  /** Present a standalone Function (or a MetricView's embedded read Function) as AnnotatedCode. */
  public static ObjectNode forFunction(ObjectNode functionNode, Function<String, String> translate) {
    var wrapper = JSON.objectNode();
    wrapper.put("id", functionNode.path("id").asText(""));
    wrapper.set("function", functionNode);
    if (functionNode.has("codeSegments")) wrapper.set("codeSegments", functionNode.get("codeSegments"));
    if (functionNode.has("businessMeaning")) wrapper.set("businessMeaning", functionNode.get("businessMeaning"));
    return new ActionDerivedPanelPresentation(wrapper, translate).annotatedExplanation();
  }

  public ObjectNode derivedSummary() {
    var record = record(primaryKey, definition.get("name").textValue(), trim(definition.path("description")));
    var labels = fieldLabels("derivationStatus", "declaredTarget", "affects");
    var fields = record.putObject("fields");
    var tones = record.putObject("tones").put("derivationStatus", "info");
    var target = definition.path("declaredTarget");
    fields.put("derivationStatus", derived("unverified"));
    fields.put("declaredTarget", target.isObject()
        ? target.get("className").textValue() + " ← " + target.get("keyParameter").textValue()
        : derived("noTarget"));
    var affects = definition.path("affects");
    if (affects.isEmpty()) fields.put("affects", derived("noAffects"));
    else record.putObject("tags").set("affects", affects);

    var meaning = action.path("businessMeaning");
    if (definition.path("effects").isEmpty()) {
      var operations = items(meaning.path("operations")).map(ActionDerivedPanelPresentation::trim)
          .filter(operation -> !operation.isEmpty()).map(operation -> "• " + operation).collect(Collectors.joining("\n"));
      if (!operations.isEmpty()) {
        labels.put("businessOperations", explanation("summary.operations"));
        fields.put("businessOperations", operations);
      }
    }
    var negativeEffect = trim(meaning.path("negativeEffect"));
    if (!negativeEffect.isEmpty()) {
      labels.put("negativeEffect", explanation("summary.negativeEffect"));
      fields.put("negativeEffect", negativeEffect);
      tones.put("negativeEffect", "warning");
    }
    record.set("fieldLabels", labels);
    return record;
  }

  public ArrayNode derivedEffects() {
    var rows = JSON.arrayNode();
    var effects = definition.path("effects");
    if (effects.isEmpty()) return rows;
    var pattern = parameterPattern();
    var labels = fieldLabels("group", "kind", "target", "fields", "guards", "locate");
    var groups = items(effects).collect(Collectors.groupingBy(effect -> effectGroup(effect.get("kind").textValue())));
    for (String group : EFFECT_GROUPS) {
      var bucket = groups.getOrDefault(group, List.of());
      for (int index = 0; index < bucket.size(); index++) {
        var effect = bucket.get(index);
        var kind = effect.get("kind").textValue();
        var kindLabel = effect.get("kindLabel").textValue();
        var row = record("effect-" + group + "-" + index, firstText(trim(effect.path("title")), kindLabel),
            trim(effect.path("narrative")));
        row.set("fieldLabels", labels);
        var fields = row.putObject("fields").put("group", derived("groups." + group)).put("kind", kindLabel);
        fields.set("target", referenceField(effectTarget(effect), pattern));
        fields.set("fields", referenceField(formatAssignments(effect.path("assignments")), pattern));
        fields.set("guards", referenceField(formatGuard(effect.path("guards")), pattern));
        var locate = EFFECT_LOCATORS.stream().filter(locator -> !effect.path(locator.field()).asText("").isEmpty())
            .map(locator -> derived(locator.word()) + " ← " + effect.get(locator.field()).textValue())
            .collect(Collectors.joining(" · "));
        fields.set("locate", referenceField(locate, pattern));
        row.putObject("tones").put("kind", effectTone(kind));
        rows.add(row);
      }
    }
    return rows;
  }

  public ArrayNode derivedParameters() {
    var rows = JSON.arrayNode();
    var parameters = definition.path("parameters");
    if (parameters.isEmpty()) return rows;
    var pattern = parameterPattern();
    Map<String, Map<String, ObjectNode>> locations = new LinkedHashMap<>();
    for (JsonNode segment : action.path("codeSegments")) collectLocations(segment, pattern, locations);
    var labels = fieldLabels("required", "objectTypes", "sample", "constraints", "codeLocations");
    labels.put("type", derived("fields.paramType"));
    for (JsonNode parameter : parameters) {
      var name = parameter.get("name").textValue();
      var row = record(name, name, trim(parameter.path("description")));
      row.set("fieldLabels", labels);
      var fields = row.putObject("fields");
      fields.set("type", parameter.get("type"));
      fields.put("required", parameter.hasNonNull("required") ? derived(parameter.get("required").booleanValue() ? "yes" : "no") : "");
      fields.put("sample", formatJson(parameter.path("sample")));
      fields.put("constraints", formatJson(parameter.path("constraints")));
      var objectTypes = parameter.path("objectTypes");
      if (objectTypes.isEmpty()) fields.put("objectTypes", "");
      else row.putObject("tags").set("objectTypes", objectTypes);
      if (locations.containsKey(name)) fields.putArray("codeLocations").addAll(locations.get(name).values());
      rows.add(row);
    }
    return rows;
  }

  public ArrayNode derivedConditions() {
    var rows = JSON.arrayNode();
    var criteria = definition.path("submissionCriteria");
    var conditions = criteria.path("conditions");
    var customChecks = items(criteria.path("unrepresentable"))
        .filter(check -> truthy(check.path("description")) || truthy(check.path("reason"))).toList();
    if (conditions.isEmpty() && customChecks.isEmpty()) return rows;
    var pattern = parameterPattern();
    var labels = JSON.objectNode()
        .put("kind", derived("fields.conditionKind")).put("join", derived("fields.conditionJoin"))
        .put("expression", derived("fields.conditionExpression")).put("detail", derived("fields.conditionDetail"));
    var join = conditions.size() > 1 ? derived("OR".equals(criteria.path("operator").asText().toUpperCase(Locale.ROOT)) ? "or" : "and") : "";
    for (int index = 0; index < conditions.size(); index++) {
      var condition = conditions.get(index);
      var subject = joinText(".", condition.path("className").asText(""), condition.path("field").asText(""));
      var expression = joinText(" ", condition.path("objectParameter").asText(""), subject,
          condition.path("operator").asText(""), formatJson(condition.path("value")));
      var detail = firstText(condition.path("message").asText(""), condition.path("failureMessage").asText(""),
          condition.path("description").asText(""));
      var label = firstText(expression, detail, "#" + (index + 1));
      var row = record("condition-" + index, label, detail.equals(label) ? "" : detail);
      rows.add(conditionFields(row, labels, "rule", join, detail, pattern, "info"));
    }
    for (int index = 0; index < customChecks.size(); index++) {
      var check = customChecks.get(index);
      var description = formatJson(check.path("description"));
      var reason = formatJson(check.path("reason"));
      var row = record("custom-" + index, firstText(description, reason), description.isEmpty() ? "" : reason);
      rows.add(conditionFields(row, labels, "custom", "", reason, pattern, "warning"));
    }
    return rows;
  }

  public ObjectNode annotatedExplanation() {
    var pattern = parameterPattern();
    var result = JSON.objectNode().put("language", "python");
    var function = action.path("function");
    var rawFiles = function.path("files");
    var filesArray = result.putArray("files");
    String singleCode = null;
    if (rawFiles.isArray() && !rawFiles.isEmpty()) {
      for (JsonNode file : rawFiles) {
        String path = file.path("path").asText(FunctionPackage.ENTRY_PATH);
        String content = file.path("content").asText("");
        filesArray.addObject()
            .put("path", path)
            .put("content", content)
            .put("language", fileLanguage(path));
        if (rawFiles.size() == 1 || FunctionPackage.ENTRY_PATH.equals(path)) {
          singleCode = content;
        }
      }
      if (rawFiles.size() == 1 && singleCode != null) {
        result.put("code", singleCode);
      }
    } else if (function.hasNonNull("code")) {
      String code = function.get("code").textValue();
      result.put("code", code);
      filesArray.addObject()
          .put("path", FunctionPackage.ENTRY_PATH)
          .put("content", code)
          .put("language", "python");
    }
    var segments = result.putArray("segments");
    for (JsonNode segment : action.path("codeSegments")) segments.add(annotatedSegment(segment, pattern));
    var sourceAnalysis = function.path("returnDef").path("sourceAnalysis");
    if (sourceAnalysis.isObject()) {
      var projected = FunctionPackage.projectOutputColumns(
          com.alibaba.fastjson2.JSON.parseObject(sourceAnalysis.toString()));
      if (!projected.isEmpty()) {
        var columns = result.putArray("outputColumns");
        for (int i = 0; i < projected.size(); i++) {
          var col = projected.getJSONObject(i);
          var out = columns.addObject()
              .put("key", col.getString("key"))
              .put("label", col.getString("label"))
              .put("transform", col.getString("transform"));
          var sources = out.putArray("sources");
          var rawSources = col.getJSONArray("sources");
          if (rawSources != null) {
            for (int j = 0; j < rawSources.size(); j++) {
              var src = rawSources.getJSONObject(j);
              sources.addObject()
                  .put("className", src.getString("className"))
                  .put("attrName", src.getString("attrName"))
                  .put("use", src.getString("use"));
            }
          }
        }
      }
    }
    var meaning = action.path("businessMeaning");
    var operations = meaning.path("operations");
    var negativeEffect = meaning.path("negativeEffect");
    var summary = JSON.arrayNode();
    if (!operations.isEmpty()) {
      summary.addObject().put("title", explanation("summary.operations")).put("kind", "list").set("items", operations);
    }
    if (!trim(negativeEffect).isEmpty()) {
      summary.addObject().put("title", explanation("summary.negativeEffect")).put("kind", "text")
          .put("text", negativeEffect.textValue()).put("tone", "warning");
    }
    if (!summary.isEmpty()) result.set("summary", summary);
    return result;
  }

  private static String fileLanguage(String path) {
    if (path == null) return "python";
    String lower = path.toLowerCase(Locale.ROOT);
    if (lower.endsWith(".json")) return "json";
    if (lower.endsWith(".py")) return "python";
    return "text";
  }

  private static String effectGroup(String kind) {
    return switch (kind) {
      case "CREATE_OBJECT" -> "create";
      case "UPDATE_OBJECT" -> "update";
      case "DELETE_OBJECT" -> "delete";
      case "CREATE_EDGE", "DELETE_EDGE" -> "link";
      case "APPEND_VECTOR", "UPDATE_VECTOR", "DELETE_VECTOR" -> "vector";
      default -> "other";
    };
  }

  private static String effectTone(String kind) {
    return switch (kind) {
      case "CREATE_OBJECT", "CREATE_EDGE" -> "success";
      case "DELETE_OBJECT", "DELETE_EDGE", "DELETE_VECTOR" -> "danger";
      case "EXTERNAL_CALL" -> "warning";
      default -> "info";
    };
  }

  private static String segmentTone(String kind) {
    return switch (kind) {
      case "QUERY", "COMPUTE" -> "info";
      case "UPDATE_OBJECT", "APPEND_VECTOR", "UPDATE_VECTOR" -> "accent";
      case "ERROR_HANDLING" -> "danger";
      case "BRANCH", "LOOP", "TRY_CATCH" -> "warning";
      case "CUSTOM" -> "neutral";
      default -> effectTone(kind);
    };
  }

  private static String effectTarget(JsonNode effect) {
    var relation = effect.path("relation").asText("");
    var source = effect.path("sourceClass").asText("?");
    var target = effect.path("targetClass").asText("?");
    var attr = effect.path("attrName").asText("");
    if (!relation.isEmpty()) return joinText(" · ", source + " —" + relation + "→ " + target, attr);
    var classes = effect.path("sourceClass").asText("").isEmpty() && effect.path("targetClass").asText("").isEmpty()
        ? "" : source + " → " + target;
    return joinText(" · ", effect.path("className").asText(""), classes, attr);
  }

  private String formatGuard(JsonNode guard) {
    if (guard.path("properties").isContainerNode()) return formatGuard(guard.get("properties"));
    var operator = guard.path("operator").asText("");
    if ("logic".equals(operator)) {
      var and = formatGuardChildren(guard.path("and"), "and");
      return and.isEmpty() ? formatGuardChildren(guard.path("or"), "or") : and;
    }
    var field = guard.path("field").textValue();
    if (field != null && !field.isEmpty()) {
      return TRIM.matcher(joinText(" ", field, operator, formatJson(guard.path("value")))).replaceAll("");
    }
    return formatJson(guard);
  }

  private String formatGuardChildren(JsonNode children, String operator) {
    return items(children).map(this::formatGuard).filter(text -> !text.isEmpty())
        .collect(Collectors.joining(" " + derived(operator) + " "));
  }

  private static String formatAssignments(JsonNode assignments) {
    if (!assignments.isArray()) return formatJson(assignments);
    return items(assignments).map(item -> item.has("field") && item.has("valueFrom")
        ? stringValue(item.get("field")) + " ← " + stringValue(item.get("valueFrom")) : formatJson(item))
        .filter(text -> !text.isEmpty()).collect(Collectors.joining(" · "));
  }

  private ObjectNode conditionFields(ObjectNode row, ObjectNode labels, String kind, String join, String detail,
      Pattern pattern, String tone) {
    row.set("fieldLabels", labels);
    var fields = row.putObject("fields").put("kind", derived("conditionKind." + kind)).put("join", join);
    fields.set("expression", referenceField(row.get("label").textValue(), pattern));
    fields.set("detail", referenceField(detail, pattern));
    row.putObject("tones").put("kind", tone);
    return row;
  }

  private Pattern parameterPattern() {
    var parameters = definition.path("parameters");
    if (parameters.isMissingNode() || parameters.isNull()) parameters = action.path("function").path("parameters");
    var names = items(parameters).map(parameter -> parameter.get("name").textValue()).distinct()
        .sorted(Comparator.comparingInt(String::length).reversed()).map(Pattern::quote).collect(Collectors.joining("|"));
    // JavaScript's word boundaries are ASCII, including next to non-ASCII letters.
    return names.isEmpty() ? null : Pattern.compile("(?:(?<!\\w)(?=\\w)|(?<=\\w)(?!\\w))(?:" + names
        + ")(?:(?<!\\w)(?=\\w)|(?<=\\w)(?!\\w))");
  }

  private record Part(String text, boolean reference) {}
  private record Detail(String key, String text) {}

  private static List<Part> splitParts(String value, Pattern pattern) {
    if (pattern == null) return List.of(new Part(value, false));
    var parts = new ArrayList<Part>();
    var matches = pattern.matcher(value);
    int cursor = 0;
    while (matches.find()) {
      if (matches.start() > cursor) parts.add(new Part(value.substring(cursor, matches.start()), false));
      parts.add(new Part(matches.group(), true));
      cursor = matches.end();
    }
    if (cursor < value.length() || parts.isEmpty()) parts.add(new Part(value.substring(cursor), false));
    return parts;
  }

  private JsonNode referenceField(String value, Pattern pattern) {
    var parts = splitParts(value, pattern);
    if (parts.size() == 1 && !parts.getFirst().reference()) return TextNode.valueOf(value);
    var result = JSON.arrayNode();
    for (Part part : parts) {
      if (part.reference()) result.add(childReference("parameters", part.text(), part.text()));
      else result.add(part.text());
    }
    return result;
  }

  private ObjectNode childReference(String collection, String key, String label) {
    var reference = JSON.objectNode().put("kind", "child-reference").put("collection", collection)
        .put("primaryKey", key).put("label", label);
    reference.putObject("parent").put("objectType", "platform:Action").put("primaryKey", primaryKey);
    return reference;
  }

  private static List<JsonNode> children(JsonNode segment) {
    var children = new ArrayList<JsonNode>();
    segment.path("segs").forEach(children::add);
    segment.path("trySegs").forEach(children::add);
    for (String key : List.of("branchArms", "catchs")) {
      for (JsonNode group : segment.path(key)) group.path("segs").forEach(children::add);
    }
    // The explanation format can carry pre-labeled finally segments as extra JSON.
    items(segment.path("finallySegs")).filter(child -> !child.path("kindLabel").asText("").isEmpty())
        .forEach(children::add);
    return children;
  }

  private void collectLocations(JsonNode segment, Pattern pattern, Map<String, Map<String, ObjectNode>> locations) {
    Set<String> names = new LinkedHashSet<>();
    for (Detail detail : segmentDetails(segment)) collectReferences(detail.text(), pattern, names);
    for (JsonNode arm : segment.path("branchArms")) collectReferences(arm.get("condition").textValue(), pattern, names);
    var expression = segment.path("expression");
    if (expression.isTextual()) collectReferences(expression.textValue(), pattern, names);
    var id = segment.get("id").textValue();
    var range = lineRange(segment);
    var label = segment.get("title").textValue() + " (L" + range.get("start") + "–" + range.get("end") + ")";
    for (String name : names) {
      locations.computeIfAbsent(name, key -> new LinkedHashMap<>())
          .computeIfAbsent(id, key -> childReference("codeSegments", id, label));
    }
    for (JsonNode child : children(segment)) collectLocations(child, pattern, locations);
  }

  private static void collectReferences(String text, Pattern pattern, Set<String> names) {
    for (Part part : splitParts(text, pattern)) if (part.reference()) names.add(part.text());
  }

  private ObjectNode annotatedSegment(JsonNode segment, Pattern pattern) {
    var kind = segment.get("kind").textValue();
    var file = segment.path("file").asText(FunctionPackage.ENTRY_PATH);
    if (file.isBlank()) file = FunctionPackage.ENTRY_PATH;
    var kindLabel = segment.hasNonNull("kindLabel") && !segment.get("kindLabel").asText("").isBlank()
        ? segment.get("kindLabel").asText()
        : translate.apply("ActionSegment.kind." + kind);
    var result = JSON.objectNode().put("id", segment.get("id").textValue()).put("file", file).put("kind", kind)
        .put("kindLabel", kindLabel).put("title", segment.get("title").textValue())
        .put("tone", segmentTone(kind));
    result.set("lineRange", lineRange(segment));
    var note = segment.path("narrative").asText("");
    if (!note.isEmpty()) result.put("note", note);
    var details = segmentDetails(segment);
    if (!details.isEmpty()) {
      var rows = result.putArray("details");
      for (Detail detail : details) {
        var parts = rows.addObject().put("label", explanation("details." + detail.key())).putArray("parts");
        for (Part part : splitParts(detail.text(), pattern)) {
          var value = parts.addObject().put("text", part.text());
          if (part.reference()) value.put("refKey", part.text());
        }
      }
    }
    var children = children(segment);
    if (!children.isEmpty()) {
      var annotatedChildren = result.putArray("children");
      for (JsonNode child : children) annotatedChildren.add(annotatedSegment(child, pattern));
    }
    return result;
  }

  private static ObjectNode lineRange(JsonNode segment) {
    var range = segment.get("codeRange");
    var start = range.get("start").intValue();
    return JSON.objectNode().put("start", start).put("end", Math.max(start, range.get("end").intValue()));
  }

  private static List<Detail> segmentDetails(JsonNode segment) {
    var details = new ArrayList<Detail>();
    for (String field : List.of("class", "sourceClass", "targetClass", "relation")) {
      addDetail(details, field, segment.path(field));
    }
    if (segment.path("assignments").isArray()) addDetail(details, "fields", formatAssignments(segment.get("assignments")));
    addDetail(details, "checks", segment.path("conditions"));
    addDetail(details, "objectFrom", segment.path("objectIdFrom"));
    addDetail(details, "sourceFrom", segment.path("sourceObjectIdFrom"));
    addDetail(details, "targetFrom", segment.path("targetObjectIdFrom"));
    addDetail(details, "textFrom", segment.path("textFrom"));
    addDetail(details, "fileFrom", segment.path("fileIdFrom"));

    var objects = segment.path("filters").path("objects");
    addDetail(details, "objects", items(objects).map(ActionDerivedPanelPresentation::filteredObject)
        .filter(text -> !text.isEmpty()).collect(Collectors.joining(" | ")));
    for (JsonNode item : objects) {
      if (item.hasNonNull("conditions")) {
        addDetail(details, "checks", joinText(": ", displayIfTruthy(item.path("alias")), formatJson(item.get("conditions"))));
      }
    }
    var relations = segment.path("filters").path("relationship");
    addDetail(details, "relation", items(relations).map(ActionDerivedPanelPresentation::filteredRelation)
        .filter(text -> !text.isEmpty()).collect(Collectors.joining(" | ")));
    var output = segment.path("output");
    addDetail(details, "outputFields", items(output.path("fields")).map(ActionDerivedPanelPresentation::formatJson)
        .collect(Collectors.joining(" · ")));
    addDetail(details, "groupBy", output.path("group_by"));
    addDetail(details, "sortBy", output.path("sort"));
    addDetail(details, "limit", output.path("limit"));
    return details;
  }

  private static String filteredObject(JsonNode item) {
    return item.isContainerNode() ? joinText(" · ", displayIfTruthy(item.path("alias")), displayIfTruthy(item.path("class")))
        : formatJson(item);
  }

  private static String filteredRelation(JsonNode item) {
    if (!item.isContainerNode()) return formatJson(item);
    var from = item.hasNonNull("from") ? stringValue(item.get("from")) : "?";
    var type = item.hasNonNull("type") ? stringValue(item.get("type")) : "";
    var to = item.hasNonNull("to") ? stringValue(item.get("to")) : "?";
    return from + " —" + type + "→ " + to;
  }

  private static void addDetail(List<Detail> details, String key, JsonNode value) {
    if (!value.isArray() || !value.isEmpty()) addDetail(details, key, formatJson(value));
  }

  private static void addDetail(List<Detail> details, String key, String text) {
    if (!text.isEmpty()) details.add(new Detail(key, text));
  }

  private static ObjectNode record(String key, String label, String subtitle) {
    var record = JSON.objectNode().put("primaryKey", key).put("label", label);
    if (!subtitle.isEmpty()) record.put("subtitle", subtitle);
    return record;
  }

  private ObjectNode fieldLabels(String... fields) {
    var labels = JSON.objectNode();
    for (String field : fields) labels.put(field, derived("fields." + field));
    return labels;
  }

  private String derived(String key) {
    return translate.apply(DERIVED + key);
  }

  private String explanation(String key) {
    return translate.apply(EXPLANATION + key);
  }

  private static Stream<JsonNode> items(JsonNode node) {
    return node.isArray() ? StreamSupport.stream(node.spliterator(), false) : Stream.empty();
  }

  private static String formatJson(JsonNode node) {
    return node.isMissingNode() || node.isNull() ? "" : node.isTextual() ? node.textValue() : node.toString();
  }

  private static String trim(JsonNode node) {
    return TRIM.matcher(node.asText("")).replaceAll("");
  }

  private static String firstText(String... values) {
    return Stream.of(values).filter(value -> !value.isEmpty()).findFirst().orElse("");
  }

  private static String joinText(String separator, String... values) {
    return Stream.of(values).filter(value -> !value.isEmpty()).collect(Collectors.joining(separator));
  }

  private static boolean truthy(JsonNode value) {
    if (value.isTextual()) return !value.textValue().isEmpty();
    if (value.isBoolean()) return value.booleanValue();
    if (value.isNumber()) return value.doubleValue() != 0;
    return value.isContainerNode();
  }

  private static String displayIfTruthy(JsonNode value) {
    return truthy(value) ? stringValue(value) : "";
  }

  private static String stringValue(JsonNode value) {
    if (value.isObject()) return "[object Object]";
    if (value.isArray()) return items(value).map(item -> item.isNull() ? "" : stringValue(item)).collect(Collectors.joining(","));
    return value.asText();
  }
}
