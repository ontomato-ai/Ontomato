package io.ontomato.dataengine.service.impl;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.ControllerConst;
import io.ontomato.dataengine.controller.MetricViewController;
import io.ontomato.dataengine.util.SystemUtils;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.bean.metricView.*;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.*;
import io.ontomato.dataengine.service.*;
import io.ontomato.dataengine.service.MetricViewService.DomainConfigBinding;
import io.ontomato.dataengine.service.ai.EmbeddingService;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.ZipBundleUtil;
import java.util.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.mockito.ArgumentCaptor;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;

/** Service contracts with explicit in-memory persistence and execution boundaries, no models or servers. */
class MetricViewBindingContractTest {
  final MetricViewServiceImpl service = new MetricViewServiceImpl();
  final Map<String, MetricView> metrics = new LinkedHashMap<>();
  final Map<String, Function> functions = new LinkedHashMap<>();
  final MetricViewDao dao = mock(MetricViewDao.class);
  final FunctionDao functionDao = mock(FunctionDao.class);
  final ABCProgramService execution = mock(ABCProgramService.class);
  final FunctionCodeExplanationService explainer = mock(FunctionCodeExplanationService.class);
  final User user = new QueryAccessService.GrantUser("reader", "domain-a");
  private static final String BASE_DSL = "{\"answer\":{\"steps\":[{\"graph\":{\"patterns\":[{\"objects\":[{\"idx\":0,\"variable\":\"e\",\"class\":\"/Employee\"}]}]},\"output\":{\"fields\":[{\"expr\":\"'shared calculation'\",\"as\":\"code\"}]}}]}}";

  static <T> T copy(T value, Class<T> type) { return JSON.parseObject(JSON.toJSONString(value, com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue), type); }

  @BeforeEach
  void setup() throws Exception {
    var transactions = mock(PlatformTransactionManager.class);
    when(transactions.getTransaction(any())).thenAnswer(call -> new SimpleTransactionStatus());
    ReflectionTestUtils.setField(service, "definitions", io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.allowedDefinitions("domain-a", "user-1"));
    ReflectionTestUtils.setField(service, "firstPublication", mock(io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.class));
    ReflectionTestUtils.setField(service, "transactionManager", transactions);
    ReflectionTestUtils.setField(service, "metricViewDao", dao);
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    var admin = mock(AdminService.class);
    when(admin.getJSONRule(anyString())).thenReturn(Map.of("classDef", List.of(
        JSONObject.of("className", "/Employee", "attrs", List.of(JSONObject.of("name", "salary"))))));
    ReflectionTestUtils.setField(service, "adminService", admin);
    var langService = mock(io.ontomato.dataengine.service.LangService.class);
    when(langService.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
    ReflectionTestUtils.setField(service, "langService", langService);
    ReflectionTestUtils.setField(service, "abcProgramService", execution);
    ReflectionTestUtils.setField(service, "explanationService", explainer);
    ReflectionTestUtils.setField(service, "subjectValues",
        new SubjectValueResolver(mock(SubjectAttributeLookup.class)));
    List<Map<String, Object>> classDefs = List.of(
        JSONObject.of("className", "/Employee", "attrs", List.of(JSONObject.of("name", "salary"))));
    when(explainer.loadVerifiedExplanation(anyString(), eq(Function.OPERATION_READ), anyList(), any(), any()))
        .thenAnswer(call -> {
          List<FunctionFile> files = call.getArgument(2);
          JSONObject labels = call.getArgument(3);
          JSONObject dsl = JSON.parseObject(FunctionPackage.findFile(files, "query.json").getContent());
          var det = FunctionPackage.buildPlatformGeneratedExplanation(
              files, dsl, labels, classDefs, "Run", "Run query", "en");
          return new FunctionCodeExplanationService.ExplainedFunction(
              call.getArgument(0), det.codeSegments(), det.businessMeaning(),
              det.sourceAnalysis(), det.codeHash(), det.explanationVersion());
        });
    when(functionDao.queryById(anyString())).thenAnswer(call -> {
      Function f = functions.get(call.getArgument(0)); return f == null ? null : copy(f, Function.class);
    });
    when(functionDao.queryByIds(anySet())).thenAnswer(call -> {
      Map<String, Function> requested = new HashMap<>();
      for (String id : call.<Set<String>>getArgument(0)) {
        Function function = functions.get(id);
        if (function != null) requested.put(id, copy(function, Function.class));
      }
      return requested;
    });
    when(functionDao.save(any(), anyString())).thenAnswer(call -> {
      Function f = call.getArgument(0);
      if (f.getId() == null) f.setId(UUID.randomUUID().toString());
      functions.put(f.getId(), copy(f, Function.class)); return f;
    });
    when(dao.save(any())).thenAnswer(call -> {
      MetricView m = call.getArgument(0);
      if (m.getId() == null) m.setId(UUID.randomUUID().toString());
      for (var b : m.getBindings()) if (b.getId() == null) b.setId(UUID.randomUUID().toString());
      metrics.put(m.getId(), copy(m, MetricView.class)); return m;
    });
    when(dao.exists(anyString())).thenAnswer(call -> metrics.containsKey(call.getArgument(0)));
    when(dao.queryById(anyString(), anyString())).thenAnswer(call -> {
      MetricView m = metrics.get(call.getArgument(0));
      return m == null || !m.getDomainId().equals(call.getArgument(1)) ? null : new Object[]{copy(m, MetricView.class), m.getFunction().getId()};
    });
    when(dao.queryList(any(), any(), any(), any())).thenAnswer(call -> metrics.values().stream()
        .filter(m -> Objects.equals(m.getDomainId(), call.getArgument(3)))
        .filter(m -> call.getArgument(1) == null || Objects.equals(m.getFunction().getId(), call.getArgument(1)))
        .map(m -> new Object[]{copy(m, MetricView.class), m.getFunction().getId()}).toList());
    doAnswer(call -> {
      MetricView m = metrics.get(call.getArgument(0));
      if (m != null && m.getDomainId().equals(call.getArgument(1))) metrics.remove(m.getId());
      return null;
    }).when(dao).delete(anyString(), anyString());
    when(execution.execute(anyString(), any(), anyString(), any(), isNull(), anyString(), anyInt(), anyString(), any(ABCProgramService.ExecutionContext.class)))
        .thenAnswer(call -> {
          Function f = call.getArgument(1);
          JSONObject dsl = JSON.parseObject(FunctionPackage.findFile(f.getFiles(), "query.json").getContent());
          String code = dsl.getJSONObject("answer")
              .getJSONArray("steps").getJSONObject(0).getJSONObject("output").getJSONArray("fields")
              .getJSONObject(0).getString("expr").replace("'", "");
          return new Object[]{JSONArray.of(JSONObject.of("code", code, "values", MetricViewBindings.values(f))), new PythonExecuteResult()};
        });
  }

  MetricView metric(String domain) {
    Function f = new Function(); f.setOperation(Function.OPERATION_READ);
    f.setParameters(new ArrayList<>());
    for (String[] field : new String[][]{{"amount", Parameter.TYPE_NUMBER}, {"labels", Parameter.TYPE_STRING_ARRAY}, {"optional", Parameter.TYPE_STRING}}) {
      Parameter p = new Parameter(); p.setName(field[0]); p.setType(field[1]); p.setValue(null); f.getParameters().add(p);
    }
    List<FunctionFile> files = FunctionPackage.normalize(List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[]}')\n"),
        new FunctionFile("query.json", BASE_DSL)));
    f.setFiles(files);
    var returns = new ReturnDef(); returns.setColumnLabels(JSONObject.of("code", "Code")); f.setReturnDef(returns);
    MetricView m = service.generateFromFunction(f); m.setDomainId(domain); m.setName("Revenue");
    m.setStatus(MetricView.STATUS_PUBLISHED); m.setMatchQuestions(new HashSet<>());
    m.setBindings(new ArrayList<>(List.of(binding("First", 0), binding("Second", 12))));
    return m;
  }

  MetricView saveExplained(MetricView m) {
    return service.save(m, "ref-1", "en", null);
  }

  static void assertRefusal(String code, Executable action) {
    OwnerRefusal refusal = assertThrows(OwnerRefusal.class, action);
    assertEquals(code, refusal.code());
  }

  /** A refusal of the saved metric's own value names the form field it refuses, with the same message. */
  static void assertFieldRefusal(String code, String field, String fieldCode, Executable action) {
    OwnerFieldRefusal refusal = assertThrows(OwnerFieldRefusal.class, action);
    assertEquals(code, refusal.code());
    assertEquals(1, refusal.errors().size());
    assertEquals(field, refusal.errors().get(0).get("field").asText());
    assertEquals(fieldCode, refusal.errors().get(0).get("code").asText());
    assertEquals(refusal.getMessage(), refusal.errors().get(0).get("message").asText());
  }

  MetricViewBinding binding(String name, int amount) {
    MetricViewBinding b = new MetricViewBinding(); b.setName(name);
    b.setParameters(JSONObject.of("amount", amount, "labels", List.of("north", "west"), "optional", null));
    b.setMatchQuestions(Set.of(name)); return b;
  }

  JSONObject execute(MetricView m, String bindingId) throws Exception {
    return ((JSONArray) service.execute(m.getId(), bindingId, null, null, "en", user, new UserDataPermission(), 1)[0]).getJSONObject(0);
  }

  @Test
  void fixedTextUsesCurrentParameterTypesAndInvalidTextNeverExecutes() throws Exception {
    MetricView metric = metric("domain-a");
    metric.setBindings(new ArrayList<>());
    saveExplained(metric);
    JSONObject typed = JSONObject.of("labels", List.of("north"), "optional", "unchanged");
    Object[] result = service.execute(metric.getId(), null, typed,
        JSONObject.of("amount", "5"), "en", user, new UserDataPermission(), 1);
    JSONObject values = ((JSONArray) result[0]).getJSONObject(0).getJSONObject("values");
    assertInstanceOf(Number.class, values.get("amount"));
    assertEquals(5, values.getIntValue("amount"));
    assertEquals(List.of("north"), values.getList("labels", String.class));
    assertEquals("unchanged", values.getString("optional"));
    clearInvocations(execution);
    var error = assertThrows(IllegalArgumentException.class, () -> service.execute(
        metric.getId(), null, typed, JSONObject.of("amount", "abc"), "en", user, new UserDataPermission(), 1));
    assertEquals("Invalid value for amount", error.getMessage());
    verifyNoInteractions(execution);
    metric.getFunction().getParameters().get(0).setType(Parameter.TYPE_STRING);
    service.save(metric, "en");
    result = service.execute(metric.getId(), null, typed,
        JSONObject.of("amount", "abc"), "en", user, new UserDataPermission(), 1);
    assertEquals("abc", ((JSONArray) result[0]).getJSONObject(0).getJSONObject("values").get("amount"));
  }

  @Test
  void parameterTextsFromHttpReachExecutionAsPlainTypedValues() throws Exception {
    MetricView metric = metric("domain-a");
    metric.setBindings(new ArrayList<>());
    Parameter topNParam = new Parameter(); topNParam.setName("topN"); topNParam.setType(Parameter.TYPE_NUMBER); topNParam.setValue(5);
    Parameter atParam = new Parameter(); atParam.setName("at"); atParam.setType(Parameter.TYPE_TIME); atParam.setValue(null);
    Parameter optionsParam = new Parameter(); optionsParam.setName("options"); optionsParam.setType(Parameter.TYPE_ONTOOBJ); optionsParam.setValue(null);
    metric.getFunction().setParameters(new ArrayList<>(List.of(topNParam, atParam, optionsParam)));
    saveExplained(metric);
    var controller = new MetricViewController(new io.ontomato.dataengine.service.agent.AgentExecutionScope(mock(io.ontomato.dataengine.service.agent.OntologyAgentAccess.class)));
    var identity = mock(IdentityService.class);
    when(identity.getCurrentUserDataPermission()).thenReturn(new UserDataPermission());
    var config = new BusinessConfig();
    config.setDslCookerTimeout(60000L);
    var configs = mock(BusinessConfigService.class);
    when(configs.get("domain-a")).thenReturn(config);
    ReflectionTestUtils.setField(controller, "identityService", identity);
    ReflectionTestUtils.setField(controller, "businessConfigService", configs);
    ReflectionTestUtils.setField(controller, "metricViewService", service);
    var mvc = MockMvcBuilders.standaloneSetup(controller).build();
    String request = JSONObject.of("id", metric.getId(), "param", JSONObject.of("topN", 5),
        "parameterTexts", JSONObject.of("topN", "5", "at", "2026-11-10T12:00:00Z",
            "options", JSONObject.of("enabled", true).toJSONString())).toJSONString();
    try (var system = mockStatic(SystemUtils.class)) {
      system.when(SystemUtils::getCurUser).thenReturn(user);
      var response = mvc.perform(post("/metricView/execute")
          .header(ControllerConst.LANG_HEADER_KEY, "en")
          .contentType(MediaType.APPLICATION_JSON).content(request))
          .andExpect(status().isOk()).andReturn().getResponse();
      JSONObject envelope = JSON.parseObject(response.getContentAsString());
      assertTrue(envelope.getBooleanValue("success"), envelope.toJSONString());
      var executed = ArgumentCaptor.forClass(Function.class);
      verify(execution).execute(anyString(), executed.capture(), eq(user.getId()),
          any(), isNull(), eq("en"), eq(1), eq("domain-a"), eq(new ABCProgramService.ExecutionContext(null, null, io.ontomato.dataengine.service.ExecutionTarget.LIVE)));
      JSONObject values = MetricViewBindings.values(executed.getValue());
      assertInstanceOf(Number.class, values.get("topN"));
      assertEquals(5, values.getIntValue("topN"));
      assertEquals("2026-11-10T12:00:00Z", values.get("at"));
      var options = assertInstanceOf(Map.class, values.get("options"));
      assertEquals(Boolean.TRUE, options.get("enabled"));
    }
  }

  @Test
  void bindingsShareOneDefinitionAndExecutionNeverMutatesIt() throws Exception {
    MetricView m = saveExplained(metric("domain-a"));
    service.appendBinding(m.getId(), binding("Third", 25), "domain-a");
    m = service.queryById(m.getId(), "domain-a");
    assertEquals(1, functions.size()); assertEquals(3, m.getBindings().size());
    assertEquals(0, execute(m, m.getBindings().get(0).getId()).getJSONObject("values").getIntValue("amount"));
    assertEquals(12, execute(m, m.getBindings().get(1).getId()).getJSONObject("values").getIntValue("amount"));
    assertNull(functions.values().iterator().next().getParameters().get(0).getValue());
    var updatedFiles = new ArrayList<FunctionFile>();
    for (var file : m.getFunction().getFiles()) {
      updatedFiles.add(new FunctionFile(file.getPath(), file.getContent().replace("shared calculation", "updated calculation")));
    }
    m.getFunction().setFiles(updatedFiles);
    // Changing files on a published metric without explanationRef is refused.
    MetricView edited = m;
    assertRefusal("FUNCTION_EXPLANATION_REQUIRED", () -> service.save(edited, "en"));
    saveExplained(m);
    for (var b : m.getBindings()) assertEquals("updated calculation", execute(m, b.getId()).getString("code"));
    assertEquals(1, functions.size());
    JSONObject payload = JSON.parseObject(JSON.toJSONString(m, com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue));
    assertFalse(payload.containsKey("type"));
    assertFalse(payload.getJSONArray("bindings").getJSONObject(0).containsKey("status"));
    assertTrue(payload.getJSONArray("bindings").getJSONObject(0).getJSONObject("parameters").containsKey("optional"));
  }

  @Test
  void invalidatingEditsDoNotChangeStoredDefinitionOrBindings() {
    MetricView m = saveExplained(metric("domain-a"));
    String before = JSON.toJSONString(functions);
    m.getFunction().getParameters().get(0).setType(Parameter.TYPE_STRING);
    m.setBindings(null); // Definition-only clients preserve the saved binding collection.
    assertFieldRefusal("METRIC_VIEW_BINDING_INVALID", "/bindings", "invalid_object", () -> saveExplained(m));
    assertEquals(before, JSON.toJSONString(functions));
    MetricView renamed = service.queryById(m.getId(), "domain-a");
    renamed.getFunction().getParameters().get(0).setName("renamed");
    assertRefusal("METRIC_VIEW_BINDING_INVALID", () -> saveExplained(renamed));
    assertEquals(2, metrics.get(m.getId()).getBindings().size());
  }

  @Test
  void bindingsCannotBeStolenOrOverriddenAndRemovalKeepsTheDefinition() throws Exception {
    MetricView a = saveExplained(metric("domain-a"));
    MetricView other = saveExplained(metric("domain-a"));
    a.getBindings().add(copy(other.getBindings().get(0), MetricViewBinding.class));
    assertFieldRefusal("METRIC_VIEW_BINDING_NOT_FOUND", "/bindings/2/id", "target_unavailable", () -> saveExplained(a));
    MetricView original = service.queryById(a.getId(), "domain-a");
    String bindingId = original.getBindings().get(0).getId();
    assertThrows(IllegalArgumentException.class, () -> service.execute(a.getId(), bindingId, JSONObject.of("amount", 100), null, "en", user, new UserDataPermission(), 1));
    original.getBindings().remove(0); saveExplained(original);
    assertEquals(1, metrics.get(a.getId()).getBindings().size());
    assertEquals(2, functions.size());
    assertThrows(IllegalArgumentException.class, () -> execute(original, bindingId));
  }

  @Test
  void readDeleteAndExportStayInTheCredentialDomain() throws Exception {
    MetricView a = saveExplained(metric("domain-a"));
    MetricView b = saveExplained(metric("domain-b"));
    assertNull(service.queryById(b.getId(), "domain-a"));
    assertRefusal("METRIC_VIEW_NOT_FOUND", () -> service.delete(b.getId(), "domain-a", "en"));
    JSONArray exported = JSON.parseArray(new String(ZipBundleUtil.unzipFirstJson(service.exportMetricViews("domain-a", "en")), java.nio.charset.StandardCharsets.UTF_8));
    assertEquals(1, exported.size()); assertEquals(a.getId(), exported.getJSONObject(0).getString("id"));
    assertEquals(2, exported.getJSONObject(0).getJSONArray("bindings").size());
    service.delete(a.getId(), "domain-a", "en");
    assertFalse(metrics.containsKey(a.getId())); assertTrue(metrics.containsKey(b.getId()));
  }

  @Test
  void aPublishedOrganizationBindingExecutesAsAnArray() throws Exception {
    var m = metric("domain-a");
    m.getFunction().getParameters().get(1).setValue("{{org.self}}");
    var binding = new io.ontomato.dataengine.bean.metricView.MetricViewBinding();
    binding.setName("My organizations");
    binding.setParameters(JSONObject.of("amount", 1, "labels", "{{org.self}}", "optional", "x"));
    m.setBindings(List.of(binding));
    var subject = mock(SubjectAttributeLookup.class);
    when(subject.organizationCodes(user, OrganizationScope.SELF_ORGANIZATION)).thenReturn(List.of());
    ReflectionTestUtils.setField(service, "subjectValues", new SubjectValueResolver(subject));
    var saved = saveExplained(m);
    var result = ((JSONArray)service.execute(saved.getId(), saved.getBindings().getFirst().getId(),
        null, null, "en", user, new UserDataPermission(), 1)[0]).getJSONObject(0);
    var values = result.getJSONObject("values");
    assertEquals(List.of(), values.get("labels"));
  }


  @Test
  void aSystemMetricCannotBeSavedOrDeleted() {
    var saved = saveExplained(metric("domain-a"));
    assertNull(service.systemDeletionRefusal(saved.getId(), "en", io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.subject("domain-a", "user-1")));
    metrics.get(saved.getId()).setOrigin(MetricView.ORIGIN_SYSTEM);
    var languages = mock(io.ontomato.dataengine.service.LangService.class);
    when(languages.get("en", "MetricView.cannotDeleteSystem")).thenReturn("This is a system metric.");
    ReflectionTestUtils.setField(service, "langService", languages);

    assertRefusal("METRIC_VIEW_SYSTEM", () -> saveExplained(saved));
    var refused = assertThrows(OwnerRefusal.class, () -> service.delete(saved.getId(), "domain-a", "en"));
    assertEquals("METRIC_VIEW_SYSTEM", refused.code());
    assertEquals("This is a system metric.", refused.getMessage());
    assertEquals(refused.getMessage(), service.systemDeletionRefusal(saved.getId(), "en", io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.subject("domain-a", "user-1")));
  }

  @Test
  void aWorkflowPendingMetricIsEditedOnlyInItsWorkflow() {
    var pending = metric("domain-a");
    var det = FunctionPackage.buildPlatformGeneratedExplanation(
        pending.getFunction().getFiles(), JSON.parseObject(BASE_DSL),
        JSONObject.of("code", "Code"),
        List.of(Map.of("className", "/Employee", "attrs", List.of(Map.of("name", "salary")))),
        "Pending", "Pending", "en");
    pending.getFunction().setCodeSegments(det.codeSegments());
    pending.getFunction().setBusinessMeaning(det.businessMeaning());
    pending.getFunction().setCodeHash(det.codeHash());
    pending.getFunction().setExplanationVersion(det.explanationVersion());
    pending.getFunction().getReturnDef().setSourceAnalysis(det.sourceAnalysis());
    pending.setWorkflowSource(new MetricView.WorkflowSource("flow", 1, MetricView.WorkflowSource.Purpose.pending));
    service.publishWorkflowMetric(pending, "en");

    assertRefusal("METRIC_VIEW_WORKFLOW_PENDING", () -> saveExplained(pending));
  }

  @Test
  void aMalformedSubjectReferenceIsAParameterRefusal() {
    var definition = metric("domain-a");
    definition.getBindings().get(0).getParameters().put("optional", "{{acount.id}}");

    assertFieldRefusal("METRIC_VIEW_PARAMETER_INVALID", "/bindings/0/parameters", "invalid_object",
        () -> saveExplained(definition));
  }

  @Test
  void domainImportWritesAssignedPresetIdsAndStoredRecallData() {
    var imported = saveExplained(metric("domain-a"));
    imported.setId("mapped-metric");
    imported.setCreateTimestamp(2300L);
    imported.setModifyTimestamp(4700L);
    var first = imported.getBindings().get(0);
    var second = imported.getBindings().get(1);
    first.setId("mapped-preset");
    second.setId("original-preset");
    var entries = List.of(
        new DomainConfigBinding(first, "stored first brief", "[1,2]"),
        new DomainConfigBinding(second, "stored second brief", "[3,4]"));
    var jdbc = mock(JdbcTemplate.class);
    var embedding = mock(EmbeddingService.class);
    useJdbcMetricDao(jdbc, embedding, imported.getId());
    when(jdbc.update(anyString(), any(Object[].class))).thenReturn(1);
    var publication = (DefinitionFirstPublication) ReflectionTestUtils.getField(service, "firstPublication");
    clearInvocations(publication, explainer);

    service.insertDomainConfig(imported, "stored metric brief", "[5,6]", entries, "en");

    var writes = ArgumentCaptor.forClass(Object[].class);
    verify(jdbc, atLeastOnce()).update(anyString(), writes.capture());
    var rows = writes.getAllValues().stream().map(Arrays::asList).toList();
    assertTrue(rows.stream().anyMatch(row ->
        row.containsAll(List.of("mapped-metric", "stored metric brief", "[5,6]", 2300L, 4700L))));
    String parameters = JSON.toJSONString(first.getParameters(), JSONWriter.Feature.WriteMapNullValue);
    assertTrue(rows.stream().anyMatch(row ->
        row.containsAll(List.of("mapped-metric", "mapped-preset", "stored first brief", "[1,2]", parameters))));
    assertTrue(rows.stream().anyMatch(row ->
        row.containsAll(List.of("mapped-metric", "original-preset", "stored second brief", "[3,4]"))));
    verifyNoInteractions(embedding, publication, explainer);
  }

  @Test
  void domainImportLocatesInvalidPresetValuesAndDuplicateIds() {
    var stored = saveExplained(metric("domain-a"));
    var imported = copy(stored, MetricView.class);
    imported.setId("restored-metric");
    var first = imported.getBindings().get(0);
    var second = imported.getBindings().get(1);
    var entries = List.of(new DomainConfigBinding(first, null, null),
        new DomainConfigBinding(second, null, null));
    Executable restore = () -> service.insertDomainConfig(imported, null, null, entries, "en");

    second.getParameters().put("amount", "not a number");
    assertFieldRefusal("METRIC_VIEW_BINDING_INVALID", "/bindings/1/parameters", "invalid_object", restore);
    stored.getBindings().get(1).getParameters().put("amount", "not a number");
    assertFieldRefusal("METRIC_VIEW_BINDING_INVALID", "/bindings", "invalid_object", () -> saveExplained(stored));

    second.getParameters().put("amount", 12);
    second.getParameters().put("optional", "{{acount.id}}");
    assertFieldRefusal("METRIC_VIEW_PARAMETER_INVALID", "/bindings/1/parameters", "invalid_object", restore);

    second.getParameters().put("optional", null);
    second.setId(first.getId());
    assertFieldRefusal("METRIC_VIEW_BINDING_INVALID", "/bindings/1/id", "invalid_object", restore);
    verify(dao, never()).insertDomainConfig(any(), any(), any(), anyList());
  }

  @Test
  void domainImportReportsThePresetWhoseIdBelongsToAnotherMetric() {
    var imported = saveExplained(metric("domain-a"));
    imported.setId("restored-metric");
    var jdbc = mock(JdbcTemplate.class);
    useJdbcMetricDao(jdbc, mock(EmbeddingService.class), imported.getId());
    when(jdbc.update(startsWith("INSERT INTO metric_view ("), any(Object[].class))).thenReturn(1);
    when(jdbc.update(startsWith("INSERT INTO metric_view_binding("), any(Object[].class))).thenReturn(0);
    var entries = List.of(new DomainConfigBinding(imported.getBindings().getFirst(), null, null));

    assertFieldRefusal("METRIC_VIEW_BINDING_NOT_FOUND", "/bindings/0/id", "target_unavailable",
        () -> service.insertDomainConfig(imported, null, null, entries, "en"));
  }

  @Test
  void domainRestoreLocatesAPresetRowRejectedByTheDatabase() {
    var imported = metric("domain-a");
    imported.setId("restored-metric");
    var jdbc = mock(JdbcTemplate.class);
    useJdbcMetricDao(jdbc, mock(EmbeddingService.class), imported.getId());
    when(jdbc.update(startsWith("INSERT INTO metric_view ("), any(Object[].class))).thenReturn(1);
    when(jdbc.update(startsWith("INSERT INTO metric_view_binding("), any(Object[].class)))
        .thenReturn(1).thenThrow(new DataIntegrityViolationException("invalid vector"));
    var entries = imported.getBindings().stream()
        .map(binding -> new DomainConfigBinding(binding, null, null)).toList();

    assertFieldRefusal("METRIC_VIEW_BINDING_INVALID", "/bindings/1", "invalid_object",
        () -> service.insertDomainConfig(imported, null, null, entries, "en"));
  }

  private void useJdbcMetricDao(JdbcTemplate jdbc, EmbeddingService embedding, String metricId) {
    var jdbcDao = new MetricViewDao();
    ReflectionTestUtils.setField(jdbcDao, "jdbcTemplate", jdbc);
    ReflectionTestUtils.setField(jdbcDao, "assetLookupPolicy", mock(AssetLookupPolicy.class));
    ReflectionTestUtils.setField(jdbcDao, "embeddingService", embedding);
    ReflectionTestUtils.setField(service, "metricViewDao", jdbcDao);
    when(jdbc.queryForObject(anyString(), eq(Integer.class), eq(metricId))).thenReturn(0);
  }

  @Test
  void invalidFilesAreRefusedAtTheFilesField() {
    var unconverted = metric("domain-a");
    unconverted.getFunction().setFiles(null);

    assertFieldRefusal("METRIC_VIEW_FILES_INVALID", "/function/files", "invalid_object",
        () -> saveExplained(unconverted));
    assertTrue(metrics.isEmpty());
  }

  @Test
  void aNonReadOrMissingFunctionIsAFunctionRefusal() {
    var write = metric("domain-a");
    write.getFunction().setOperation(Function.OPERATION_WRITE);
    assertRefusal("METRIC_VIEW_FUNCTION_INVALID", () -> saveExplained(write));

    var absent = metric("domain-a");
    absent.getFunction().setId("missing-function");
    assertRefusal("METRIC_VIEW_FUNCTION_INVALID", () -> saveExplained(absent));
  }

  @Test
  void trialsWithUnchangedFilesUseOnlyTheStoredExplanation() throws Exception {
    var stored = saveExplained(metric("domain-a"));
    var draft = copy(stored, MetricView.class);
    var function = draft.getFunction();
    function.setCodeHash("forged");
    function.setExplanationVersion(99);
    function.setCodeSegments(new JSONArray());
    function.getReturnDef().setSourceAnalysis(JSONObject.of("forged", true));

    service.test(draft, "en", user, new UserDataPermission(), 1);
    service.testExecute(draft, stored.getBindings().getFirst().getId(), new JSONObject(), "en", user,
        new UserDataPermission(), 1);

    var executed = ArgumentCaptor.forClass(Function.class);
    verify(execution, times(2)).execute(anyString(), executed.capture(), anyString(), any(), isNull(),
        anyString(), anyInt(), anyString(), any(ABCProgramService.ExecutionContext.class));
    for (var fn : executed.getAllValues()) {
      assertTrue(FunctionCodeExplanationValidator.ready(fn));
      assertEquals(stored.getFunction().getReturnDef().getSourceAnalysis(), fn.getReturnDef().getSourceAnalysis());
    }
    verify(explainer, never()).explainOneShotColumns(anyList(), anyList(), anySet(), any(), anyString(), anyString(), anyString());
  }

  @Test
  void testExecuteRefusesAMetricTheCallerCannotEdit() {
    var candidate = metric("domain-a");
    candidate.setStatus(MetricView.STATUS_PENDING_REVIEW);
    candidate.setCreatedBy("untrusted-input");
    var saved = saveExplained(candidate);
    assertEquals("user-1", saved.getCreatedBy());
    var definitions = (io.ontomato.dataengine.service.authorization.CapabilityDefinitions)
        ReflectionTestUtils.getField(service, "definitions");
    doThrow(new io.ontomato.dataengine.service.authorization.CapabilityDefinitions.Denied(
        new io.ontomato.dataengine.service.authorization.AuthorizationService.Decision(false, "OBJECT_FORBIDDEN", "Edit denied")))
        .when(definitions).require(any(), eq(io.ontomato.dataengine.service.authorization.CapabilityDefinitions.access(
            saved, io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb.EDIT)));

    assertThrows(io.ontomato.dataengine.service.authorization.CapabilityDefinitions.Denied.class,
        () -> service.testExecute(saved, null, new JSONObject(), "en", user, new UserDataPermission(), 1));
    verifyNoInteractions(execution);
  }

  @Test
  void metricAuthorsCannotClaimWorkflowProvenanceAndDetailEditsKeepIt() throws Exception {
    var definition = metric("domain-a");
    var det = FunctionPackage.buildPlatformGeneratedExplanation(
        definition.getFunction().getFiles(), JSON.parseObject(BASE_DSL),
        JSONObject.of("code", "Code"),
        List.of(Map.of("className", "/Employee", "attrs", List.of(Map.of("name", "salary")))),
        "Detail", "Detail", "en");
    definition.getFunction().setCodeSegments(det.codeSegments());
    definition.getFunction().setBusinessMeaning(det.businessMeaning());
    definition.getFunction().setCodeHash(det.codeHash());
    definition.getFunction().setExplanationVersion(det.explanationVersion());
    definition.getFunction().getReturnDef().setSourceAnalysis(det.sourceAnalysis());
    var detail = new MetricView.WorkflowSource("flow", 1, MetricView.WorkflowSource.Purpose.detail);
    definition.setWorkflowSource(detail);
    assertRefusal("METRIC_VIEW_WORKFLOW_SOURCE", () -> saveExplained(definition));
    assertTrue(metrics.isEmpty());
    service.publishWorkflowMetric(definition, "en");
    definition.setWorkflowSource(null);
    definition.setDescription("Updated detail view");
    assertEquals(detail, saveExplained(definition).getWorkflowSource());
    definition.setWorkflowSource(new MetricView.WorkflowSource("flow", 1, MetricView.WorkflowSource.Purpose.pending));
    assertRefusal("METRIC_VIEW_WORKFLOW_SOURCE", () -> saveExplained(definition));
  }
}
