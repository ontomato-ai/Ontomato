package io.ontomato.dataengine.dataAdapter;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.alibaba.fastjson2.*;
import com.sun.net.httpserver.HttpServer;
import io.ontomato.dataengine.service.*;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationStore;
import io.ontomato.dataengine.service.authorization.AuthorizationSubjects;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.RoleResolution;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.service.authorization.ManagementOperations;
import io.ontomato.dataengine.service.impl.*;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.dao.*;
import io.ontomato.dataengine.bean.VectorResource;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.controller.WriteFunctionOperationController;
import java.net.*;
import java.net.http.*;
import java.nio.file.*;
import java.time.Duration;
import java.util.*;
import org.junit.jupiter.api.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.*;

/**
 * Real runtime/Python/Java/PostgreSQL proof of the action-trial sandbox: writes land in the
 * sandbox, reads after writes see them there, and the live tables never change. Identity and
 * metadata fixtures are local test inputs. Vector ingestion is excluded because CI has no
 * embedding service.
 */
class ActionTrialPostgresIntegrationTest {
 @Test
 void sandboxQueryKeepsVectorRankAndAddsRowPermissionAfterTimeConversion() throws Exception {
   var definitions = JSONArray.of(JSONObject.of("className", "/Employee", "attrs", JSONArray.of(
       JSONObject.of("name", "id", "type", "string", "primaryKey", true),
       JSONObject.of("name", "hired", "type", "date"),
       JSONObject.of("name", "profile", "type", "vector"))));
   var rule = JSONObject.of("classDef", definitions);
   var adapter = spy(new PostgreAdapter(new DataAdapterConnection(), rule));
   doReturn(true).when(adapter).timeConditionsAsEpochMillis();
   doReturn(TimeZone.getTimeZone("UTC")).when(adapter).timeConditionZone();
   var sandbox = new SandboxTarget("sample", "dep001", "sample",
       Map.of("/Employee", "sandbox_employee"), Map.of(),
       Map.of(SandboxTarget.vectorKey("/Employee", "profile"), "sandbox_profile"));
   adapter.forSandbox(sandbox);

   var query = JSON.parseObject("""
       {"answer":{"steps":[{
         "graph":{"patterns":[{"objects":[{"idx":0,"variable":"e","class":"Employee",
           "conditions":{"properties":{"operator":"logic","and":[{"field":"hired","operator":">=","value":"2026-01-01"}]}}}]}]},
         "output":{"to_user":true,"fields":[{"variable":"e","field":"profile","query":"engineer","topK":2,"as":"profile"}]}
       }]}}
       """);
   var permission = new UserDataPermission();
   permission.addRowPermission("member", "/Employee",
       "{\"operator\":\"logic\",\"and\":[{\"field\":\"hired\",\"operator\":\"<\",\"value\":\"2027-01-01\"}]}");
   var vectors = mock(VectorResourceDao.class);
   var nearest = new VectorResource();
   nearest.setObjectId("a");
   nearest.setPath("nearest.txt");
   var second = new VectorResource();
   second.setObjectId("b");
   second.setPath("second.txt");
   when(vectors.find("engineer", 2, "sandbox_employee", "profile", "contract", "sandbox_profile"))
       .thenReturn(List.of(nearest, second));

   var executed = org.mockito.ArgumentCaptor.forClass(String.class);
   doReturn("""
       [{"answer":[{"profile":[{"path":"second.txt"}]},{"profile":[{"path":"nearest.txt"}]}]}]
       """).when(adapter).executeDsl(executed.capture(), isNull(), eq(DslExecutionMode.OPTIMIZED), anyList());
   var config = new io.ontomato.dataengine.config.DataRagConfig();
   config.setCardBaseUrl("http://fixture");
   var result = JSONObject.from(adapter.query(query, "sample", "contract", vectors, config, permission));
   var data = result.getJSONArray("data").getJSONObject(0).getJSONArray("answer");
   assertTrue(data.getJSONObject(0).getJSONArray("profile").getJSONObject(0).getString("path").endsWith("/nearest.txt"));
   assertTrue(data.getJSONObject(1).getJSONArray("profile").getJSONObject(0).getString("path").endsWith("/second.txt"));

   var step = JSON.parseArray(executed.getValue()).getJSONObject(0).getJSONObject("answer")
       .getJSONArray("steps").getJSONObject(0);
   var object = step.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0)
       .getJSONArray("objects").getJSONObject(0);
   assertEquals("sandbox_employee", object.getString("class"));
   assertNull(step.getJSONObject("output").getJSONArray("fields").getJSONObject(0).get("query"));
   var predicates = object.getJSONObject("conditions").getJSONObject("properties").toJSONString();
   assertTrue(predicates.contains("1767225600000"), predicates);
   assertTrue(predicates.contains("2027-01-01"), predicates);
   assertTrue(predicates.contains("\"operator\":\"in\""), predicates);
 }

 @Test @Timeout(120)
 void trialWritesReadBackAndNeverTouchLive() throws Exception {
   String database=Objects.requireNonNull(System.getenv("RUNTIME_TEST_DATABASE_URL"));
   URI db=URI.create(database); String[] account=db.getUserInfo().split(":",2);
   String jdbcUrl="jdbc:postgresql://"+db.getHost()+":"+db.getPort()+db.getPath();
   var adminDb=new JdbcTemplate(new DriverManagerDataSource(jdbcUrl,account[0],account[1]));
   String schema="action_trial_"+UUID.randomUUID().toString().replace("-","");
   adminDb.execute("CREATE SCHEMA "+schema);
   Path root=Path.of("../../..").toRealPath(),scratch=Files.createTempDirectory("action-trial-runtime-"),log=scratch.resolve("runtime.log");
   Process runtimeProcess=null;HttpServer ontologyHttp=null;
   try {
    var jdbc=new JdbcTemplate(new DriverManagerDataSource(jdbcUrl+"?currentSchema="+schema+",public",account[0],account[1]));
    jdbc.execute("CREATE EXTENSION IF NOT EXISTS vector");
    var permission=new UserDataPermission();permission.setFullData(true);
    var owner=new QueryAccessService.GrantUser("builder","contract");
    var identity=mock(IdentityService.class);
    when(identity.getCurrentCredentialExpiresAt()).thenReturn(null);
    when(identity.getCurrentUser()).thenReturn(owner);when(identity.getCurrentUserDataPermission()).thenReturn(permission);
    var config=new BusinessConfig();config.setDataAdapter("postgresql");
    var configs=mock(BusinessConfigService.class);when(configs.get("contract")).thenReturn(config);
    var rule=JSON.parseObject(Files.readString(Path.of("../../data-engine-core/src/test/resources/agent-contracts/ontology.json")));
    var rules=mock(JSONRuleDao.class);when(rules.query("contract")).thenAnswer(call->JSON.parseObject(rule.toJSONString()));
    var connection=new DataAdapterConnection();connection.put("url",jdbcUrl+"?currentSchema="+schema+",public");connection.put("user",account[0]);connection.put("password",account[1]);
    // Persisted enterprise connections can include an unset optional field.
    connection.put("company",null);
    config.getDataAdapterConnections().put("postgresql",connection);
    var adapter=new PostgreAdapter(connection,rule);
    var queryConfig=new io.ontomato.dataengine.config.DataRagConfig();queryConfig.setDslMightTimeFormats(new String[0]);
    var registry=new DataAdapterRegistry(List.of(new PostgreAdapterProvider(),new GaussDBAdapterProvider()),queryConfig);
    var vectors=new VectorResourceDao();ReflectionTestUtils.setField(vectors,"jdbcTemplate",jdbc);
    var writes=new WriteFunctionOperationServiceImpl();
    ReflectionTestUtils.setField(writes,"dataRagConfig",queryConfig);
    ReflectionTestUtils.setField(writes,"jsonRuleDao",rules);ReflectionTestUtils.setField(writes,"dataAdapterRegistry",registry);ReflectionTestUtils.setField(writes,"businessConfigService",configs);ReflectionTestUtils.setField(writes,"vectorResourceDao",vectors);
    var grants=new QueryGrantService(jdbc,"fixture-signing",new WorkbenchServiceAuthentication("fixture-service"));grants.initialize();
    var runtimeProxy=mock(RuntimeCodeClient.class);
    var deployment=mock(SandboxDeployment.class);
    when(deployment.tag()).thenReturn("dep001");
    var locks=new java.util.concurrent.locks.ReentrantReadWriteLock();
    when(deployment.operationLock()).thenReturn(locks.readLock());
    when(deployment.scanLock()).thenReturn(locks.writeLock());
    jdbc.execute("CREATE TABLE business_config (id text PRIMARY KEY)");
    jdbc.update("INSERT INTO business_config VALUES ('contract')");
    var sandboxes=spy(new DataSandboxService(jdbc,identity,rules,configs,grants,runtimeProxy,deployment));
    ReflectionTestUtils.setField(sandboxes,"dataAdapterRegistry",registry);
    ReflectionTestUtils.setField(sandboxes,"vectorResourceDao",vectors);
    ReflectionTestUtils.setField(sandboxes,"writes",writes);
    sandboxes.initialize();
    ReflectionTestUtils.setField(grants,"contexts",sandboxes);
    ReflectionTestUtils.setField(writes,"dataSandboxes",sandboxes);
    var admin=mock(AdminService.class);when(admin.getJSONRule("contract")).thenAnswer(call->JSON.parseObject(rule.toJSONString()));
    var ontology=new OntologyQueryService(admin,null,null,null);ReflectionTestUtils.setField(ontology,"writes",writes);ReflectionTestUtils.setField(ontology,"grants",grants);ReflectionTestUtils.setField(ontology,"executedQueries",new ExecutedQueryTracker());
    var http=new WriteFunctionOperationController();ReflectionTestUtils.setField(http,"jsonRuleDao",rules);ReflectionTestUtils.setField(http,"writeFunctionOperationService",writes);
    ontologyHttp=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
    ontologyHttp.createContext("/",exchange->{
      try {
        var claims=grants.verifyRequest(exchange.getRequestHeaders().getFirst("tk"),exchange.getRequestHeaders().getFirst("X-Ontomato-Run-Id"),exchange.getRequestMethod(),exchange.getRequestURI().getPath());
        var request=new MockHttpServletRequest();request.setAttribute(QueryGrantService.ATTRIBUTE,claims);RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(request));
        var body=JSON.parseObject(exchange.getRequestBody().readAllBytes());
        Object result=switch(exchange.getRequestURI().getPath()) {
          case "/writeFunctionOperation/update"->http.update(body);
          case "/writeFunctionOperation/delete"->http.delete(body);
          case "/writeFunctionOperation/createEdge"->http.createEdge(body);
          case "/writeFunctionOperation/deleteEdge"->http.deleteEdge(body);
          case "/ontology/query/execute-dsl"->ontology.execute(body.getJSONObject("dsl"),new QueryAccessService.Access(owner,permission,claims,exchange.getRequestHeaders().getFirst("tk"),claims.getLong("expiresAt")));
          default->throw new IllegalArgumentException("Unexpected endpoint");
        };
        byte[] bytes=JSON.toJSONBytes(result);exchange.sendResponseHeaders(200,bytes.length);exchange.getResponseBody().write(bytes);
      } catch(Exception failure) {byte[] bytes=JSON.toJSONBytes(JSONObject.of("error",failure.toString()));exchange.sendResponseHeaders(422,bytes.length);exchange.getResponseBody().write(bytes);}
      finally{RequestContextHolder.resetRequestAttributes();exchange.close();}
    });ontologyHttp.start();
    String ontologyUrl="http://127.0.0.1:"+ontologyHttp.getAddress().getPort();
      int port;
      try (var socket = new ServerSocket(0)) {
        port = socket.getLocalPort();
      }
      String runtimeUrl = "http://127.0.0.1:" + port;
      var builder =
          new ProcessBuilder(
                  "node",
                  "--import",
                  root.resolve("packages/agent-runtime/node_modules/tsx/dist/loader.mjs")
                      .toString(),
                  root.resolve("apps/agent-runtime/src/index.ts").toString())
              .directory(root.toFile());
      var env = builder.environment();
      env.clear();
      env.put("ONTOMATO_MODEL_RUNTIME_TOKEN", "fixture-runtime-token");
      for (String name : List.of("PATH", "SystemRoot", "WINDIR"))
        if (System.getenv(name) != null) env.put(name, System.getenv(name));
      Path emptyEnv = scratch.resolve("empty.env");
      Files.writeString(emptyEnv, "");
      env.putAll(
          Map.of(
              "NODE_ENV",
              "test",
              "DOTENV_CONFIG_PATH",
              emptyEnv.toString(),
              "AGENT_RUNTIME_PORT",
              String.valueOf(port),
              "AGENT_RUNTIME_ROOT",
              scratch.resolve("data").toString(),
              "AGENT_RUNTIME_DATABASE",
              db.getPath().substring(1),
              "AGENT_RUNTIME_SCHEMA",
              schema + "_runtime"));
      env.putAll(
          Map.of(
              "POSTGRES_HOST",
              db.getHost(),
              "POSTGRES_PORT",
              String.valueOf(db.getPort()),
              "POSTGRES_USER",
              account[0],
              "POSTGRES_PASSWORD",
              account[1],
              "AGENT_RUNTIME_HOSTS",
              "[{\"id\":\"ontology\",\"token\":\"fixture-host\",\"providers\":[\"ontology\"],\"publishProviders\":[\"ontology\"]}]"));
      runtimeProcess = builder.redirectErrorStream(true).redirectOutput(log.toFile()).start();
      var client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(1)).build();
      boolean ready = false;
      for (int i = 0; i < 100 && runtimeProcess.isAlive(); i++) {
        try {
          ready =
              client
                      .send(
                          HttpRequest.newBuilder(URI.create(runtimeUrl + "/health"))
                              .timeout(Duration.ofSeconds(1))
                              .build(),
                          HttpResponse.BodyHandlers.discarding())
                      .statusCode()
                  == 200;
        } catch (Exception ignored) {
        }
        if (ready) break;
        Thread.sleep(100);
      }
      assertTrue(
          ready,
          () -> {
            try {
              return Files.readString(log);
            } catch (Exception e) {
              return e.toString();
            }
          });
      var entrance = new BackendSessionEntrance();
      ReflectionTestUtils.setField(
          entrance, "sessionRegistryService", mock(SessionRegistryService.class));
      entrance.publishInstance();
      var python =
          new PythonExecuteServiceImpl(
              new RuntimeCodeClient(
                  new io.ontomato.dataengine.service.agent.AgentRuntimeClient(
                      runtimeUrl, "fixture-host", ontologyUrl)),
              grants);

      ReflectionTestUtils.setField(sandboxes,"runtime",new RuntimeCodeClient(new io.ontomato.dataengine.service.agent.AgentRuntimeClient(runtimeUrl,"fixture-host",ontologyUrl)));
      var programs=new ABCProgramServiceImpl();ReflectionTestUtils.setField(programs,"pythonExecuteService",python);ReflectionTestUtils.setField(programs,"ontology",ontology);
      var sample=JSON.parseObject(Files.readString(Path.of("../../data-engine-core/src/test/resources/agent-contracts/sample.json")));
      // The external embedding service is absent: prove the object/relationship subset explicitly.
      sample.put("vectorDatas",new JSONArray());
      adapter.createClass("",rule.getJSONArray("classDef").getJSONObject(0));
      jdbc.execute("INSERT INTO contract_person(id,name,age) VALUES('contract-person-1','real',7)");
      List<String> sampleClasses = sample.getJSONArray("objDatas").toJavaList(JSONObject.class).stream()
          .map(item -> item.getString("className")).distinct().toList();
      long expiresAt = System.currentTimeMillis() + 3_600_000;
      String id = openTrial(sandboxes, sample, sampleClasses, expiresAt);
      var target = sandboxes.requireActionTrial(id, "builder", "contract");
      var vectorTables = sandboxes.resolveTarget(id).vectorTables().values();
      assertTrue(vectorTables.stream().allMatch(name -> name.matches("ot_sb_[a-z0-9]{6}_[a-z0-9]{8}_v[0-9]{2,}")), vectorTables.toString());
      assertTrue(vectorTables.stream().allMatch(name -> name.length() <= 63), "Short internal sandbox names must avoid identifier truncation");
      assertEquals("contract-group-1",jdbc.queryForObject("SELECT group_id FROM "+sandboxes.resolveTarget(id).classTable("contract_person")+" WHERE id='contract-person-1'",String.class));
      var function=JSON.parseArray(Files.readString(Path.of("../../data-engine-core/src/test/resources/agent-contracts/actions.json"))).getJSONObject(0).getJSONObject("function").to(Function.class);function.setDomainId("contract");
      function.getParameters().get(0).setValue("contract-person-1");function.getParameters().get(1).setValue(99);
      var action=JSON.parseArray(Files.readString(Path.of("../../data-engine-core/src/test/resources/agent-contracts/actions.json"))).getJSONObject(0).to(io.ontomato.dataengine.bean.action.Action.class);
      action.setDomainId("contract");action.setFunction(function);
      action.setTarget(new io.ontomato.dataengine.bean.action.ActionTarget("contract_person", "id"));
      var actions=spy(new ActionServiceImpl());doReturn(action).when(actions).queryById(action.getId());
      ReflectionTestUtils.setField(actions,"abcProgramService",programs);
      var actionGrants = mock(io.ontomato.dataengine.service.authorization.ActionAuthorization.class);
      when(actionGrants.requireExecution(any(), any(), any(), any())).thenReturn(CapabilityGrantLookup.Admission.ALL);
      ReflectionTestUtils.setField(actions, "authorization", actionGrants);
      ReflectionTestUtils.setField(actions, "queries", ontology);
      ReflectionTestUtils.setField(actions, "preconditions", new ActionPreconditionService(mock(DslService.class), admin, ontology));
      ReflectionTestUtils.setField(actions, "identitySnapshots", (IdentitySnapshotLookup) (actor, domain) -> JSONObject.of("principalId", actor.getId()));
      ReflectionTestUtils.setField(actions, "workflowRuns", mock(WorkflowRunResolver.class));
      var result=actions.execute(action.getId(),JSONObject.of("id","contract-person-1","age",99),"en",owner,permission,1,target);
      assertNull(result.getError());
      assertEquals(99,jdbc.queryForObject("SELECT age FROM "+sandboxes.resolveTarget(id).classTable("contract_person")+" WHERE id='contract-person-1'",Integer.class));
      assertEquals(22,jdbc.queryForObject("SELECT age FROM "+sandboxes.resolveTarget(id).classTable("contract_person")+" WHERE id='contract-person-2'",Integer.class));
      assertEquals(7,jdbc.queryForObject("SELECT age FROM contract_person WHERE id='contract-person-1'",Integer.class));
      var query=JSON.parseObject("{\"answer\":{\"steps\":[{\"graph\":{\"patterns\":[{\"objects\":[{\"idx\":0,\"variable\":\"p\",\"class\":\"contract_person\"}]}]},\"output\":{\"to_user\":true,\"fields\":[{\"variable\":\"p\",\"field\":\"age\",\"as\":\"age\"}]}}]}}");
      var access=new QueryAccessService.Access(owner,permission,null,null,null).withTarget(target);
      var metrics=spy(new MetricViewServiceImpl());ReflectionTestUtils.setField(metrics,"abcProgramService",programs);ReflectionTestUtils.setField(metrics,"adminService",admin);
      ReflectionTestUtils.setField(metrics, "subjectValues", new SubjectValueResolver(mock(SubjectAttributeLookup.class)));
      var metricSubjects = mock(AuthorizationSubjects.class);
      when(metricSubjects.resolveRoles(owner.getDomainId(), owner.getId())).thenReturn(
          new RoleResolution(Set.of(), Set.of(), List.of(), Set.of(), Map.of(), false));
      var metricPolicies = mock(AuthorizationStore.class);
      when(metricPolicies.policies(owner.getDomainId(), Set.of())).thenReturn(List.of());
      var metricAuthorization = new AuthorizationService(metricSubjects, metricPolicies,
          new ManagementOperations(List.of()), mock(CapabilityGrantLookup.class), mock(DataPermissionLookup.class));
      ReflectionTestUtils.setField(metrics, "definitions", new CapabilityDefinitions(metricAuthorization, identity));
      @SuppressWarnings("unchecked")
      var classDefs = (List<Map<String, Object>>) ontology.rule(access).get("classDef");
      var dslFiles = FunctionPackage.accept(List.of(new io.ontomato.dataengine.bean.function.FunctionFile("query.json", query.toJSONString())), List.of(), "en");
      var read = FunctionPackageExecution.executeOneShot(UUID.randomUUID().toString(), dslFiles, new JSONObject(), JSONObject.of("age", "Age"), access, "en", 1, ontology, python, null, null);
      assertTrue(read.rows().stream().anyMatch(value -> JSONObject.from(value).getIntValue("age") == 99));
      var pyFiles = FunctionPackage.accept(List.of(
          new io.ontomato.dataengine.bean.function.FunctionFile("queries/employees.json", query.toJSONString()),
          new io.ontomato.dataengine.bean.function.FunctionFile("main.py",
              "# ontomato-python:2\nimport json\nfrom pathlib import Path\nfrom query_runtime import query\nrows=query(json.loads(Path('queries/employees.json').read_text(encoding='utf-8')))\nprint(json.dumps({'answer':[{'total':sum(row['age'] for row in rows)}]}))\n")),
          List.of(), "en");
      var threshold = new io.ontomato.dataengine.bean.function.Parameter();
      threshold.setName("threshold");
      threshold.setType(io.ontomato.dataengine.bean.function.Parameter.TYPE_NUMBER);
      threshold.setValue(20);
      var dslFn = new Function();
      dslFn.setDomainId("contract");
      dslFn.setOperation(Function.OPERATION_READ);
      dslFn.setFiles(dslFiles);
      dslFn.setParameters(List.of());
      var dslExp = FunctionPackage.buildPureDslExplanation(dslFiles, JSONObject.of("age", "Age"), classDefs, "en");
      dslFn.setCodeSegments(dslExp.codeSegments());
      dslFn.setBusinessMeaning(dslExp.businessMeaning());
      dslFn.setCodeHash(dslExp.codeHash());
      dslFn.setExplanationVersion(dslExp.explanationVersion());
      var dslReturns = new io.ontomato.dataengine.bean.function.ReturnDef();
      dslReturns.setColumnLabels(JSONObject.of("age", "Age"));
      dslReturns.setSourceAnalysis(dslExp.sourceAnalysis());
      dslFn.setReturnDef(dslReturns);

      var pyFn = new Function();
      pyFn.setDomainId("contract");
      pyFn.setOperation(Function.OPERATION_READ);
      pyFn.setFiles(pyFiles);
      pyFn.setParameters(List.of(threshold));
      pyFn.setCodeSegments(JSONArray.of(JSONObject.of("id", "s1", "file", "main.py", "kind", "QUERY", "title", "Sum ages", "codeRange", JSONObject.of("start", 1, "end", 6))));
      pyFn.setCodeHash(FunctionPackage.hash(pyFiles));
      pyFn.setExplanationVersion(Function.EXPLANATION_VERSION);
      var pyReturns = new io.ontomato.dataengine.bean.function.ReturnDef();
      pyReturns.setColumnLabels(JSONObject.of("total", "Total"));
      pyReturns.setSourceAnalysis(FunctionPackage.toSourceAnalysis(JSONArray.of(JSONObject.of(
          "key", "total", "transform", "SUM(age)", "sources",
          JSONArray.of(JSONObject.of("className", "contract_person", "attrName", "age", "use", "aggregate")))),
          JSONObject.of("total", "Total"), classDefs));
      pyFn.setReturnDef(pyReturns);

      read = FunctionPackageExecution.executeSaved(UUID.randomUUID().toString(), pyFn, JSONObject.of("threshold", 20), access, "en", 1, ontology, python);
      assertEquals(144, read.rows().getJSONObject(0).getIntValue("total"));
      for (var readFunction : List.of(dslFn, pyFn)) {
        var metric = new io.ontomato.dataengine.bean.metricView.MetricView();
        metric.setId("metric-test");
        metric.setDomainId("contract");
        metric.setStatus(io.ontomato.dataengine.bean.metricView.MetricView.STATUS_PUBLISHED);
        metric.setFunction(readFunction);
        metric.setBindings(new ArrayList<>());
        metric.setCreatedBy(owner.getId());
        doReturn(metric).when(metrics).queryById("metric-test", "contract");
        var values = MetricViewBindings.values(readFunction);
        assertNotNull(metrics.testExecute(metric, null, values, "en", owner, permission, 1, target)[0]);
        assertNotNull(metrics.execute("metric-test", null, values, null, "en", owner, permission, 1, target)[0]);
      }
      function.getReturnDef().setClassNames(List.of("contract_person", "contract_group"));
      function.setFiles(List.of(new io.ontomato.dataengine.bean.function.FunctionFile("main.py",
          "# ontomato-python:2\nfrom query_runtime import deleteEdge, createEdge\ndeleteEdge('person_group','contract_person','contract-person-1','contract_group','contract-group-1')\ncreateEdge('person_group','contract_person','contract-person-1','contract_group','contract-group-1')\n")));
      result = actions.execute(action.getId(), JSONObject.of("id", "contract-person-1", "age", 99), "en", owner, permission, 1, target); assertNull(result.getError());
      assertEquals("contract-group-1", jdbc.queryForObject("SELECT group_id FROM " + sandboxes.resolveTarget(id).classTable("contract_person") + " WHERE id='contract-person-1'", String.class));
      function.setFiles(List.of(new io.ontomato.dataengine.bean.function.FunctionFile("main.py",
          "# ontomato-python:2\nfrom query_runtime import delete\ndelete('contract_person',{'field':'id','operator':'=','value':'contract-person-1'})\n")));
      result=actions.execute(action.getId(),JSONObject.of("id","contract-person-1","age",99),"en",owner,permission,1,target);assertNull(result.getError());
      assertEquals(2,jdbc.queryForObject("SELECT count(*) FROM "+sandboxes.resolveTarget(id).classTable("contract_person")+"",Integer.class));
      var afterDelete=(JSONArray)metrics.execute("metric-test",null,JSONObject.of("threshold",20),null,"en",owner,permission,1,target)[0];
      assertEquals(45,afterDelete.getJSONObject(0).getIntValue("total"));
      assertEquals(7,jdbc.queryForObject("SELECT age FROM contract_person WHERE id='contract-person-1'",Integer.class));
      exerciseTrialLifecycle(sandboxes, config, jdbc, schema, sample, sampleClasses, id, target, grants, permission, programs, function);
      sandboxes.close(id, "contract");
      assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM information_schema.tables WHERE table_schema=? AND table_name LIKE ?",Integer.class,schema,sandboxes.resolveTarget(id).namespace()+"%"));
      String second = openTrial(sandboxes, sample, sampleClasses, expiresAt);
      var restored = sandboxes.requireActionTrial(second, "builder", "contract");
      assertEquals(21,jdbc.queryForObject("SELECT age FROM "+sandboxes.resolveTarget(second).classTable("contract_person")+" WHERE id='contract-person-1'",Integer.class));
      assertEquals(3,jdbc.queryForObject("SELECT count(*) FROM "+sandboxes.resolveTarget(second).classTable("contract_person")+"",Integer.class));
      assertEquals("contract-group-1",jdbc.queryForObject("SELECT group_id FROM "+sandboxes.resolveTarget(second).classTable("contract_person")+" WHERE id='contract-person-1'",String.class));
      sandboxes.close(second, "contract");
      assertEquals(0,jdbc.queryForObject("SELECT count(*) FROM information_schema.tables WHERE table_schema=? AND table_name LIKE ?",Integer.class,schema,sandboxes.resolveTarget(restored.sandboxId()).namespace()+"%"));
      assertEquals(7,jdbc.queryForObject("SELECT age FROM contract_person WHERE id='contract-person-1'",Integer.class));
   } finally {
    if(ontologyHttp!=null)ontologyHttp.stop(0);
    if(runtimeProcess!=null){runtimeProcess.destroy();runtimeProcess.waitFor(5,java.util.concurrent.TimeUnit.SECONDS);if(runtimeProcess.isAlive())runtimeProcess.destroyForcibly();}
    adminDb.execute("DROP SCHEMA "+schema+" CASCADE");adminDb.execute("DROP SCHEMA IF EXISTS "+schema+"_runtime CASCADE");
   }
 }

 /** Opens and prepares a sandbox exactly the way ActionTrialService does for a trial run: the sample is validated first. */
 private static String openTrial(DataSandboxService sandboxes, JSONObject sample, List<String> sampleClasses, long expiresAt) {
   JSONObject validated = sandboxes.validateSample(sample, Map.of(), "contract");
   String id = sandboxes.open("contract", "builder", "action-trial:" + UUID.randomUUID(), expiresAt, sampleClasses);
   if (!sampleClasses.isEmpty()) {
     sandboxes.replaceClasses(id, sampleClasses, validated, "contract");
     sandboxes.reset(id, "contract");
   }
   return id;
 }

 private void exerciseTrialLifecycle(DataSandboxService sandboxes, BusinessConfig config,
     JdbcTemplate jdbc, String schema, JSONObject sample, List<String> sampleClasses, String id, ExecutionTarget target,
     QueryGrantService grants, UserDataPermission permission, ABCProgramServiceImpl programs, Function function) throws Exception {
   expectCode("SANDBOX_NOT_FOUND", () -> sandboxes.requireActionTrial(UUID.randomUUID().toString(), "builder", "contract"));
   expectCode("SANDBOX_FORBIDDEN", () -> sandboxes.requireActionTrial(id, "other", "contract"));
   expectCode("SANDBOX_FORBIDDEN", () -> sandboxes.requireActionTrial(id, "builder", "other-domain"));
   jdbc.update("UPDATE data_sandboxes SET state='PREPARING' WHERE id=?", id);
   expectCode("SANDBOX_NOT_READY", () -> sandboxes.requireActionTrial(id, "builder", "contract"));
   jdbc.update("UPDATE data_sandboxes SET state='READY' WHERE id=?", id);
   int grantsBefore = jdbc.queryForObject("SELECT count(*) FROM query_runtime_grants WHERE context_id=?", Integer.class, id);
   var invalid=JSON.parseObject(JSON.toJSONString(function),Function.class);
   invalid.getReturnDef().setClassNames(List.of("outside"));
   expectCode("SANDBOX_FORBIDDEN",()->programs.execute(UUID.randomUUID().toString(),invalid,"builder",permission,target.sandboxId(),"en",1,"contract",new ABCProgramService.ExecutionContext(null, null, target)));
   var trialAccess = new QueryAccessService.Access(new QueryAccessService.GrantUser("builder", "contract"),
       permission, null, null, target.expiresAt(), target.classNames(), target);
   var outsideAccess = new QueryAccessService.Access(trialAccess.user(), permission, null, null,
       target.expiresAt(), List.of("outside"), target);
   expectCode("SANDBOX_FORBIDDEN", () -> grants.issueForTarget("user-read", UUID.randomUUID().toString(),
       target.expiresAt(), outsideAccess, new JSONObject()));
   assertEquals(grantsBefore,jdbc.queryForObject("SELECT count(*) FROM query_runtime_grants WHERE context_id=?",Integer.class,id));
   String grantRun=UUID.randomUUID().toString();
   String token=grants.issueForTarget("user-read", grantRun, target.expiresAt(), trialAccess, new JSONObject());
   var claims=JSON.parseObject(Base64.getUrlDecoder().decode(token.split("\\.")[1]));
   claims.put("classNames",new JSONArray());String emptyScope=signedClaims(claims);
   expectCode("This grant cannot call this operation",()->grants.verifyRequest(emptyScope, grantRun, "POST", "/ontology/query/execute-dsl"));
   claims.remove("contextId");String noContext=signedClaims(claims);
   expectCode("Invalid, expired or revoked query grant",()->grants.verifyRequest(noContext, grantRun, "POST", "/ontology/query/execute-dsl"));
   jdbc.update("UPDATE data_sandboxes SET expires_at=0 WHERE id=?",id);
   expectCode("SANDBOX_EXPIRED",()->sandboxes.requireActionTrial(id,"builder","contract"));
   expectCode("SANDBOX_EXPIRED",()->grants.verifyRequest(token, grantRun, "POST", "/ontology/query/execute-dsl"));
   // This protocol-only credential never started a runtime execution; remove its fixture row.
   jdbc.update("DELETE FROM query_runtime_grants WHERE run_id=?",grantRun);
   jdbc.update("UPDATE data_sandboxes SET expires_at=? WHERE id=?",System.currentTimeMillis()+3_600_000,id);
   System.out.println("ACTION_TRIAL_LIFECYCLE_PASS missing/forbidden-owner/forbidden-domain/not-ready/empty-scope/outside-scope/expired; rejected executions issued no grants; protocol-only grant fixture removed");
 }

 private static String signedClaims(JSONObject claims) throws Exception {
   String encoded=Base64.getUrlEncoder().withoutPadding().encodeToString(JSON.toJSONBytes(claims));
   var mac=javax.crypto.Mac.getInstance("HmacSHA256");mac.init(new javax.crypto.spec.SecretKeySpec("fixture-signing".getBytes(java.nio.charset.StandardCharsets.UTF_8),"HmacSHA256"));
   return "oq."+encoded+"."+Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(encoded.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
 }
 private static void expectCode(String code,org.junit.jupiter.api.function.Executable action) {
   var failure=assertThrows(org.springframework.web.server.ResponseStatusException.class,action);
   assertTrue(failure.getReason().contains(code),failure.toString());
 }
}
