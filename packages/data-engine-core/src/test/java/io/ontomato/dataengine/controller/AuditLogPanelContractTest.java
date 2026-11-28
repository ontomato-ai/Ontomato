package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.ontomato.dataengine.bean.AuditLog;
import io.ontomato.dataengine.core.bean.Page;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.AuditLogService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.AuthorizationService.CredentialLimit;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import java.io.File;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;

class AuditLogPanelContractTest {
    @Test
    void answersThroughTheRegisteredOwnerReads() throws Exception {
        var audit = mock(AuditLogService.class);
        var management = mock(ManagementRequestAccess.class);
        var subject = mock(SubjectContext.class);
        when(subject.identity()).thenReturn(new VerifiedIdentity("audit-domain", "reader", CredentialLimit.UNRESTRICTED));
        var controller = new AuditLogController();
        ReflectionTestUtils.setField(controller, "auditLogService", audit);
        ReflectionTestUtils.setField(controller, "management", management);
        LangService labels = (language, key) -> language + ":" + key;
        ReflectionTestUtils.setField(controller, "langService", labels);

        var entry = new AuditLog();
        entry.setId("audit-17");
        entry.setBussiness(AuditLog.BUSSINESS_BKNOWLEDGE);
        entry.setOperation(AuditLog.OPERATION_ADD);
        entry.setByAi(false);
        entry.setOperateTime(1000L);
        entry.setParamter("{\"source\":\"test\"}");
        when(audit.queryPage(3, 1, AuditLog.BUSSINESS_BKNOWLEDGE, AuditLog.OPERATION_ADD, "audit-domain"))
            .thenReturn(new Page<>(3, 1, 2, List.of()));
        when(audit.queryPage(2, 1, AuditLog.BUSSINESS_BKNOWLEDGE, AuditLog.OPERATION_ADD, "audit-domain"))
            .thenReturn(new Page<>(2, 1, 2, List.of(entry)));
        when(audit.queryById(entry.getId(), "audit-domain")).thenReturn(entry);

        var query = controller.auditLogPanelQuery();
        var record = controller.auditLogPanelRecord();
        var queryParams = Map.<String, Object>of("business", AuditLog.BUSSINESS_BKNOWLEDGE,
            "operation", AuditLog.OPERATION_ADD, "page", Map.of("number", 3, "size", 1));
        var recordParams = Map.<String, Object>of("primaryKey", entry.getId());
        List<ReadAnswer> answers;
        LocaleContextHolder.setLocale(Locale.JAPANESE);
        try {
            answers = List.of(answer(query, subject, queryParams), answer(record, subject, recordParams));
        } finally {
            LocaleContextHolder.resetLocaleContext();
        }

        assertEquals("NOT_FOUND", assertThrows(OwnerRefusal.class,
            () -> record.handler().read(subject, Map.of("primaryKey", "missing"))).code());
        doThrow(new ResponseStatusException(HttpStatus.FORBIDDEN)).when(management).require(subject, "records.audit.read");
        for (var read : List.of(query, record)) {
            assertEquals(HttpStatus.FORBIDDEN, assertThrows(ResponseStatusException.class,
                () -> read.handler().read(subject, Map.of())).getStatusCode());
        }
        String output = System.getenv("AUDIT_LOG_CONTRACT_OUTPUT");
        if (output != null) new ObjectMapper().writeValue(new File(output), answers);
    }

    private static ReadAnswer answer(WorkbenchPanelRead read, SubjectContext subject, Map<String, Object> parameters) {
        return new ReadAnswer(read.type(), read.name(), read.handler().read(subject, parameters));
    }

    private record ReadAnswer(String type, String name, Object payload) {}
}
