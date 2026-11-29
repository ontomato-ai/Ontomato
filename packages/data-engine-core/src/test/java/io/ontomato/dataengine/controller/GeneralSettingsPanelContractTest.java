package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.config.BusinessConfig;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.BusinessConfigService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.AuthorizationService.CredentialLimit;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;

class GeneralSettingsPanelContractTest {
    private static final Map<String, Object> SELECTED = Map.of("primaryKey", "general");
    private final ObjectMapper json = new ObjectMapper();
    private final BusinessConfigController controller = new BusinessConfigController();
    private final SubjectContext subject = mock(SubjectContext.class);
    private final ManagementRequestAccess management = mock(ManagementRequestAccess.class);
    private final BusinessConfig stored = new BusinessConfig();

    @BeforeEach
    void setUp() {
        var configs = mock(BusinessConfigService.class);
        var labels = mock(LangService.class);
        when(subject.identity()).thenReturn(new VerifiedIdentity("settings-domain", "reader", CredentialLimit.UNRESTRICTED));
        when(configs.get("settings-domain")).thenReturn(stored);
        when(labels.installedLanguages()).thenReturn(Set.of("en", "ja", "zh-TW"));
        when(labels.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
        ReflectionTestUtils.setField(controller, "businessConfigService", configs);
        ReflectionTestUtils.setField(controller, "langService", labels);
        ReflectionTestUtils.setField(controller, "management", management);
        stored.setKnowledgeMaxResult(0);
        stored.setDslCookerTimeout(2500L);
        stored.setLang("uninstalled");
    }

    @Test
    void answersTheRegisteredListRecordAndFormWithDisplayValues() {
        JsonNode list = answer(controller.generalSettingsPanelList(), Map.of());
        JsonNode record = answer(controller.generalSettingsPanelRecord(), SELECTED);
        assertEquals(record, list.get(0));
        assertEquals("general", record.path("primaryKey").asText());
        assertEquals("1", record.at("/fields/knowledgeMaxResult").textValue());
        assertEquals("3", record.at("/fields/dslCookerTimeoutSeconds").textValue());
        assertEquals("GeneralSettings.lang", record.at("/fieldLabels/lang").asText());

        JsonNode form = answer(controller.generalSettingsPanelForm(), SELECTED);
        assertEquals(1, form.at("/values/knowledgeMaxResult").asInt());
        assertEquals(3, form.at("/values/dslCookerTimeoutSeconds").asInt());
        assertEquals("zh-TW", form.at("/values/lang").asText());
        assertTrue(form.path("errors").isEmpty());
        assertEquals(json.valueToTree(List.of("zh-TW", "en", "ja")), form.at("/fields/2/valueSchema/enum"));
        var selectedOption = form.at("/fields/2/control/options/0");
        assertEquals("zh-TW", selectedOption.path("value").asText());
        assertEquals(selectedOption.path("label"), record.at("/fields/lang"));
        assertEquals(10, form.at("/fields/1/control/step").asInt());
        assertEquals("POST", form.at("/save/method").asText());
        assertEquals("/api/system-config/general", form.at("/save/path").asText());
        assertFalse(form.at("/save/bodySchema/additionalProperties").booleanValue());
        assertFalse(form.at("/save/bodySchema").has("required"));
    }

    @Test
    void overlaysDraftValuesAndReportsFieldErrors() {
        JsonNode form = answer(controller.generalSettingsPanelForm(), Map.of("primaryKey", "general",
                "values", Map.of("knowledgeMaxResult", 5, "dslCookerTimeoutSeconds", 0.5, "lang", "fr", "extra", true)));
        assertEquals(5, form.at("/values/knowledgeMaxResult").asInt());
        assertEquals(0.5, form.at("/values/dslCookerTimeoutSeconds").asDouble());
        assertEquals("fr", form.at("/values/lang").asText());
        assertEquals("/dslCookerTimeoutSeconds", form.at("/errors/0/field").asText());
        assertEquals("invalid_number", form.at("/errors/0/code").asText());
        assertEquals(form.at("/errors/0"), form.at("/errors/1"));
        assertEquals("/lang", form.at("/errors/2/field").asText());
        assertEquals("invalid_option", form.at("/errors/2/code").asText());
        assertEquals("/lang", form.at("/errors/3/field").asText());
        assertEquals("invalid_number", form.at("/errors/3/code").asText());
    }

    @Test
    void refusesInvalidKeysAndUnauthorizedReads() {
        var list = controller.generalSettingsPanelList();
        var record = controller.generalSettingsPanelRecord();
        var form = controller.generalSettingsPanelForm();
        for (var read : List.of(record, form)) {
            assertEquals("NOT_FOUND", assertThrows(OwnerRefusal.class,
                    () -> answer(read, Map.of("primaryKey", "other"))).code());
        }
        doThrow(new ResponseStatusException(HttpStatus.FORBIDDEN)).when(management).require(subject, "settings.general.read");
        for (var read : List.of(list, record, form)) {
            assertEquals(HttpStatus.FORBIDDEN, assertThrows(ResponseStatusException.class,
                    () -> answer(read, SELECTED)).getStatusCode());
        }
    }

    private JsonNode answer(WorkbenchPanelRead read, Map<String, Object> parameters) {
        return json.valueToTree(read.handler().read(subject, parameters));
    }
}
