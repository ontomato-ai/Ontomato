package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;
import java.util.List;
import java.util.Map;

/** The owner's form description for a Function: its read or write fields follow its operation. */
public final class FunctionForm {
  private FunctionForm() {}

  private static final List<String> PARAMETER_TYPES =
      List.of(
          Parameter.TYPE_STRING,
          Parameter.TYPE_NUMBER,
          Parameter.TYPE_TIME,
          Parameter.TYPE_STRING_ARRAY,
          Parameter.TYPE_NUMBER_ARRAY,
          Parameter.TYPE_TIME_ARRAY);

  private static final List<String> WRITE_PARAMETER_TYPES =
      List.of(
          Parameter.TYPE_STRING,
          Parameter.TYPE_NUMBER,
          Parameter.TYPE_TIME,
          Parameter.TYPE_STRING_ARRAY,
          Parameter.TYPE_NUMBER_ARRAY,
          Parameter.TYPE_TIME_ARRAY,
          Parameter.TYPE_FILE);

  public static JSONObject defaultValues() {
    return JSONObject.of(
        "name", "",
        "description", "",
        "origin", Function.ORIGIN_USER,
        "operation", Function.OPERATION_READ,
        "parameters", new JSONArray(),
        "returnDef",
            JSONObject.of(
                "isVoid", false,
                "outKeyRefs", new JSONArray(),
                "value", new JSONObject(),
                "classNames", new JSONArray()),
        "files", JSONArray.of(JSONObject.of("path", FunctionPackage.ENTRY_PATH, "content", "")),
        "logic", "");
  }

  /** The form for {@code values} with the field errors the owner found in them. */
  public static JSONObject describe(
      JSONObject values,
      List<ObjectNode> errors,
      boolean existing,
      String readOnlyReason,
      String operationReadOnlyReason,
      String lang,
      LangService langService) {
    String operation = values.getString("operation");
    boolean write = Function.OPERATION_WRITE.equals(operation);
    boolean product = Function.OPERATION_PRODUCT.equals(operation);
    JSONArray fields = new JSONArray();
    fields.add(
        PanelFormFields.field(
            "/name",
            text(langService, lang, "PanelForm.name"),
            PanelFormFields.text(false),
            PanelFormFields.schema("string"),
            true,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    fields.add(
        PanelFormFields.field(
            "/description",
            text(langService, lang, "PanelForm.description"),
            PanelFormFields.text(true),
            PanelFormFields.schema("string"),
            false,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    String operationReason = readOnlyReason != null ? readOnlyReason : (existing ? operationReadOnlyReason : null);
    JSONArray operationEnum = product
        ? JSONArray.of(Function.OPERATION_READ, Function.OPERATION_WRITE, Function.OPERATION_PRODUCT)
        : JSONArray.of(Function.OPERATION_READ, Function.OPERATION_WRITE);
    JSONObject operationControl = PanelFormFields.select(operationOptions(lang, langService, product));
    operationControl.put("presentation", "radio");
    fields.add(
        PanelFormFields.field(
            "/operation",
            text(langService, lang, "PanelForm.operation"),
            operationControl,
            JSONObject.of("type", "string", "enum", operationEnum),
            false,
            operationReason != null,
            operationReason,
            null,
            true));
    if (product) {
      fields.add(
          PanelFormFields.field(
              "/sourceArtifact",
              text(langService, lang, "PanelForm.sourceArtifact"),
              PanelFormFields.code("json"),
              PanelFormFields.schema("object"),
              false,
              true,
              readOnlyReason,
              null,
              false));
    } else {
      fields.add(
          PanelFormFields.field(
              "/files",
              text(langService, lang, "PanelForm.files"),
              PanelFormFields.codeFiles(),
              PanelFormFields.arraySchema(PanelFormFields.schema("object")),
              true,
              readOnlyReason != null,
              readOnlyReason,
              null,
              false));
      JSONObject parametersControl =
          PanelFormFields.objectArray(parameterFields(lang, langService, readOnlyReason, write), defaultParameter(), null);
      parametersControl.put("presentation", "inline");
      fields.add(
          PanelFormFields.field(
              "/parameters",
              text(langService, lang, "PanelForm.parameters"),
              parametersControl,
              PanelFormFields.arraySchema(PanelFormFields.schema("object")),
              false,
              readOnlyReason != null,
              readOnlyReason,
              null,
              false));
      if (write) {
        fields.add(
            PanelFormFields.field(
                "/returnDef/classNames",
                text(langService, lang, "PanelForm.returnClassNames"),
                PanelFormFields.stringArray(),
                PanelFormFields.arraySchema(PanelFormFields.schema("string")),
                false,
                readOnlyReason != null,
                readOnlyReason,
                null,
                false));
      } else {
        fields.add(
            PanelFormFields.field(
                "/returnDef/columnLabels",
                text(langService, lang, "PanelForm.columnLabels"),
                PanelFormFields.code("json"),
                PanelFormFields.schema("object"),
                false,
                readOnlyReason != null,
                readOnlyReason,
                null,
                false));
      }
      fields.add(
          PanelFormFields.field(
              "/logic",
              text(langService, lang, "PanelForm.logic"),
              PanelFormFields.text(true),
              PanelFormFields.schema("string"),
              false,
              readOnlyReason != null,
              readOnlyReason,
              null,
              false));
    }
    return JSONObject.of("fields", fields, "values", values, "errors", errors, "save", save());
  }

  /** The field errors of an incoming draft, empty when the owner accepts it; nothing is saved. */
  public static List<ObjectNode> fieldErrors(JSONObject values) {
    PanelFormErrors errors = new PanelFormErrors();
    errors.requiredString(values, "name", "/name");
    errors.optionalString(values, "description", "/description");
    Object rawOperation = values.get("operation");
    String operation = null;
    if (rawOperation == null) errors.required("/operation", "operation is required");
    else if (!(rawOperation instanceof String text)) errors.invalidObject("/operation", "expected a string");
    else {
      operation = text;
      if (!(Function.OPERATION_READ.equals(text) || Function.OPERATION_WRITE.equals(text)))
        errors.invalidOption("/operation", "expected OPERATION_READ or OPERATION_WRITE");
    }
    checkFiles(values.get("files"), errors, "");
    checkParameters(values.get("parameters"), errors, "", Function.OPERATION_WRITE.equals(operation));
    JSONObject returnDef = errors.objectField(values, "returnDef", "/returnDef");
    if (Function.OPERATION_READ.equals(operation)) {
      if (returnDef != null) errors.objectField(returnDef, "columnLabels", "/returnDef/columnLabels");
    } else if (Function.OPERATION_WRITE.equals(operation)) {
      if (returnDef != null) errors.stringArray(returnDef, "classNames", "/returnDef/classNames");
    }
    if (!errors.isEmpty()) return errors.list();
    try {
      Function.fromInput(values);
    } catch (RuntimeException error) {
      // The Function is the whole form here, so a definition it cannot take is an error on the whole value.
      errors.invalidObject("/", error);
    }
    return errors.list();
  }

  public static void checkFiles(Object raw, PanelFormErrors errors, String prefix) {
    String path = prefix + "/files";
    if (raw == null) {
      errors.required(path, "files is required");
      return;
    }
    try {
      FunctionPackage.normalize(FunctionPackage.parseFilesInput(raw));
    } catch (IllegalArgumentException error) {
      errors.invalidObject(path, error.getMessage());
    }
  }

  public static void checkParameters(Object raw, PanelFormErrors errors, String prefix) {
    checkParameters(raw, errors, prefix, false);
  }

  public static void checkParameters(Object raw, PanelFormErrors errors, String prefix, boolean allowFile) {
    if (raw == null) return;
    if (!(raw instanceof List<?> list)) {
      errors.invalidArray(prefix + "/parameters", "expected an array of parameter definitions");
      return;
    }
    List<String> allowed = allowFile ? WRITE_PARAMETER_TYPES : PARAMETER_TYPES;
    String expected = allowFile
        ? "expected TYPE_STRING, TYPE_NUMBER, TYPE_TIME, TYPE_STRING_ARRAY, TYPE_NUMBER_ARRAY, TYPE_TIME_ARRAY or TYPE_FILE"
        : "expected TYPE_STRING, TYPE_NUMBER, TYPE_TIME, TYPE_STRING_ARRAY, TYPE_NUMBER_ARRAY or TYPE_TIME_ARRAY";
    for (int i = 0; i < list.size(); i++) {
      Object item = list.get(i);
      if (!(item instanceof Map<?, ?>)) {
        errors.invalidObject(prefix + "/parameters/" + i, "expected a parameter definition object");
        continue;
      }
      JSONObject parameter = JSONObject.from(item);
      String base = prefix + "/parameters/" + i;
      errors.optionalString(parameter, "name", base + "/name");
      errors.optionalString(parameter, "type", base + "/type");
      errors.optionalString(parameter, "description", base + "/description");
      Object type = parameter.get("type");
      if (type != null && !(type instanceof String text && allowed.contains(text)))
        errors.invalidOption(base + "/type", expected);
      errors.stringArray(parameter, "classNames", base + "/classNames");
    }
  }

  public static void requireValidParametersForOperation(Function function, String fieldPrefix) {
    if (function == null || Function.OPERATION_WRITE.equals(function.getOperation())) return;
    if (Parameter.hasFileParameter(function.getParameters())) {
      throw new OwnerFieldRefusal(
          "FUNCTION_PARAMETER_TYPE_UNSUPPORTED",
          fieldPrefix + "/parameters",
          "invalid_option",
          "TYPE_FILE parameters are only supported on write Actions");
    }
  }

  public static JSONArray parameterFields(String lang, LangService langService, String readOnlyReason) {
    return parameterFields(lang, langService, readOnlyReason, false);
  }

  public static JSONArray parameterFields(
      String lang, LangService langService, String readOnlyReason, boolean allowFile) {
    List<String> allowed = allowFile ? WRITE_PARAMETER_TYPES : PARAMETER_TYPES;
    JSONArray fields = new JSONArray();
    fields.add(
        PanelFormFields.field(
            "/name",
            text(langService, lang, "PanelForm.name"),
            PanelFormFields.text(false),
            PanelFormFields.schema("string"),
            false,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    fields.add(
        PanelFormFields.field(
            "/type",
            text(langService, lang, "PanelForm.parameter.type"),
            PanelFormFields.select(parameterTypeOptions(allowed, lang, langService)),
            JSONObject.of("type", "string", "enum", JSONArray.of(allowed.toArray())),
            false,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    fields.add(
        PanelFormFields.field(
            "/description",
            text(langService, lang, "PanelForm.parameter.description"),
            PanelFormFields.text(false),
            PanelFormFields.schema("string"),
            false,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    fields.add(
        PanelFormFields.field(
            "/sample",
            text(langService, lang, "PanelForm.parameter.sample"),
            PanelFormFields.text(false),
            new JSONObject(),
            false,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    fields.add(
        PanelFormFields.field(
            "/classNames",
            text(langService, lang, "PanelForm.parameter.classNames"),
            PanelFormFields.stringArray(),
            PanelFormFields.arraySchema(PanelFormFields.schema("string")),
            false,
            readOnlyReason != null,
            readOnlyReason,
            null,
            false));
    return fields;
  }

  public static JSONObject defaultParameter() {
    return JSONObject.of(
        "name", "",
        "type", Parameter.TYPE_STRING,
        "description", "",
        "sample", "",
        "value", "",
        "classNames", new JSONArray());
  }

  private static JSONArray operationOptions(String lang, LangService langService, boolean includeProduct) {
    JSONArray options = new JSONArray();
    options.add(PanelFormFields.option(Function.OPERATION_READ, text(langService, lang, "PanelForm.operation.read")));
    options.add(PanelFormFields.option(Function.OPERATION_WRITE, text(langService, lang, "PanelForm.operation.write")));
    if (includeProduct) {
      options.add(PanelFormFields.option(Function.OPERATION_PRODUCT, text(langService, lang, "PanelForm.operation.product")));
    }
    return options;
  }

  private static JSONArray parameterTypeOptions(List<String> types, String lang, LangService langService) {
    JSONArray options = new JSONArray();
    for (String type : types)
      options.add(PanelFormFields.option(type, parameterTypeLabel(type, lang, langService)));
    return options;
  }

  private static String parameterTypeLabel(String type, String lang, LangService langService) {
    String key = switch (type) {
      case Parameter.TYPE_STRING -> "PanelForm.parameter.type.string";
      case Parameter.TYPE_NUMBER -> "PanelForm.parameter.type.number";
      case Parameter.TYPE_TIME -> "PanelForm.parameter.type.time";
      case Parameter.TYPE_STRING_ARRAY -> "PanelForm.parameter.type.stringArray";
      case Parameter.TYPE_NUMBER_ARRAY -> "PanelForm.parameter.type.numberArray";
      case Parameter.TYPE_TIME_ARRAY -> "PanelForm.parameter.type.timeArray";
      case Parameter.TYPE_FILE -> "PanelForm.parameter.type.file";
      default -> null;
    };
    return key == null ? type : text(langService, lang, key);
  }

  /**
   * A read function saved before its column labels were kept names its columns by its query analysis's outputs, and one
   * with no analysis yet (a new one) starts from no labels, as the page always showed them; saving the form keeps them.
   */
  public static void labelColumnsFromAnalysis(JSONObject function) {
    JSONObject returnDef = function.getJSONObject("returnDef");
    if (!Function.OPERATION_READ.equals(function.getString("operation")) || returnDef == null
        || returnDef.get("columnLabels") != null) return;
    JSONObject analysis = returnDef.getJSONObject("sourceAnalysis");
    JSONArray nodes = analysis == null || analysis.getJSONArray("nodes") == null ? new JSONArray() : analysis.getJSONArray("nodes");
    JSONObject labels = new JSONObject();
    for (int i = 0; i < nodes.size(); i++) {
      JSONObject node = nodes.getJSONObject(i);
      if ("output".equals(node.getString("kind"))) labels.put(node.getString("key"), node.getString("label"));
    }
    returnDef.put("columnLabels", labels);
  }

  private static JSONObject save() {
    JSONObject properties = new JSONObject();
    properties.put("id", PanelFormFields.schema("string"));
    properties.put("name", JSONObject.of("type", "string", "minLength", 1));
    properties.put("description", PanelFormFields.schema("string"));
    properties.put(
        "operation",
        JSONObject.of("type", "string", "enum", JSONArray.of(Function.OPERATION_READ, Function.OPERATION_WRITE)));
    properties.put("files", PanelFormFields.arraySchema(PanelFormFields.schema("object")));
    properties.put("returnDef", PanelFormFields.schema("object"));
    properties.put("parameters", PanelFormFields.arraySchema(PanelFormFields.schema("object")));
    properties.put("logic", PanelFormFields.schema("string"));
    properties.put("explanationRef", PanelFormFields.schema("string"));
    return JSONObject.of(
        "method", "POST",
        "path", "/function/save",
        "bodySchema", JSONObject.of("type", "object", "properties", properties, "required", JSONArray.of("name", "operation")));
  }

  private static String text(LangService langService, String lang, String key) {
    return langService.get(lang, key);
  }
}
