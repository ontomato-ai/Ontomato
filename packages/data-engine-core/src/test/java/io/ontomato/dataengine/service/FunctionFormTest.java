package io.ontomato.dataengine.service;

import static io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.allowedDefinitions;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.subject;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.subject;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.MetricViewDao;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.service.impl.FunctionServiceImpl;
import io.ontomato.dataengine.service.scheduling.OntologyScheduleReferences;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.springframework.test.util.ReflectionTestUtils;

/** The Function owner describes read and write forms, their controls, read-only rules and save shape. */
class FunctionFormTest {
  private final FunctionServiceImpl service = new FunctionServiceImpl();
  private final FunctionDao functionDao = mock(FunctionDao.class);
  private final MetricViewDao metricViewDao = mock(MetricViewDao.class);
  private final ActionDao actionDao = mock(ActionDao.class);
  private final OntologyScheduleReferences scheduledTasks = mock(OntologyScheduleReferences.class);
  private final LangService langService = mock(LangService.class);

  @BeforeEach
  void setup() {
    ReflectionTestUtils.setField(service, "definitions", allowedDefinitions("domain-a", "user-1"));
    ReflectionTestUtils.setField(service, "firstPublication", mock(io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.class));
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    ReflectionTestUtils.setField(service, "metricViewDao", metricViewDao);
    ReflectionTestUtils.setField(service, "actionDao", actionDao);
    ReflectionTestUtils.setField(service, "scheduledTasks", scheduledTasks);
    ReflectionTestUtils.setField(service, "langService", langService);
    when(langService.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
    when(metricViewDao.referencedFunctionIds()).thenReturn(Set.of());
    when(actionDao.queryList(any(), any(), any(), any())).thenReturn(List.of());
    when(scheduledTasks.references(anyString())).thenReturn(false);
  }

  @Test
  void anObjectTargetOutsideThisDomainIsRefusedAsNotFound() {
    OwnerRefusal refusal = assertThrows(OwnerRefusal.class, () -> form(objectTarget("missing")));

    assertEquals("FUNCTION_NOT_FOUND", refusal.code());
    assertEquals("Function.notFound", refusal.getMessage());
  }

  @Test
  void aProductFunctionShowsItsReadOnlyOperationAndSourceArtifactInsteadOfQueryFields() {
    Function product = new Function();
    product.setId("f-product");
    product.setDomainId("domain-a");
    product.setName("Published skill");
    product.setDescription("Published product operation");
    product.setOperation(Function.OPERATION_PRODUCT);
    product.setSourceArtifact(JSONObject.of("artifactId", "art-1", "version", 2));
    when(functionDao.queryById("f-product")).thenReturn(product);

    JSONObject form = form(objectTarget("f-product"));

    JSONObject operation = field(form, "/operation");
    assertTrue(operation.getBooleanValue("readOnly"));
    assertEquals(List.of(Function.OPERATION_READ, Function.OPERATION_WRITE, Function.OPERATION_PRODUCT),
        operation.getJSONObject("valueSchema").getList("enum", String.class));
    assertTrue(operation.getJSONObject("control").getJSONArray("options").stream()
        .map(JSONObject.class::cast)
        .anyMatch(opt -> Function.OPERATION_PRODUCT.equals(opt.getString("value"))
            && "PanelForm.operation.product".equals(opt.getString("label"))));

    JSONObject artifact = field(form, "/sourceArtifact");
    assertEquals("PanelForm.sourceArtifact", artifact.getString("label"));
    assertEquals("code", artifact.getJSONObject("control").getString("kind"));
    assertEquals("json", artifact.getJSONObject("control").getString("language"));
    assertTrue(artifact.getBooleanValue("readOnly"));

    assertNull(optionalField(form, "/queryPackage"));
    assertNull(optionalField(form, "/returnDef/columnLabels"));
    assertNull(optionalField(form, "/logic"));
  }

  @Test
  void saveRefusesTheFunctionRulesWithTheirCodes() {
    Function existing = writeFunction();
    existing.setId("f1");
    when(functionDao.queryById("f1")).thenReturn(existing);

    Function missing = writeFunction();
    missing.setId("missing");
    assertRefusal("FUNCTION_NOT_FOUND", () -> service.save(missing, "en"));

    Function system = writeFunction();
    system.setId("f1");
    existing.setOrigin(Function.ORIGIN_SYSTEM);
    assertRefusal("FUNCTION_SYSTEM", () -> service.save(system, "en"));
    existing.setOrigin(Function.ORIGIN_USER);

    Function otherDomain = writeFunction();
    otherDomain.setId("f1");
    otherDomain.setDomainId("domain-b");
    assertRefusal("FUNCTION_NOT_FOUND", () -> service.save(otherDomain, "en"));

    Function replacement = writeFunction();
    replacement.setId("f1");
    existing.setOperation(Function.OPERATION_PRODUCT);
    assertRefusal("FUNCTION_PRODUCT_IMMUTABLE", () -> service.save(replacement, "en"));
    existing.setOperation(Function.OPERATION_WRITE);

    when(metricViewDao.referencedFunctionIds()).thenReturn(Set.of("f1"));
    OwnerRefusal referenced = assertThrows(OwnerRefusal.class, () -> service.save(replacement, "en"));
    assertEquals("FUNCTION_REFERENCED", referenced.code());
    assertEquals("Function.referencedByMetricView", referenced.getMessage());
  }

  @Test
  void saveRefusesInvalidFilesAtItsField() {
    AdminService admin = mock(AdminService.class);
    when(admin.getJSONRule(anyString())).thenReturn(Map.of("classDef", List.of()));
    ReflectionTestUtils.setField(service, "adminService", admin);
    Function unconverted = readFunction();
    unconverted.setId(null);
    unconverted.setFiles(null);

    OwnerFieldRefusal refusal = assertThrows(OwnerFieldRefusal.class, () -> service.save(unconverted, "en"));

    assertEquals("FUNCTION_FILES_INVALID", refusal.code());
    assertEquals(1, refusal.errors().size());
    assertEquals("/files", refusal.errors().get(0).get("field").asText());
    assertEquals("invalid_object", refusal.errors().get(0).get("code").asText());
    assertEquals(refusal.getMessage(), refusal.errors().get(0).get("message").asText());
    verify(functionDao, never()).save(any(), anyString());
  }

  @Test
  void deleteRefusesSystemProductAndReferencedFunctionsAndTellsTheSameReasonBeforehand() {
    Function system = readFunction();
    system.setOrigin(Function.ORIGIN_SYSTEM);
    when(functionDao.queryById("f1")).thenReturn(system);
    assertRefusal("FUNCTION_SYSTEM", () -> service.delete("f1", "domain-a", "en"));
    assertEquals("Function.cannotDeleteSystem", service.deleteRefusal("f1", "en", subject("domain-a", "user-1")));

    Function product = readFunction();
    product.setOperation(Function.OPERATION_PRODUCT);
    when(functionDao.queryById("f1")).thenReturn(product);
    assertRefusal("FUNCTION_PRODUCT_IMMUTABLE", () -> service.delete("f1", "domain-a", "en"));
    assertEquals("Function.cannotDeleteProduct", service.deleteRefusal("f1", "en", subject("domain-a", "user-1")));

    when(functionDao.queryById("f1")).thenReturn(readFunction());
    when(metricViewDao.referencedFunctionIds()).thenReturn(Set.of("f1"));
    assertRefusal("FUNCTION_REFERENCED", () -> service.delete("f1", "domain-a", "en"));
    assertEquals("Function.referencedByMetricView", service.deleteRefusal("f1", "en", subject("domain-a", "user-1")));
    verify(functionDao, never()).delete(anyString());

    // The reason is the reader's: the owner looks it up in the language the request names.
    service.deleteRefusal("f1", "zh-CN", subject("domain-a", "user-1"));
    verify(langService).get("zh-CN", "Function.referencedByMetricView");

    when(metricViewDao.referencedFunctionIds()).thenReturn(Set.of());
    assertNull(service.deleteRefusal("f1", "en", subject("domain-a", "user-1")));
  }

  @Test
  void aFunctionOutsideThisDomainIsNeitherDeletedNorDescribed() throws Exception {
    when(functionDao.queryById("f1")).thenReturn(readFunction());

    service.delete("f1", "domain-b", "en");
    verify(functionDao, never()).delete(anyString());
    assertRefusal("FUNCTION_NOT_FOUND", () -> service.deleteRefusal("f1", "en", subject("domain-b", "user-1")));
    assertRefusal("FUNCTION_NOT_FOUND", () -> service.deleteRefusal("missing", "en", subject("domain-a", "user-1")));
  }

  @Test
  void describesAReadFunctionAndKeepsASavedOperationReadOnly() {
    Function function = readFunction();
    when(functionDao.queryById("f1")).thenReturn(function);

    JSONObject form = form(objectTarget("f1"));

    assertEquals("Revenue query", form.getJSONObject("values").getString("name"));
    assertEquals(List.of(), form.get("errors"));
    assertTrue(field(form, "/name").getBooleanValue("required"));
    JSONObject operation = field(form, "/operation");
    assertEquals("select", operation.getJSONObject("control").getString("kind"));
    assertEquals("radio", operation.getJSONObject("control").getString("presentation"));
    assertTrue(operation.getBooleanValue("refreshOnChange"));
    assertTrue(operation.getBooleanValue("readOnly"));
    assertEquals("PanelForm.readOnly.operation", operation.getString("readOnlyReason"));
    JSONObject files = field(form, "/files");
    assertEquals("code-files", files.getJSONObject("control").getString("kind"));
    assertTrue(files.getBooleanValue("required"));
    assertEquals("object-array", field(form, "/parameters").getJSONObject("control").getString("kind"));
    assertEquals("code", field(form, "/returnDef/columnLabels").getJSONObject("control").getString("kind"));
    assertNull(optionalField(form, "/queryPackage"));
    assertNull(optionalField(form, "/code"));
    assertEquals("/function/save", form.getJSONObject("save").getString("path"));
  }

  @Test
  void describesAWriteFunctionsParametersAndFiles() {
    Function function = writeFunction();
    when(functionDao.queryById("w1")).thenReturn(function);

    JSONObject form = form(objectTarget("w1"));

    JSONObject parameters = field(form, "/parameters");
    JSONObject control = parameters.getJSONObject("control");
    assertEquals("object-array", control.getString("kind"));
    assertEquals("inline", control.getString("presentation"));
    assertNull(control.getString("itemKeyPath"));
    assertEquals("", control.getJSONObject("defaultItem").getString("name"));
    assertEquals("TYPE_STRING", control.getJSONObject("defaultItem").getString("type"));
    assertEquals("", control.getJSONObject("defaultItem").getString("sample"));
    assertEquals("", control.getJSONObject("defaultItem").getString("value"));
    assertTrue(control.getJSONObject("defaultItem").getJSONArray("classNames").isEmpty());
    assertEquals("select", field(control.getJSONArray("itemFields"), "/type").getJSONObject("control").getString("kind"));
    JSONArray typeOptions = field(control.getJSONArray("itemFields"), "/type").getJSONObject("control").getJSONArray("options");
    assertEquals(
        List.of(
            Parameter.TYPE_STRING,
            Parameter.TYPE_NUMBER,
            Parameter.TYPE_TIME,
            Parameter.TYPE_STRING_ARRAY,
            Parameter.TYPE_NUMBER_ARRAY,
            Parameter.TYPE_TIME_ARRAY,
            Parameter.TYPE_FILE),
        typeOptions.stream().map(opt -> ((JSONObject) opt).getString("value")).toList());
    assertEquals(
        List.of(
            "PanelForm.parameter.type.string",
            "PanelForm.parameter.type.number",
            "PanelForm.parameter.type.time",
            "PanelForm.parameter.type.stringArray",
            "PanelForm.parameter.type.numberArray",
            "PanelForm.parameter.type.timeArray",
            "PanelForm.parameter.type.file"),
        typeOptions.stream().map(opt -> ((JSONObject) opt).getString("label")).toList());
    assertEquals("string-array", field(control.getJSONArray("itemFields"), "/classNames").getJSONObject("control").getString("kind"));
    assertEquals("string-array", field(form, "/returnDef/classNames").getJSONObject("control").getString("kind"));
    JSONObject files = field(form, "/files");
    assertEquals("code-files", files.getJSONObject("control").getString("kind"));
    assertFalse(files.getBooleanValue("readOnly"));
    assertNull(optionalField(form, "/queryPackage"));
    assertNull(optionalField(form, "/code"));
  }

  @Test
  void aDraftThatGivesOnlySomeFieldsKeepsTheFunctionsOtherValues() {
    when(functionDao.queryById("f1")).thenReturn(readFunction());
    JSONObject request = objectTarget("f1");
    request.put("values", JSONObject.of("description", "Reads weekly revenue"));
    request.put("changedField", null);

    JSONObject form = form(request);

    assertEquals(List.of(), form.get("errors"));
    assertEquals("Revenue query", form.getJSONObject("values").getString("name"));
    assertEquals("Reads weekly revenue", form.getJSONObject("values").getString("description"));
    assertEquals("OPERATION_READ", form.getJSONObject("values").getString("operation"));
  }

  @Test
  void aDraftGetsThePageDefaultsAndCreateOperation() {
    JSONObject form = form(JSONObject.of("target", JSONObject.of("kind", "draft")));

    JSONObject values = form.getJSONObject("values");
    assertEquals("OPERATION_READ", values.getString("operation"));
    assertEquals("USER", values.getString("origin"));
    assertFalse(form.getJSONObject("values").containsKey("id"));
    assertFalse(field(form, "/operation").getBooleanValue("readOnly"));
    assertEquals("code-files", field(form, "/files").getJSONObject("control").getString("kind"));
  }

  @Test
  void aReferencedFunctionIsReadOnlyEverywhere() {
    Function function = readFunction();
    when(functionDao.queryById("f1")).thenReturn(function);
    when(metricViewDao.referencedFunctionIds()).thenReturn(Set.of("f1"));

    JSONObject form = form(objectTarget("f1"));

    for (Object item : form.getJSONArray("fields"))
      assertTrue(((JSONObject) item).getBooleanValue("readOnly"), ((JSONObject) item).getString("path"));
    assertEquals("Function.referencedByMetricView", field(form, "/name").getString("readOnlyReason"));
  }

  @Test
  void aProductFunctionIsReadOnly() {
    Function function = readFunction();
    function.setOperation(Function.OPERATION_PRODUCT);
    when(functionDao.queryById("f1")).thenReturn(function);

    JSONObject form = form(objectTarget("f1"));

    assertEquals("PanelForm.readOnly.product", field(form, "/name").getString("readOnlyReason"));
  }

  @Test
  void refreshingTheOperationSwitchesTheFieldSet() {
    Function function = readFunction();
    when(functionDao.queryById("f1")).thenReturn(function);
    JSONObject values = asset(function);
    values.put("operation", Function.OPERATION_WRITE);
    values.put("parameters", JSONArray.of(JSONObject.of("name", "amount", "type", Parameter.TYPE_NUMBER)));
    JSONObject request = objectTarget("f1");
    request.put("values", values);
    request.put("changedField", "/operation");

    JSONObject form = service.form(request, "en", subject("domain-a", "user-1"));

    assertCarries(values, form.getJSONObject("values"));
    assertEquals("code-files", field(form, "/files").getJSONObject("control").getString("kind"));
    assertEquals("object-array", field(form, "/parameters").getJSONObject("control").getString("kind"));
    assertEquals("string-array", field(form, "/returnDef/classNames").getJSONObject("control").getString("kind"));
    assertNull(optionalField(form, "/queryPackage"));
  }

  @Test
  void namesAReadFunctionsColumnsByItsQueryAnalysisUntilLabelsAreSaved() {
    Function function = readFunction();
    function.getReturnDef().setColumnLabels(null);
    function.getReturnDef().setSourceAnalysis(JSONObject.of("nodes", JSONArray.of(
        JSONObject.of("kind", "output", "key", "amount", "label", "Amount"),
        JSONObject.of("kind", "input", "key", "year", "label", "Year"))));
    when(functionDao.queryById("f1")).thenReturn(function);

    assertEquals(JSONObject.of("amount", "Amount"),
        form(objectTarget("f1")).getJSONObject("values").getJSONObject("returnDef").getJSONObject("columnLabels"));

    function.getReturnDef().setColumnLabels(JSONObject.of("amount", "Total"));
    assertEquals(JSONObject.of("amount", "Total"),
        form(objectTarget("f1")).getJSONObject("values").getJSONObject("returnDef").getJSONObject("columnLabels"));

    // A new read function starts from no labels, not from nothing at all.
    assertEquals(new JSONObject(), form(JSONObject.of("target", JSONObject.of("kind", "draft")))
        .getJSONObject("values").getJSONObject("returnDef").getJSONObject("columnLabels"));
  }

  @Test
  void anIncomingDraftIsCheckedWithoutSaving() {
    JSONObject values = FunctionForm.defaultValues();
    values.put("name", "New query");
    JSONObject request = JSONObject.of("target", JSONObject.of("kind", "draft"));
    request.put("values", values);
    request.put("changedField", null);

    JSONObject form = service.form(request, "en", subject("domain-a", "user-1"));

    verify(functionDao, never()).save(any(), anyString());
    assertEquals("New query", form.getJSONObject("values").getString("name"));
    assertEquals(List.of(), form.get("errors"));
  }

  @Test
  void rejectsADraftAtTheFieldThatFails() {
    JSONObject values = FunctionForm.defaultValues();
    values.put("name", "New query");
    values.put("files", new JSONArray());
    assertError(draftErrors(values), "/files", "invalid_object");

    values = FunctionForm.defaultValues();
    values.put("name", "New query");
    values.put("operation", "OPERATION_DELETE");
    assertError(draftErrors(values), "/operation", "invalid_option");

    values = FunctionForm.defaultValues();
    values.put("name", "");
    assertError(draftErrors(values), "/name", "required");

    values = FunctionForm.defaultValues();
    values.put("name", "New write");
    values.put("operation", Function.OPERATION_WRITE);
    values.put("parameters", JSONArray.of(JSONObject.of("name", "amount", "type", "TYPE_BOOLEAN")));
    assertError(draftErrors(values), "/parameters/0/type", "invalid_option");

    values = FunctionForm.defaultValues();
    values.put("name", "New write");
    values.put("operation", Function.OPERATION_WRITE);
    values.getJSONObject("returnDef").put("classNames", "/Order");
    assertError(draftErrors(values), "/returnDef/classNames", "invalid_array");
  }

  @Test
  void collectsEveryDirectFieldError() {
    JSONObject values = FunctionForm.defaultValues();
    values.put("name", "");
    values.put("description", 42);
    values.put("returnDef", "not an object");
    values.put("files", new JSONArray());

    List<ObjectNode> errors = draftErrors(values);

    assertEquals(4, errors.size());
    assertTrue(errors.stream().anyMatch(error -> "/name".equals(error.get("field").asText())));
    assertTrue(errors.stream().anyMatch(error -> "/description".equals(error.get("field").asText())));
    assertTrue(errors.stream().anyMatch(error -> "/returnDef".equals(error.get("field").asText())));
    assertTrue(errors.stream().anyMatch(error -> "/files".equals(error.get("field").asText())));
  }

  @Test
  void reportsValidatorErrorsOnTheFunctionContainer() {
    JSONObject values = FunctionForm.defaultValues();
    values.put("name", "New query");
    values.put("sourceArtifact", new JSONObject());

    List<ObjectNode> errors = draftErrors(values);

    assertEquals(1, errors.size());
    assertEquals("/", errors.get(0).get("field").asText());
    assertEquals("invalid_object", errors.get(0).get("code").asText());
    assertTrue(errors.get(0).get("message").asText().contains("registered by the publication service"));
  }

  private static void assertRefusal(String code, Executable action) {
    OwnerRefusal refusal = assertThrows(OwnerRefusal.class, action);
    assertEquals(code, refusal.code());
  }

  /** A draft the owner does not accept is still a form read: its values come back with the errors. */
  @SuppressWarnings("unchecked")
  private List<ObjectNode> draftErrors(JSONObject values) {
    JSONObject request = JSONObject.of("target", JSONObject.of("kind", "draft"));
    request.put("values", values);
    request.put("changedField", null);
    JSONObject form = service.form(request, "en", subject("domain-a", "user-1"));
    assertCarries(values, form.getJSONObject("values"));
    return (List<ObjectNode>) form.get("errors");
  }

  private static void assertError(List<ObjectNode> fields, String field, String code) {
    assertEquals(1, fields.size());
    ObjectNode error = fields.get(0);
    assertEquals(field, error.get("field").asText());
    assertEquals(code, error.get("code").asText());
    assertFalse(error.get("message").asText().isBlank());
  }

  private JSONObject form(JSONObject request) {
    return service.form(request, "en", subject("domain-a", "user-1"));
  }

  private JSONObject objectTarget(String id) {
    return JSONObject.of("target", JSONObject.of(
        "kind", "object", "objectType", "platform:Function", "primaryKey", id));
  }

  private Function readFunction() {
    Function function = new Function();
    function.setId("f1");
    function.setName("Revenue query");
    function.setDescription("Reads revenue");
    function.setOrigin(Function.ORIGIN_USER);
    function.setOperation(Function.OPERATION_READ);
    function.setDomainId("domain-a");
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[]}')")));
    function.setParameters(new ArrayList<>());
    ReturnDef returnDef = new ReturnDef();
    returnDef.setColumnLabels(JSONObject.of("amount", "Amount"));
    function.setReturnDef(returnDef);
    function.setLogic("Sum the amounts");
    return function;
  }

  private Function writeFunction() {
    Function function = new Function();
    function.setId("w1");
    function.setName("Write order");
    function.setOrigin(Function.ORIGIN_USER);
    function.setOperation(Function.OPERATION_WRITE);
    function.setDomainId("domain-a");
    Parameter amount = new Parameter();
    amount.setName("amount");
    amount.setType(Parameter.TYPE_NUMBER);
    amount.setDescription("Amount");
    amount.setSample("10");
    amount.setClassNames(List.of("/Order"));
    function.setParameters(new ArrayList<>(List.of(amount)));
    ReturnDef returnDef = new ReturnDef();
    returnDef.setClassNames(List.of("/Order"));
    function.setReturnDef(returnDef);
    function.setLogic("Write the order");
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint(1)")));
    return function;
  }

  private static JSONObject asset(Object value) {
    return JSON.parseObject(JSON.toJSONString(value, com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue));
  }

  private static JSONObject field(JSONObject form, String path) {
    return field(form.getJSONArray("fields"), path);
  }

  private static JSONObject optionalField(JSONObject form, String path) {
    try {
      return field(form, path);
    } catch (AssertionError missing) {
      return null;
    }
  }

  private static JSONObject field(JSONArray fields, String path) {
    for (Object item : fields)
      if (path.equals(((JSONObject) item).getString("path"))) return (JSONObject) item;
    throw new AssertionError("No field " + path);
  }

  /** The form returns every value the request gave, laid over the current definition. */
  private static void assertCarries(JSONObject given, JSONObject returned) {
    for (String key : given.keySet()) {
      Object value = given.get(key);
      if (value instanceof JSONObject object && returned.get(key) instanceof JSONObject laid) assertCarries(object, laid);
      else assertEquals(JSON.parse(JSON.toJSONString(value)), JSON.parse(JSON.toJSONString(returned.get(key))), key);
    }
  }
}
