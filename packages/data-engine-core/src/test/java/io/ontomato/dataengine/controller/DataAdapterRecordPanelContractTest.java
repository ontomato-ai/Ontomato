package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.config.multisource.DataSourceEntry;
import io.ontomato.dataengine.config.multisource.MultiDataSourceDefinition;
import io.ontomato.dataengine.dataAdapter.ConnectionSecretCodec;
import io.ontomato.dataengine.dataAdapter.DataAdapterConnection;
import io.ontomato.dataengine.dataAdapter.DataAdapterConnectionField;
import io.ontomato.dataengine.dataAdapter.DataAdapterProvider;
import io.ontomato.dataengine.dataAdapter.DataAdapterRegistry;
import io.ontomato.dataengine.dataAdapter.MultiDataSourceAdapterProvider;
import io.ontomato.dataengine.dataAdapter.SandboxCapability;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.SandboxPermissionPresentation;
import io.ontomato.dataengine.service.SandboxPermissionService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.CredentialLimit;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;

class DataAdapterRecordPanelContractTest {
    private static final String DOMAIN = "adapter-domain";
    private final ObjectMapper json = new ObjectMapper();
    private final BusinessConfigController controller = new BusinessConfigController();
    private final SubjectContext subject = mock(SubjectContext.class);
    private final ManagementRequestAccess management = mock(ManagementRequestAccess.class);
    private final BusinessConfigService configs = mock(BusinessConfigService.class);
    private final SandboxPermissionService permissions = mock(SandboxPermissionService.class);
    private final BusinessConfig stored = new BusinessConfig();
    private final Map<String, String> messages = new HashMap<>();

    @BeforeEach
    void setUp() throws Exception {
        var postgres = mock(DataAdapterProvider.class);
        when(postgres.type()).thenReturn("postgresql");
        when(postgres.label()).thenReturn("PostgreSQL");
        when(postgres.connectionFieldDefinitions()).thenReturn(List.of(
                new DataAdapterConnectionField("url", null, true, true, null, true)));
        var registry = new DataAdapterRegistry(List.of(postgres, new MultiDataSourceAdapterProvider()), null);
        for (var message : json.readTree(Path.of("conf-defaults/lang/en.json").toFile())) {
            messages.put(message.get("key").asText(), message.get("value").asText());
        }
        LangService labels = (locale, key) -> {
            assertEquals("en", locale);
            return messages.get(key);
        };
        LocaleContextHolder.setLocale(Locale.ENGLISH);
        when(subject.identity()).thenReturn(new VerifiedIdentity(DOMAIN, "reader", CredentialLimit.UNRESTRICTED));
        when(configs.get(DOMAIN)).thenReturn(stored);
        ReflectionTestUtils.setField(controller, "management", management);
        ReflectionTestUtils.setField(controller, "businessConfigService", configs);
        ReflectionTestUtils.setField(controller, "dataAdapterRegistry", registry);
        ReflectionTestUtils.setField(controller, "connectionSecretCodec", new ConnectionSecretCodec(registry, null));
        ReflectionTestUtils.setField(controller, "langService", labels);
        ReflectionTestUtils.setField(controller, "sandboxPermissions", permissions);
        ReflectionTestUtils.setField(controller, "sandboxPermissionPresentation", new SandboxPermissionPresentation(labels));
    }

    @AfterEach
    void restoreLocale() {
        LocaleContextHolder.resetLocaleContext();
    }

    @Test
    void returnsTheUnconfiguredDisplayAndCapabilityWithoutReadingAPersistedProbe() {
        var record = answer();
        assertEquals("domain", record.path("primaryKey").asText());
        assertEquals("", record.at("/outputs/currentType").textValue());
        assertEquals("unconfigured", record.at("/outputs/mode").asText());
        assertFalse(record.at("/outputs/configured").booleanValue());
        assertEquals("unsupported", record.at("/outputs/sandboxStatus").asText());
        assertFalse(record.at("/outputs/sandboxSupported").booleanValue());
        assertFalse(record.at("/outputs/sandboxCanCreateAndDrop").booleanValue());
        assertEquals("", record.at("/outputs/sandboxProbeNote").textValue());
        assertEquals("info", record.at("/tones/sandboxStatus").asText());
        assertEquals(record.path("label"), record.at("/fields/summary"));
        assertEquals(record.path("label"), record.at("/fields/sandboxStatus"));
        assertEquals(record.at("/outputs/sandboxReason"), record.at("/fields/sandboxDetail"));
        assertEquals(6, record.path("fields").size());
        assertEquals(6, record.path("fieldLabels").size());
        record.path("fields").fieldNames().forEachRemaining(field ->
                assertTrue(record.path("fieldLabels").path(field).isTextual(), field));
        assertEquals(8, record.path("outputs").size());
        verifyNoInteractions(permissions);
    }

    @Test
    void derivesTheSingleSourceSummaryFromTheMaskedEndpoint() {
        stored.setDataAdapter("postgresql");
        var connection = new DataAdapterConnection();
        connection.put("url", "jdbc:postgresql://db/private");
        connection.put("jdbcUrl", "jdbc:postgresql://fallback/app");
        stored.getDataAdapterConnections().put("postgresql", connection);
        when(permissions.read(DOMAIN, stored)).thenReturn(SandboxCapability.unchecked().json());

        var record = answer();
        assertEquals("postgresql", record.at("/outputs/currentType").asText());
        assertEquals("single", record.at("/outputs/mode").asText());
        assertTrue(record.at("/outputs/configured").booleanValue());
        assertEquals("PostgreSQL", record.path("label").asText());
        assertTrue(record.at("/fields/summary").asText().endsWith("******"));
        assertFalse(record.toString().contains("jdbc:postgresql://db/private"));
        assertFalse(record.toString().contains("jdbc:postgresql://fallback/app"));
    }

    @Test
    void listsMultiSourceIdsInStoredOrderWithInstalledLabels() {
        var multi = new MultiDataSourceDefinition();
        stored.setDataAdapter("multi");
        stored.setMultiDataSource(multi);
        when(permissions.read(DOMAIN, stored)).thenReturn(SandboxCapability.unsupported().json());
        assertEquals(messages.get("panels.dataAdapters.multiSourceNoSources"), answer().at("/fields/summary").asText());

        multi.setDataSources(List.of(source("warehouse", "postgresql"), source("crm", "legacy")));
        var record = answer();
        assertEquals("multi", record.at("/outputs/mode").asText());
        assertTrue(record.at("/fields/summary").asText().matches("2.*warehouse \\(PostgreSQL\\), crm \\(legacy\\)"));
    }

    @ParameterizedTest
    @MethodSource("sandboxStates")
    void presentsTheStoredSandboxStateAndPreservesItsWireFacts(SandboxCapability capability, String tone) {
        stored.setDataAdapter("postgresql");
        when(permissions.read(DOMAIN, stored)).thenReturn(capability.json());
        var record = answer();
        String key = "panels.dataAdapters.sandbox." + capability.status();
        assertEquals(messages.get(key), record.at("/fields/sandboxStatus").asText());
        String detail = record.at("/fields/sandboxDetail").asText();
        if ("failed".equals(capability.status())) {
            assertTrue(detail.endsWith(capability.reason()));
        } else {
            assertEquals(messages.get(key + "Detail"), detail);
        }
        assertEquals(tone, record.at("/tones/sandboxStatus").asText());
        assertEquals(capability.status(), record.at("/outputs/sandboxStatus").asText());
        assertEquals(capability.supported(), record.at("/outputs/sandboxSupported").booleanValue());
        assertEquals(capability.canCreateAndDrop(), record.at("/outputs/sandboxCanCreateAndDrop").booleanValue());
        assertEquals(capability.reason(), record.at("/outputs/sandboxReason").textValue());
        assertEquals(capability.probeNote(), record.at("/outputs/sandboxProbeNote").textValue());
    }

    static Stream<Arguments> sandboxStates() {
        return Stream.of(
                Arguments.of(SandboxCapability.passed(), "success"),
                Arguments.of(SandboxCapability.failed("create", new IllegalStateException("denied $1 {reason}")), "danger"),
                Arguments.of(SandboxCapability.unsupported(), "info"),
                Arguments.of(SandboxCapability.unchecked(), "warning"));
    }

    @Test
    void deniesWrongKeysAndSubjectsWithoutConnectionsReadBeforeAccessingFacts() {
        var read = controller.dataAdapterConfigPanelRecord();
        assertEquals("NOT_FOUND", assertThrows(OwnerRefusal.class,
                () -> read.handler().read(subject, Map.of("primaryKey", "other"))).code());
        doThrow(new ResponseStatusException(HttpStatus.FORBIDDEN)).when(management)
                .require(subject, "settings.connections.read");
        assertEquals(HttpStatus.FORBIDDEN, assertThrows(ResponseStatusException.class, this::answer).getStatusCode());
        verifyNoInteractions(configs, permissions);
    }

    private JsonNode answer() {
        var read = controller.dataAdapterConfigPanelRecord();
        return json.valueToTree(read.handler().read(subject, Map.of("primaryKey", "domain")));
    }

    private static DataSourceEntry source(String id, String adapterType) {
        var source = new DataSourceEntry();
        source.setId(id);
        source.setAdapterType(adapterType);
        return source;
    }
}
