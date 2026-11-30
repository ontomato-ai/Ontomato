package io.ontomato.dataengine.service.agent;

import static io.ontomato.dataengine.service.agent.OntologyAgentStore.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.*;
import io.ontomato.dataengine.bean.PythonExecuteResult;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.service.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.sql.DriverManager;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.*;

/** Real PostgreSQL gates and receipts, with runtime and Python calls isolated from models/data. */
class OntologyGenerationContractTest {
  private static JSONArray filesPayload(String mainCode) {
    return JSONArray.of(JSONObject.of("path", "main.py", "content", mainCode));
  }

  private static List<FunctionFile> functionFiles(String mainCode) {
    return List.of(new FunctionFile("main.py", mainCode));
  }

  private JSONObject testBody(String mainCode, JSONArray defs) {
    return JSONObject.of("files", filesPayload(mainCode), "parameters", defs, "columnLabels", new JSONObject());
  }

  String schema, jdbcUrl, username, password, session, run;
  OntologyAgentStore store;
  QueryGrantService grants;
  GenerationOperations operations;
  private final io.ontomato.dataengine.service.authorization.ActionAuthorization actionAuthorization =
      mock(io.ontomato.dataengine.service.authorization.ActionAuthorization.class);
  OntologyGenerationService generation;
  AgentRuntimeClient runtime;
  RuntimeCodeClient code;
  SessionRegistryService sessions;
  IdentityService identity;
  DataSandboxService sandboxService;
  PythonExecuteService python;
  FunctionCodeExplanationService explanations;
  String stop = "stop", source = "# ontomato-python:2\nprint('{\"answer\":[]}')\n";
  boolean inherited = false, failedTest = false;
  final Owner owner = new Owner("fixture-user", "fixture-domain");
  final QueryAccessService.GrantUser user =
      new QueryAccessService.GrantUser(owner.userId(), owner.domainId());
  final Map<String, String> files = new HashMap<>();

  @BeforeEach
  void setup() throws Exception {
    String database = System.getenv("RUNTIME_TEST_DATABASE_URL");
    if (database == null)
      throw new IllegalStateException(
          "Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");
    URI url = URI.create(database);
    String[] account = url.getUserInfo().split(":", 2);
    username = account[0];
    password = account[1];
    jdbcUrl = "jdbc:postgresql://" + url.getHost() + ":" + url.getPort() + url.getPath();
    schema = "generation_" + UUID.randomUUID().toString().replace("-", "");
    try (var connection = DriverManager.getConnection(jdbcUrl, username, password);
        var statement = connection.createStatement()) {
      statement.execute("CREATE SCHEMA " + schema);
    }
    var dataSource =
        new DriverManagerDataSource(jdbcUrl + "?currentSchema=" + schema, username, password);
    var jdbc = new JdbcTemplate(dataSource);
    store = new OntologyAgentStore(jdbc, new DataSourceTransactionManager(dataSource));
    store.initialize();
    grants = new QueryGrantService(jdbc, "fixture-signing-key", new io.ontomato.dataengine.service.WorkbenchServiceAuthentication("fixture-service"));
    grants.initialize();
    var admin = mock(io.ontomato.dataengine.dao.JSONRuleDao.class);
    when(admin.query(owner.domainId()))
        .thenReturn(Map.of("classDef", List.of(), "relationship_rule", Map.of()));
    python = mock(PythonExecuteService.class);
    identity = mock(IdentityService.class);
    sandboxService = mock(DataSandboxService.class);
    when(sandboxService.open(anyString(), anyString(), anyString(), anyLong(), anyList()))
        .thenAnswer(call -> java.util.UUID.randomUUID().toString());
    when(sandboxService.validateSample(any(), any(), anyString())).thenAnswer(call -> call.getArgument(0));
    when(python.executeFiles(anyString(), anyList(), anyInt(), anyString(), any(), any()))
        .thenAnswer(
            call -> {
              var result = new PythonExecuteResult();
              result.setResult("{\"answer\":[]}");
              if (failedTest) result.setError("fixture failure");
              return result;
            });
    var permissionLookup = mock(DataPermissionLookup.class);
    var permission = new io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission();
    permission.setFullData(true);
    when(permissionLookup.getDataPermission(anyString(), anyString())).thenReturn(permission);
    var actionTrials = new io.ontomato.dataengine.service.ActionTrialStore(jdbc, admin, null);
    actionTrials.initialize();
    operations =
        new GenerationOperations(
            store,
            admin,
            sandboxService,
            mock(WriteFunctionOperationService.class),
            python,
            grants, permissionLookup, identity, actionTrials);
    var ontology = mock(OntologyQueryService.class);
    when(ontology.rule(any())).thenReturn(Map.of("classDef", List.of()));
    org.springframework.test.util.ReflectionTestUtils.setField(operations, "ontology", ontology);
    org.springframework.test.util.ReflectionTestUtils.setField(operations, "executedQueries", new ExecutedQueryTracker());
    explanations = mock(FunctionCodeExplanationService.class);
    when(explanations.explainOneShotColumns(anyList(), anyList(), anySet(), any(), eq(owner.domainId()), anyString(), eq("en")))
        .thenReturn(JSONObject.of("schema", "ontomato.query-subgraph.v1", "queries", new JSONArray(),
            "nodes", new JSONArray(), "edges", new JSONArray(), "filters", new JSONArray()));
    org.springframework.test.util.ReflectionTestUtils.setField(operations, "explanations", explanations);
    org.springframework.test.util.ReflectionTestUtils.setField(operations, "actionAuthorization", actionAuthorization);
    runtime = mock(AgentRuntimeClient.class);
    when(runtime.ontologyUrl()).thenReturn("http://ontology.invalid");
    code = mock(RuntimeCodeClient.class);
    String skillDigest = "a".repeat(64);
    when(code.registerSkill()).thenReturn(new AgentRuntimeClient.SkillVersion(RuntimeCodeClient.SKILL, skillDigest));
    when(runtime.publishSkill(anyString(), anyMap(), anyList())).thenAnswer(
        call -> new AgentRuntimeClient.SkillVersion(call.getArgument(1), skillDigest));
    sessions = mock(SessionRegistryService.class);
    when(sessions.getNodeId()).thenReturn("fixture-node");
    var callers = mock(AgentCaller.class);
    var channel = mock(AgentChannelRuns.class);
    when(callers.ownerContext(any(), any(), anyString(), anyLong())).thenAnswer(call ->
        new OntologyAgentAccess.Context(call.getArgument(0), call.getArgument(1), null, null, call.getArgument(2), call.getArgument(3), null));
    var admission = new org.springframework.beans.factory.support.DefaultListableBeanFactory();
    admission.registerSingleton("callers", callers);
    admission.registerSingleton("channel", channel);
    var models = mock(OntologyAgentModelSettings.class);
    when(models.selection(anyString(), anyString())).thenReturn(JSONObject.of("modelId", null));
    generation =
        new OntologyGenerationService(
            store,
            runtime,
            new OntologyAgentDefinitions(runtime, code, models),
            grants,
            sessions,
            operations,
            code, permissionLookup, admission.getBeanProvider(AgentCaller.class), admission.getBeanProvider(AgentChannelRuns.class));
    when(channel.send(anyString(), anyString(), anyString(), any(), any(), any(), nullable(String.class), eq(false), eq(false))).thenAnswer(call -> {
      String agent = call.getArgument(0), sid = call.getArgument(1), rid = call.getArgument(2);
      var prepared = generation.prepare(sid, rid, OntologyGenerationService.kindForAgent(agent), call.getArgument(3), call.getArgument(4), call.getArgument(5));
      return runtime.json(owner.domainId(), rid, "/v1/sessions/" + sid + "/runs", "POST", prepared, rid);
    });
    when(runtime.json(any(), anyString(), anyString(), anyString(), any(), any()))
        .thenAnswer(
            call -> {
              String path = call.getArgument(2);
              if (path.matches("/v1/sessions/[^/]+/runs")) {
                session = path.split("/")[3];
                run = call.getArgument(5);
                JSONObject request = call.getArgument(4);
                assertFalse(request.containsKey("environment"));
                var callbacks = request.getJSONObject("businessCallbacks");
                var generationCallback = callbacks.getJSONObject("generation");
                assertEquals("tk", generationCallback.getString("credentialHeader"));
                assertEquals("/ontology/ai/generation", generationCallback.getString("pathPrefix"));
                String token = generationCallback.getString("credential");
                assertEquals(
                    owner.domainId(),
                    grants
                        .verifyRequest(token, run, "GET", "/ontology/ai/generation/runtime-context")
                        .getString("domainId"));
                operations.test(run, owner, testBody(source, new JSONArray()));
              }
              if (path.contains("/artifacts?")) {
                String name =
                    java.net.URLDecoder.decode(
                        path.substring(path.indexOf("path=") + 5), StandardCharsets.UTF_8);
                String id = UUID.randomUUID().toString();
                files.put(
                    id,
                    name.equals("outputs/result.json")
                        ? "{\"filePaths\":[\"outputs/main.py\"],\"parameters\":[],\"columnLabels\":{},\"name\":\"fixture\",\"logic\":\"fixture\"}"
                        : source);
                return JSONObject.of(
                    "artifacts",
                    List.of(
                        JSONObject.of(
                            "id",
                            id,
                            "runId",
                            inherited ? UUID.randomUUID().toString() : run,
                            "sessionId",
                            session,
                            "path",
                            name)));
              }
              return new JSONObject();
            });
    when(runtime.run(anyString(), anyString()))
        .thenAnswer(
            call ->
                JSONObject.of(
                    "run",
                    JSONObject.of(
                        "id", run, "sessionId", session, "status", "stopped", "stopReason", stop)));
    when(runtime.status(anyString(), anyString()))
        .thenAnswer(call -> runtime.run(call.getArgument(0), call.getArgument(1)).getJSONObject("run"));
    when(runtime.waitStopped(anyString(), anyString(), org.mockito.ArgumentMatchers.anyLong()))
        .thenAnswer(call -> runtime.run(call.getArgument(0), call.getArgument(1)).getJSONObject("run"));
    when(runtime.bytes(anyString(), anyString(), anyString()))
        .thenAnswer(
            call ->
                files
                    .get(((String) call.getArgument(2)).split("/")[3])
                    .getBytes(StandardCharsets.UTF_8));
  }

  @AfterEach
  void cleanup() throws Exception {
    if (schema != null)
      try (var connection = DriverManager.getConnection(jdbcUrl, username, password);
          var statement = connection.createStatement()) {
        statement.execute("DROP SCHEMA " + schema + " CASCADE");
      }
  }

  OntologyGenerationService.Generation generate() {
    return OntologyGenerationService.asOwner(
        user,
        () ->
            generation.generateMetricView(
                UUID.randomUUID().toString(), "Fixture task", "en", owner.domainId()));
  }

  @Test
  void consumesOnlyTheTestedImmutableSourceAndSettlesOnce() {
    try (var result = generate()) {
      assertEquals(source, result.result().getJSONArray("files").getJSONObject(0).getString("content"));
      var writes = new AtomicInteger();
      assertEquals(1, result.settle(writes::incrementAndGet));
      assertThrows(AgentHttpException.class, () -> result.settle(writes::incrementAndGet));
      assertEquals(1, writes.get());
    }
  }

  @Test
  void cancellationBetweenRuntimeCompletionAndSaveRejectsSettlement() {
    try (var result = generate()) {
      store.closeRun(session, run, owner);
      var writes = new AtomicInteger();
      assertThrows(AgentHttpException.class, () -> result.settle(writes::incrementAndGet));
      assertEquals(0, writes.get());
    }
  }

  @Test
  void rejectsInheritedFilesAndUnsuccessfulBusinessTests() {
    inherited = true;
    assertThrows(IllegalStateException.class, this::generate);
    inherited = false;
    failedTest = true;
    assertThrows(IllegalStateException.class, this::generate);
  }

  @Test
  void abortedAndErroredRunsCannotDeliverFiles() throws Exception {
    for (String reason : List.of("aborted", "error", "cancelled")) {
      stop = reason;
      assertThrows(IllegalStateException.class, this::generate);
    }
    verify(runtime, never()).bytes(anyString(), anyString(), anyString());
  }

  @Test
  void receiptBindsFilesParametersAndOperation() throws Exception {
    var ids = generation.open("metric", UUID.randomUUID().toString(), null, owner, true);
    String run = ids.getString("runId");
    operations.test(run, owner, testBody(source, new JSONArray()));
    assertDoesNotThrow(() -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source), List.of()));
    assertThrows(
        AgentHttpException.class,
        () -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source + "# changed"), List.of()));
    var extraParam = new Parameter();
    extraParam.setName("different");
    extraParam.setType(Parameter.TYPE_STRING);
    extraParam.setValue("x");
    assertThrows(
        AgentHttpException.class,
        () -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source), List.of(extraParam)));
    assertThrows(
        AgentHttpException.class,
        () -> operations.requireFileTest(run, "action", owner.domainId(), functionFiles(source), List.of()));
    assertThrows(
        AgentHttpException.class,
        () ->
            operations.prepare(
                run,
                owner,
                JSONObject.of("objDatas", new JSONArray(), "relDatas", new JSONArray())));
    assertThrows(
        AgentHttpException.class,
        () -> operations.source(run, new Owner("other", owner.domainId())));
    generation.close(ids.getString("sessionId"), run, owner);
    assertThrows(AgentHttpException.class, () -> operations.test(run, owner, testBody(source, new JSONArray())));
    verify(code).closeIntent(eq(owner.domainId()), anyString());
  }

  @Test
  void readsIndividualPackageFilesAndPreservesSingleTextSource() {
    var packageSource = JSONArray.of(JSONObject.of("path", "main.py", "content", source),
        JSONObject.of("path", "helpers.py", "content", "X = 1\n"));
    String run = generation.open("explain", UUID.randomUUID().toString(), packageSource.toJSONString(), owner, true)
        .getString("runId");
    var helper = operations.source(run, owner, "helpers.py");
    assertEquals("X = 1\n", helper.getString("source"));
    assertEquals(1, helper.getJSONArray("files").getJSONObject(1).getIntValue("lines"));
    assertEquals(packageSource, JSON.parseArray(operations.source(run, owner, null).getString("source")));
    assertEquals(404, assertThrows(AgentHttpException.class, () -> operations.source(run, owner, "no.py")).status());

    String legacy = generation.open("explain", UUID.randomUUID().toString(), source, owner, true).getString("runId");
    assertEquals(source, operations.source(legacy, owner, null).getString("source"));
  }

  @Test
  void deterministicEvidenceUsesTheOwnerBoundSettledGenerationContract() {
    var payload = JSONObject.of("codeSegments", JSONArray.of(JSONObject.of("file", "main.py")));
    String reference = generation.recordDeterministicExplanation(owner, "[]", "digest", 2, payload);
    assertEquals(payload, generation.explanationEvidence(reference, owner).getJSONObject("acceptedResult"));
    assertEquals(404, assertThrows(AgentHttpException.class,
        () -> generation.explanationEvidence(reference, new Owner("someone-else", owner.domainId()))).status());
    verifyNoInteractions(runtime);
  }

  @Test
  void acceptsFileTestWithoutAManifestAndBindsReceiptToHelperContent() throws Exception {
    when(explanations.explainOneShotColumns(anyList(), anyList(), eq(Set.of("value")), isNull(),
        eq(owner.domainId()), anyString(), eq("en"))).thenReturn(
        FunctionPackage.toSourceAnalysis(JSONArray.of(JSONObject.of(
            "key", "value", "transform", "Return a constant", "sources", new JSONArray())), null, List.of()));
    when(python.executeFiles(anyString(), anyList(), anyInt(), anyString(), any(), any())).thenAnswer(call -> {
      var output = new PythonExecuteResult();
      output.setResult("{\"answer\":[{\"value\":1}]}");
      return output;
    });
    String run = generation.open("metric", UUID.randomUUID().toString(), null, owner, true).getString("runId");
    var packageFiles = JSONArray.of(JSONObject.of("path", "main.py", "content", source),
        JSONObject.of("path", "helpers.py", "content", "X = 1\n"));
    var permission = new io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission();
    permission.setFullData(true);
    var window = operations.external(run, owner, "metric",
        new QueryAccessService.Access(user, permission, null, null, null));
    operations.test(window, JSONObject.of("files", packageFiles));
    var testFiles = FunctionPackage.parseFilesInput(packageFiles);
    var receipt = operations.requireTest(run, "metric",
        GenerationOperations.readFileDigest(testFiles, List.of(), new JSONObject()), window.evidenceScope());
    assertNotNull(receipt.executionId());

    packageFiles.getJSONObject(1).put("content", "X = 2\n");
    var changed = GenerationOperations.readFileDigest(FunctionPackage.parseFilesInput(packageFiles),
        List.of(), new JSONObject());
    assertThrows(AgentHttpException.class, () -> operations.requireTest(run, "metric", changed, window.evidenceScope()));
  }

  @Test
  void numericModelDefaultsPassTestingAndAdoptionWithoutAnotherModelRound() throws Exception {
    var ids = generation.open("metric", UUID.randomUUID().toString(), null, owner, true);
    String run = ids.getString("runId");
    var defs = JSONArray.of(JSONObject.of("name", "limit", "type", "TYPE_NUMBER", "value", "25"));
    operations.test(run, owner, testBody(source, defs));
    var values = org.mockito.ArgumentCaptor.forClass(JSONObject.class);
    verify(python, times(1)).executeFiles(anyString(), anyList(), anyInt(), anyString(), any(), values.capture());
    assertInstanceOf(Number.class, values.getValue().get("limit"));
    assertEquals(25, values.getValue().getIntValue("limit"));
    var normalized = operations.actionParameters(owner.domainId(), defs);
    assertDoesNotThrow(() -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source), normalized));
    generation.close(ids.getString("sessionId"), run, owner);
  }

  @Test
  void descriptionChangesDoNotInvalidateTheBusinessTestReceipt() throws Exception {
    var ids = generation.open("metric", UUID.randomUUID().toString(), null, owner, true);
    String run = ids.getString("runId");
    operations.test(
        run,
        owner,
        testBody(source, JSONArray.of(
            JSONObject.of("name", "limit", "type", "TYPE_NUMBER", "value", 10, "description", "size"))));
    var described = operations.actionParameters(owner.domainId(), JSONArray.of(
        JSONObject.of("name", "limit", "type", "TYPE_NUMBER", "value", 10, "description", "maximum size")));
    assertDoesNotThrow(
        () -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source), described));
    var changedValue = operations.actionParameters(owner.domainId(), JSONArray.of(
        JSONObject.of("name", "limit", "type", "TYPE_NUMBER", "value", 20, "description", "size")));
    assertThrows(
        AgentHttpException.class,
        () -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source), changedValue));
    var changedType = operations.actionParameters(owner.domainId(), JSONArray.of(
        JSONObject.of("name", "limit", "type", "TYPE_STRING", "value", "10", "description", "size")));
    assertThrows(
        AgentHttpException.class,
        () -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source), changedType));
    var missing =
        assertThrows(
            AgentHttpException.class,
            () -> operations.requireFileTest(run, "metric", owner.domainId(), functionFiles(source + "# untested"), described));
    assertEquals(400, missing.status());
    assertTrue(missing.getMessage().contains("business test"));
    generation.close(ids.getString("sessionId"), run, owner);
  }

  @Test
  void readAccessCannotAllocateOrContinueAWriteSandbox() throws Exception {
    var denied = new io.ontomato.dataengine.service.authorization.ActionAuthorization.Denied(
        "CREATE_FORBIDDEN", "Action create permission is required");
    doThrow(denied).when(actionAuthorization).requireCreate(any());
    assertThrows(AgentHttpException.class,
        () -> generation.open("action", UUID.randomUUID().toString(), null, owner, true));
    verifyNoInteractions(sandboxService, python);
    doNothing().when(actionAuthorization).requireCreate(any());
    var opened = generation.open("action", UUID.randomUUID().toString(), null, owner, true);
    verifyNoInteractions(sandboxService);
    doThrow(denied).when(actionAuthorization).requireCreate(any());
    assertThrows(AgentHttpException.class, () -> operations.test(opened.getString("runId"), owner,
        testBody(source, new JSONArray())));
    verifyNoInteractions(python);
    generation.close(opened.getString("sessionId"), opened.getString("runId"), owner);
  }

  @Test
  void generationCredentialAllowsOwnerQueriesButCannotBecomeUserOrWriteAuthorization() {
    String run = UUID.randomUUID().toString();
    String token =
        grants.issue(
            owner.userId(),
            owner.domainId(),
            "ontology-generation",
            run,
            System.currentTimeMillis() + 60000,
            List.of(),
            null);
    assertDoesNotThrow(() -> grants.verifyRequest(token, run, "GET", "/ontology/ai/generation/runtime-context"));
    assertDoesNotThrow(
        () -> grants.verifyRequest(token, run, "GET", "/ontology/ai/generation/" + run + "/source"));
    var readClaims = grants.verifyRequest(token, run, "GET", "/ontology/query/overview");
    assertEquals(owner.userId(), readClaims.getString("userId"));
    assertEquals(owner.domainId(), readClaims.getString("domainId"));
    for (String path :
        List.of(
            "/businessConfig/saveModelSettings",
            "/action/save",
            "/writeFunctionOperation/createObject",
            "/ontology/ai/generation/" + UUID.randomUUID() + "/source"))
      assertThrows(
          org.springframework.web.server.ResponseStatusException.class,
          () -> grants.verifyRequest(token, run, path.endsWith("/source") ? "GET" : "POST", path));
    grants.revoke(owner.domainId(), run);
    assertThrows(
        org.springframework.web.server.ResponseStatusException.class,
        () -> grants.verifyRequest(token, run, "GET", "/ontology/ai/generation/runtime-context"));
  }
}
