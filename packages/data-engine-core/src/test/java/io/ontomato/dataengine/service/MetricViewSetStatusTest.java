package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.bean.metricView.MetricViewBinding;
import io.ontomato.dataengine.controller.OntologyQueryErrors;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.MetricViewDao;
import io.ontomato.dataengine.dao.MetricViewStatusWriter;
import io.ontomato.dataengine.service.impl.MetricViewServiceImpl;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Decision;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.Audience;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication.Selection;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitions.access;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SystemUtils;
import io.ontomato.dataengine.util.ZipBundleUtil;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;

/** A batch status change reads, changes only the status and saves each metric in its own transaction. */
class MetricViewSetStatusTest {
  private static final String DSL = """
      {"answer":{"steps":[{"graph":{"patterns":[{"objects":[{"idx":0,"variable":"e","class":"/Employee"}]}]},
      "output":{"fields":[{"expr":"'shared calculation'","as":"code"}]}}]}}
      """;

  private final MetricViewServiceImpl service = new MetricViewServiceImpl();
  private final MetricViewDao metricViewDao = mock(MetricViewDao.class);
  private final MetricViewStatusWriter statusWriter = mock(MetricViewStatusWriter.class);
  private final FunctionDao functionDao = mock(FunctionDao.class);
  private final AdminService adminService = mock(AdminService.class);
  private final LangService langService = mock(LangService.class);
  private final DefinitionFirstPublication publication = mock(DefinitionFirstPublication.class);
  private final CapabilityDefinitions definitions =
      io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.allowedDefinitions("domain-a", "reviewer");
  private final Map<String, MetricView> metrics = new LinkedHashMap<>();

  @BeforeEach
  void setup() {
    PlatformTransactionManager transactions = mock(PlatformTransactionManager.class);
    when(transactions.getTransaction(any())).thenAnswer(call -> new SimpleTransactionStatus());
    ReflectionTestUtils.setField(service, "definitions", definitions);
    ReflectionTestUtils.setField(service, "firstPublication", publication);
    ReflectionTestUtils.setField(service, "transactionManager", transactions);
    ReflectionTestUtils.setField(service, "metricViewDao", metricViewDao);
    ReflectionTestUtils.setField(service, "metricViewStatusWriter", statusWriter);
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    ReflectionTestUtils.setField(service, "adminService", adminService);
    ReflectionTestUtils.setField(service, "langService", langService);
    ReflectionTestUtils.setField(service, "subjectValues",
        new SubjectValueResolver(mock(SubjectAttributeLookup.class)));
    when(langService.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
    when(adminService.getJSONRule(anyString())).thenReturn(Map.of("classDef", List.of(
        JSONObject.of("className", "/Employee", "attrs", List.of(JSONObject.of("name", "salary"))))));
    when(metricViewDao.queryById(anyString(), anyString())).thenAnswer(call -> {
      MetricView metric = metrics.get(call.getArgument(0));
      if (metric == null || !metric.getDomainId().equals(call.getArgument(1))) return null;
      return new Object[]{copy(metric), metric.getFunction().getId()};
    });
    when(functionDao.queryById(anyString())).thenAnswer(call -> {
      MetricView metric = metrics.values().stream()
          .filter(item -> item.getFunction().getId().equals(call.getArgument(0))).findFirst().orElse(null);
      return metric == null ? null : copyFunction(metric.getFunction());
    });
    when(metricViewDao.save(any())).thenAnswer(call -> call.getArgument(0));
    when(functionDao.save(any(), anyString())).thenAnswer(call -> call.getArgument(0));
    when(metricViewDao.queryList(any(), any(), any(), any())).thenReturn(List.of());
  }

  @Test
  void changesOnlyTheStatusAndRecordsTheReviewer() {
    put(metric("m1", MetricView.ORIGIN_USER));

    List<MetricViewService.StatusResult> results =
        service.setStatus("domain-a", List.of("m1"), MetricView.STATUS_PUBLISHED, "en");

    assertEquals(1, results.size());
    assertNull(results.get(0).error());
    MetricView saved = results.get(0).data();
    assertEquals(MetricView.STATUS_PUBLISHED, saved.getStatus());
    assertEquals("reviewer", saved.getReviewedBy());
    assertEquals("Revenue", saved.getName());
    assertEquals(1, saved.getBindings().size());
    ArgumentCaptor<MetricView> captured = ArgumentCaptor.forClass(MetricView.class);
    verify(statusWriter).save(captured.capture());
    verify(metricViewDao, never()).save(any());
    assertEquals(MetricView.STATUS_PUBLISHED, captured.getValue().getStatus());
    assertEquals("Revenue", captured.getValue().getName());
  }

  @Test
  void oneRefusalOneFailureAndOneSuccessDoNotStopEachOther() {
    put(metric("system", MetricView.ORIGIN_SYSTEM));
    put(metric("broken", MetricView.ORIGIN_USER));
    put(metric("m1", MetricView.ORIGIN_USER));
    when(functionDao.queryById("f-broken")).thenReturn(null);

    List<MetricViewService.StatusResult> results =
        service.setStatus("domain-a", List.of("system", "broken", "m1"), MetricView.STATUS_PUBLISHED, "en");

    assertEquals(3, results.size());
    assertEquals("system", results.get(0).id());
    assertEquals("METRIC_VIEW_SYSTEM", results.get(0).refusal().code());
    assertEquals("Cannot modify a system MetricView", results.get(0).refusal().getMessage());
    assertEquals("broken", results.get(1).id());
    assertNull(results.get(1).refusal());
    assertEquals("MetricView read Function is missing or belongs to another domain", results.get(1).error());
    assertEquals("m1", results.get(2).id());
    assertNull(results.get(2).refusal());
    assertEquals(MetricView.STATUS_PUBLISHED, results.get(2).data().getStatus());
  }

  @Test
  void refusesAWorkflowPendingMetricAndAMissingMetric() {
    MetricView pending = metric("pending", MetricView.ORIGIN_USER);
    pending.setWorkflowSource(new MetricView.WorkflowSource("w1", 1, MetricView.WorkflowSource.Purpose.pending));
    put(pending);

    List<MetricViewService.StatusResult> results =
        service.setStatus("domain-a", List.of("pending", "missing"), MetricView.STATUS_UNUSED, "en");

    assertEquals("METRIC_VIEW_WORKFLOW_PENDING", results.get(0).refusal().code());
    assertEquals("Edit the workflow to change its pending query", results.get(0).refusal().getMessage());
    assertEquals("METRIC_VIEW_NOT_FOUND", results.get(1).refusal().code());
    assertEquals("MetricView.notFound", results.get(1).refusal().getMessage());
  }

  @Test
  void handlesARepeatedIdOnce() {
    put(metric("m1", MetricView.ORIGIN_USER));

    List<MetricViewService.StatusResult> results =
        service.setStatus("domain-a", List.of("m1", "m1"), MetricView.STATUS_UNUSED, "en");

    assertEquals(1, results.size());
    verify(statusWriter, times(1)).save(any());
  }

  @Test
  void rejectsAnEmptyIdListOrAnUnknownStatusBeforeAnyWork() {
    for (OwnerRefusal refusal : List.of(
        assertThrows(OwnerRefusal.class, () -> service.setStatus("domain-a", List.of(), MetricView.STATUS_PUBLISHED, "en")),
        assertThrows(OwnerRefusal.class, () -> service.setStatus("domain-a", List.of("m1"), "DELETED", "en")),
        assertThrows(OwnerRefusal.class, () -> service.setStatus("domain-a", List.of("m1"), null, "en"))))
      assertEquals("METRIC_VIEW_STATUS_INVALID", refusal.code());
    verifyNoInteractions(metricViewDao);
  }

  @Test
  void executionRefusesAnotherAuthorsDraft() {
    MetricView candidate = metric("candidate", MetricView.ORIGIN_USER);
    candidate.setCreatedBy("someone-else");
    put(candidate);
    User reader = mock(User.class);
    when(reader.getId()).thenReturn("reviewer");
    when(reader.getDomainId()).thenReturn("domain-a");
    doThrow(new CapabilityDefinitions.Denied(new Decision(false, "PRIVATE_DRAFT", "Only the authors may access this draft.")))
        .when(definitions).require(any(), eq(access(candidate, Verb.USE)));

    var refusal = assertThrows(CapabilityDefinitions.Denied.class,
        () -> service.execute("candidate", null, new JSONObject(), null, "en", reader, new UserDataPermission(), 1));

    assertEquals("PRIVATE_DRAFT", refusal.code());
    assertEquals(403, refusal.getStatusCode().value());
  }

  @Test
  void grantsOnlyAtFirstPublicationIncludingAfterRetirementAndRestore() {
    MetricView definition = metric("m1", MetricView.ORIGIN_USER);
    put(definition);
    doCallRealMethod().when(publication).requireSelection(any());
    when(publication.requiresSelection()).thenReturn(true);
    doAnswer(call -> {
      MetricView stored = call.getArgument(0);
      put(stored);
      return null;
    }).when(statusWriter).save(any());

    var refused = service.setStatus("domain-a", List.of("m1"), MetricView.STATUS_PUBLISHED, "en").getFirst();
    assertEquals("FIRST_PUBLICATION_AUDIENCE_REQUIRED", refused.refusal().code());
    verify(statusWriter, never()).save(any());
    var selected = new Selection(Audience.policy, "policy-one");
    var first = service.setStatus("domain-a", List.of("m1"), MetricView.STATUS_PUBLISHED, "en", selected).getFirst();
    assertEquals(MetricView.STATUS_PUBLISHED, first.data().getStatus());
    service.setStatus("domain-a", List.of("m1"), MetricView.STATUS_UNUSED, "en");
    var restored = service.setStatus("domain-a", List.of("m1"), MetricView.STATUS_PUBLISHED, "en",
        new Selection(Audience.domain, null)).getFirst();
    assertEquals(MetricView.STATUS_PUBLISHED, restored.data().getStatus());
    verify(publication).grantUse(any(), eq(access(definition, Verb.USE).target()), eq(selected));
    verify(publication, times(1)).grantUse(any(), any(), any());
  }

  @Test
  void offlineWithdrawalUsesTheOwnersStatusWriteWithoutChangingVectorOrReference() {
    JdbcTemplate jdbc = mock(JdbcTemplate.class);
    var writer = new MetricViewStatusWriter(jdbc);
    when(jdbc.queryForObject(startsWith("SELECT status"), eq(String.class), eq("m1"), eq("domain-a"), eq("f-m1")))
        .thenReturn(MetricView.STATUS_PUBLISHED);
    when(jdbc.queryForObject(startsWith("UPDATE metric_view"), eq(Boolean.class),
        eq(MetricView.STATUS_UNUSED), anyLong(), isNull(), eq(MetricView.STATUS_PUBLISHED),
        eq(false), eq("m1"), eq("domain-a"))).thenReturn(true);

    assertEquals(MetricView.STATUS_UNUSED, writer.withdrawPlaceholderMetric("domain-a", "m1", "f-m1"));
    var statement = ArgumentCaptor.forClass(String.class);
    verify(jdbc).queryForObject(statement.capture(), eq(Boolean.class),
        eq(MetricView.STATUS_UNUSED), anyLong(), isNull(), eq(MetricView.STATUS_PUBLISHED),
        eq(false), eq("m1"), eq("domain-a"));
    assertFalse(statement.getValue().contains("brief_vector"));
    assertFalse(statement.getValue().contains("function_id"));
    assertTrue(statement.getValue().contains("previously_published OR"));
  }

  @Test
  void testExecuteRefusesAStoredPublishedMetricWhenDraftStatusBecomesUnused() {
    MetricView stored = metric("published-metric", MetricView.ORIGIN_USER);
    stored.setStatus(MetricView.STATUS_PUBLISHED);
    stored.setCreatedBy("author");
    put(stored);

    MetricView draft = metric("published-metric", MetricView.ORIGIN_USER);
    draft.setStatus(MetricView.STATUS_UNUSED);
    draft.setCreatedBy("author");

    User author = mock(User.class);
    when(author.getId()).thenReturn("author");
    when(author.getDomainId()).thenReturn("domain-a");

    OwnerRefusal refusal = assertThrows(OwnerRefusal.class, () -> service.testExecute(
        draft, null, new JSONObject(), "en", author, new UserDataPermission(), 1));

    assertEquals("METRIC_VIEW_NOT_EXECUTABLE", refusal.code());
    assertEquals("Executable read metric not found", refusal.getMessage());
  }

  @Test
  void testExecuteReportsAMissingMetricAsNotFound() {
    MetricView absent = metric("missing", MetricView.ORIGIN_USER);
    User reader = mock(User.class);
    when(reader.getId()).thenReturn("reviewer");
    when(reader.getDomainId()).thenReturn("domain-a");

    OwnerRefusal refusal = assertThrows(OwnerRefusal.class, () -> service.testExecute(
        absent, null, new JSONObject(), "en", reader, new UserDataPermission(), 1));

    assertEquals("METRIC_VIEW_NOT_FOUND", refusal.code());
  }

  @Test
  void editingPublishedMetricCannotRemoveItsExplanation() {
    MetricView stored = metric("published", MetricView.ORIGIN_USER);
    stored.setStatus(MetricView.STATUS_PUBLISHED);
    put(stored);
    MetricView draft = copy(stored);
    draft.setStatus(MetricView.STATUS_PENDING_REVIEW);
    draft.getFunction().setFiles(pythonFiles());

    var refusal = assertThrows(OwnerRefusal.class, () -> service.save(draft, "en"));
    assertEquals("FUNCTION_EXPLANATION_REQUIRED", refusal.code());
    verify(functionDao, never()).save(any(), anyString());
  }

  @Test
  void draftCannotInvalidateAFunctionSharedWithAPublishedMetric() {
    MetricView draft = metric("draft", MetricView.ORIGIN_USER);
    put(draft);
    MetricView published = metric("published", MetricView.ORIGIN_USER);
    published.setStatus(MetricView.STATUS_PUBLISHED);
    published.setFunction(copyFunction(draft.getFunction()));
    String functionId = draft.getFunction().getId();
    when(metricViewDao.queryList(null, functionId, null, "domain-a"))
        .thenReturn(java.util.Collections.singletonList(new Object[]{published, functionId}));
    when(functionDao.queryByIds(Set.of(functionId))).thenReturn(Map.of(functionId, published.getFunction()));
    MetricView edited = copy(draft);
    edited.getFunction().setFiles(pythonFiles());

    var refusal = assertThrows(OwnerRefusal.class, () -> service.save(edited, "en"));
    assertEquals("FUNCTION_EXPLANATION_REQUIRED", refusal.code());
    var order = inOrder(functionDao, metricViewDao);
    order.verify(functionDao).lock(functionId);
    order.verify(functionDao).queryById(functionId);
    order.verify(metricViewDao).queryList(null, functionId, null, "domain-a");
    verify(functionDao, never()).save(any(), anyString());
    verify(metricViewDao, never()).save(any());
  }

  @Test
  void nonAdminMetricImportCannotSupplyAnExplanationOrPublishUnreviewedPython() throws Exception {
    var draft = metric("imported-draft", MetricView.ORIGIN_USER);
    var published = metric("imported-published", MetricView.ORIGIN_USER);
    published.setStatus(MetricView.STATUS_PUBLISHED);
    for (var metric : List.of(draft, published)) {
      metric.getFunction().setFiles(pythonFiles());
      metric.getFunction().setCodeHash(FunctionPackage.hash(pythonFiles()));
      metric.getFunction().setCodeSegments(JSONArray.of(JSONObject.of("id", "forged", "file",
          "main.py", "kind", "COMPUTE", "title", "Fake explanation", "codeRange", JSONObject.of("start", 1, "end", 2))));
    }
    var bundle = ZipBundleUtil.zip("metrics.json", JSONArray.of(draft, published).toJSONString()
        .getBytes(StandardCharsets.UTF_8));
    try (var system = mockStatic(SystemUtils.class)) {
      system.when(SystemUtils::getCurUser).thenReturn(new QueryAccessService.GrantUser("reviewer", "domain-a"));
      var result = service.importMetricViews(bundle, "en");
      assertEquals(1, result.getIntValue("successCount"));
      assertEquals(1, result.getIntValue("failureCount"));
      assertEquals("imported-published", result.getJSONArray("failures").getJSONObject(0).getString("id"));
    }
    var saved = ArgumentCaptor.forClass(Function.class);
    verify(functionDao).save(saved.capture(), eq("en"));
    assertFalse(FunctionDefinitionWriter.hasAnyExplanation(saved.getValue()));
  }

  @Test
  void unexplainedPureDslCannotExecuteAndKeepsItsRefusalCodeAtHttpBoundary() {
    var stored = metric("published", MetricView.ORIGIN_USER);
    stored.setStatus(MetricView.STATUS_PUBLISHED);
    FunctionDefinitionWriter.clearExplanation(stored.getFunction());
    put(stored);
    var user = new QueryAccessService.GrantUser("reviewer", "domain-a");
    var refusal = assertThrows(OwnerRefusal.class,
        () -> service.execute("published", null, new JSONObject(), null, "en", user, new UserDataPermission(), 1));
    assertEquals("FUNCTION_EXPLANATION_REQUIRED", refusal.code());
    var response = new OntologyQueryErrors().failure(refusal);
    assertEquals(422, response.getStatusCode().value());
    assertEquals(refusal.code(), JSONObject.from(response.getBody()).getJSONObject("error").getString("code"));
  }

  private static List<FunctionFile> pythonFiles() {
    return List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[]}')"));
  }

  private void put(MetricView metric) {
    metrics.put(metric.getId(), metric);
  }

  private MetricView metric(String id, String origin) {
    Function function = new Function();
    function.setId("f-" + id);
    function.setName("Revenue function");
    function.setOrigin(Function.ORIGIN_USER);
    function.setOperation(Function.OPERATION_READ);
    function.setDomainId("domain-a");
    var files = FunctionPackage.fromDsl(DSL);
    function.setFiles(files);
    var det = FunctionPackage.buildPureDslExplanation(
        files,
        JSONObject.of("code", "Code"),
        List.of(Map.of("className", "/Employee", "attrs", List.of(Map.of("name", "salary")))),
        "en");
    function.setCodeSegments(det.codeSegments());
    function.setBusinessMeaning(det.businessMeaning());
    function.setCodeHash(det.codeHash());
    function.setExplanationVersion(det.explanationVersion());
    ReturnDef returnDef = new ReturnDef();
    returnDef.setSourceAnalysis(det.sourceAnalysis());
    returnDef.setColumnLabels(JSONObject.of("code", "Code"));
    function.setReturnDef(returnDef);
    MetricView metric = new MetricView();
    metric.setId(id);
    metric.setName("Revenue");
    metric.setDescription("Revenue by amount");
    metric.setOrigin(origin);
    metric.setStatus(MetricView.STATUS_PENDING_REVIEW);
    metric.setDomainId("domain-a");
    metric.setMatchQuestions(new HashSet<>(Set.of("revenue")));
    MetricViewBinding binding = new MetricViewBinding();
    binding.setId("b-" + id);
    binding.setName("First");
    binding.setDescription("");
    binding.setMatchQuestions(new HashSet<>());
    binding.setParameters(new JSONObject());
    metric.setBindings(new ArrayList<>(List.of(binding)));
    metric.setFunction(function);
    return metric;
  }

  private static MetricView copy(MetricView metric) {
    return JSON.parseObject(
        JSON.toJSONString(metric, com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue), MetricView.class);
  }

  private static Function copyFunction(Function function) {
    return JSON.parseObject(
        JSON.toJSONString(function, com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue), Function.class);
  }
}
