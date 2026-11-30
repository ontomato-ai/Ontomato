package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.sun.net.httpserver.HttpServer;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.DataRagConfig;
import io.ontomato.dataengine.controller.OntologyQueryController;
import io.ontomato.dataengine.controller.OntologyQueryErrors;
import io.ontomato.dataengine.controller.QueryGrantFilter;
import io.ontomato.dataengine.dataAdapter.DataAdapter;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.service.agent.AgentExecutionAccess;
import io.ontomato.dataengine.service.agent.PythonHelperDocs;
import io.ontomato.dataengine.service.impl.DslServiceImpl;
import io.ontomato.dataengine.service.impl.PythonExecuteServiceImpl;
import io.ontomato.dataengine.service.sys.bean.permission.FieldPermission;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;

class UnifiedQueryEntryContractTest {
  private static final String QUERY = "/ontology/query/execute-dsl";
  private static final String EMPLOYEE = "/Employee";
  private static final String DOMAIN = "domain";
  private static final String USER = "user";
  private static final JSONObject TRUNCATION =
      JSONObject.of("truncated", true, "rowLimit", 2, "truncationHint", "More rows are available");
  private static final List<Map<String, Object>> DEFINITIONS = List.of(
      JSONObject.of("className", EMPLOYEE, "attrs", JSONArray.of(
          attr("salary", "double"), attr("department", "string"), attr("email", "string"))),
      JSONObject.of("className", "/Secret", "attrs", JSONArray.of(attr("salary", "double"))));

  @TempDir Path scratch;

  private final DataAdapter adapter = mock(DataAdapter.class);
  private final WriteFunctionOperationService writes = mock(WriteFunctionOperationService.class);
  private final ExecutedQueryTracker tracker = new ExecutedQueryTracker();
  private final QueryAccessService.GrantUser user = new QueryAccessService.GrantUser(USER, DOMAIN);
  private final UserDataPermission permission = new UserDataPermission();
  private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
  private final QueryGrantService grants = new QueryGrantService(
      jdbc, "contract-key", new WorkbenchServiceAuthentication("contract-service"));
  private OntologyQueryService ontology;
  private MockMvc http;

  @BeforeEach
  void configure() {
    var entrance = new BackendSessionEntrance();
    ReflectionTestUtils.setField(entrance, "sessionRegistryService", mock(SessionRegistryService.class));
    entrance.publishInstance();
    var employee = new FieldPermission(EMPLOYEE);
    employee.getVisibleFields().add("department");
    employee.getGroupableColumns().add("salary");
    permission.addFieldPermission(employee);
    permission.addRowPermission("employee", EMPLOYEE,
        "{\"operator\":\"logic\",\"and\":[{\"field\":\"department\",\"operator\":\"=\",\"value\":\"sales\"}]}");

    var admin = mock(AdminService.class);
    when(admin.getJSONRule(DOMAIN)).thenReturn(Map.of("classDef", DEFINITIONS));
    var config = mock(BusinessConfigService.class);
    when(config.get(DOMAIN)).thenReturn(new BusinessConfig());
    var registry = mock(DataAdapterRegistry.class);
    when(registry.create(any(), any())).thenReturn(adapter);
    var engine = new DslServiceImpl();
    ReflectionTestUtils.setField(engine, "adminService", admin);
    ReflectionTestUtils.setField(engine, "businessConfigService", config);
    ReflectionTestUtils.setField(engine, "dataAdapterRegistry", registry);
    ReflectionTestUtils.setField(engine, "dataRagConfig", new DataRagConfig());
    ontology = new OntologyQueryService(admin, engine, null, null);
    ReflectionTestUtils.setField(ontology, "writes", writes);
    ReflectionTestUtils.setField(ontology, "grants", grants);
    ReflectionTestUtils.setField(ontology, "executedQueries", tracker);

    when(jdbc.queryForObject(contains("id=? AND run_id=?"), eq(Integer.class),
        anyString(), anyString(), anyString(), anyLong())).thenReturn(1);
    var authorization = mock(QueryAccessService.class);
    when(authorization.access(any())).thenAnswer(call -> {
      jakarta.servlet.http.HttpServletRequest request = call.getArgument(0);
      var claims = (JSONObject) request.getAttribute(QueryGrantService.ATTRIBUTE);
      return new QueryAccessService.Access(user, permission, claims, null, null);
    });
    http = MockMvcBuilders.standaloneSetup(new OntologyQueryController(authorization, ontology, null, null))
        .setControllerAdvice(new OntologyQueryErrors())
        .addFilters(new QueryGrantFilter(grants, mock(AgentExecutionAccess.class), mock(IdentityService.class)))
        .build();
  }

  @Test
  void pureDslAndPythonDeliverTheSameRowsAndTruncation() throws Exception {
    var files = FunctionPackage.fromDsl(query(EMPLOYEE, "salary"));
    var dsl = FunctionPackage.pureDslQuery(files, List.of());
    stubSalaries(true);
    var direct = JSONObject.from(ontology.execute(dsl, new QueryAccessService.Access(user, permission, null, null, null)));
    var data = direct.getJSONArray("data").getJSONObject(0);

    var runId = UUID.randomUUID().toString();
    tracker.begin(runId);
    var execution = executeFiles(files, runId);
    var rows = PythonRows.parse(execution.getResult(), execution.getError());
    assertEquals(100, rows.getJSONObject(0).getIntValue("salary"));
    assertEquals("****", data.getJSONArray("answer").getJSONObject(0).get("salary"));
    assertEquals(data.getJSONArray("answer"), QueryPermissions.mask(rows, direct.getJSONObject("sourceAnalysis"), permission));
    assertEquals(TRUNCATION, OntologyQueryService.partial(data));
    assertEquals(TRUNCATION, execution.getPartialQuery());
    assertEquals(List.of(new ExecutedQueryTracker.ExecutedQuery(dsl, direct.getJSONObject("sourceAnalysis"))),
        tracker.finish(runId));
  }

  @Test
  void pythonCanCalculateWithRawSalaryAndOnlyAuthorizedOutputLeavesTheRuntime() throws Exception {
    stubSalaries(false);
    var entry = new FunctionFile("main.py", """
        # ontomato-python:2
        import json
        from pathlib import Path
        from query_runtime import query

        for name in ("forbidden-class.json", "forbidden-field.json"):
            try:
                query(json.loads(Path(name).read_text(encoding="utf-8")))
            except RuntimeError as error:
                assert "403" in str(error) or "404" in str(error), str(error)
            else:
                raise AssertionError("Query read an unauthorized input")
        rows = query(json.loads(Path("inputs/salary.json").read_text(encoding="utf-8")))
        values = [row["salary"] for row in rows]
        print(json.dumps({"answer": [{"avg_salary": sum(values) / len(values), "salary_raw": values[0]}]}))
        """);
    var runId = UUID.randomUUID().toString();
    tracker.begin(runId);
    var execution = executeFiles(List.of(
        new FunctionFile("inputs/salary.json", query(EMPLOYEE, "salary").toJSONString()),
        new FunctionFile("forbidden-class.json", query("/Secret", "salary").toJSONString()),
        entry,
        new FunctionFile("forbidden-field.json", query(EMPLOYEE, "email").toJSONString())), runId);
    var raw = PythonRows.parse(execution.getResult(), execution.getError());
    var graph = FunctionPackage.toSourceAnalysis(JSONArray.of(
        output("avg_salary", "aggregate", "Compute the mean salary"),
        output("salary_raw", "detail", "Copy the first salary")), null, DEFINITIONS);
    assertEquals(100, raw.getJSONObject(0).getIntValue("salary_raw"));
    var result = QueryPermissions.mask(raw, graph, permission).getJSONObject(0);
    assertEquals(150.0, result.getDoubleValue("avg_salary"));
    assertEquals("****", result.get("salary_raw"));
    assertEquals(List.of(query(EMPLOYEE, "salary")), tracker.finish(runId).stream()
        .map(ExecutedQueryTracker.ExecutedQuery::dsl).toList());
  }

  @Test
  void oneShotPythonCanAggregateRawRestrictedValuesAndMasksDetailsAtExit() throws Exception {
    stubSalaries(false);
    var dsl = query(EMPLOYEE, "salary");
    dsl.getJSONObject("answer").getJSONArray("steps").getJSONObject(0).getJSONObject("output")
        .getJSONArray("fields").add(JSONObject.of("variable", "e", "field", "department", "as", "department"));
    var files = FunctionPackage.normalize(List.of(
        new FunctionFile("input.json", dsl.toJSONString()),
        new FunctionFile("main.py", """
            # ontomato-python:2
            import json
            from pathlib import Path
            from query_runtime import query

            rows = query(json.loads(Path("input.json").read_text()))
            salaries = [row["salary"] for row in rows]
            print(json.dumps({"answer": [{
                "avg_salary": sum(salaries) / len(salaries),
                "raw_salary": salaries[0],
                "department": rows[0]["department"],
            }]}))
            """)));
    var python = mock(PythonExecuteService.class);
    when(python.executeFiles(anyString(), eq(files), eq(1), eq("en"), any(), any()))
        .thenAnswer(call -> executeFiles(files, call.getArgument(4, PythonAuthority.class)));
    var explainer = mock(FunctionCodeExplanationService.class);
    var analysis = FunctionPackage.toSourceAnalysis(JSONArray.of(
        output("avg_salary", "aggregate", "Calculate the average"),
        output("raw_salary", "detail", "Copy the first value"),
        JSONObject.of("key", "department", "transform", "Copy department", "sources",
            JSONArray.of(JSONObject.of("className", EMPLOYEE, "attrName", "department", "use", "detail")))),
        null, DEFINITIONS);
    when(explainer.explainOneShotColumns(eq(files), argThat(queries -> queries.size() == 1),
        eq(Set.of("avg_salary", "raw_salary", "department")), isNull(), eq(DOMAIN), anyString(), eq("en")))
        .thenReturn(analysis);

    var access = new QueryAccessService.Access(user, permission, null, null, null);
    var result = FunctionPackageExecution.executeOneShot("run", files, null, null, access, "en", 1,
        ontology, python, tracker, explainer).rows().getJSONObject(0);
    assertEquals(150, result.getDoubleValue("avg_salary"));
    assertEquals("****", result.getString("raw_salary"));
    assertEquals("sales", result.getString("department"));
  }

  @Test
  void readGrantOnlyAdmitsQueryAndDistinctAndCannotDelegate() throws Exception {
    long expiry = System.currentTimeMillis() + 60_000;
    var authority = PythonAuthority.read(USER, DOMAIN);
    String token = grants.issueExecution(authority, "read-run", expiry);
    var claim = grants.verifyRequest(token, "read-run", "POST", QUERY);
    assertEquals(Set.of("DATA_QUERY", "DATA_DISTINCT"), Set.copyOf(claim.getList("operations", String.class)));
    grants.verifyRequest(token, "read-run", "POST", "/ontology/query/distinct-values");
    for (String path : List.of("/writeFunctionOperation/insert", "/writeFunctionOperation/update",
        "/ontology/query/metrics/execute", "/ontology/query/knowledge/search", "/writeFunctionOperation/query")) {
      var denied = http.perform(post(path).header("tk", token).header("X-Ontomato-Run-Id", "read-run"))
          .andExpect(status().isForbidden()).andReturn().getResponse();
      assertEquals("QUERY_GRANT_REJECTED", JSON.parseObject(denied.getContentAsByteArray()).getJSONObject("error").getString("code"));
    }
    var child = authority.withParent(new PythonAuthority.ParentGrant(token, "read-run", expiry));
    assertEquals(403, assertThrows(ResponseStatusException.class,
        () -> grants.issueExecution(child, "child", expiry)).getStatusCode().value());

  }

  @Test
  void liveActionUsesDslEngineAndSandboxPassesDslAndRowAuthorityToWrites() throws Exception {
    stubSalaries(false);
    var dsl = query(EMPLOYEE, "salary");
    var claim = JSONObject.of("purpose", "action-execution", "operations", List.of("DATA_QUERY"),
        "classNames", List.of(EMPLOYEE), "expiresAt", Long.MAX_VALUE);
    var live = new QueryAccessService.Access(user, permission, claim, null, null);
    assertEquals(100, datum(ontology.execute(dsl, live)).getJSONArray("answer").getJSONObject(0).getIntValue("salary"));
    var savedRead = new QueryAccessService.Access(user, permission, JSONObject.of("purpose", "user-read",
        "operations", List.of("DATA_QUERY"), "classNames", List.of(EMPLOYEE), "expiresAt", Long.MAX_VALUE), null, null);
    assertEquals(100, datum(ontology.execute(dsl, savedRead)).getJSONArray("answer").getJSONObject(0).getIntValue("salary"));
    verifyNoInteractions(writes);
    var sandboxGrant = JSONObject.of("purpose", "sandbox-write", "operations", List.of("DATA_QUERY"),
        "classNames", List.of(EMPLOYEE), "expiresAt", Long.MAX_VALUE);
    var sandbox = new QueryAccessService.Access(user, permission, sandboxGrant, null, null)
        .withTarget(ExecutionTarget.actionTrial("sample", List.of(EMPLOYEE), Long.MAX_VALUE));
    when(writes.query(eq(dsl), eq("sample"), eq(DOMAIN), any())).thenAnswer(call -> {
      UserDataPermission admitted = call.getArgument(3);
      assertEquals(permission.getRowPermissionMQLByClassName(EMPLOYEE), admitted.getRowPermissionMQLByClassName(EMPLOYEE));
      return JSONObject.of("data", JSONArray.of(JSONObject.of("answer", JSONArray.of(JSONObject.of("salary", 70)))));
    });
    assertEquals(70, datum(ontology.execute(dsl, sandbox)).getJSONArray("answer").getJSONObject(0).getIntValue("salary"));
  }

  @Test
  void httpRejectsLegacyReferencesAndRequiresOneNonemptyDslObject() throws Exception {
    for (String body : List.of("{\"queryRef\":{\"path\":\"query.json\"}}", "{\"dsl\":[]}",
        "{\"dsl\":{}}", "{\"dsl\":\"{}\"}", "{\"dsl\":{\"answer\":{}},\"queryRef\":{}}")) {
      http.perform(post(QUERY).contentType("application/json").content(body)).andExpect(status().isBadRequest());
    }
  }

  @Test
  void pythonHelperValidatesInputsAndOneTableAndPublishesOnlyTheNewQuerySignature() throws Exception {
    Files.writeString(scratch.resolve("query_runtime.py"), helper());
    Files.writeString(scratch.resolve("requests.py"), "");
    Files.writeString(scratch.resolve("contract.py"), """
        import json
        from pathlib import Path
        import query_runtime as helper

        assert not hasattr(helper, "execute_dsl_file")
        assert not hasattr(helper, "execute_dsl")

        def rejects(error, callback, *args):
            try:
                callback(*args)
            except error:
                return
            raise AssertionError("Expected " + error.__name__)

        dsl = {"answer": {"steps": [{}]}}
        marker = {"truncated": True, "rowLimit": 1, "truncationHint": "More rows are available"}
        def call(path, body):
            assert path == "/ontology/query/execute-dsl"
            assert body == {"dsl": dsl}
            return {"data": [{"answer": [{"salary": 100}], **marker}]}

        helper._call = call
        for invalid in ([], {}, "dsl", None):
            rejects(ValueError, helper.query, invalid)
        rejects(ValueError, helper.write_operation, "query")
        for data in ([], [{}, {}], [None], [{"answer": "not rows"}]):
            rejects(RuntimeError, helper._query_rows, {"data": data})
        assert helper.query(dsl) == [{"salary": 100}]
        assert json.loads(Path("query-status.json").read_text(encoding="utf-8")) == marker
        """);
    assertEquals(0, runPython(scratch, "contract.py", Map.of("ONTOMATO_ONTOLOGY_URL", "http://ontology", "ONTOMATO_TK", "")),
        Files.readString(scratch.resolve("stderr")));
    String docs = PythonHelperDocs.markdown();
    assertTrue(docs.contains("def query(dsl):"));
    assertFalse(docs.contains("execute_dsl"));
  }

  private void stubSalaries(boolean truncated) throws Exception {
    when(adapter.executeDsl(anyString(), isNull(), any(), anyList())).thenAnswer(call -> {
      var executable = JSON.parseArray(call.<String>getArgument(0)).getJSONObject(0);
      var condition = executable.getJSONObject("answer").getJSONArray("steps").getJSONObject(0)
          .getJSONObject("graph").getJSONArray("patterns").getJSONObject(0).getJSONArray("objects")
          .getJSONObject(0).getJSONObject("conditions");
      assertTrue(condition != null && condition.toJSONString().contains("\"sales\""), "Missing sales row rule");
      var data = JSONObject.of("answer", JSONArray.of(JSONObject.of("salary", 100), JSONObject.of("salary", 200)));
      var fields = executable.getJSONObject("answer").getJSONArray("steps").getJSONObject(0)
          .getJSONObject("output").getJSONArray("fields");
      if (fields.size() > 1) data.getJSONArray("answer").forEach(row -> ((JSONObject) row).put("department", "sales"));
      if (truncated) data.putAll(TRUNCATION);
      return JSONArray.of(data).toJSONString();
    });
  }

  private PythonExecuteResult executeFiles(List<FunctionFile> files, String runId) throws Exception {
    return executeFiles(files, PythonAuthority.read(USER, DOMAIN).forExecution(runId));
  }

  private PythonExecuteResult executeFiles(List<FunctionFile> files, PythonAuthority authority) throws Exception {
    String runId = authority.executionId();
    var runtime = mock(RuntimeCodeClient.class);
    when(runtime.pythonHelper()).thenReturn(helper());
    HttpServer bridge = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    bridge.createContext("/", exchange -> {
      try {
        var result = http.perform(post(exchange.getRequestURI().getPath()).contentType("application/json")
            .header("tk", exchange.getRequestHeaders().getFirst("tk"))
            .header("X-Ontomato-Run-Id", exchange.getRequestHeaders().getFirst("X-Ontomato-Run-Id"))
            .content(exchange.getRequestBody().readAllBytes())).andReturn().getResponse();
        byte[] bytes = result.getContentAsByteArray();
        exchange.sendResponseHeaders(result.getStatus(), bytes.length);
        exchange.getResponseBody().write(bytes);
      } catch (Exception error) {
        throw new IOException(error);
      } finally {
        exchange.close();
      }
    });
    bridge.start();
    try {
      String url = "http://127.0.0.1:" + bridge.getAddress().getPort();
      when(runtime.ontologyUrl()).thenReturn(url);
      when(runtime.request(eq(DOMAIN), eq(runId), eq("/v1/code-executions"), eq("POST"), any(), eq(runId)))
          .thenAnswer(call -> {
            var request = JSONObject.from(call.getArgument(4));
            for (Object item : request.getJSONArray("files")) {
              var file = JSONObject.from(item);
              Path path = scratch.resolve(file.getString("path"));
              Files.createDirectories(path.getParent());
              Files.writeString(path, file.getString("content"));
            }
            assertEquals("main.py", request.getString("entry"));
            assertEquals(JSONObject.of("value", 1), JSON.parseObject(Files.readString(scratch.resolve("parameters.json"))));
            assertEquals(JSONObject.of("userId", USER), JSON.parseObject(Files.readString(scratch.resolve("identity.json"))));
            Files.writeString(scratch.resolve("requests.py"), """
                import json as codec
                from types import SimpleNamespace
                from urllib.error import HTTPError
                from urllib.request import Request, urlopen

                def post(url, *, json, headers, timeout, allow_redirects):
                    request = Request(url, data=codec.dumps(json).encode(),
                                      headers={**headers, "Content-Type": "application/json"})
                    try:
                        response = urlopen(request, timeout=timeout)
                    except HTTPError as error:
                        response = error
                    with response:
                        body = response.read().decode()
                        return SimpleNamespace(ok=response.code == 200, status_code=response.code,
                                               text=body, json=lambda: codec.loads(body))
                """);
            String token = request.getJSONObject("environment").getJSONObject("secrets").getString("ONTOMATO_TK");
            int exit = runPython(scratch, request.getString("entry"),
                Map.of("ONTOMATO_ONTOLOGY_URL", url, "ONTOMATO_TK", token, "ONTOMATO_RUN_ID", runId));
            var outputs = JSONArray.of(JSONObject.of("name", "stdout"), JSONObject.of("name", "stderr"),
                JSONObject.of("name", "query-status.json"));
            when(runtime.execution(DOMAIN, runId)).thenReturn(JSONObject.of("status", "stopped", "exitCode", exit, "outputs", outputs));
            return "{}";
          });
      when(runtime.output(eq(DOMAIN), eq(runId), anyString())).thenAnswer(
          call -> Files.readString(scratch.resolve(call.<String>getArgument(2))));
      return new PythonExecuteServiceImpl(runtime, grants).executeFiles(runId, files, 1, "en",
          authority.withIdentity(JSONObject.of("userId", USER)),
          JSONObject.of("value", 1));
    } finally {
      bridge.stop(0);
    }
  }

  private static int runPython(Path directory, String entry, Map<String, String> environment) throws Exception {
    var process = new ProcessBuilder("python3", entry).directory(directory.toFile())
        .redirectOutput(directory.resolve("stdout").toFile()).redirectError(directory.resolve("stderr").toFile());
    process.environment().putAll(environment);
    var running = process.start();
    try {
      assertTrue(running.waitFor(15, TimeUnit.SECONDS), "Python fixture timed out");
      return running.exitValue();
    } finally {
      if (running.isAlive()) running.destroyForcibly();
    }
  }

  private static String helper() throws IOException {
    try (var input = UnifiedQueryEntryContractTest.class.getResourceAsStream("/python/query_runtime.py")) {
      return new String(input.readAllBytes(), StandardCharsets.UTF_8);
    }
  }

  private static JSONObject datum(Map<String, Object> result) {
    return JSONObject.from(result).getJSONArray("data").getJSONObject(0);
  }

  private static JSONObject attr(String name, String type) {
    return JSONObject.of("name", name, "type", type, "enable", true);
  }

  private static JSONObject output(String key, String use, String transform) {
    return JSONObject.of("key", key, "transform", transform,
        "sources", JSONArray.of(JSONObject.of("className", EMPLOYEE, "attrName", "salary", "use", use)));
  }

  private static JSONObject query(String className, String field) {
    return JSONObject.of("answer", JSONObject.of("steps", JSONArray.of(JSONObject.of(
        "graph", JSONObject.of("patterns", JSONArray.of(JSONObject.of("objects", JSONArray.of(
            JSONObject.of("idx", 0, "variable", "e", "class", className))))),
        "output", JSONObject.of("to_user", true,
            "fields", JSONArray.of(JSONObject.of("variable", "e", "field", field, "as", field)))))));
  }
}
