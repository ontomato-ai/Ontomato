package io.ontomato.dataengine.controller;

import io.ontomato.dataengine.bean.AuditLog;
import io.ontomato.dataengine.core.bean.Page;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.AuditLogService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.ManagementOperations;
import io.ontomato.dataengine.service.authorization.ManagementOperations.Operation;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeFormatterBuilder;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class AuditLogController {

    private static final String READ = "records.audit.read";
    private static final Map<String, String> BUSINESSES = Map.of(
            AuditLog.BUSSINESS_BKNOWLEDGE, "AuditLog.business.knowledge",
            "BTERM", "AuditLog.business.glossary",
            AuditLog.BUSSINESS_BEXAMPLE, "AuditLog.business.example",
            AuditLog.BUSSINESS_SCHEMA, "Schema",
            AuditLog.BUSSINESS_ANALYSIS, "AuditLog.business.analysis");
    private static final Map<String, OperationStyle> OPERATIONS = Map.of(
            AuditLog.OPERATION_ADD, new OperationStyle("AuditLog.operation.add", "info"),
            AuditLog.OPERATION_UPD, new OperationStyle("AuditLog.operation.modify", "warning"),
            AuditLog.OPERATION_DEL, new OperationStyle("AuditLog.operation.delete", "danger"));
    private static final Set<String> QUERY_PARAMETERS = Set.of("page", "business", "operation");
    private static final DateTimeFormatter OPERATE_TIME = new DateTimeFormatterBuilder().appendInstant(3).toFormatter();

    private record OperationStyle(String labelKey, String tone) {}

    @Component
    public static final class Operations implements ManagementOperations.Contributor {
        @Override
        public List<Operation> managementOperations() {
            return List.of(new Operation(READ, "Read audit logs", ManagementOperations.Access.READ));
        }
    }

    @Autowired
    private ManagementRequestAccess management;

    @Autowired
    private AuditLogService auditLogService;

    @Autowired
    private LangService langService;

    @Bean
    WorkbenchPanelRead auditLogPanelQuery() {
        return new WorkbenchPanelRead("platform:AuditLog", "query", (subject, parameters) -> {
            management.require(subject, READ);
            var page = panelPage(parameters, subject.identity().domainId());
            String language = LocaleContextHolder.getLocale().toLanguageTag();
            var labels = fieldLabels(language);
            return Map.of("rows", page.getData().stream().map(entry -> panelRecord(entry, language, labels, false)).toList(),
                    "total", page.getTotalRows());
        });
    }

    @Bean
    WorkbenchPanelRead auditLogPanelRecord() {
        return new WorkbenchPanelRead("platform:AuditLog", "record", (subject, parameters) -> {
            management.require(subject, READ);
            String id = auditId(parameters.get("primaryKey"));
            if (id == null) throw invalidRequest("Invalid audit log ID");
            AuditLog entry = auditLogService.queryById(id, subject.identity().domainId());
            if (entry == null) throw new OwnerRefusal("NOT_FOUND", "Audit log not found");
            String language = LocaleContextHolder.getLocale().toLanguageTag();
            return panelRecord(entry, language, fieldLabels(language), true);
        });
    }

    private Page<AuditLog> panelPage(Map<String, Object> parameters, String domainId) {
        if (!QUERY_PARAMETERS.containsAll(parameters.keySet())) throw invalidRequest("Unknown audit log query parameter");
        String business = filter(parameters, "business", BUSINESSES.keySet());
        String operation = filter(parameters, "operation", OPERATIONS.keySet());
        int pageNum = 1;
        int pageSize = 20;
        if (parameters.containsKey("page")) {
            if (!(parameters.get("page") instanceof Map<?, ?> page) || page.size() != 2
                    || !(page.get("number") instanceof Integer number) || number < 1
                    || !(page.get("size") instanceof Integer size) || size < 1 || size > 100)
                throw invalidRequest("Invalid audit log page number or size");
            pageNum = number;
            pageSize = size;
        }

        var result = auditLogService.queryPage(pageNum, pageSize, business, operation, domainId);
        long lastPage = Math.max(1, result.getTotalPages());
        return pageNum > lastPage
                ? auditLogService.queryPage((int) lastPage, pageSize, business, operation, domainId)
                : result;
    }

    private Map<String, String> fieldLabels(String language) {
        Map<String, String> labels = new LinkedHashMap<>();
        for (String field : List.of("business", "operation", "description", "userId", "userName", "byAi", "parameters", "operateTime"))
            labels.put(field, langService.get(language, "AuditLog.field." + field));
        return labels;
    }

    private Map<String, Object> panelRecord(AuditLog entry, String language, Map<String, String> labels, boolean detail) {
        String business = Objects.toString(entry.getBussiness(), "");
        String businessKey = BUSINESSES.get(business);
        String businessLabel = business;
        if (businessKey != null) {
            businessLabel = AuditLog.BUSSINESS_SCHEMA.equals(business) ? businessKey : langService.get(language, businessKey);
        }
        String operation = Objects.toString(entry.getOperation(), "");
        var style = OPERATIONS.get(operation);
        String description = Objects.toString(entry.getDescription(), "");

        Map<String, String> fields = new LinkedHashMap<>();
        fields.put("business", businessLabel);
        fields.put("operation", style == null ? operation : langService.get(language, style.labelKey()));
        fields.put("description", description);
        fields.put("userId", Objects.toString(entry.getUserId(), ""));
        fields.put("userName", Objects.toString(entry.getUserName(), ""));
        fields.put("byAi", Objects.toString(entry.getByAi(), ""));
        fields.put("operateTime", entry.getOperateTime() == null ? "" : OPERATE_TIME.format(Instant.ofEpochMilli(entry.getOperateTime())));
        if (detail) fields.put("parameters", Objects.toString(entry.getParamter(), ""));

        Map<String, String> tones = new LinkedHashMap<>();
        if (!businessLabel.isEmpty()) tones.put("business", "default");
        if (!operation.isEmpty()) tones.put("operation", style == null ? "default" : style.tone());

        Map<String, Object> record = new LinkedHashMap<>();
        record.put("primaryKey", entry.getId());
        record.put("label", description.isEmpty() ? entry.getId() : description);
        record.put("fieldLabels", labels);
        record.put("fields", fields);
        if (!tones.isEmpty()) record.put("tones", tones);
        return record;
    }

    private static String filter(Map<String, Object> parameters, String name, Set<String> options) {
        if (!parameters.containsKey(name)) return null;
        if (!(parameters.get(name) instanceof String value) || !options.contains(value))
            throw invalidRequest("Invalid audit log " + name + " filter");
        return value;
    }

    private static String auditId(Object value) {
        return value instanceof String id && !id.isBlank() && id.length() <= 64 ? id : null;
    }

    private static ResponseStatusException invalidRequest(String reason) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, reason);
    }
}
