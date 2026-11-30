package io.ontomato.dataengine.service;

import static io.ontomato.dataengine.service.authorization.CapabilityDefinitionTestSupport.allowedDefinitions;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.action.BusinessMeaning;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.controller.FunctionController;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.dao.FunctionDao;
import io.ontomato.dataengine.dao.MetricViewDao;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.authorization.DefinitionFirstPublication;
import io.ontomato.dataengine.service.impl.FunctionServiceImpl;
import io.ontomato.dataengine.service.scheduling.OntologyScheduleReferences;
import io.ontomato.dataengine.service.sys.bean.permission.FieldPermission;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.util.SpringBeanUtil;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * Contract tests for W1-A unified Function file storage, explanation save/execution gates,
 * one-shot retrieval column lineage masking, FunctionController endpoints, and Action live projection.
 */
class FunctionUnificationContractTest {
  private static final String DOMAIN = "domain-a";
  private static final String PURE_DSL = """
      {"problem":"Total employee salary","answer":{"steps":[{
        "graph":{"patterns":[{"objects":[{"idx":0,"variable":"e","class":"Employee"}]}]},
        "output":{"to_user":true,"fields":[{"variable":"e","field":"salary","function":"SUM","as":"total_salary"}]}
      }]}}
      """;

  private static List<Map<String, Object>> classDefs() {
    return List.of(JSONObject.of(
        "className", "Employee",
        "showName", "Employee",
        "attrs", JSONArray.of(
            JSONObject.of("name", "salary", "showName", "Salary", "enable", true),
            JSONObject.of("name", "name", "showName", "Name", "enable", true))));
  }

  @Test
  void savedReadExecutionRefusesUnexplainedOrStaleFunctions() {
    Function unexplained = new Function();
    unexplained.setDomainId(DOMAIN);
    unexplained.setOperation(Function.OPERATION_READ);
    unexplained.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[]}')")));
    var ontology = mock(OntologyQueryService.class);
    var python = mock(PythonExecuteService.class);
    var access = new QueryAccessService.Access(
        new QueryAccessService.GrantUser("u1", DOMAIN), new UserDataPermission(), null, null, null);

    OwnerRefusal refusal = assertThrows(OwnerRefusal.class, () ->
        FunctionPackageExecution.executeSaved("run-1", unexplained, new JSONObject(), access, "en", 1, ontology, python));
    assertEquals("FUNCTION_EXPLANATION_REQUIRED", refusal.code());
    verifyNoInteractions(ontology, python);
  }

  @Test
  void pureDslSaveDeterministicallyExplainsAndNeverTrustsClientExplanation() throws Exception {
    var service = new FunctionServiceImpl();
    var functionDao = mock(FunctionDao.class);
    var admin = mock(AdminService.class);
    var lang = mock(LangService.class);
    ReflectionTestUtils.setField(service, "definitions", allowedDefinitions(DOMAIN, "u1"));
    ReflectionTestUtils.setField(service, "firstPublication", mock(DefinitionFirstPublication.class));
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    ReflectionTestUtils.setField(service, "metricViewDao", mock(MetricViewDao.class));
    ReflectionTestUtils.setField(service, "actionDao", mock(ActionDao.class));
    ReflectionTestUtils.setField(service, "scheduledTasks", mock(OntologyScheduleReferences.class));
    ReflectionTestUtils.setField(service, "adminService", admin);
    ReflectionTestUtils.setField(service, "langService", lang);
    when(admin.getJSONRule(DOMAIN)).thenReturn(Map.of("classDef", classDefs()));
    when(functionDao.save(any(), anyString())).thenAnswer(call -> call.getArgument(0));
    when(lang.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));

    Function fn = new Function();
    fn.setName("Salary total");
    fn.setDomainId(DOMAIN);
    fn.setOperation(Function.OPERATION_READ);
    // Single DSL json file submitted without main.py -> auto-wrapped to query.json + STANDARD_PURE_DSL_MAIN_PY
    fn.setFiles(List.of(new FunctionFile("custom.json", PURE_DSL)));
    // Forge untrusted explanation fields on request body; server must discard and recompute.
    fn.setCodeHash("forged");
    fn.setExplanationVersion(99);
    ReturnDef rd = new ReturnDef();
    rd.setColumnLabels(JSONObject.of("total_salary", "Total Salary"));
    fn.setReturnDef(rd);

    Function saved = service.save(fn, null, "en", null);

    assertTrue(FunctionPackage.isPureDsl(saved.getFiles(), saved.getParameters()));
    assertTrue(FunctionPackage.isExplanationReady(saved));
    assertEquals(FunctionPackage.hash(saved.getFiles()), saved.getCodeHash());
    assertEquals(Function.EXPLANATION_VERSION, saved.getExplanationVersion());
    assertEquals("Total Salary", FunctionPackage.extractLabels(saved.getReturnDef().getSourceAnalysis()).getString("total_salary"));
    assertEquals(List.of("Employee"), saved.getReturnDef().getClassNames());
  }

  @Test
  void publishedPythonFunctionRequiresExplanationRefWhileUnpublishedDraftMaySaveUnexplained() throws Exception {
    var service = new FunctionServiceImpl();
    var functionDao = mock(FunctionDao.class);
    var firstPub = mock(DefinitionFirstPublication.class);
    var explainer = mock(FunctionCodeExplanationService.class);
    var lang = mock(LangService.class);
    ReflectionTestUtils.setField(service, "definitions", allowedDefinitions(DOMAIN, "u1"));
    ReflectionTestUtils.setField(service, "firstPublication", firstPub);
    ReflectionTestUtils.setField(service, "functionDao", functionDao);
    ReflectionTestUtils.setField(service, "metricViewDao", mock(MetricViewDao.class));
    ReflectionTestUtils.setField(service, "actionDao", mock(ActionDao.class));
    ReflectionTestUtils.setField(service, "scheduledTasks", mock(OntologyScheduleReferences.class));
    ReflectionTestUtils.setField(service, "explanationService", explainer);
    ReflectionTestUtils.setField(service, "langService", lang);
    when(functionDao.save(any(), anyString())).thenAnswer(call -> call.getArgument(0));
    when(lang.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));

    var files = List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[{\"total_salary\":1}]}')"));
    Function fn = new Function();
    fn.setName("Custom python");
    fn.setDomainId(DOMAIN);
    fn.setOperation(Function.OPERATION_READ);
    fn.setFiles(files);

    // Creating as published (requiresSelection == false -> published == true) without explanationRef is refused.
    when(firstPub.requiresSelection()).thenReturn(false);
    OwnerRefusal refused = assertThrows(OwnerRefusal.class, () -> service.save(fn, null, "en", null));
    assertEquals("FUNCTION_EXPLANATION_REQUIRED", refused.code());

    // Creating as unpublished draft (requiresSelection == true and selection == null) saves with cleared explanation.
    when(firstPub.requiresSelection()).thenReturn(true);
    Function draft = service.save(fn, null, "en", null);
    assertFalse(draft.isPublished());
    assertNull(draft.getCodeHash());
    assertNull(draft.getCodeSegments());

    // Providing a verified explanationRef succeeds for a published save.
    when(firstPub.requiresSelection()).thenReturn(false);
    JSONObject graph = QuerySourceAnalysis.fromDsl(JSON.parseObject(PURE_DSL), classDefs());
    when(explainer.loadVerifiedExplanation(eq("ref-ok"), eq(Function.OPERATION_READ), eq(files), isNull(), eq(new Owner("u1", DOMAIN))))
        .thenReturn(new FunctionCodeExplanationService.ExplainedFunction(
            "ref-ok",
            null,
            new BusinessMeaning(),
            graph,
            FunctionPackage.hash(files),
            Function.EXPLANATION_VERSION));
    Function published = service.save(fn, "ref-ok", "en", null);
    assertTrue(published.isPublished());
    assertTrue(FunctionPackage.isExplanationReady(published));
    assertNull(published.getCodeSegments());
    assertEquals(List.of("total_salary"), QuerySourceAnalysis.outputKeys(published.getReturnDef().getSourceAnalysis()));

    var ontology = mock(OntologyQueryService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", classDefs()));
    var python = mock(PythonExecuteService.class);
    var execution = new PythonExecuteResult();
    execution.setResult("{\"answer\":[{\"total_salary\":1}]}");
    when(python.executeFiles(anyString(), anyList(), anyInt(), anyString(), any(), any())).thenReturn(execution);
    var permission = new UserDataPermission();
    permission.setFullData(true);
    var access = new QueryAccessService.Access(new QueryAccessService.GrantUser("u1", DOMAIN),
        permission, null, null, null);
    var result = FunctionPackageExecution.executeSaved("run", published, new JSONObject(), access,
        "en", 1, ontology, python, null, null);
    assertEquals(1, result.rows().getJSONObject(0).getIntValue("total_salary"));
  }

  @Test
  void oneShotPythonExecutionTracksQueriesExplainsColumnsAndMasksRows() throws Exception {
    var tracker = new ExecutedQueryTracker();
    var explainer = mock(FunctionCodeExplanationService.class);
    var ontology = mock(OntologyQueryService.class);
    var python = mock(PythonExecuteService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", classDefs()));

    String execId = java.util.UUID.randomUUID().toString();
    var files = List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[{\"secret_salary\":5000,\"emp_name\":\"Alice\"}]}')"));
    when(python.executeFiles(eq(execId), eq(files), eq(1), eq("en"), any(), any())).thenAnswer(call -> {
      tracker.record(execId, JSON.parseObject(PURE_DSL), QuerySourceAnalysis.fromDsl(JSON.parseObject(PURE_DSL), classDefs()));
      var exec = new PythonExecuteResult();
      exec.setResult("{\"answer\":[{\"secret_salary\":5000,\"emp_name\":\"Alice\"}]}");
      return exec;
    });

    JSONArray outputColumns = JSONArray.of(
        JSONObject.of("key", "secret_salary", "label", "Salary", "transform", "Direct salary",
            "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "salary", "use", "detail"))),
        JSONObject.of("key", "emp_name", "label", "Name", "transform", "Employee name",
            "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "name", "use", "detail"))));
    JSONObject analysis = FunctionPackage.toSourceAnalysis(outputColumns, null, classDefs());
    when(explainer.explainOneShotColumns(eq(files), argThat(list -> list.size() == 1), eq(Set.of("secret_salary", "emp_name")), isNull(), eq(DOMAIN), eq(execId), eq("en")))
        .thenReturn(analysis);

    UserDataPermission permission = new UserDataPermission();
    FieldPermission fp = new FieldPermission("Employee");
    fp.getVisibleFields().add("name");
    fp.getGroupableColumns().add("salary"); // salary is NOT visible as detail -> must be masked!
    permission.addFieldPermission(fp);
    var access = new QueryAccessService.Access(new QueryAccessService.GrantUser("u1", DOMAIN), permission, null, null, null);

    var result = FunctionPackageExecution.executeOneShot(
        execId, files, new JSONObject(), null, access, "en", 1, ontology, python, tracker, explainer);

    assertEquals("Alice", result.rows().getJSONObject(0).getString("emp_name"));
    assertEquals("****", result.rows().getJSONObject(0).getString("secret_salary"));
    assertEquals(analysis, result.analysis());
  }

  @Test
  void oneShotKeepsDeclaredAggregatesAndMasksUnexplainedColumns() throws Exception {
    var ontology = mock(OntologyQueryService.class);
    var python = mock(PythonExecuteService.class);
    var explainer = mock(FunctionCodeExplanationService.class);
    var tracker = new ExecutedQueryTracker();
    when(ontology.rule(any())).thenReturn(Map.of("classDef", classDefs()));
    var files = List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{}')"));
    var permission = new UserDataPermission();
    var fields = new FieldPermission("Employee");
    fields.getGroupableColumns().add("salary");
    permission.addFieldPermission(fields);
    var access = new QueryAccessService.Access(
        new QueryAccessService.GrantUser("u1", DOMAIN), permission, null, null, null);
    var model = JSONArray.of(
        JSONObject.of("key", "claimed_sum", "transform", "Sum", "sources", JSONArray.of(
            JSONObject.of("className", "Employee", "attrName", "salary", "use", "aggregate"))),
        JSONObject.of("key", "claimed_group", "transform", "Group", "sources", JSONArray.of(
            JSONObject.of("className", "Employee", "attrName", "salary", "use", "group"))),
        JSONObject.of("key", "claimed_constant", "transform", "Constant", "sources", new JSONArray()));
    when(explainer.explainOneShotColumns(anyList(), argThat(queries -> queries.size() == 1),
        anySet(), isNull(), eq(DOMAIN), anyString(), eq("en")))
        .thenAnswer(call -> FunctionPackage.toSourceAnalysis(model, null, classDefs()));

    for (boolean aggregatedInDsl : List.of(false, true)) {
      var dsl = JSONObject.parseObject(PURE_DSL);
      if (!aggregatedInDsl) {
        dsl.getJSONObject("answer").getJSONArray("steps").getJSONObject(0)
            .getJSONObject("output").getJSONArray("fields").getJSONObject(0).remove("function");
      }
      String id = java.util.UUID.randomUUID().toString();
      when(python.executeFiles(eq(id), eq(files), eq(1), eq("en"), any(), any())).thenAnswer(call -> {
        PythonAuthority authority = call.getArgument(4);
        assertEquals("user-read", authority.purpose());
        tracker.record(authority.executionId(), dsl, QuerySourceAnalysis.fromDsl(dsl, classDefs()));
        var execution = new PythonExecuteResult();
        execution.setResult("{\"answer\":[{\"claimed_sum\":100,\"claimed_group\":100,\"claimed_constant\":100}]}");
        return execution;
      });

      var result = FunctionPackageExecution.executeOneShot(
          id, files, new JSONObject(), null, access, "en", 1, ontology, python, tracker, explainer);
      var row = result.rows().getJSONObject(0);
      assertEquals(100, row.getIntValue("claimed_sum"));
      assertEquals(100, row.getIntValue("claimed_group"));
      assertEquals(aggregatedInDsl ? 100 : "****", row.get("claimed_constant"));
    }
  }

  @Test
  void oneShotWithNoRowsDoesNotExplainColumns() throws Exception {
    var ontology = mock(OntologyQueryService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", classDefs()));
    var python = mock(PythonExecuteService.class);
    var execution = new PythonExecuteResult();
    execution.setResult("{\"answer\":[]}");
    when(python.executeFiles(anyString(), anyList(), eq(1), eq("en"), any(), any())).thenReturn(execution);
    var explainer = mock(FunctionCodeExplanationService.class);
    var permission = new UserDataPermission();
    permission.setFullData(true);
    var access = new QueryAccessService.Access(new QueryAccessService.GrantUser("u1", DOMAIN),
        permission, null, null, null);
    var files = List.of(new FunctionFile("main.py", "# ontomato-python:2\nprint('{\"answer\":[]}')"));

    var result = FunctionPackageExecution.executeOneShot("run", files, new JSONObject(),
        JSONObject.of("salary", "Salary"), access, "en", 1, ontology, python, new ExecutedQueryTracker(), explainer);

    assertTrue(result.rows().isEmpty());
    assertNull(result.analysis());
    verify(explainer, never()).explainOneShotColumns(anyList(), anyList(), anySet(), any(), anyString(), anyString(), anyString());
  }

  @Test
  void oneShotRunsFileExplanationConcurrentlyWithPythonExecution() throws Exception {
    var ontology = mock(OntologyQueryService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", classDefs()));
    var python = mock(PythonExecuteService.class);
    var tracker = new ExecutedQueryTracker();
    var explainer = mock(FunctionCodeExplanationService.class);
    var files = List.of(new FunctionFile("main.py", "# ontomato-python:2\nfrom query_runtime import query\nprint('{\"answer\":[{\"avg_salary\":100}]}')"));
    var dsl = JSONObject.parseObject(PURE_DSL);
    var bothStarted = new java.util.concurrent.CountDownLatch(2);

    when(python.executeFiles(anyString(), eq(files), eq(1), eq("en"), any(), any())).thenAnswer(call -> {
      bothStarted.countDown();
      assertTrue(bothStarted.await(5, java.util.concurrent.TimeUnit.SECONDS),
          "Python execution and file explanation must run concurrently");
      PythonAuthority authority = call.getArgument(4);
      tracker.record(authority.executionId(), dsl, QuerySourceAnalysis.fromDsl(dsl, classDefs()));
      var execution = new PythonExecuteResult();
      execution.setResult("{\"answer\":[{\"avg_salary\":100}]}");
      return execution;
    });

    var rawColumns = JSONArray.of(JSONObject.of("key", "avg_salary", "transform", "Average salary",
        "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "salary", "use", "aggregate"))));
    var graph = FunctionPackage.toSourceAnalysis(rawColumns, null, classDefs());
    when(explainer.explainOneShotFiles(eq(files), isNull(), eq(DOMAIN), anyString(), eq("en")))
        .thenAnswer(call -> {
          bothStarted.countDown();
          assertTrue(bothStarted.await(5, java.util.concurrent.TimeUnit.SECONDS),
              "File explanation and Python execution must run concurrently");
          return rawColumns;
        });
    when(explainer.reconcileOneShotColumns(eq(rawColumns), argThat(q -> q.size() == 1),
        eq(Set.of("avg_salary")), isNull(), anyList())).thenReturn(graph);

    var permission = new UserDataPermission();
    permission.setFullData(true);
    var access = new QueryAccessService.Access(new QueryAccessService.GrantUser("u1", DOMAIN),
        permission, null, null, null);

    var result = FunctionPackageExecution.executeOneShot(
        java.util.UUID.randomUUID().toString(), files, new JSONObject(), null,
        access, "en", 1, ontology, python, tracker, explainer);

    assertEquals(100, result.rows().getJSONObject(0).getIntValue("avg_salary"));
    assertEquals(graph, result.analysis());
    verify(explainer, never()).explainOneShotColumns(anyList(), anyList(), anySet(), any(), anyString(), anyString(), anyString());
  }

  @Test
  void savedReadMasksOmittedRestrictedDetailButAllowsDeclaredAggregation() throws Exception {
    var ontology = mock(OntologyQueryService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", classDefs()));
    var python = mock(PythonExecuteService.class);
    var tracker = new ExecutedQueryTracker();
    var detail = JSON.parseObject(PURE_DSL);
    detail.getJSONObject("answer").getJSONArray("steps").getJSONObject(0)
        .getJSONObject("output").getJSONArray("fields").getJSONObject(0).remove("function");
    when(python.executeFiles(anyString(), anyList(), eq(1), eq("en"), any(), any())).thenAnswer(call -> {
      PythonAuthority authority = call.getArgument(4);
      tracker.record(authority.executionId(), detail, QuerySourceAnalysis.fromDsl(detail, classDefs()));
      var execution = new PythonExecuteResult();
      execution.setResult("{\"answer\":[{\"total_salary\":100}]}");
      return execution;
    });
    var permission = new UserDataPermission();
    var fields = new FieldPermission("Employee");
    fields.getGroupableColumns().add("salary");
    fields.getVisibleFields().add("name");
    permission.addFieldPermission(fields);
    var access = new QueryAccessService.Access(new QueryAccessService.GrantUser("u1", DOMAIN),
        permission, null, null, null);
    var function = new Function();
    function.setOperation(Function.OPERATION_READ);
    function.setFiles(List.of(new FunctionFile("main.py", "# ontomato-python:2\nfrom query_runtime import query")));
    function.setCodeSegments(JSONArray.of(JSONObject.of("file", "main.py")));
    function.setCodeHash(FunctionPackage.hash(function.getFiles()));
    function.setExplanationVersion(Function.EXPLANATION_VERSION);
    function.setParameters(List.of());
    FunctionDefinitionWriter.applyReadSourceAnalysis(function, FunctionPackage.toSourceAnalysis(
        JSONArray.of(JSONObject.of("key", "total_salary", "transform", "Copy employee name",
            "sources", JSONArray.of(JSONObject.of("className", "Employee", "attrName", "name", "use", "detail")))),
        null, classDefs()));

    var unexplained = FunctionPackageExecution.executeSaved(
        "run", function, new JSONObject(), access, "en", 1, ontology, python, null, tracker);
    assertEquals("****", unexplained.rows().getJSONObject(0).getString("total_salary"));

    FunctionDefinitionWriter.applyReadSourceAnalysis(function,
        QuerySourceAnalysis.fromDsl(JSON.parseObject(PURE_DSL), classDefs()));
    var result = FunctionPackageExecution.executeSaved(
        "run", function, new JSONObject(), access, "en", 1, ontology, python, null, tracker);
    assertEquals(100, result.rows().getJSONObject(0).getIntValue("total_salary"));
  }

  @Test
  void offlineWriterUpsertsTheExistingIdAndExplainsPureDsl() {
    var dao = mock(FunctionDao.class);
    var old = new Function();
    old.setDomainId(DOMAIN);
    old.setOrigin(Function.ORIGIN_SYSTEM);
    old.setCreatedBy("existing-author");
    old.setCreateTimestamp(123L);
    var fn = new Function();
    fn.setId("same-id");
    fn.setDomainId(DOMAIN);
    fn.setOperation(Function.OPERATION_READ);
    fn.setFiles(List.of(new FunctionFile("custom.json", PURE_DSL)));
    when(dao.queryById("same-id")).thenReturn(old);
    when(dao.save(fn, "en")).thenReturn(fn);

    assertSame(fn, FunctionDefinitionWriter.saveInPlace(dao, fn, classDefs(), "en"));
    assertEquals("same-id", fn.getId());
    assertEquals(Function.ORIGIN_SYSTEM, fn.getOrigin());
    assertEquals("existing-author", fn.getCreatedBy());
    assertEquals(123L, fn.getCreateTimestamp());
    assertTrue(FunctionPackage.isExplanationReady(fn));
    assertEquals(List.of("total_salary"), QuerySourceAnalysis.outputKeys(fn.getReturnDef().getSourceAnalysis()));
    verify(dao).save(fn, "en");
    verify(dao, never()).delete(anyString());
  }

  @Test
  void offlineWriterRejectsMissingOrBlankIds() {
    var dao = mock(FunctionDao.class);
    var fn = new Function();
    fn.setDomainId(DOMAIN);
    fn.setOperation(Function.OPERATION_READ);
    fn.setFiles(List.of(new FunctionFile("query.json", PURE_DSL)));
    for (String id : new String[] {null, "", "  "}) {
      fn.setId(id);
      var refusal = assertThrows(IllegalArgumentException.class,
          () -> FunctionDefinitionWriter.saveInPlace(dao, fn, classDefs(), "en"));
      assertEquals("Function.id is required for saveInPlace", refusal.getMessage());
    }
    verifyNoInteractions(dao);
  }

  @Test
  void offlineWriterRejectsAnotherDomainAndKeepsUnmigratedSourceInTheBundle() {
    var dao = mock(FunctionDao.class);
    var other = new Function();
    other.setDomainId("other-domain");
    var fn = new Function();
    fn.setId("legacy-id");
    fn.setDomainId(DOMAIN);
    fn.setOperation(Function.OPERATION_READ);
    var files = List.of(new FunctionFile("legacy/original.py", "def legacy(): pass"),
        new FunctionFile("main.py", "# ontomato-python:2\nraise RuntimeError('Legacy function requires migration')"));
    fn.setFiles(files);

    when(dao.queryById("legacy-id")).thenReturn(other);
    assertThrows(IllegalArgumentException.class,
        () -> FunctionDefinitionWriter.saveInPlace(dao, fn, classDefs(), "en"));
    verify(dao, never()).save(any(), anyString());

    when(dao.queryById("legacy-id")).thenReturn(null);
    when(dao.save(fn, "en")).thenReturn(fn);
    assertSame(fn, FunctionDefinitionWriter.saveInPlace(dao, fn, classDefs(), "en"));
    assertEquals(files, fn.getFiles());
    assertFalse(FunctionDefinitionWriter.hasAnyExplanation(fn));
  }

  @Test
  void actionProjectsExplanationLiveFromFunctionAndPresentsFilesAndOutputColumns() {
    Function fn = new Function();
    var files = FunctionPackage.normalize(List.of(
        new FunctionFile("main.py", "# ontomato-python:2\nprint(1)\n"),
        new FunctionFile("helper.py", "X = 1\n")));
    fn.setOperation(Function.OPERATION_READ);
    fn.setFiles(files);
    fn.setCodeSegments(JSONArray.of(JSONObject.of(
        "id", "s1", "file", "helper.py", "kind", "COMPUTE", "kindLabel", "Compute",
        "title", "Helper constant", "codeRange", JSONObject.of("start", 1, "end", 1))));
    BusinessMeaning meaning = new BusinessMeaning();
    meaning.setOperations(List.of("Compute total"));
    fn.setBusinessMeaning(meaning);
    fn.setCodeHash(FunctionPackage.hash(files));
    fn.setExplanationVersion(Function.EXPLANATION_VERSION);
    ReturnDef rd = new ReturnDef();
    rd.setSourceAnalysis(QuerySourceAnalysis.fromDsl(JSON.parseObject(PURE_DSL), classDefs()));
    fn.setReturnDef(rd);

    Action action = new Action();
    action.setId("a1");
    action.setName("Test");
    action.setFunction(fn);

    // Live projection from Function without writing to Action fields.
    assertEquals(fn.getCodeHash(), action.getCodeHash());
    assertEquals(fn.getExplanationVersion(), action.getExplanationVersion());
    assertEquals(fn.getCodeSegments(), action.getCodeSegments());
    assertEquals(fn.getBusinessMeaning(), action.getBusinessMeaning());

    ObjectMapper mapper = new ObjectMapper();
    ObjectNode node = mapper.valueToTree(action);
    ObjectNode annotated = new ActionDerivedPanelPresentation(node, key -> key).annotatedExplanation();
    assertEquals(2, annotated.path("files").size());
    assertEquals("helper.py", annotated.at("/files/0/path").asText());
    assertEquals("python", annotated.at("/files/0/language").asText());
    assertEquals("helper.py", annotated.at("/segments/0/file").asText());
    assertEquals("total_salary", annotated.at("/outputColumns/0/key").asText());
  }

  @Test
  void functionControllerExposesExplainDraftAndReExplainEndpoints() throws Exception {
    var controller = new FunctionController();
    var explainer = mock(FunctionCodeExplanationService.class);
    var jobs = mock(FunctionReExplainJobService.class);
    var user = mock(User.class);
    when(user.getId()).thenReturn("u1");
    when(user.getDomainId()).thenReturn(DOMAIN);
    var identity = mock(IdentityService.class);
    when(identity.getCurrentUser()).thenReturn(user);
    var ctx = new GenericApplicationContext();
    ctx.registerBean(IdentityService.class, () -> identity);
    ctx.refresh();
    new SpringBeanUtil().setApplicationContext(ctx);
    ReflectionTestUtils.setField(controller, "definitions", mock(io.ontomato.dataengine.service.authorization.CapabilityDefinitions.class));
    ReflectionTestUtils.setField(controller, "explanationService", explainer);
    ReflectionTestUtils.setField(controller, "reExplainJobService", jobs);
    ReflectionTestUtils.setField(controller, "objectMapper", new ObjectMapper());

    when(explainer.explainDraft(eq(Function.OPERATION_WRITE), anyList(), anyList(), isNull(), eq(new Owner("u1", DOMAIN)), eq("en")))
        .thenReturn(new FunctionCodeExplanationService.ExplainedFunction(
            "run-99", JSONArray.of(JSONObject.of("id", "s1")), null, null, "h".repeat(64), Function.EXPLANATION_VERSION));
    when(jobs.start(eq(List.of("f1")), eq(false), eq(user), eq("en")))
        .thenReturn(JSONObject.of("jobId", "job-1", "status", "running"));
    when(jobs.status("job-1", user)).thenReturn(JSONObject.of("jobId", "job-1", "status", "completed"));
    when(jobs.latest(user)).thenReturn(JSONObject.of("jobId", "job-1", "status", "completed"));

    var mvc = MockMvcBuilders.standaloneSetup(controller)
        .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();

    var draftResp = JSON.parseObject(mvc.perform(post("/function/explainDraft")
            .header("Accept-Language", "en")
            .contentType(MediaType.APPLICATION_JSON)
            .content("""
                {"target":{"kind":"function"},"operation":"OPERATION_WRITE","files":[{"path":"main.py","content":"# ontomato-python:2\\nprint(1)"}]}"""))
        .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
    assertTrue(draftResp.getBooleanValue("success"));
    assertEquals("run-99", draftResp.getJSONObject("data").getString("explanationRef"));

    var startResp = JSON.parseObject(mvc.perform(post("/function/reExplain")
            .header("Accept-Language", "en")
            .contentType(MediaType.APPLICATION_JSON)
            .content("{\"ids\":[\"f1\"],\"missingOnly\":false}"))
        .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
    assertEquals("job-1", startResp.getJSONObject("data").getString("jobId"));

    var statusResp = JSON.parseObject(mvc.perform(get("/function/reExplain/job-1"))
        .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
    assertEquals("completed", statusResp.getJSONObject("data").getString("status"));

    var latestResp = JSON.parseObject(mvc.perform(get("/function/reExplain/latest"))
        .andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
    assertEquals("job-1", latestResp.getJSONObject("data").getString("jobId"));
  }
}
