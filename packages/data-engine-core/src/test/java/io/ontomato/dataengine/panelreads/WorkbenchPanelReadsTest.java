package io.ontomato.dataengine.panelreads;

import static org.hamcrest.Matchers.nullValue;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import com.alibaba.fastjson2.JSONObject;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.applications.ApplicationCatalog.PanelReadRegistration;
import io.ontomato.dataengine.applications.ApplicationPanelUse;
import io.ontomato.dataengine.applications.DefaultAgentTarget;
import io.ontomato.dataengine.bean.abcHarness.ABCHarnessProgramOutKeyRef;
import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.controller.ActionController;
import io.ontomato.dataengine.controller.AgentExecutionController;
import io.ontomato.dataengine.controller.AuthorizationPolicyGovernanceController;
import io.ontomato.dataengine.controller.OntologyModelPanelReads;
import io.ontomato.dataengine.controller.ObserveLogController;
import io.ontomato.dataengine.dao.SessionRegistryDao;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ObjectVisibilityRange;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.logging.ServiceLogFilter;
import io.ontomato.dataengine.logging.ServiceLogFormat;
import io.ontomato.dataengine.logging.ServiceLogStore;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.DataPermissionLookup;
import io.ontomato.dataengine.service.DataSandboxService;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.MetricParameterForms;
import io.ontomato.dataengine.service.MetricViewService;
import io.ontomato.dataengine.service.OntologyQueryService;
import io.ontomato.dataengine.service.QueryAccessService;
import io.ontomato.dataengine.service.QueryGrantService;
import io.ontomato.dataengine.service.QueryOutputService;
import io.ontomato.dataengine.service.OntologyModelException;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SubjectValueResolver;
import io.ontomato.dataengine.service.WorkbenchServiceAuthentication;
import io.ontomato.dataengine.service.agent.AgentExecutionScope;
import io.ontomato.dataengine.service.agent.OntologyAgentAccess;
import io.ontomato.dataengine.service.agent.OntologyAgentStore;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Decision;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Entry;
import io.ontomato.dataengine.service.authorization.AuthorizationService.ObjectAccess;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Kind;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.ObjectTarget;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.RoleResolution;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.identity.AgentExecutionIdentity;
import io.ontomato.dataengine.service.identity.AgentExecutionSettings;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Supplier;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;

class WorkbenchPanelReadsTest {
    private static final String FACT = """
        {"target":{"domainId":"d","kind":"PANEL","id":"panel"},"ownerFacts":{"state":"PUBLISHED"}}
        """;
    private static final PanelReadRegistration REGISTRATION = new PanelReadRegistration("app-a",
        new ApplicationPanelUse("use", "page", "panel", "/applications/app-a", null, Map.of("en", "Page"), null,
            Map.of("selected", Map.of("literal", Map.of("key", "registered", "number", new BigDecimal("1.00")))),
            null, null, null, null, false),
        "frame", false);
    private final ApplicationCatalog applications = mock(ApplicationCatalog.class);
    private final AuthorizationService authorization = mock(AuthorizationService.class);
    private final IdentityService identity = mock(IdentityService.class);
    private final AgentExecutionIdentity executionIdentity = mock(AgentExecutionIdentity.class);
    private final DataPermissionLookup dataPermissions = mock(DataPermissionLookup.class);
    private final DataSandboxService sandboxes = mock(DataSandboxService.class);
    private final WorkbenchPanelRead.Handler customer = mock(WorkbenchPanelRead.Handler.class);
    private final WorkbenchPanelRead.CallerScopedHandler relationship = mock(WorkbenchPanelRead.CallerScopedHandler.class);
    private final WorkbenchPanelRead.CallerScopedHandler customerCreate = mock(WorkbenchPanelRead.CallerScopedHandler.class);
    private final OntologyAgentStore callers = mock(OntologyAgentStore.class);
    private static final String CALLER = "11111111-1111-4111-8111-111111111111";
    private final WorkbenchPanelRead.QueryHandler metricForm = mock(WorkbenchPanelRead.QueryHandler.class);
    private final WorkbenchPanelRead.QueryHandler metricResult = mock(WorkbenchPanelRead.QueryHandler.class);
    private final AdminService metricModel = mock(AdminService.class);
    private final MetricViewService metrics = mock(MetricViewService.class);
    private final OntologyQueryService ontology = new OntologyQueryService(metricModel, null, metrics, null);
    private final AuthorizationPolicyGovernanceController graphGrants = mock(AuthorizationPolicyGovernanceController.class);
    private final OntologyModelPanelReads graphModel = mock(OntologyModelPanelReads.class);
    private final ActionController graphAction = mock(ActionController.class);
    private final WorkbenchPanelRead.Handler handler = mock(WorkbenchPanelRead.Handler.class);
    private final WorkbenchPanelRead.RowOperationsHandler rowAware = mock(WorkbenchPanelRead.RowOperationsHandler.class);
    private final WorkbenchPanelRead.AdmissionHandler appendAdmission = mock(WorkbenchPanelRead.AdmissionHandler.class);
    private final WorkbenchPanelRead.AppendHandler appendReader = mock(WorkbenchPanelRead.AppendHandler.class);
    private final ServiceLogStore serviceLogStore = mock(ServiceLogStore.class);
    private final SubjectContext subject = new SubjectContext(
        new VerifiedIdentity("d", "u", AuthorizationService.CredentialLimit.UNRESTRICTED), null, Map.of(), Set.of(), Set.of());
    private final User viewer = mock(User.class);
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private MockMvc http;
    private Logger httpLogger;
    private ListAppender<ILoggingEvent> httpEvents;

    @BeforeEach
    void setup() {
        var executor = mock(WorkbenchPanelReadExecutor.class);
        when(executor.submit(anyLong(), any())).thenAnswer(call ->
            CompletableFuture.supplyAsync(call.<Supplier<?>>getArgument(1), worker));
        when(executor.enqueue(anyLong(), any())).thenAnswer(call ->
            CompletableFuture.supplyAsync(call.<Supplier<?>>getArgument(1), worker));
        when(executor.inReadTransaction(anyLong(), any())).thenAnswer(call -> call.<Supplier<?>>getArgument(1).get());
        class LoggingInterceptors extends InterceptorRegistry {
            HandlerInterceptor[] registered() {
                return getInterceptors().stream().map(HandlerInterceptor.class::cast).toArray(HandlerInterceptor[]::new);
            }
        }
        var logging = new ServiceLogFilter(identity);
        httpLogger = (Logger) LoggerFactory.getLogger("http");
        httpEvents = new ListAppender<>();
        httpEvents.start();
        httpLogger.addAppender(httpEvents);
        var registry = new LoggingInterceptors();
        logging.addInterceptors(registry);
        var execution = new AgentExecutionController(null, new AgentExecutionSettings(executionIdentity, null, null),
            (language, key) -> language + ":" + key);
        WorkbenchPanelRead userOptions = ReflectionTestUtils.invokeMethod(execution, "executionUserOptions");
        WorkbenchPanelRead userResolve = ReflectionTestUtils.invokeMethod(execution, "executionUserResolve");
        var reads = new WorkbenchPanelReads(applications, authorization, executor,
            new QueryAccessService(identity, dataPermissions, null),
            new AgentExecutionScope(new OntologyAgentAccess(null, identity, null, callers)),
            dataPermissions, new ObjectMapper(), List.of(
                new WorkbenchPanelRead("example:type", "query", handler),
                new WorkbenchPanelRead("example:rows", "query", rowAware),
                WorkbenchPanelRead.append("example:appends", "tail", appendAdmission, appendReader),
                backendLogRead(serviceLogStore),
                new WorkbenchProductGraphRead(applications, authorization, graphGrants,
                    graphModel, graphAction, ontology, executor),
                userOptions, userResolve,
                WorkbenchPanelRead.liveData("customer:ObjectType", "query", customer),
                WorkbenchPanelRead.callerScopedLiveData("customer:Relationship", "neighbors", relationship),
                WorkbenchPanelRead.callerScopedLiveData("customer:ObjectType", "createForm", customerCreate),
                new WorkbenchMetricMetadata().workbenchMetricDescription(ontology),
                WorkbenchPanelRead.Query.callerScoped("platform:MetricView", "parameterForm", WorkbenchPanelRead.QueryExecution.METADATA, metricForm),
                WorkbenchPanelRead.Query.callerScoped("platform:MetricView", "result", WorkbenchPanelRead.QueryExecution.REQUEST_THREAD, metricResult),
                new WorkbenchPanelRead.Query("platform:Application", "builderTestStatus", WorkbenchPanelRead.QueryExecution.REQUEST_THREAD, metricResult)));
        http = MockMvcBuilders.standaloneSetup(new WorkbenchPanelReadsController(new WorkbenchServiceAuthentication("service"),
            identity, authorization, reads))
            .addInterceptors(registry.registered()).addFilters(logging).build();
    }

    @AfterEach
    void stopWorker() {
        httpLogger.detachAppender(httpEvents);
        httpEvents.stop();
        worker.shutdownNow();
    }

    private void authenticated() {
        when(viewer.isEnable()).thenReturn(true);
        when(viewer.getId()).thenReturn("u");
        when(viewer.getDomainId()).thenReturn("d");
        when(identity.verifyWorkbenchPanelViewer()).thenReturn(viewer);
        when(identity.workbenchSubjectId(viewer)).thenReturn("u");
        when(authorization.resolveSubject(subject.identity())).thenReturn(subject);
    }

    private void registration() {
        java.util.function.BiFunction<String, String, PanelReadRegistration> locate = (appId, useId) -> {
            if (appId.equals("app-a") && useId.equals("use")) return REGISTRATION;
            throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Panel entry not found");
        };
        when(applications.panelReadRegistrations("d")).thenReturn(locate);
    }

    private static MockHttpServletRequestBuilder request(String body) {
        return post(WorkbenchPanelReadsController.PATH).header(WorkbenchServiceAuthentication.HEADER, "service")
            .contentType(MediaType.APPLICATION_JSON).content(body);
    }

    private static String read(String source, String panel, String frame, String selected) {
        return """
            {"source":{"kind":"%s","applicationId":"app-a","useId":"use"},
            "registration":{"panelId":"%s","framePanelId":"%s","inputs":{"selected":{"literal":{"number":1,"key":"%s"}}}},
            "uses":[%s],"call":{"type":"example:type","name":"query","parameters":{"selected":"registered"}}}
            """.formatted(source, panel, frame, selected, FACT);
    }

    private static String batch(String... items) {
        return "{\"kind\":\"read\",\"viewer\":{\"userId\":\"u\",\"domainId\":\"d\"},\"reads\":[" + String.join(",", items) + "]}";
    }

    private static String relationshipRead() {
        return read("registered", "panel", "frame", "registered")
                .replace("example:type", "customer:Relationship").replace("\"query\"", "\"neighbors\"");
    }


    private static String appendRead(String action, String position) {
        var replacement = "\"parameters\":{\"selected\":\"registered\"},\"action\":\"" + action + "\""
            + (position == null ? "" : ",\"position\":\"" + position + "\"") + "}";
        return read("registered", "panel", "frame", "registered")
                .replace("example:type", "example:appends").replace("\"query\"", "\"tail\"")
                .replace("\"parameters\":{\"selected\":\"registered\"}}", replacement);
    }

    private static String backendLogAppendRead() {
        return appendRead("append", null)
                .replace("example:appends", "platform:ServiceLog").replace("\"tail\"", "\"backendLines\"")
                .replace("\"selected\":\"registered\"", "\"source\":\"backend\"");
    }

    private static WorkbenchPanelRead backendLogRead(ServiceLogStore store) {
        var controller = new ObserveLogController(store, mock(SessionRegistryDao.class));
        ReflectionTestUtils.setField(controller, "management", mock(ManagementRequestAccess.class));
        return ReflectionTestUtils.invokeMethod(controller, "serviceLogBackendLines");
    }

    private static final int LONG_MESSAGE_ENCODED_BYTES = 3900;
    private static final int LONG_STACK_ENCODED_BYTES = 8050;
    private static final String LONG_MESSAGE = sizedForEncoding(
        "synthetic owner append fixture with \"quoted text\", backslash \\ and unicode 甲骨文漢字😀; padding follows ",
        " end-of-message", LONG_MESSAGE_ENCODED_BYTES);
    private static final String LONG_STACK = sizedForEncoding(
        "SyntheticOwnerError: preparation-only long stack\n"
            + "    at OwnerAppend.read (synthetic-owner.ts:11:7)\n"
            + "    at quoted \"inner frame\" with apostrophe (synthetic-owner.ts:22:9)\n"
            + "    at windowsPath C:\\fixtures\\owner\\long-stack.ts:33:5\n"
            + "    at unicode 甲骨文漢字😀 frame (synthetic-owner.ts:44:13)\n"
            + "    at escaped\\slash and \"quote\" before padding (synthetic-owner.ts:55:3)\n",
        "\n    at syntheticTailFrame (synthetic-owner.ts:99:1)", LONG_STACK_ENCODED_BYTES);

    private static int utf8(String value) {
        return value.getBytes(StandardCharsets.UTF_8).length;
    }

    private static String sizedForEncoding(String prefix, String suffix, int encodedBytes) {
        String unit = "owner-read-fixture-padding/";
        int fillerLength = encodedBytes - utf8(ServiceLogFormat.quote(prefix + suffix));
        StringBuilder filler = new StringBuilder();
        while (filler.length() < fillerLength) filler.append(unit);
        filler.setLength(fillerLength);
        return prefix + filler + suffix;
    }

    private static String canonicalLongLogLine() {
        Map<String, Object> event = new LinkedHashMap<>();
        event.put("time", "2026-01-02T03:04:05.678Z");
        event.put("level", "ERROR");
        event.put("id", "00000000-0000-4000-8000-000000000001");
        event.put("service", "ontology");
        event.put("module", "synthetic.owner.fixture");
        event.put("instanceId", "synthetic-node:1");
        event.put("correlationId", "synthetic-correlation-0001");
        event.put("domainId", "synthetic-domain");
        event.put("userId", "synthetic-user");
        event.put("runId", null);
        event.put("sessionId", null);
        event.put("kind", "app");
        event.put("message", LONG_MESSAGE);
        event.put("errorName", "SyntheticOwnerError");
        event.put("errorCode", "SYNTHETIC_LONG_LINE");
        event.put("stack", LONG_STACK);
        return ServiceLogFormat.line(ServiceLogFormat.normalize(event));
    }

    private static String rowRead(String type, String rowOperations) {
        return read("registered", "panel", "frame", "registered")
                .replace("example:type", type)
                .replace("\"parameters\":{\"selected\":\"registered\"}}",
                    "\"parameters\":{\"selected\":\"registered\"},\"rowOperations\":[" + rowOperations + "]}");
    }

    @Test
    void valueRereadDirectivesAreIndependentOfEachOtherAndOfAppendTiming() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        var payload = Map.of("label", "Example");
        when(handler.read(any(), any())).thenReturn(
            new WorkbenchPanelRead.ValueResult(payload, 5000, null),
            new WorkbenchPanelRead.ValueResult(payload, null, List.of()),
            new WorkbenchPanelRead.ValueResult(payload, 5000, List.of("Order")),
            payload);
        var item = read("registered", "panel", "frame", "registered");

        http.perform(request(batch(item, item, item, item)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].payload.label").value("Example"))
            .andExpect(jsonPath("$.results[0].rereadAfterMs").value(5000))
            .andExpect(jsonPath("$.results[0].sourceObjectTypes").doesNotExist())
            .andExpect(jsonPath("$.results[0].readAfterMs").doesNotExist())
            .andExpect(jsonPath("$.results[1].sourceObjectTypes").isEmpty())
            .andExpect(jsonPath("$.results[1].rereadAfterMs").doesNotExist())
            .andExpect(jsonPath("$.results[2].sourceObjectTypes[0]").value("Order"))
            .andExpect(jsonPath("$.results[2].rereadAfterMs").value(5000))
            .andExpect(jsonPath("$.results[3].payload.label").value("Example"))
            .andExpect(jsonPath("$.results[3].sourceObjectTypes").doesNotExist())
            .andExpect(jsonPath("$.results[3].rereadAfterMs").doesNotExist());
    }

    @Test
    void frameConversationAdmissionUsesThePlatformConversationPanelWithoutAnApplicationFrame() throws Exception {
        authenticated();
        var conversation = new ApplicationPanelUse("use", "page", null, "/ops/diagnosis",
            new DefaultAgentTarget("preset", null, "ops-diagnosis"), Map.of("en", "Diagnosis"),
            null, null, null, null, "frame-conversation", null, false);
        var registration = new PanelReadRegistration("app-a", conversation, null, false);
        when(applications.panelReadRegistrations("d")).thenReturn((appId, useId) -> registration);
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(handler.read(any(), any())).thenReturn(Map.of("label", "Example"));
        var item = """
            {"source":{"kind":"registered","applicationId":"app-a","useId":"use"},
            "registration":{"panelId":"builtin-product-agents-conversation","inputs":{"sessionApplicationId":{"literal":"app-a"}}},
            "uses":[%s],"call":{"type":"example:type","name":"query","parameters":{"selected":"registered"}}}
            """.formatted(FACT);

        http.perform(request(batch(item)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].payload.label").value("Example"));
        verify(handler).read(same(subject), eq(Map.of("selected", "registered")));
    }


    @Test
    void registeredAdmissionAcceptsAPanelEntryWithoutAnApplicationFrame() throws Exception {
        authenticated();
        var use = new ApplicationPanelUse("use", "page", "panel", "/ops/test", null, Map.of("en", "Page"), null,
            Map.of("selected", Map.of("literal", Map.of("key", "registered", "number", new BigDecimal("1.00")))),
            null, null, null, null, false);
        var registration = new PanelReadRegistration("app-a", use, null, false);
        when(applications.panelReadRegistrations("d")).thenReturn((appId, useId) -> registration);
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(handler.read(any(), any())).thenReturn(Map.of("label", "Example"));
        var item = """
            {"source":{"kind":"registered","applicationId":"app-a","useId":"use"},
            "registration":{"panelId":"panel","inputs":{"selected":{"literal":{"number":1,"key":"registered"}}}},
            "uses":[%s],"call":{"type":"example:type","name":"query","parameters":{"selected":"registered"}}}
            """.formatted(FACT);

        http.perform(request(batch(item)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("ready"));
    }

    @Test
    void admissionOnlyUsesTheCurrentSubjectAndPlacementWithoutReadingAnAppendBatch() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));

        http.perform(request(batch(appendRead("admit", null))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].items").doesNotHaveJsonPath());
        verify(applications).panelReadRegistrations("d");
        verify(authorization, atLeastOnce()).decide(same(subject), any());
        verify(appendAdmission).admit(same(subject), eq(Map.of("selected", "registered")));
        verifyNoInteractions(appendReader);
    }

    @Test
    void callerScopeRejectsAppendAndAdmissionBeforeCallingTheOwner() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));

        for (var item : List.of(appendRead("admit", null), appendRead("append", "position-p")))
            http.perform(request(batch(item)).header(AgentExecutionScope.CALLER_HEADER, CALLER))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.results[0].status").value("forbidden"))
                .andExpect(jsonPath("$.results[0].code").value("PANEL_READ_SCOPE_UNSUPPORTED"));
        verifyNoInteractions(appendAdmission, appendReader);
    }

    @Test
    void appendBatchesReturnInInputOrderWithOpaquePositionsUnconverted() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(appendReader.append(any(), any(), any()))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(Map.of("line", "first")), "scan-q", "consume-p", null, 0L))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(), "scan-r", null, null, 250L));

        http.perform(request(batch(appendRead("append", "position-p"), appendRead("append", "position-q"))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].items[0].line").value("first"))
            .andExpect(jsonPath("$.results[0].next").value("scan-q"))
            .andExpect(jsonPath("$.results[0].position").value("consume-p"))
            .andExpect(jsonPath("$.results[0].readAfterMs").value(0))
            .andExpect(jsonPath("$.results[1].status").value("ready"))
            .andExpect(jsonPath("$.results[1].items.length()").value(0))
            .andExpect(jsonPath("$.results[1].next").value("scan-r"))
            .andExpect(jsonPath("$.results[1].readAfterMs").value(250));
        verify(appendReader).append(same(subject), eq(Map.of("selected", "registered")), eq("position-p"));
        verify(appendReader).append(same(subject), eq(Map.of("selected", "registered")), eq("position-q"));
        verify(appendAdmission, times(2)).admit(same(subject), eq(Map.of("selected", "registered")));
    }

    @Test
    void successfulPositionedAppendContinuationsOmitRoutineCompletionLogs() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(appendReader.append(any(), any(), any()))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(), "scan-q", null, null, 0L))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(Map.of("line", "next")), "scan-r", "consume-q", null, 0L));

        http.perform(request(batch(appendRead("append", "position-p")))).andExpect(status().isOk());
        http.perform(request(batch(appendRead("append", "scan-q")))).andExpect(status().isOk());

        assertEquals(List.of(), httpEvents.list);
    }

    @Test
    void anAppendCompletionMarkerDoesNotHideAResponseWriteFailure() {
        var filter = new ServiceLogFilter(identity);
        var servletRequest = new MockHttpServletRequest("POST", WorkbenchPanelReadsController.PATH);
        var servletResponse = new MockHttpServletResponse();

        assertThrows(java.io.IOException.class, () -> filter.doFilter(servletRequest, servletResponse, (request, response) -> {
            request.setAttribute(WorkbenchPanelReadsController.OMIT_SUCCESSFUL_COMPLETION, true);
            throw new java.io.IOException("write failed");
        }));
        assertEquals(1, httpEvents.list.size());
        assertTrue(httpEvents.list.get(0).getFormattedMessage().contains("outcome=\"failure\""));
    }

    @Test
    void firstMixedAndFailedAppendBatchesKeepCompletionLogs() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(appendReader.append(any(), any(), any()))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(), "scan-q", null, null, 0L));
        when(handler.read(any(), any())).thenReturn(Map.of("rows", List.of()));

        http.perform(request(batch(appendRead("append", null)))).andExpect(status().isOk());
        assertEquals(1, httpEvents.list.size());

        httpEvents.list.clear();
        http.perform(request(batch(appendRead("append", "position-p"), read("registered", "panel", "frame", "registered"))))
            .andExpect(status().isOk());
        assertEquals(1, httpEvents.list.size());

        httpEvents.list.clear();
        when(appendReader.append(any(), any(), any()))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(), "scan-q", null, null, -1L));
        http.perform(request(batch(appendRead("append", "position-p")))).andExpect(status().isOk());
        assertEquals(1, httpEvents.list.size());

        httpEvents.list.clear();
        when(appendReader.append(any(), any(), any()))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(), "scan-q", null, null, null));
        http.perform(request(batch(appendRead("append", "position-p")))).andExpect(status().isOk());
        assertEquals(1, httpEvents.list.size());

        httpEvents.list.clear();
        when(appendReader.append(any(), any(), any()))
            .thenReturn(new WorkbenchPanelRead.AppendBatch(List.of(), "scan-q", null, true, 0L));
        http.perform(request(batch(appendRead("append", "position-p")))).andExpect(status().isOk());
        assertEquals(1, httpEvents.list.size());

        httpEvents.list.clear();
        doThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Append access denied"))
            .when(appendAdmission).admit(any(), any());
        http.perform(request(batch(appendRead("append", "position-p")))).andExpect(status().isOk());
        assertEquals(1, httpEvents.list.size());
    }

    @Test
    void appendAdmissionRefusalSkipsTheReadBatch() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        doThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Append access denied"))
            .when(appendAdmission).admit(any(), any());

        http.perform(request(batch(appendRead("append", "position-p"))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("forbidden"))
            .andExpect(jsonPath("$.results[0].error").value("Append access denied"));
        verifyNoInteractions(appendReader);
    }

    @Test
    void backendLogOwnerAppendKeepsALongQuotedStackInTheFormalWireEnvelope() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        String line = canonicalLongLogLine();
        var limits = ServiceLogFormat.DEFINITION.getJSONObject("limits");
        assertTrue(utf8(line) >= 12 * 1024);
        assertTrue(utf8(line) + 1 <= limits.getIntValue("lineBytesIncludingLf"));
        assertTrue(utf8(ServiceLogFormat.quote(LONG_MESSAGE)) <= limits.getJSONObject("encodedFieldBytes").getIntValue("message"));
        assertTrue(utf8(ServiceLogFormat.quote(LONG_STACK)) <= limits.getJSONObject("encodedFieldBytes").getIntValue("stack"));
        Map<String, Object> stored = new LinkedHashMap<>();
        stored.put("id", "00000000-0000-4000-8000-000000000001");
        stored.put("time", "2026-01-02T03:04:05.678Z");
        stored.put("level", "ERROR");
        stored.put("module", "synthetic.owner.fixture");
        stored.put("line", line);
        stored.put("instanceId", "synthetic-node:1");
        stored.put("correlationId", "synthetic-correlation-0001");
        stored.put("domainId", "synthetic-domain");
        stored.put("userId", "synthetic-user");
        stored.put("runId", null);
        stored.put("sessionId", null);
        when(serviceLogStore.readResumeBatch(null, 200, Map.of())).thenReturn(
            new ServiceLogStore.ResumeBatch(List.of(new ServiceLogStore.ResumeRow(stored)), null, "r1:11:0", "r1:10:0", false));

        http.perform(request(batch(backendLogAppendRead())))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.viewer.userId").value("u"))
            .andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].items[0].source").value("backend"))
            .andExpect(jsonPath("$.results[0].items[0].time").value("2026-01-02T03:04:05.678Z"))
            .andExpect(jsonPath("$.results[0].items[0].level").value("error"))
            .andExpect(jsonPath("$.results[0].items[0].correlationId").value("synthetic-correlation-0001"))
            .andExpect(jsonPath("$.results[0].items[0].domainId").value("synthetic-domain"))
            .andExpect(jsonPath("$.results[0].items[0].context").value("synthetic.owner.fixture"))
            .andExpect(jsonPath("$.results[0].items[0].backendNodeId").value("synthetic-node:1"))
            .andExpect(jsonPath("$.results[0].items[0].logId").value("00000000-0000-4000-8000-000000000001"))
            .andExpect(jsonPath("$.results[0].items[0].message").value(LONG_MESSAGE))
            .andExpect(jsonPath("$.results[0].items[0].error").value(LONG_STACK))
            .andExpect(jsonPath("$.results[0].next").value("r1:11:0"))
            .andExpect(jsonPath("$.results[0].position").value("r1:10:0"))
            .andExpect(jsonPath("$.results[0].readAfterMs").value(2000));
        verify(serviceLogStore).readResumeBatch(null, 200, Map.of());
    }

    @Test
    void rowOperationsTravelBesideTheReadyPayloadAndOmitEmptyConclusions() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        var conclusions = Map.of("platform:Role", Map.of("r1", Map.of("roles.delete",
            new WorkbenchPanelRead.RowOperationAvailability(false, new WorkbenchPanelRead.RowOperationAvailability.Unavailable("Role has members")))));
        when(rowAware.read(any(), any(), any())).thenReturn(
            new WorkbenchPanelRead.RowOperationsResult(Map.of("rows", List.of(), "total", 1), conclusions),
            new WorkbenchPanelRead.RowOperationsResult(Map.of("rows", List.of(), "total", 0), Map.of()));

        http.perform(request(batch(rowRead("example:rows", "\"roles.delete\""))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.total").value(1))
            .andExpect(jsonPath("$.results[0].rowOperations['platform:Role'].r1['roles.delete'].available").value(false))
            .andExpect(jsonPath("$.results[0].rowOperations['platform:Role'].r1['roles.delete'].unavailable.reason").value("Role has members"));
        verify(rowAware).read(eq(subject), eq(Map.of("selected", "registered")), eq(List.of("roles.delete")));

        reset(rowAware);
        when(rowAware.read(any(), any(), any())).thenReturn(new WorkbenchPanelRead.RowOperationsResult(Map.of("rows", List.of(), "total", 0), Map.of()));
        http.perform(request(batch(rowRead("example:rows", "\"roles.delete\""))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.total").value(0))
            .andExpect(jsonPath("$.results[0].rowOperations").doesNotHaveJsonPath());
    }

    @Test
    void anOwnerThatDoesNotImplementRowOperationsRefusesTheSingleItem() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));

        http.perform(request(batch(rowRead("example:type", "\"roles.delete\""))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("error"))
            .andExpect(jsonPath("$.results[0].code").value("PANEL_OPERATION_READ_UNAVAILABLE"));
        verifyNoInteractions(handler);
    }

    @Test
    void restrictedCustomerRelationshipRestoresCallerWithTheVerifiedUserAndLivePermission() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        var permission = new UserDataPermission();
        when(dataPermissions.getDataPermission("u", "d")).thenReturn(permission);
        var deadline = Instant.now().plusSeconds(60);
        when(callers.serviceCaller(CALLER, "d")).thenReturn(caller("u", List.of("org", "person"), deadline));
        when(relationship.read(any(), any(), any())).thenReturn("owner facts");

        http.perform(request(batch(relationshipRead())).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].payload").value("owner facts"));
        var target = ArgumentCaptor.forClass(io.ontomato.dataengine.service.ExecutionTarget.class);
        verify(relationship).read(eq(subject.withLiveDataPermission(permission)), any(), target.capture());
        assertEquals(List.of("org", "person"), target.getValue().classNames());
        assertEquals("u", target.getValue().executionUserId());
        assertEquals(deadline.toEpochMilli(), target.getValue().expiresAt());
        verify(identity, never()).requireQueryAccess(anyString(), anyString());
    }

    @Test
    void callerScopeDistinguishesAnExplicitEmptyListFromInvalidStoredRecords() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(dataPermissions.getDataPermission("u", "d")).thenReturn(new UserDataPermission());
        var deadline = Instant.now().plusSeconds(60);
        var closed = caller("u", List.of("org"), deadline);
        closed.put("closed", true);
        var missing = caller("u", List.of("org"), deadline);
        missing.getJSONObject("input").remove("classNames");
        var invalid = caller("u", List.of("org"), deadline);
        invalid.getJSONObject("input").put("classNames", List.of(123));
        var noInput = caller("u", List.of("org"), deadline);
        noInput.remove("input");
        when(callers.serviceCaller(CALLER, "d")).thenReturn(
            caller("other", List.of("org"), deadline),
            caller("u", List.of("org"), Instant.EPOCH),
            missing, invalid, noInput, closed, caller("u", List.of(), deadline))
            .thenThrow(io.ontomato.dataengine.service.agent.AgentHttpException.missing());
        for (var reason : List.of("Caller belongs to another execution user", "Caller has expired",
                "The stored caller scope is invalid", "The stored caller scope is invalid", "The stored caller scope is invalid"))
            http.perform(request(batch(relationshipRead())).header(AgentExecutionScope.CALLER_HEADER, CALLER))
                .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].status").value("forbidden"))
                .andExpect(jsonPath("$.results[0].error").value(reason));
        http.perform(request(batch(relationshipRead())).header(AgentExecutionScope.CALLER_HEADER, CALLER))
                .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].code").value("RETRIEVAL_RUN_CLOSED"));
        verifyNoInteractions(relationship);
        when(relationship.read(any(), any(), any())).thenReturn("owner facts");
        http.perform(request(batch(relationshipRead())).header(AgentExecutionScope.CALLER_HEADER, CALLER))
                .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].payload").value("owner facts"));
        verify(relationship).read(any(), any(),
                argThat(target -> target.classNames().isEmpty() && target.expiresAt() == deadline.toEpochMilli()));
        http.perform(request(batch(relationshipRead())).header(AgentExecutionScope.CALLER_HEADER, CALLER))
                .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].code").value("NOT_FOUND"))
                .andExpect(jsonPath("$.results[0].payload").doesNotExist());
        verifyNoMoreInteractions(relationship);
    }

    @Test
    void scopedCustomerCreateFormReceivesDataPermissionAfterAdmission() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(callers.serviceCaller(CALLER, "d")).thenReturn(caller("u", List.of("org"), Instant.now().plusSeconds(60)));
        var permission = new UserDataPermission();
        when(dataPermissions.getDataPermission("u", "d")).thenReturn(permission);
        when(customerCreate.read(eq(subject.withLiveDataPermission(permission)), any(), any())).thenReturn("model facts");
        String item = read("registered", "panel", "frame", "registered")
                .replace("example:type", "customer:ObjectType").replace("\"query\"", "\"createForm\"");

        http.perform(request(batch(item)).header(AgentExecutionScope.CALLER_HEADER, CALLER))
                .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].payload").value("model facts"));
        verify(customerCreate).read(eq(subject.withLiveDataPermission(permission)), any(), argThat(target -> target.classNames().equals(List.of("org"))));
        verify(dataPermissions).getDataPermission("u", "d");
        verify(identity, never()).requireQueryAccess(anyString(), anyString());
    }

    @Test
    void callerScopeDoesNotAdmitQueryGrants() throws Exception {
        authenticated();
        http.perform(request(batch(relationshipRead())).header(AgentExecutionScope.CALLER_HEADER, CALLER)
                .requestAttr(QueryGrantService.ATTRIBUTE, new JSONObject())).andExpect(status().isUnauthorized());
        verifyNoInteractions(callers, relationship, handler, dataPermissions);
    }

    private static String directRead(String type, String name) {
        return """
            {"source":{"kind":"direct"},"call":{"type":"%s","name":"%s","parameters":{}}}
            """.formatted(type, name);
    }

    private static String directRowOperationRead(String type, String name) {
        return directRead(type, name).replace("\"parameters\":{}",
            "\"parameters\":{},\"rowOperations\":[\"roles.delete\"]");
    }

    @Test
    void queryAndProductGraphRegistrationTypesRejectRowOperationsBeforeAnyOwnerRead() throws Exception {
        authenticated();

        http.perform(request(batch(
                directRowOperationRead("example:type", "query"),
                directRowOperationRead("platform:MetricView", "parameterForm"),
                directRowOperationRead("platform:MetricView", "result"),
                directRowOperationRead("platform:ObjectType", "productGraph"))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[*].status", org.hamcrest.Matchers.everyItem(org.hamcrest.Matchers.is("error"))))
            .andExpect(jsonPath("$.results[*].code", org.hamcrest.Matchers.everyItem(org.hamcrest.Matchers.is("PANEL_OPERATION_READ_UNAVAILABLE"))));
        verifyNoInteractions(handler, metricForm, metricResult, graphGrants, graphModel, graphAction);
        verify(identity, never()).requireQueryAccess("u", "d");
        verifyNoInteractions(dataPermissions);
    }

    @Test
    void directReadRunsMetadataWithoutRegistrationOrUses() throws Exception {
        authenticated();
        when(handler.read(any(), any())).thenReturn("own facts");

        http.perform(request(batch(directRead("example:type", "query"))))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].payload").value("own facts"));
        verify(handler).read(same(subject), any());
    }

    @Test
    void directLiveDataCapturesViewerPermissionAndPreservesTheOwnerDecision() throws Exception {
        authenticated();
        var requestThread = Thread.currentThread();
        var permission = new UserDataPermission();
        when(dataPermissions.getDataPermission("u", "d")).thenAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            return permission;
        });
        when(customer.read(eq(subject.withLiveDataPermission(permission)), any()))
            .thenReturn("visible customer")
            .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Customer read denied"));

        var item = directRead("customer:ObjectType", "query");
        http.perform(request(batch(item, item))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload").value("visible customer"))
            .andExpect(jsonPath("$.results[1].status").value("forbidden"));
        verify(dataPermissions).getDataPermission("u", "d");
        verifyNoInteractions(applications);
    }

    @Test
    void directMetricQueriesKeepTheirExecutionThreadsAndViewerPermissions() throws Exception {
        authenticated();
        var permission = new UserDataPermission();
        permission.setFullData(true);
        when(dataPermissions.getDataPermission("u", "d")).thenReturn(permission);
        var requestThread = Thread.currentThread();
        when(metricResult.read(any(), any(), any())).thenAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            assertTrue(call.<QueryAccessService.Access>getArgument(0).permission().isFullData());
            return "metric result";
        });
        when(metricForm.read(any(), any(), any())).thenAnswer(call -> {
            assertNotSame(requestThread, Thread.currentThread());
            assertTrue(call.<QueryAccessService.Access>getArgument(0).permission().isFullData());
            return "metric form";
        });
        http.perform(request(batch(directRead("platform:MetricView", "result"), directRead("platform:MetricView", "parameterForm"))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload").value("metric result"))
            .andExpect(jsonPath("$.results[1].payload").value("metric form"));
        verify(identity).requireQueryAccess("u", "d");
        verify(dataPermissions).getDataPermission("u", "d");
        verifyNoInteractions(applications, callers);
    }

    @Test
    void directRejectsApplicationRegistrationAndUseFactsBeforeInvokingOwners() throws Exception {
        authenticated();
        var direct = directRead("example:type", "query");
        var application = direct.replace("\"direct\"", "\"direct\",\"applicationId\":\"\"");
        var use = direct.replace("\"direct\"", "\"direct\",\"useId\":\"use\"");
        var registration = direct.replace("\"call\"", "\"registration\":{},\"call\"");
        var uses = direct.replace("\"call\"", "\"uses\":[],\"call\"");
        http.perform(request(batch(application, use, registration, uses))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[*].status", org.hamcrest.Matchers.everyItem(org.hamcrest.Matchers.is("error"))));
        verifyNoInteractions(applications, handler);
    }

    @Test
    void callerBatchCombinesOrdinaryMetadataAndVisibilityWithScopedReadsAndIndividualRefusals() throws Exception {
        authenticated();
        when(identity.getCurrentCredentialExpiresAt()).thenReturn(null);
        when(callers.serviceCaller(CALLER, "d")).thenReturn(caller("u", List.of("org"), Instant.now().plusSeconds(60)));
        var permission = new UserDataPermission();
        when(dataPermissions.getDataPermission("u", "d")).thenReturn(permission);
        when(handler.read(same(subject), any())).thenReturn("own facts");
        when(authorization.readObjectRanges(subject, Kind.PANEL, Set.of(Verb.USE)))
            .thenReturn(Map.of(Verb.USE, new ObjectVisibilityRange(true, "u", Set.of("panel"), false)));
        when(relationship.read(eq(subject.withLiveDataPermission(permission)), any(), any())).thenAnswer(call ->
            call.<io.ontomato.dataengine.service.ExecutionTarget>getArgument(2).classNames());
        when(customerCreate.read(eq(subject.withLiveDataPermission(permission)), any(), any())).thenAnswer(call ->
            call.<io.ontomato.dataengine.service.ExecutionTarget>getArgument(2).classNames());
        when(metricForm.read(any(), any(), any())).thenAnswer(call ->
            call.<QueryAccessService.Access>getArgument(0).classNames());

        var visibility = """
            {"source":{"kind":"direct"},"visibleKinds":[{"kind":"PANEL","verbs":["USE"]}]}
            """;
        http.perform(request(batch(directRead("example:type", "query"), visibility,
                directRead("customer:Relationship", "neighbors"), directRead("customer:ObjectType", "createForm"),
                directRead("platform:MetricView", "parameterForm"), directRead("customer:ObjectType", "query"),
                directRead("platform:Application", "builderTestStatus"))).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload").value("own facts"))
            .andExpect(jsonPath("$.results[1].visibility.PANEL.USE.objectIds[0]").value("panel"))
            .andExpect(jsonPath("$.results[2].payload[0]").value("org"))
            .andExpect(jsonPath("$.results[3].payload[0]").value("org"))
            .andExpect(jsonPath("$.results[4].payload[0]").value("org"))
            .andExpect(jsonPath("$.results[5].status").value("forbidden"))
            .andExpect(jsonPath("$.results[5].code").value("PANEL_READ_SCOPE_UNSUPPORTED"))
            .andExpect(jsonPath("$.results[6].status").value("forbidden"))
            .andExpect(jsonPath("$.results[6].code").value("PANEL_READ_SCOPE_UNSUPPORTED"));
        verify(callers).serviceCaller(CALLER, "d");
        verify(dataPermissions).getDataPermission("u", "d");
        verifyNoInteractions(customer, metricResult);
    }

    private static JSONObject caller(String executor, List<String> classes, Instant deadline) {
        return JSONObject.of("user_id", "initiator", "deadline", deadline.toString(), "closed", false,
                "input", JSONObject.of("executionUserId", executor, "classNames", classes));
    }

    private static String metricRead(String name, String id) {
        return read("registered", "panel", "frame", "registered")
            .replace("example:type", "platform:MetricView").replace("\"query\"", "\"" + name + "\"")
            .replace("\"selected\":\"registered\"", "\"primaryKey\":\"" + id + "\",\"parameters\":{\"threshold\":35}");
    }

    private static String directMetricRead(String name, String id) {
        return directRead("platform:MetricView", name).replace("\"parameters\":{}",
            "\"parameters\":{\"primaryKey\":\"" + id + "\",\"parameters\":{\"threshold\":35}}");
    }

    private void metricAccess() {
        authenticated();
        registration();
        when(identity.getCurrentCredentialExpiresAt()).thenReturn(null);
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        var permission = new UserDataPermission();
        permission.setFullData(true);
        when(dataPermissions.getDataPermission("u", "d")).thenReturn(permission);
    }

    private void stubMetric(String className) {
        var source = new ABCHarnessProgramOutKeyRef();
        source.setClassName(className);
        source.setAttrName("id");
        source.setKey("value");
        source.setStatCal(false);
        source.setAsGroupBy(false);
        var returns = new ReturnDef();
        returns.setOutKeyRefs(List.of(source));
        var threshold = new Parameter();
        threshold.setName("threshold");
        threshold.setType(Parameter.TYPE_NUMBER);
        var function = new Function();
        function.setReturnDef(returns);
        function.setParameters(List.of(threshold));
        var metric = new MetricView();
        metric.setId(className);
        metric.setName(className);
        metric.setStatus(MetricView.STATUS_PUBLISHED);
        metric.setFunction(function);
        when(metrics.requireExecutable(eq(className), argThat(user -> "u".equals(user.getId()) && "d".equals(user.getDomainId()))))
            .thenReturn(metric);
    }

    @Test
    void restrictedMetricResultAndDescribeUseTheStoredSourceScope() throws Exception {
        metricAccess();
        stubMetric("org");
        stubMetric("person");
        when(metricModel.getJSONRule("d")).thenReturn(Map.of("classDef", List.of(
            JSONObject.of("className", "org", "attrs", List.of(JSONObject.of("name", "id", "enable", true))),
            JSONObject.of("className", "person", "attrs", List.of(JSONObject.of("name", "id", "enable", true))))));
        var deadline = Instant.now().plusSeconds(60);
        when(callers.serviceCaller(CALLER, "d")).thenReturn(caller("u", List.of("org"), deadline));
        var outputs = mock(QueryOutputService.class);
        var requestThread = Thread.currentThread();
        when(outputs.executeMetric(any(), any(), any())).thenAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            var access = call.<QueryAccessService.Access>getArgument(1);
            assertEquals(List.of("org"), access.classNames());
            assertEquals("u", access.executionUserId());
            assertEquals(deadline.toEpochMilli(), access.expiresAt());
            return JSONObject.of("rows", List.of());
        });
        var resultOwner = new WorkbenchMetricResult().workbenchMetricResultRead(ontology, outputs).handler();
        when(metricResult.read(any(), any(), any())).thenAnswer(call -> resultOwner.read(
            call.getArgument(0), call.getArgument(1), call.getArgument(2)));

        http.perform(request(batch(directMetricRead("result", "org"), metricRead("describe", "org"),
                directMetricRead("result", "person"), metricRead("describe", "person"))).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("ready"))
            .andExpect(jsonPath("$.results[0].payload.sourceObjectTypes", org.hamcrest.Matchers.contains("org")))
            .andExpect(jsonPath("$.results[0].sourceObjectTypes", org.hamcrest.Matchers.contains("org")))
            .andExpect(jsonPath("$.results[0].rereadAfterMs").doesNotExist())
            .andExpect(jsonPath("$.results[1].status").value("ready"))
            .andExpect(jsonPath("$.results[2].status").value("forbidden"))
            .andExpect(jsonPath("$.results[3].status").value("forbidden"));
        verify(callers).serviceCaller(CALLER, "d");
        verify(outputs).executeMetric(argThat(body -> "org".equals(body.getString("id"))), any(), any());
        verifyNoMoreInteractions(outputs);
    }

    @Test
    void productGraphOnlyCapturesQueryAccessForMetricsAndKeepsItsFailureLocal() throws Exception {
        authenticated();
        var requestThread = Thread.currentThread();
        var range = new ObjectVisibilityRange(false, null, Set.of(), false);
        when(authorization.readObjectRanges(same(subject), any(), eq(Set.of(Verb.USE))))
            .thenReturn(Map.of(Verb.USE, range));
        when(graphModel.productGraphLabel(subject, "org")).thenAnswer(call -> {
            assertNotSame(requestThread, Thread.currentThread());
            return "Organization";
        });
        doAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Query access denied");
        }).when(identity).requireQueryAccess("u", "d");
        var graph = directRead("platform:ObjectType", "productGraph").replace("\"parameters\":{}", """
            "parameters":{"panelIds":[],"projectionIds":[],"objectTypes":["org"],"actions":[],"metrics":[]}
            """);

        http.perform(request(batch(graph)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.objectTypes.org.payload").value("Organization"))
            .andExpect(jsonPath("$.results[0].payload.metrics").isEmpty());
        verify(identity, never()).requireQueryAccess("u", "d");

        var withMetrics = graph.replace("\"metrics\":[]", "\"metrics\":[\"first\",\"second\"]");
        http.perform(request(batch(withMetrics, withMetrics)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[*].status", org.hamcrest.Matchers.contains("ready", "ready")))
            .andExpect(jsonPath("$.results[*].payload.objectTypes.org.payload",
                org.hamcrest.Matchers.contains("Organization", "Organization")))
            .andExpect(jsonPath("$.results[*].payload.metrics.*.status",
                org.hamcrest.Matchers.contains("forbidden", "forbidden", "forbidden", "forbidden")));
        verify(identity).requireQueryAccess("u", "d");
        verifyNoInteractions(metrics);
    }

    @Test
    void productGraphRejectsAppendBeforeParsingReferences() throws Exception {
        authenticated();
        var append = directRead("platform:ObjectType", "productGraph")
            .replace("\"parameters\":{}", "\"parameters\":{},\"action\":\"append\"");
        http.perform(request(batch(append)))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].code").value("PANEL_LIVE_READ_UNSUPPORTED"));
        verify(identity, never()).requireQueryAccess("u", "d");
        verifyNoInteractions(graphModel, graphAction, graphGrants);
    }

    @Test
    void productGraphKeepsIndependentOwnerFactsWithAndWithoutCallerScope() throws Exception {
        metricAccess();
        stubMetric("org");
        stubMetric("person");
        when(metricModel.getJSONRule("d")).thenReturn(Map.of("classDef", List.of(
            JSONObject.of("className", "org", "attrs", List.of(JSONObject.of("name", "id", "enable", true))),
            JSONObject.of("className", "person", "attrs", List.of(JSONObject.of("name", "id", "enable", true))))));
        var range = new ObjectVisibilityRange(false, null, Set.of("panel", "outside"), false);
        when(authorization.readObjectRanges(same(subject), any(), eq(Set.of(Verb.USE))))
            .thenReturn(Map.of(Verb.USE, range));
        var candidates = List.of(new ApplicationCatalog.ProductGraphCandidate("app", true, JSONObject.of("id", "app"), List.of()));
        when(applications.productGraphCandidates(same(subject), eq(Set.of("panel")))).thenReturn(candidates);
        when(graphGrants.productGraphAuthorization(same(subject), same(candidates)))
            .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Read denied"));
        when(graphModel.productGraphLabel(subject, "org")).thenReturn("Organization");
        when(graphAction.productGraphLabel(subject, "approve")).thenReturn("Approve");
        when(graphAction.productGraphLabel(subject, "hidden"))
            .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Action definition denied"));
        when(callers.serviceCaller(CALLER, "d")).thenReturn(caller("u", List.of("org"), Instant.now().plusSeconds(60)));
        var requestThread = Thread.currentThread();
        when(identity.getCurrentCredentialExpiresAt()).thenAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            return null;
        });
        String item = directRead("platform:ObjectType", "productGraph")
            .replace("\"parameters\":{}", """
                "parameters":{"panelIds":["panel"],"projectionIds":[],"objectTypes":["org"],"actions":["approve","hidden"],"metrics":["org","person"]}
                """);

        for (boolean scoped : List.of(false, true)) {
            clearInvocations(applications, graphGrants, identity);
            var req = request(batch(item));
            if (scoped) req.header(AgentExecutionScope.CALLER_HEADER, CALLER);
            http.perform(req).andExpect(status().isOk())
                .andExpect(jsonPath("$.results[0].status").value("ready"))
                .andExpect(jsonPath("$.results[0].payload.panels.payload.objectIds[0]").value("panel"))
                .andExpect(jsonPath("$.results[0].payload.panels.payload.objectIds.length()").value(1))
                .andExpect(jsonPath("$.results[0].payload.applications.payload[0].id").value("app"))
                .andExpect(jsonPath("$.results[0].payload.authorization.status").value("forbidden"))
                .andExpect(jsonPath("$.results[0].payload.objectTypes.org.payload").value("Organization"))
                .andExpect(jsonPath("$.results[0].payload.actions.approve.payload").value("Approve"))
                .andExpect(jsonPath("$.results[0].payload.actions.hidden.status").value("forbidden"))
                .andExpect(jsonPath("$.results[0].payload.metrics.org.payload").value("org"))
                .andExpect(jsonPath("$.results[0].payload.metrics.person.status").value(scoped ? "forbidden" : "ready"));
            verify(applications).productGraphCandidates(subject, Set.of("panel"));
            verify(graphGrants).productGraphAuthorization(subject, candidates);
            verify(identity).getCurrentCredentialExpiresAt();
        }
        verify(callers).serviceCaller(CALLER, "d");
    }

    @Test
    void restrictedMetricFormKeepsFieldsAndRejectsForeignClosedOrExpiredCallers() throws Exception {
        metricAccess();
        stubMetric("person");
        var deadline = Instant.now().plusSeconds(60);
        var valid = caller("u", List.of("org"), deadline);
        var closed = caller("u", List.of("org"), deadline);
        closed.put("closed", true);
        when(callers.serviceCaller(CALLER, "d")).thenReturn(valid, caller("other", List.of("org"), deadline), closed,
            caller("u", List.of("org"), Instant.EPOCH), caller("u", List.of(), deadline), valid);
        var forms = new MetricParameterForms(metrics, ontology, mock(SubjectValueResolver.class));
        var formOwner = new WorkbenchMetricMetadata().workbenchMetricParameterForm(forms).handler();
        var requestThread = Thread.currentThread();
        when(metricForm.read(any(), any(), any())).thenAnswer(call -> {
            assertNotSame(requestThread, Thread.currentThread());
            return formOwner.read(call.getArgument(0), call.getArgument(1), call.getArgument(2));
        });
        String item = batch(metricRead("parameterForm", "person"));
        http.perform(request(item).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].payload.values.threshold").value("35"))
            .andExpect(jsonPath("$.results[0].payload.fields.length()").value(1));
        http.perform(request(item).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].status").value("forbidden"));
        http.perform(request(item).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].code").value("RETRIEVAL_RUN_CLOSED"));
        http.perform(request(item).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].code").value("CALLER_EXPIRED"));
        http.perform(request(item).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].payload.values.threshold").value("35"));
        when(identity.getCurrentCredentialExpiresAt()).thenReturn(1L);
        http.perform(request(item).header(AgentExecutionScope.CALLER_HEADER, CALLER))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].code").value("UNAUTHENTICATED"));
        verify(metricForm, times(2)).read(any(), any(), any());
    }

    @Test
    void refusesAnAuthenticatedViewerWithoutADomainBeforeLookingUpEntries() throws Exception {
        when(viewer.isEnable()).thenReturn(true);
        when(viewer.getId()).thenReturn("u");
        when(identity.verifyWorkbenchPanelViewer()).thenReturn(viewer);
        var locate = """
            {"kind":"locate","entries":[{"applicationId":"app-a","useId":"use"}]}
            """;
        http.perform(request(locate)).andExpect(status().isForbidden());
        verify(identity).verifyWorkbenchPanelViewer();
        verifyNoInteractions(applications, authorization);

        when(identity.verifyWorkbenchPanelViewer()).thenReturn(null);
        http.perform(request(locate)).andExpect(status().isUnauthorized());
    }

    @Test
    void locateReturnsIdentityAndRegistrationsInOrderWithoutResolvingSubjectOrAdmittingUse() throws Exception {
        authenticated();
        registration();
        when(viewer.getUserName()).thenReturn("Viewer name");
        http.perform(request("""
                {"kind":"locate","entries":[{"applicationId":"missing","useId":"use"},
                {"applicationId":"app-a","useId":"use"},{"applicationId":"app-a"}]}
                """))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.viewer.userId").value("u"))
            .andExpect(jsonPath("$.viewer.domainId").value("d"))
            .andExpect(jsonPath("$.viewer.userName").value("Viewer name"))
            .andExpect(jsonPath("$.entries[0].kind").value("error"))
            .andExpect(jsonPath("$.entries[0].status").value(404))
            .andExpect(jsonPath("$.entries[1].kind").value("ready"))
            .andExpect(jsonPath("$.entries[1].entry.applicationId").value("app-a"))
            .andExpect(jsonPath("$.entries[1].entry.use.panelId").value("panel"))
            .andExpect(jsonPath("$.entries[1].entry.use.inputs.selected.literal.key").value("registered"))
            .andExpect(jsonPath("$.entries[1].entry.framePanelId").value("frame"))
            .andExpect(jsonPath("$.entries[1].entry.includePlatformAgentsInChat").value(false))
            .andExpect(jsonPath("$.entries[1].skillSourceRefs").doesNotExist())
            .andExpect(jsonPath("$.entries[2].status").value(400));
        verify(identity).verifyWorkbenchPanelViewer();
        verify(identity, never()).getCurrentUser();
        verify(applications).panelReadRegistrations("d");
        verifyNoInteractions(authorization, handler);
    }

    @Test
    void changedRegistrationNeverCallsUseOrOwnerAndResultsKeepInputOrder() throws Exception {
        authenticated();
        registration();
        when(viewer.getId()).thenReturn("admin");
        var readSubject = subject.withJavaUserId("admin");
        when(authorization.decide(eq(readSubject), any())).thenReturn(new Decision(true, null, null));
        when(handler.read(eq(readSubject), any())).thenAnswer(call -> {
            assertEquals(Locale.FRANCE, LocaleContextHolder.getLocale());
            return Map.of("total", 1);
        });
        http.perform(request(batch(read("registered", "old-panel", "frame", "registered"),
                    read("frame", "panel", "old-frame", "registered"), read("registered", "panel", "frame", "old-input"),
                    read("registered", "panel", "frame", "registered")))
                .header(HttpHeaders.ACCEPT_LANGUAGE, "fr-FR"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.viewer.userId").value("u"))
            .andExpect(jsonPath("$.viewer.domainId").value("d"))
            .andExpect(jsonPath("$.results[0].code").value("PANEL_ENTRY_CHANGED"))
            .andExpect(jsonPath("$.results[1].code").value("PANEL_ENTRY_CHANGED"))
            .andExpect(jsonPath("$.results[2].code").value("PANEL_ENTRY_CHANGED"))
            .andExpect(jsonPath("$.results[3].status").value("ready"))
            .andExpect(jsonPath("$.results[3].payload.total").value(1));
        assertNull(worker.submit(LocaleContextHolder::getLocaleContext).get());
        verify(identity).verifyWorkbenchPanelViewer();
        verify(identity, never()).getCurrentUser();
        verify(authorization).resolveSubject(subject.identity());
        verify(applications).panelReadRegistrations("d");
        verify(authorization).decide(eq(readSubject), any(Entry.class));
        verify(authorization).decide(eq(readSubject), any(ObjectAccess.class));
        verify(handler).read(readSubject, Map.of("selected", "registered"));
    }

    @Test
    void mismatchedViewerNeverReadsRegistrationsOrResolvesSubject() throws Exception {
        authenticated();
        var body = batch(read("registered", "panel", "frame", "registered")).replace("\"userId\":\"u\"", "\"userId\":\"different\"");
        http.perform(request(body)).andExpect(status().isForbidden());
        verify(identity).verifyWorkbenchPanelViewer();
        verifyNoInteractions(applications, authorization, handler);
    }

    @Test
    void entryRevocationRefusesEveryPlacementBeforeUseOrOwnerReads() throws Exception {
        authenticated();
        registration();
        var entry = new Entry(new ObjectTarget("d", Kind.ENTRY, "app-a/use"));
        when(authorization.decide(same(subject), eq(entry))).thenReturn(new Decision(true, null, null));
        when(authorization.decide(same(subject), any(ObjectAccess.class))).thenReturn(new Decision(true, null, null));
        when(handler.read(same(subject), any())).thenReturn(Map.of("total", 1));
        var body = batch(read("registered", "panel", "frame", "registered"), read("frame", "panel", "frame", "registered"));
        http.perform(request(body)).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.total").value(1))
            .andExpect(jsonPath("$.results[1].payload.total").value(1));
        verify(authorization).decide(same(subject), eq(entry));
        clearInvocations(authorization, handler);

        when(authorization.decide(same(subject), eq(entry))).thenReturn(new Decision(false, "ENTRY_FORBIDDEN", "denied"));
        http.perform(request(body)).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("forbidden"))
            .andExpect(jsonPath("$.results[0].code").value("ENTRY_FORBIDDEN"))
            .andExpect(jsonPath("$.results[0].payload").doesNotExist())
            .andExpect(jsonPath("$.results[1].status").value("forbidden"))
            .andExpect(jsonPath("$.results[1].code").value("ENTRY_FORBIDDEN"))
            .andExpect(jsonPath("$.results[1].payload").doesNotExist());
        verify(authorization).decide(same(subject), eq(entry));
        verify(authorization, never()).decide(any(), any(ObjectAccess.class));
        verifyNoInteractions(handler);
    }

    @Test
    void deniedUseNeverCallsOwner() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any(Entry.class))).thenReturn(new Decision(true, null, null));
        when(authorization.decide(same(subject), any(ObjectAccess.class))).thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "denied"));
        http.perform(request(batch(read("registered", "panel", "frame", "registered"))))
            .andExpect(status().isOk()).andExpect(jsonPath("$.results[0].status").value("forbidden"))
            .andExpect(jsonPath("$.results[0].code").value("OBJECT_FORBIDDEN"));
        verifyNoInteractions(handler);
    }

    @Test
    void liveDataIsCapturedOnceAfterUseWhileMetricsKeepTheirOwnAdmission() throws Exception {
        authenticated();
        registration();
        var requestThread = Thread.currentThread();
        var customerRead = read("registered", "panel", "frame", "registered").replace("example:type", "customer:ObjectType");
        var metricMetadata = customerRead.replace("customer:ObjectType", "platform:MetricView").replace("\"query\"", "\"parameterForm\"");
        var metricOutput = metricMetadata.replace("\"parameterForm\"", "\"result\"");

        http.perform(request(batch())).andExpect(status().isOk()).andExpect(jsonPath("$.results").isEmpty());
        verifyNoInteractions(applications, authorization, dataPermissions);
        when(authorization.decide(same(subject), any(Entry.class))).thenReturn(new Decision(true, null, null));
        when(authorization.decide(same(subject), any(ObjectAccess.class))).thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "denied"));
        http.perform(request(batch(customerRead, metricMetadata))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("forbidden"))
            .andExpect(jsonPath("$.results[1].status").value("forbidden"));
        verifyNoInteractions(dataPermissions, customer, metricForm, metricResult);
        verify(identity, never()).requireQueryAccess("u", "d");

        var permission = new UserDataPermission();
        permission.setFullData(true);
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(dataPermissions.getDataPermission("u", "d")).thenAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            return permission;
        });
        when(customer.read(any(), any())).thenAnswer(call -> {
            assertNotSame(requestThread, Thread.currentThread());
            assertSame(permission, call.<SubjectContext>getArgument(0).liveDataPermission());
            return Map.of("customerRow", "visible");
        });
        doThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Query access denied")).when(identity).requireQueryAccess("u", "d");
        http.perform(request(batch(customerRead, customerRead))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.customerRow").value("visible"))
            .andExpect(jsonPath("$.results[1].status").value("ready"));
        verify(dataPermissions).getDataPermission("u", "d");
        verify(identity, never()).requireQueryAccess("u", "d");

        clearInvocations(dataPermissions);
        http.perform(request(batch(metricMetadata, customerRead, metricOutput))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].error").value("Query access denied"))
            .andExpect(jsonPath("$.results[1].status").value("ready"))
            .andExpect(jsonPath("$.results[2].status").value("forbidden"));
        verify(dataPermissions).getDataPermission("u", "d");
        verify(identity).requireQueryAccess("u", "d");
        verify(identity, never()).getCurrentCredentialExpiresAt();
        verifyNoInteractions(metricForm, metricResult);

        clearInvocations(dataPermissions, identity);
        doNothing().when(identity).requireQueryAccess("u", "d");
        when(identity.getCurrentCredentialExpiresAt()).thenReturn(123L);
        when(metricForm.read(any(), any(), any())).thenAnswer(call -> {
            assertNotSame(requestThread, Thread.currentThread());
            assertTrue(call.<QueryAccessService.Access>getArgument(0).permission().isFullData());
            return Map.of("metricForm", "ready");
        });
        when(metricResult.read(any(), any(), any())).thenAnswer(call -> {
            assertSame(requestThread, Thread.currentThread());
            var access = call.<QueryAccessService.Access>getArgument(0);
            assertTrue(access.permission().isFullData());
            assertEquals(123L, access.expiresAt());
            return Map.of("metricResult", "ready");
        });
        http.perform(request(batch(metricMetadata, customerRead, metricOutput))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.metricForm").value("ready"))
            .andExpect(jsonPath("$.results[1].status").value("ready"))
            .andExpect(jsonPath("$.results[2].payload.metricResult").value("ready"));
        verify(dataPermissions).getDataPermission("u", "d");
        verify(identity).verifyWorkbenchPanelViewer();
        verify(identity).requireQueryAccess("u", "d");
        verify(identity).getCurrentCredentialExpiresAt();
    }


    @Test
    void executionUserReadsReuseEffectiveAdministrationAndResolveSelectionsWithoutReauthentication() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(any(), any())).thenReturn(new Decision(true, null, null));
        var effectiveAdmin = new SubjectContext(subject.identity(),
            new RoleResolution(Set.of(), Set.of(), List.of(), Set.of(), Map.of(), true), Map.of(), Set.of(), Set.of());
        var ordinary = new SubjectContext(subject.identity(),
            new RoleResolution(Set.of(), Set.of(), List.of(), Set.of(), Map.of(), false), Map.of(), Set.of(), Set.of());
        when(authorization.resolveSubject(subject.identity())).thenReturn(effectiveAdmin, ordinary);
        when(executionIdentity.options("d", "", 1, 20)).thenReturn(List.of(
            new AgentExecutionIdentity.Option("b", "Bob"), new AgentExecutionIdentity.Option("a", "Alice")));
        when(executionIdentity.options("d", "ali", 2, 10)).thenReturn(List.of(new AgentExecutionIdentity.Option("a", "Alice")));
        when(executionIdentity.selected("d", "a")).thenReturn(new AgentExecutionIdentity.Selected("a", "Alice", true, null));
        when(executionIdentity.selected("d", "off")).thenReturn(new AgentExecutionIdentity.Selected("off", "Bob", false, "disabled"));
        when(executionIdentity.selected("d", "deleted")).thenReturn(new AgentExecutionIdentity.Selected("deleted", "deleted", false, "deleted"));
        when(executionIdentity.selected("d", "left")).thenReturn(new AgentExecutionIdentity.Selected("left", "Chen", false, "not-member"));
        var path = read("registered", "panel", "frame", "registered").replace("example:type", "platform:User");
        var options = path.replace("\"query\"", "\"options\"");
        var first = options.replace("{\"selected\":\"registered\"}", "{}");
        var second = options.replace("{\"selected\":\"registered\"}", "{\"keyword\":\"ali\",\"page\":{\"number\":2,\"size\":10}}");
        var resolve = path.replace("\"query\"", "\"resolve\"").replace("{\"selected\":\"registered\"}", "{\"values\":%s}");

        http.perform(request(batch(first, second, resolve.formatted("[\"off\",null,\"a\",\"deleted\",\"left\",\"off\"]")))
                .locale(Locale.FRENCH)).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.options[*].primaryKey", org.hamcrest.Matchers.is(List.of("@default", "b", "a"))))
            .andExpect(jsonPath("$.results[0].payload.options[0].value").hasJsonPath())
            .andExpect(jsonPath("$.results[0].payload.options[0].value").value(nullValue()))
            .andExpect(jsonPath("$.results[0].payload.options[0].label").value("fr:panels.agentOptions.executionOwn"))
            .andExpect(jsonPath("$.results[1].payload.options[*].value", org.hamcrest.Matchers.is(List.of("a"))))
            .andExpect(jsonPath("$.results[2].payload.options[*].primaryKey",
                org.hamcrest.Matchers.is(List.of("off", "@default", "a", "deleted", "left", "off"))))
            .andExpect(jsonPath("$.results[2].payload.options[0].unavailable.reason").value("fr:panels.agentOptions.disabled"))
            .andExpect(jsonPath("$.results[2].payload.options[1].value").hasJsonPath())
            .andExpect(jsonPath("$.results[2].payload.options[1].value").value(nullValue()))
            .andExpect(jsonPath("$.results[2].payload.options[2].unavailable").doesNotHaveJsonPath())
            .andExpect(jsonPath("$.results[2].payload.options[3].unavailable.reason").value("fr:panels.agentOptions.deleted"))
            .andExpect(jsonPath("$.results[2].payload.options[4].unavailable.reason").value("fr:panels.agentOptions.not-member"));

        var paged = options.replace("{\"selected\":\"registered\"}", "{\"page\":{\"number\":%s,\"size\":%s}}");
        http.perform(request(batch(first, second, resolve.formatted("[1]"), resolve.formatted("[\"\"]"),
                resolve.formatted("[\" \"]"), resolve.formatted("[\"anonymous\"]"),
                paged.formatted(1, 101), paged.formatted(2147483648L, 10), paged.formatted(1, 2147483648L))))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].payload.options[*].primaryKey", org.hamcrest.Matchers.is(List.of("@default"))))
            .andExpect(jsonPath("$.results[1].payload.options").isEmpty())
            .andExpect(jsonPath("$.results[2:].status", org.hamcrest.Matchers.everyItem(org.hamcrest.Matchers.is("error"))))
            .andExpect(jsonPath("$.results[2:].code", org.hamcrest.Matchers.is(List.of("PANEL_READ_INPUT_INVALID", "PANEL_READ_INPUT_INVALID",
                "INVALID_REQUEST", "PANEL_READ_OWNER_RESPONSE_INVALID", "INVALID_REQUEST", "INVALID_REQUEST", "INVALID_REQUEST"))));
        verify(executionIdentity).options("d", "", 1, 20);
        verify(executionIdentity).options("d", "ali", 2, 10);
        verify(executionIdentity, times(2)).selected("d", "off");
        verify(executionIdentity).selected("d", "a");
        verify(executionIdentity).selected("d", "deleted");
        verify(executionIdentity).selected("d", "left");
        verify(executionIdentity).selected("d", "anonymous");
        verifyNoMoreInteractions(executionIdentity);
        verify(identity, times(2)).verifyWorkbenchPanelViewer();
        verify(identity, never()).getCurrentUser();
    }

    @Test
    void ownerErrorsKeepTheirCodesAndDoNotEraseOtherResults() throws Exception {
        authenticated();
        registration();
        when(authorization.decide(same(subject), any())).thenReturn(new Decision(true, null, null));
        when(handler.read(same(subject), any()))
            .thenThrow(OntologyModelException.notFound("ONTOLOGY_OBJECT_NOT_FOUND", "Object missing"))
            .thenThrow(new OwnerRefusal("USER_NOT_FOUND", "Member missing"))
            .thenReturn(Map.of("total", 1));
        var item = read("registered", "panel", "frame", "registered");
        http.perform(request(batch(item, item, item))).andExpect(status().isOk())
            .andExpect(jsonPath("$.results[0].status").value("empty"))
            .andExpect(jsonPath("$.results[0].code").value("ONTOLOGY_OBJECT_NOT_FOUND"))
            .andExpect(jsonPath("$.results[1].status").value("error"))
            .andExpect(jsonPath("$.results[1].code").value("USER_NOT_FOUND"))
            .andExpect(jsonPath("$.results[2].payload.total").value(1));
    }

    @Test
    void openReturnsRegistrationAndTheSameSubjectsDefinitionRangesWithoutHints() throws Exception {
        authenticated();
        when(applications.openPanelEntry("/ontology", null, null, subject)).thenReturn(JSONObject.of(
            "use", REGISTRATION.use(), "framePanelId", "frame", "allowStandalone", false));
        when(authorization.readObjectRanges(subject, Kind.PANEL, Set.of(Verb.USE))).thenReturn(
            Map.of(Verb.USE, new AuthorizationService.ObjectVisibilityRange(true, "u", Set.of("extra"), false)));
        http.perform(request("""
                {"kind":"open","entry":{"path":"/ontology"},"visibleKinds":[{"kind":"PANEL","verbs":["USE"]}]}
                """))
            .andExpect(status().isOk()).andExpect(jsonPath("$.entry.use.panelId").value("panel"))
            .andExpect(jsonPath("$.entry.allowStandalone").value(false))
            .andExpect(jsonPath("$.entry.rootPanelId").doesNotExist())
            .andExpect(jsonPath("$.entry.registrationRevision").doesNotExist())
            .andExpect(jsonPath("$.visibility.PANEL.USE.objectIds[0]").value("extra"))
            .andExpect(jsonPath("$.subject").doesNotExist()).andExpect(jsonPath("$.roles").doesNotExist());
        verify(authorization).resolveSubject(subject.identity());
    }

    @Test
    void admitEntrySharesTheSameEntryAdmissionDecisionAsPanelReads() throws Exception {
        authenticated();
        registration();
        var target = ApplicationCatalog.entryTarget("d", "app-a", "use");
        when(authorization.decide(same(subject), eq(new Entry(target))))
            .thenReturn(new Decision(true, null, null))
            .thenReturn(new Decision(false, "ENTRY_FORBIDDEN", "No access to entry"));

        http.perform(request("""
                {"kind":"admit-entry","applicationId":"app-a","useId":"use"}
                """))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.status").value("ready"))
            .andExpect(jsonPath("$.viewer.domainId").value("d"));

        http.perform(request("""
                {"kind":"admit-entry","applicationId":"app-a","useId":"use"}
                """))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.status").value("forbidden"))
            .andExpect(jsonPath("$.code").value("ENTRY_FORBIDDEN"))
            .andExpect(jsonPath("$.reason").value("No access to entry"));

        http.perform(request("""
                {"kind":"admit-entry","applicationId":"other-app","useId":"use"}
                """))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.status").value("empty"))
            .andExpect(jsonPath("$.code").value("PANEL_ENTRY_NOT_FOUND"));

        http.perform(request("""
                {"kind":"admit-entry","applicationId":"app-a","useId":"use"}
                """).header(AgentExecutionScope.CALLER_HEADER, "caller-scope"))
            .andExpect(status().isForbidden());
    }

    @Test
    void requiresServiceAndOrdinaryUserCredentials() throws Exception {
        var unauthenticated = post(WorkbenchPanelReadsController.PATH).contentType(MediaType.APPLICATION_JSON)
            .content("{\"kind\":\"locate\",\"entries\":[]}");
        http.perform(unauthenticated).andExpect(status().isForbidden());
        verifyNoInteractions(identity, authorization);
        http.perform(unauthenticated.header(WorkbenchServiceAuthentication.HEADER, "service")).andExpect(status().isUnauthorized());
        verify(identity).verifyWorkbenchPanelViewer();
        verifyNoInteractions(authorization, applications, handler);
    }
}
