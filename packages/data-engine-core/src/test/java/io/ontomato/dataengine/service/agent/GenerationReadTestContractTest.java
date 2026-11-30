package io.ontomato.dataengine.service.agent;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.DslService;
import io.ontomato.dataengine.service.ExecutedQueryTracker;
import io.ontomato.dataengine.service.FunctionCodeExplanationService;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.PythonAuthority;
import io.ontomato.dataengine.service.PythonExecuteService;
import io.ontomato.dataengine.service.PythonRows;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.QueryPermissions;
import io.ontomato.dataengine.service.QuerySourceAnalysis;
import io.ontomato.dataengine.service.QuerySourceSnapshot;
import io.ontomato.dataengine.service.WorkbenchServiceAuthentication;
import io.ontomato.dataengine.service.agent.OntologyAgentStore.Owner;
import io.ontomato.dataengine.service.sys.bean.permission.FieldPermission;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

class GenerationReadTestContractTest {
  private static final String QUERY = "/ontology/query/execute-dsl";
  private static final String EMPLOYEE = "/Employee";
  private static final List<Map<String, Object>> SCHEMA = List.of(JSONObject.of(
      "className", EMPLOYEE, "attrs", JSONArray.of(JSONObject.of("name", "salary", "type", "double", "enable", true))));
  private static final String QUERY_TEXT = """
      {"answer":{"steps":[{"graph":{"patterns":[{"objects":[{"idx":0,"variable":"e","class":"/Employee"}]}]},
        "output":{"to_user":true,"fields":[{"variable":"e","field":"salary","as":"salary"}]}}]}}
      """;

  private final Owner owner = new Owner("user", "domain");
  private final String runId = UUID.randomUUID().toString();
  private final UserDataPermission permission = new UserDataPermission();
  private final QueryAccessService.GrantUser user = new QueryAccessService.GrantUser(owner.userId(), owner.domainId());
  private final PythonExecuteService python = mock(PythonExecuteService.class);
  private final FunctionCodeExplanationService explanations = mock(FunctionCodeExplanationService.class);
  private final ExecutedQueryTracker tracker = new ExecutedQueryTracker();
  private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
  private final QueryGrantService grants = new QueryGrantService(jdbc, "contract-key",
      new WorkbenchServiceAuthentication("contract-service"));
  private final DslService dsl = mock(DslService.class);
  private final AdminService admin = mock(AdminService.class);
  private final OntologyQueryService ontology = new OntologyQueryService(admin, dsl, null, null);
  private final OntologyAgentStore store = mock(OntologyAgentStore.class);
  private final GenerationOperations operations = new GenerationOperations(
      store, null, null, null, python, grants, null, null, null);
  private QueryAccessService.Access access;

  @BeforeEach
  void configure() {
    var field = new FieldPermission(EMPLOYEE);
    field.getGroupableColumns().add("salary");
    permission.addFieldPermission(field);
    access = new QueryAccessService.Access(user, permission, null, null, System.currentTimeMillis() + 60_000);
    when(admin.getJSONRule(owner.domainId())).thenReturn(Map.of("classDef", SCHEMA));
    when(store.transaction(any())).thenAnswer(call -> call.<Supplier<?>>getArgument(0).get());
    when(jdbc.queryForObject(contains("id=? AND run_id=?"), eq(Integer.class),
        anyString(), anyString(), anyString(), anyLong())).thenReturn(1);
    when(jdbc.queryForObject(contains("id=? AND domain_id=?"), eq(Integer.class),
        anyString(), anyString(), anyLong())).thenReturn(1);
    ReflectionTestUtils.setField(ontology, "executedQueries", tracker);
    ReflectionTestUtils.setField(operations, "ontology", ontology);
    ReflectionTestUtils.setField(operations, "explanations", explanations);
    ReflectionTestUtils.setField(operations, "executedQueries", tracker);
  }

  @Test
  void authoringPythonUsesReadGrantAndMasksOnlyAtThePackageExit() throws Exception {
    var query = JSONObject.parseObject(QUERY_TEXT);
    var queryAnalysis = QuerySourceAnalysis.fromDsl(query, SCHEMA);
    when(dsl.executeInternal(any(), any(), any())).thenReturn(QueryPermissions.response(
        JSONObject.of("data", JSONArray.of(JSONObject.of("answer",
            JSONArray.of(JSONObject.of("salary", 100), JSONObject.of("salary", 200))))),
        queryAnalysis, permission, true));

    when(python.executeFiles(eq(runId), anyList(), eq(10), eq("en"), any(), any())).thenAnswer(call -> {
      PythonAuthority authority = call.getArgument(4);
      assertEquals("user-read", authority.purpose());
      var parent = authority.parentGrant();
      assertEquals("user-read", grants.verify(parent.token(), parent.runId()).getString("delegatedPurpose"));
      String token = grants.issueExecution(authority, authority.executionId(), access.expiresAt());
      var claims = grants.verifyRequest(token, authority.executionId(), "POST", QUERY);
      var callbackAccess = new QueryAccessService.Access(user, permission, claims, token, access.expiresAt());
      var rows = JSONObject.from(ontology.execute(query, callbackAccess))
          .getJSONArray("data").getJSONObject(0).getJSONArray("answer");
      double average = (rows.getJSONObject(0).getDoubleValue("salary")
          + rows.getJSONObject(1).getDoubleValue("salary")) / 2;
      var execution = new PythonExecuteResult();
      execution.setResult(JSONObject.of("answer", JSONArray.of(JSONObject.of("avg_salary", average,
          "raw_salary", rows.getJSONObject(0).get("salary"), "unexplained", 100))).toJSONString());
      return execution;
    });
    when(explanations.explainOneShotColumns(anyList(), argThat(value -> value.size() == 1),
        eq(Set.of("avg_salary", "raw_salary", "unexplained")), isNull(), eq(owner.domainId()), anyString(), eq("en")))
        .thenReturn(FunctionPackage.toSourceAnalysis(JSONArray.of(column("avg_salary", "aggregate"),
            column("raw_salary", "detail"), JSONObject.of("key", "unexplained", "transform", "Unexplained")),
            null, SCHEMA));
    var files = List.of(new FunctionFile("main.py", "# ontomato-python:2\nfrom query_runtime import query"));

    var row = run(files);
    assertEquals(150, row.getDoubleValue("avg_salary"));
    assertEquals("****", row.getString("raw_salary"));
    assertEquals("****", row.getString("unexplained"));
  }

  @Test
  void authoringPureDslReturnsDeterministicallyMaskedRows() throws Exception {
    var query = JSONObject.parseObject(QUERY_TEXT);
    var queryAnalysis = QuerySourceAnalysis.fromDsl(query, SCHEMA);
    when(dsl.executeV1(any(), any(), any())).thenReturn(QueryPermissions.response(
        JSONObject.of("data", JSONArray.of(JSONObject.of("answer", JSONArray.of(JSONObject.of("salary", 100))))),
        queryAnalysis, permission, false));

    assertEquals("****", run(FunctionPackage.fromDsl(query)).getString("salary"));
    verifyNoInteractions(python, explanations);
  }

  private JSONObject run(List<FunctionFile> files) throws Exception {
    var window = new GenerationOperations.Window(runId, owner, "metric",
        () -> JSONObject.of("kind", "metric"), access, () -> {}, null);
    var receipt = operations.test(window, JSONObject.of("files", QuerySourceSnapshot.filesJson(files)));
    var result = (PythonExecuteResult) receipt.result();
    assertNull(result.getError());
    return PythonRows.parse(result.getResult(), result.getError()).getJSONObject(0);
  }

  private static JSONObject column(String key, String use) {
    return JSONObject.of("key", key, "transform", key, "sources",
        JSONArray.of(JSONObject.of("className", EMPLOYEE, "attrName", "salary", "use", use)));
  }
}
