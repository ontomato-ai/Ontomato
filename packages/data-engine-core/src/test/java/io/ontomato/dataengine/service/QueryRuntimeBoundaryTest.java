package io.ontomato.dataengine.service;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.controller.*;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.KnowledgeDao;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.net.URI;
import java.sql.DriverManager;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;

/** Real PostgreSQL grant state and HTTP guards; identity and data adapter are explicit doubles. */
class QueryRuntimeBoundaryTest {
  static String schema, jdbcUrl, username, password;
  QueryGrantService grants;
  QueryAccessService authorization;
  IdentityService identity;
  DataPermissionLookup lookup;
  DslService dsl;
  OntologyQueryService ontology;
  MockMvc http;
  QueryGrantFilter grantFilter;
  io.ontomato.dataengine.service.agent.AgentExecutionAccess executions;
  final User user = new QueryAccessService.GrantUser("user-a", "domain-a");
  final UserDataPermission permission = new UserDataPermission();

  @BeforeAll
  static void database() throws Exception {
    String value = System.getenv("RUNTIME_TEST_DATABASE_URL");
    if (value == null)
      throw new IllegalStateException(
          "Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");
    URI url = URI.create(value);
    String[] account = url.getUserInfo().split(":", 2);
    username = account[0];
    password = account.length > 1 ? account[1] : "";
    jdbcUrl = "jdbc:postgresql://" + url.getHost() + ":" + url.getPort() + url.getPath();
    schema = "query_boundary_" + UUID.randomUUID().toString().replace("-", "");
    try (var c = DriverManager.getConnection(jdbcUrl, username, password);
        var s = c.createStatement()) {
      s.execute("CREATE SCHEMA " + schema);
    }
  }

  @AfterAll
  static void cleanup() throws Exception {
    if (schema != null)
      try (var c = DriverManager.getConnection(jdbcUrl, username, password);
          var s = c.createStatement()) {
        s.execute("DROP SCHEMA " + schema + " CASCADE");
      }
  }

  @BeforeEach
  void setup() {
    permission.setFullData(true);
    identity = mock(IdentityService.class);
    lookup = mock(DataPermissionLookup.class);
    dsl = mock(DslService.class);
    when(identity.getCurrentUser()).thenReturn(user);
    when(identity.getCurrentUserDataPermission()).thenReturn(permission);
    when(lookup.getDataPermission("user-a", "domain-a")).thenReturn(permission);
    grants =
        new QueryGrantService(
            new JdbcTemplate(
                new DriverManagerDataSource(
                    jdbcUrl + "?currentSchema=" + schema, username, password)),
            "fixture-signing-key",
            new WorkbenchServiceAuthentication("fixture-workbench-secret"));
    grants.initialize();
    authorization = new QueryAccessService(identity, lookup, grants);
    AdminService admin = mock(AdminService.class);
    // Real configuration shape includes null descriptions and optional attribute flags.
    when(admin.getJSONRule("domain-a"))
        .thenReturn(
            JSONObject.parseObject(
                """
{"datasetdesc":null,"classDef":[
  {"className":"/sales","classDesc":"Sales facts","attrs":[{"name":"count","type":"number","enable":null,"primaryKey":null,"attrDesc":null,"indicators":null},{"name":"hidden","type":"varchar","enable":false}]},
  {"className":"/payroll","classDesc":null,"attrs":[{"name":"count","type":"number","enable":true}]}],"relationship_rule":{}}
"""));
    ontology =
        new OntologyQueryService(
            admin, dsl, mock(MetricViewService.class), mock(KnowledgeDao.class));
    org.springframework.test.util.ReflectionTestUtils.setField(ontology, "grants", grants);
    org.springframework.test.util.ReflectionTestUtils.setField(ontology, "executedQueries", new ExecutedQueryTracker());
    when(dsl.executeV1(any(), any(), any()))
        .thenReturn(Map.of("data", List.of(Map.of("answer", List.of()))));
    var controller =
        new OntologyQueryController(
            authorization, ontology, mock(QueryOutputService.class), mock(QueryJobService.class));
    executions = mock(io.ontomato.dataengine.service.agent.AgentExecutionAccess.class);
    grantFilter = new QueryGrantFilter(grants, executions, identity);
    http =
        MockMvcBuilders.standaloneSetup(controller, new DslController())
            .setControllerAdvice(new OntologyQueryErrors())
            .addFilters(grantFilter)
            .build();
  }

  private String grant(String run, String purpose) {
    return grants.issue(
        "user-a",
        "domain-a",
        purpose,
        run,
        System.currentTimeMillis() + 60000,
        List.of("/sales"),
        null);
  }

  private String query(String clazz) {
    return "{\"dsl\":{\"problem\":\"test\",\"answer\":{\"steps\":[{\"graph\":{\"patterns\":[{\"objects\":[{\"class\":\""
        + clazz
        + "\",\"idx\":0,\"variable\":\"s\"}]}]},\"output\":{\"to_user\":true,\"fields\":[]}}]}}}";
  }

  @Test
  void grantCannotChangeRunDomainPurposeOrScopeAndRevocationIsImmediate() throws Exception {
    String run = UUID.randomUUID().toString(), token = grant(run, "retrieval-exploration");
    var claims = grants.verifyRequest(token, run, "POST", "/ontology/query/execute-dsl");
    assertEquals("domain-a", claims.getString("domainId"));
    http.perform(
            post("/ontology/query/execute-dsl")
                .header("tk", token)
                .header("X-Ontomato-Run-Id", run)
                .header("X-Domain-Id", "domain-b")
                .contentType("application/json")
                .content(query("/sales")))
        .andExpect(status().isOk());
    verify(dsl).executeV1(any(), any(), argThat(u -> "domain-a".equals(u.getDomainId())));
    http.perform(
            post("/ontology/query/execute-dsl")
                .header("tk", token)
                .header("X-Ontomato-Run-Id", run)
                .contentType("application/json")
                .content(query("/payroll")))
        .andExpect(status().isForbidden());
    assertThrows(
        ResponseStatusException.class,
        () -> grants.verifyRequest(token, UUID.randomUUID().toString(), "POST", "/ontology/query/execute-dsl"));
    assertThrows(
        ResponseStatusException.class,
        () -> grants.verifyRequest(token, run, "POST", "/writeFunctionOperation/insert"));
    assertThrows(
        ResponseStatusException.class, () -> grants.verifyRequest(token, run, "POST", "/ontology/query/outputs"));
    grants.revoke("domain-a", run);
    assertThrows(
        ResponseStatusException.class,
        () -> grants.verifyRequest(token, run, "POST", "/ontology/query/execute-dsl"));
  }

  @Test
  void ordinaryCredentialCannotIssueExplorationAndBodyIdentityCannotOverrideUser()
      throws Exception {
    assertThrows(
        ResponseStatusException.class, () -> grants.requireWorkbench(new MockHttpServletRequest()));
    http.perform(
            post("/ontology/query/execute-dsl")
                .contentType("application/json")
                .content(
                    query("/sales")
                        .replace(
                            "{\"dsl\":",
                            "{\"userId\":\"admin\",\"domainId\":\"domain-b\",\"dsl\":")))
        .andExpect(status().isBadRequest());
    verifyNoInteractions(dsl);
    http.perform(post("/dsl/execute").contentType("application/json").content(query("/sales")))
        .andExpect(status().isNotFound());
    http.perform(
            post("/writeFunctionOperation/insert")
                .contentType("application/json")
                .content("{\"domainId\":\"domain-a\"}"))
        .andExpect(status().isUnauthorized());
  }

  @Test
  void userReadDelegationResolvesCurrentPermissionsAndCannotWrite() {
    String run = UUID.randomUUID().toString(), token = grant(run, "user-read");
    var request = new MockHttpServletRequest();
    request.addHeader("tk", token);
    request.setAttribute(
        QueryGrantService.ATTRIBUTE, grants.verifyRequest(token, run, "POST", "/ontology/query/execute-dsl"));
    var captured = authorization.access(request);
    assertNotSame(permission, captured.permission());
    assertTrue(captured.permission().isFullData());
    verify(lookup).getDataPermission("user-a", "domain-a");
    assertThrows(
        ResponseStatusException.class,
        () -> grants.verifyRequest(token, run, "POST", "/writeFunctionOperation/query"));
  }

  @Test
  void generationQueriesUseOwnerRowAndColumnPermissionsWithoutInternalAuthority() throws Exception {
    permission.setFullData(false);
    var fields = new io.ontomato.dataengine.service.sys.bean.permission.FieldPermission("/sales");
    fields.getGroupableColumns().add("count");
    permission.addFieldPermission(fields);
    permission.addRowPermission("team", "/sales", io.ontomato.dataengine.core.db.mql.MQLQuery.LogicQuery.and(
        new io.ontomato.dataengine.core.db.mql.MQLQuery.PropertyQuery("count", "=", 2)));
    var adapter = mock(io.ontomato.dataengine.dataAdapter.DataAdapter.class);
    when(adapter.executeDsl(anyString(), any(), any(), any())).thenAnswer(call -> {
      var sent = com.alibaba.fastjson2.JSON.parseArray(call.getArgument(0, String.class)).getJSONObject(0);
      assertTrue(sent.getJSONObject("answer").getJSONArray("steps").getJSONObject(0).getJSONObject("graph")
          .getJSONArray("patterns").getJSONObject(0).getJSONArray("objects").getJSONObject(0)
          .getJSONObject("conditions").getJSONObject("properties").toJSONString().contains("\"value\":2"));
      return "[{\"answer\":[{\"count\":7}]}]";
    });
    var registry = mock(io.ontomato.dataengine.dataAdapter.DataAdapterRegistry.class);
    when(registry.create(any(), any())).thenReturn(adapter);
    var config = mock(BusinessConfigService.class);
    when(config.get("domain-a")).thenReturn(new io.ontomato.dataengine.config.BusinessConfig());
    var engine = new io.ontomato.dataengine.service.impl.DslServiceImpl();
    org.springframework.test.util.ReflectionTestUtils.setField(engine, "adminService",
        org.springframework.test.util.ReflectionTestUtils.getField(ontology, "admin"));
    org.springframework.test.util.ReflectionTestUtils.setField(engine, "businessConfigService", config);
    org.springframework.test.util.ReflectionTestUtils.setField(engine, "dataAdapterRegistry", registry);
    org.springframework.test.util.ReflectionTestUtils.setField(engine, "dataRagConfig", new io.ontomato.dataengine.config.DataRagConfig());
    org.springframework.test.util.ReflectionTestUtils.setField(ontology, "dsl", engine);
    String run = UUID.randomUUID().toString(), token = grant(run, "ontology-generation");
    var response = http.perform(post("/ontology/query/execute-dsl")
            .header("tk", token).header("X-Ontomato-Run-Id", run).header("X-Domain-Id", "other-domain")
            .contentType("application/json").content(query("/sales").replace("\"fields\":[]",
                "\"fields\":[{\"variable\":\"s\",\"field\":\"count\",\"as\":\"count\"}]")))
        .andExpect(status().isOk()).andReturn();
    assertEquals("****", JSONObject.parseObject(response.getResponse().getContentAsString())
        .getJSONArray("data").getJSONObject(0).getJSONArray("answer").getJSONObject(0).getString("count"));
    verify(lookup).getDataPermission("user-a", "domain-a");
    var request = new MockHttpServletRequest();
    request.setAttribute(QueryGrantService.ATTRIBUTE, grants.verifyRequest(token, run, "GET", "/ontology/query/overview"));
    var agentAccess = new io.ontomato.dataengine.service.agent.OntologyAgentAccess(authorization, identity, grants, null);
    assertThrows(io.ontomato.dataengine.service.agent.AgentHttpException.class, () -> agentAccess.current(request));
    for (String path : List.of("/writeFunctionOperation/insert", "/action/save", "/businessConfig/saveModelSettings"))
      assertThrows(ResponseStatusException.class, () -> grants.verifyRequest(token, run, "POST", path));
  }

  @Test
  void expirationTamperingAndObjectOrderHaveExplicitBehavior() {
    String run = UUID.randomUUID().toString(), token = grant(run, "retrieval-exploration");
    assertThrows(
        ResponseStatusException.class,
        () -> grants.verifyRequest(token + "changed", run, "POST", "/ontology/query/execute-dsl"));
    assertThrows(
        IllegalArgumentException.class,
        () ->
            grants.issue(
                "a",
                "d",
                "retrieval-exploration",
                run,
                System.currentTimeMillis() - 1,
                List.of(),
                null));
    assertEquals(
        OntologyQueryService.digest(
            JSONObject.parseObject("{\"a\":null,\"b\":{\"x\":0,\"y\":false}}")),
        OntologyQueryService.digest(
            JSONObject.parseObject("{\"b\":{\"y\":false,\"x\":0},\"a\":null}")));
  }

  @Test
  void issuerBindsRetrievalSessionAndOriginalCredentialDeadline() {
    long expiry = System.currentTimeMillis() + 30000;
    when(identity.getCurrentCredentialExpiresAt()).thenReturn(expiry);
    var body =
        JSONObject.of(
            "retrievalId",
            UUID.randomUUID().toString(),
            "runtimeSessionId",
            UUID.randomUUID().toString(),
            "runtimeRunId",
            UUID.randomUUID().toString(),
            "expiresAt",
            java.time.Instant.now().plusSeconds(600).toString(),
            "classNames",
            List.of("/sales"));
    String token =
        authorization.issueExploration(
            authorization.access(new MockHttpServletRequest()), body);
    var claims = grants.verifyRequest(token, body.getString("runtimeRunId"), "GET", "/ontology/query/overview");
    assertEquals(expiry, claims.getLongValue("expiresAt"));
    assertEquals(body.getString("retrievalId"), claims.getString("retrievalId"));
    assertEquals(body.getString("runtimeSessionId"), claims.getString("sessionId"));
    assertEquals("ontology", claims.getString("servicePrincipal"));
  }

  @Test
  void jobsAreScopedIdempotentAndCancellationClosesLostAdmission() throws Exception {
    var jdbc =
        new JdbcTemplate(
            new DriverManagerDataSource(jdbcUrl + "?currentSchema=" + schema, username, password));
    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("fixture-node");
    var runtime = mock(RuntimeCodeClient.class);
    var jobs =
        new QueryJobService(
            jdbc,
            sessions,
            runtime,
            new org.springframework.jdbc.datasource.DataSourceTransactionManager(
                jdbc.getDataSource()),mock(io.ontomato.dataengine.service.agent.AgentChannelChanges.class));
    jobs.initialize();
    String id = UUID.randomUUID().toString();
    var count = new java.util.concurrent.atomic.AtomicInteger();
    var entered = new java.util.concurrent.CountDownLatch(1);
    var release = new java.util.concurrent.CountDownLatch(1);
    try {
      String closedId = UUID.randomUUID().toString();
      jobs.cancel(closedId, user, "output");
      assertEquals(
          "cancelled",
          jobs.start(
                  closedId,
                  user,
                  "output",
                  Map.of(),
                  sid -> {
                    throw new AssertionError("Closed intent executed");
                  })
              .getString("status"));
      QueryJobService.Operation operation =
          sid -> {
            count.incrementAndGet();
            entered.countDown();
            release.await();
            return Map.of("value", 0);
          };
      jobs.start(id, user, "output", Map.of("a", 0), operation);
      assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS));
      jobs.start(id, user, "output", Map.of("a", 0), operation);
      assertEquals(1, count.get());
      assertThrows(
          ResponseStatusException.class,
          () -> jobs.start(id, user, "quality", Map.of("a", 0), operation));
      assertThrows(
          ResponseStatusException.class,
          () -> jobs.start(id, user, "output", Map.of("a", 1), operation));
      User other = new QueryAccessService.GrantUser("user-b", "domain-b");
      assertThrows(ResponseStatusException.class, () -> jobs.get(id, other, "output"));
      jobs.start(id, other, "output", Map.of("a", 0), sid -> Map.of("value", 1));
      assertEquals("cancelled", jobs.cancel(id, user, "output").getString("status"));
      verify(runtime).closeIntent(eq("domain-a"), anyString());
      assertNotEquals("cancelled", jobs.get(id, other, "output").getString("status"));
    } finally {
      release.countDown();
      jobs.close();
    }
  }

  @Test
  void metricCatalogueIsBoundedReadOnlyDomainScopedAndDoesNotHideDatabaseFailure() {
    var jdbc =
        new JdbcTemplate(
            new DriverManagerDataSource(jdbcUrl + "?currentSchema=" + schema, username, password));
    jdbc.execute("CREATE TABLE function(id text,domain_id text,operation text)");
    jdbc.execute(
        "CREATE TABLE metric_view(id text,name text,origin text,type text,function_id"
            + " text,description text,status text,match_questions text,class_names text,domain_id"
            + " text,create_timestamp bigint,modify_timestamp bigint,origin_check_result"
            + " text,origin_question text,created_by varchar(64),reviewed_by varchar(64),"
            + "adopted boolean NOT NULL DEFAULT false,previously_published boolean NOT NULL DEFAULT false)");
    var dao = new io.ontomato.dataengine.dao.MetricViewDao();
    org.springframework.test.util.ReflectionTestUtils.setField(dao, "jdbcTemplate", jdbc);
    org.springframework.test.util.ReflectionTestUtils.setField(
        dao,
        "assetLookupPolicy",
        (io.ontomato.dataengine.dao.AssetLookupPolicy) (db, table) -> true);
    for (int i = 0; i < 4; i++) {
      jdbc.update(
          "INSERT INTO function VALUES(?,?,?)",
          "f" + i,
          i == 3 ? "domain-b" : "domain-a",
          i == 2 ? "OPERATION_WRITE" : "OPERATION_READ");
      jdbc.update(
          "INSERT INTO metric_view(id,name,type,function_id,status,class_names,domain_id,previously_published)"
              + " VALUES(?,?,?,?,?,?,?,TRUE)",
          "m" + i,
          "Sales_" + i,
          "GENERAL",
          "f" + i,
          io.ontomato.dataengine.bean.metricView.MetricView.STATUS_PUBLISHED,
          ",/sales,",
          i == 3 ? "domain-b" : "domain-a");
    }
    jdbc.execute("CREATE TABLE metric_view_binding(id text,metric_view_id text,name text,description text,parameters jsonb,match_questions text)");
    new io.ontomato.dataengine.migration.WorkflowMetricSourceMigration(jdbc).run();
    assertEquals(0, jdbc.queryForObject("SELECT count(workflow_source) FROM metric_view", Integer.class));
    jdbc.execute("CREATE TABLE workflow(id text,domain_id text,status text,version integer)");
    jdbc.execute("INSERT INTO workflow VALUES ('old','domain-a','ACTIVE',2),('w','domain-a','ACTIVE',2)");
    jdbc.execute("UPDATE metric_view SET workflow_source=jsonb_build_object('workflowId',CASE WHEN id='m0' THEN 'old' ELSE 'w' END, "
            + "'version',CASE WHEN id='m0' THEN 1 ELSE 2 END,'purpose','pending') WHERE id IN ('m0','m1')");
    assertThrows(org.springframework.dao.DuplicateKeyException.class, () -> jdbc.update(
            "UPDATE metric_view SET workflow_source=(SELECT workflow_source FROM metric_view WHERE id='m1') WHERE id='m2'"));
    var active = dao.queryForRetrieval("domain-a", "", null, List.of(), 20, true);
    assertEquals(List.of("m1"), active.stream().map(r -> ((io.ontomato.dataengine.bean.metricView.MetricView)r[0]).getId()).toList());
    jdbc.execute("DROP TABLE workflow");
    var page = dao.queryForRetrieval("domain-a", "Sales_", null, List.of("/sales"), 1, false);
    assertEquals(1, page.size());
    assertNull(
        ((io.ontomato.dataengine.bean.metricView.MetricView) page.get(0)[0]).getDescription());
    assertEquals(
        1, dao.queryForRetrieval("domain-a", "Sales_", "m0", List.of("/sales"), 20, false).size());
    assertTrue(dao.queryForRetrieval("domain-a", "%", null, List.of(), 20, false).isEmpty());
    jdbc.execute("DROP TABLE metric_view_binding");
    jdbc.execute("DROP TABLE metric_view");
    assertThrows(
        org.springframework.dao.DataAccessException.class,
        () -> dao.queryForRetrieval("domain-a", "", null, List.of(), 20, false));
  }

  @Test
  void hiddenAndMissingClassesHaveTheSameNotFoundBoundary() throws Exception {
    permission.setFullData(false);
    var fields = new io.ontomato.dataengine.service.sys.bean.permission.FieldPermission("/sales");
    fields.getVisibleFields().add("count"); permission.addFieldPermission(fields);
    for (String name : List.of("/payroll", "/missing")) {
      http.perform(post("/ontology/query/schema").contentType("application/json")
          .content(JSONObject.of("classNames", List.of(name)).toJSONString())).andExpect(status().isNotFound());
      http.perform(post("/ontology/query/distinct-values").contentType("application/json")
          .content(JSONObject.of("className", name, "attribute", "count", "limit", 5).toJSONString())).andExpect(status().isNotFound());
      http.perform(post("/ontology/query/execute-dsl").contentType("application/json").content(query(name)))
          .andExpect(status().isNotFound());
    }
    verifyNoInteractions(dsl);
  }

  @Test
  void schemaUsesRealNullableOntologyShapeAndEnabledFieldSemantics() throws Exception {
    var access = new QueryAccessService.Access(user, permission, null, null, null);
    JSONObject overview = JSONObject.from(ontology.overview(access));
    assertEquals(
        "Sales facts", overview.getJSONArray("classes").getJSONObject(0).getString("description"));
    JSONObject schema =
        JSONObject.parseObject(
            http.perform(
                    post("/ontology/query/schema")
                        .contentType("application/json")
                        .content("{\"classNames\":[\"/sales\"]}"))
                .andExpect(status().isOk())
                .andReturn()
                .getResponse()
                .getContentAsString());
    var fields = schema.getJSONArray("classes").getJSONObject(0).getJSONArray("attrs");
    assertEquals(1, fields.size());
    assertTrue(fields.getJSONObject(0).containsKey("attrDesc"));
    assertNull(fields.getJSONObject(0).get("attrDesc"));
    assertThrows(IllegalArgumentException.class, () -> ontology.metric("id", null, access));
  }

  @Test void selectedExecutorGrantRestoresItsCurrentSharedKeyAndNeverFallsBack() throws Exception {
    var execution = executions;
    when(lookup.getDataPermission("V","domain-a")).thenReturn(permission);
    var token=grants.issue("V","domain-a","retrieval-exploration","selected-run",System.currentTimeMillis()+60000,java.util.List.of("/sales"),null,
      JSONObject.of("executionUserId","V","initiatorUserId","U"));
    var claims=grants.verifyRequest(token, "selected-run", "GET", "/ontology/query/overview");
    assertEquals("V",claims.getString("userId"));assertEquals("U",claims.getString("initiatorUserId"));
    http.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get("/ontology/query/overview").header("tk",token).header("X-Ontomato-Run-Id","selected-run")).andExpect(status().isOk());
    verify(execution).require("domain-a","V");
    when(execution.require("domain-a","V")).thenThrow(new io.ontomato.dataengine.service.identity.UserCredentials.Invalid());
    http.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get("/ontology/query/overview").header("tk",token).header("X-Ontomato-Run-Id","selected-run")).andExpect(status().isConflict());
  }

  @Test
  void startupInterruptsRunningQualityJobWithoutContactingUnreachableWorkbenchOrRuntime()
      throws Exception {
    var jdbc =
        new JdbcTemplate(
            new DriverManagerDataSource(jdbcUrl + "?currentSchema=" + schema, username, password));
    var tx = new org.springframework.jdbc.datasource.DataSourceTransactionManager(jdbc.getDataSource());
    var store = new io.ontomato.dataengine.service.agent.OntologyAgentStore(jdbc, tx);
    store.initialize();
    var sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("startup-node");
    int deadWorkbench;
    int deadRuntime;
    try (var ws = new java.net.ServerSocket(0);
        var rs = new java.net.ServerSocket(0)) {
      deadWorkbench = ws.getLocalPort();
      deadRuntime = rs.getLocalPort();
    }
    var runtime =
        new io.ontomato.dataengine.service.agent.AgentRuntimeClient(
            "http://127.0.0.1:" + deadRuntime, "runtime-token", "http://127.0.0.1:18087");
    var changes =
        new io.ontomato.dataengine.service.agent.AgentChannelChanges(
            store, runtime, "http://127.0.0.1:" + deadWorkbench, "svc-token");
    var jobs =
        new QueryJobService(jdbc, sessions, new RuntimeCodeClient(runtime), tx, changes);
    try {
      jobs.initialize();
      String runningId = UUID.randomUUID().toString();
      String sessionId = UUID.randomUUID().toString();
      String runId = UUID.randomUUID().toString();
      String replyRunId = UUID.randomUUID().toString();
      jdbc.update(
          "INSERT INTO ontology_agent_sessions(id,user_id,domain_id,agent_id) VALUES(?::uuid,?,?,?::uuid)",
          sessionId,
          user.getId(),
          user.getDomainId(),
          io.ontomato.dataengine.service.agent.OntologyAgentStore.RETRIEVER);
      jdbc.update(
          "INSERT INTO ontology_agent_runs(id,session_id,request,input_hash,open,deadline,external,"
              + "decision_revision,qc_id,quality_adoption)"
              + " VALUES(?::uuid,?::uuid,'{}'::jsonb,'h',false,now(),false,0,?::uuid,?::jsonb)",
          runId,
          sessionId,
          runningId,
          JSONObject.of("replyRunId", replyRunId, "outputIds", List.of()).toJSONString());
      jdbc.update(
          "INSERT INTO ontology_query_jobs VALUES(?::uuid,?,?,?,?,?::jsonb,?)",
          runningId,
          user.getDomainId(),
          user.getId(),
          "quality",
          "fp",
          JSONObject.of("id", runningId, "status", "running").toJSONString(),
          "startup-node");

      assertDoesNotThrow(jobs::initialize);
      var interrupted = jobs.get(runningId, user, "quality");
      assertEquals("interrupted", interrupted.getString("status"));
      assertEquals("JOB_INTERRUPTED", interrupted.getJSONObject("error").getString("code"));

      String cancelId = UUID.randomUUID().toString();
      jdbc.update(
          "INSERT INTO ontology_query_jobs VALUES(?::uuid,?,?,?,?,?::jsonb,?)",
          cancelId,
          user.getDomainId(),
          user.getId(),
          "quality",
          "fp2",
          JSONObject.of("id", cancelId, "status", "running").toJSONString(),
          "startup-node");
      jdbc.update(
          "UPDATE ontology_agent_runs SET qc_id=?::uuid WHERE id=?::uuid", cancelId, runId);
      assertEquals("cancelled", jobs.cancel(cancelId, user, "quality").getString("status"));
    } finally {
      jobs.close();
    }
  }
}
