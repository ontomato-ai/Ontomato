package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONArray;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OntologyModelException;
import io.ontomato.dataengine.service.OntologyModelService;
import io.ontomato.dataengine.service.OntologyModelReadScope;
import io.ontomato.dataengine.service.OntologyModelService.AttributeView;
import io.ontomato.dataengine.service.OntologyModelService.RelationshipView;
import io.ontomato.dataengine.service.OntologyModelService.ObjectTypeView;
import io.ontomato.dataengine.service.OntologyModelService.FormDescription;
import io.ontomato.dataengine.service.OntologyModelService.FormRequest;
import io.ontomato.dataengine.service.OntologyModelService.FormTarget;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Management;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.dao.DataAccessException;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

@Configuration(proxyBeanMethods = false)
public class OntologyModelPanelReads {
    private static final String OBJECT_TYPE = "platform:ObjectType";
    private static final String ATTRIBUTE = "platform:Attribute";
    private static final String RELATIONSHIP = "platform:Relationship";

    private final OntologyModelService model;
    private final AuthorizationService authorization;
    private final LangService messages;

    OntologyModelPanelReads(OntologyModelService model, AuthorizationService authorization, LangService messages) {
        this.model = model;
        this.authorization = authorization;
        this.messages = messages;
    }

    @Bean
    WorkbenchPanelRead objectTypeList() {
        return scopedRead(OBJECT_TYPE, "list", (domain, lang, p, scope) -> {
            var labels = model.fieldLabels(lang).objectType();
            return scope.visibleObjectTypes(model.objectTypes(domain, lang)).stream()
                    .map(view -> objectTypeRecord(view, labels, false)).toList();
        });
    }

    @Bean
    WorkbenchPanelRead objectTypeCount() {
        return count(OBJECT_TYPE, "objectTypes");
    }

    @Bean
    WorkbenchPanelRead objectTypeRecord() {
        return scopedRead(OBJECT_TYPE, "record", (domain, lang, p, scope) -> {
            String className = (String) p.get("primaryKey");
            scope.requireClasses(className);
            return objectTypeRecord(model.objectType(className, domain, lang), model.fieldLabels(lang).objectType(), true);
        });
    }

    private static Map<String, ?> objectTypeRecord(ObjectTypeView view, Map<String, String> labels, boolean includeModelingPath) {
        var key = view.primaryKey();
        String status = (String) key.get("status");
        String name = (String) key.get("name");
        var fields = new LinkedHashMap<String, Object>();
        fields.put("className", view.className());
        fields.put("showName", view.showName());
        fields.put("classDesc", view.classDesc());
        fields.put("attributeCount", Integer.toString(view.attributeCount()));
        fields.put("businessKeyCount", Integer.toString(view.businessKeyCount()));
        fields.put("relationshipCount", Integer.toString(view.relationshipCount()));
        fields.put("primaryKey", status);
        fields.put("primaryKeyCount", key.get("count").toString());
        if (name != null) fields.put("primaryKeyName", name);
        if (!view.searchableAttributes().isEmpty()) fields.put("searchableAttributes", view.searchableAttributes());

        var outputs = new LinkedHashMap<String, Object>();
        outputs.put("className", view.className());
        outputs.put("primaryKeyStatus", status);
        outputs.put("primaryKeyName", name == null ? "" : name);
        outputs.put("primaryKeyShowName", key.getOrDefault("showName", outputs.get("primaryKeyName")));
        outputs.put("primaryKeyCount", key.get("count"));
        outputs.put("attributeCount", view.attributeCount());
        outputs.put("businessKeyCount", view.businessKeyCount());
        outputs.put("relationshipCount", view.relationshipCount());
        if (includeModelingPath) outputs.put("modelingPath", "/ontology/visual-modeling?selectedNode="
                + URLEncoder.encode(view.className(), StandardCharsets.UTF_8) + "&back=playground");

        String tone = switch (status) {
            case "ok" -> "success";
            case "multiple" -> "danger";
            default -> "warning";
        };
        var fieldLabels = new LinkedHashMap<String, String>();
        labels.forEach((field, label) -> {
            if (fields.containsKey(field)) fieldLabels.put(field, label);
        });
        return Map.of("primaryKey", view.className(), "label", view.showName().isEmpty() ? view.className() : view.showName(),
                "fields", fields, "fieldLabels", fieldLabels, "tones", Map.of("primaryKey", tone), "outputs", outputs);
    }

    public String productGraphLabel(SubjectContext subject, String className) {
        requireRead(subject);
        var view = model.objectType(className, subject.identity().domainId(),
                LocaleContextHolder.getLocale().toLanguageTag());
        return view.showName().isEmpty() ? view.classDesc() : view.showName();
    }

    @Bean
    WorkbenchPanelRead objectTypeForm() {
        return form(OBJECT_TYPE, "form", (body, domain, lang, scope) -> {
            scope.requireObjectTypeForm(body);
            return model.objectTypeForm(body, domain, lang, false, true);
        });
    }

    @Bean
    WorkbenchPanelRead objectTypeCreateForm() {
        return form(OBJECT_TYPE, "createForm", (body, domain, lang, scope) -> {
            scope.requireObjectTypeForm(body);
            return model.objectTypeForm(body, domain, lang, false, true);
        });
    }

    @Bean
    WorkbenchPanelRead objectTypeInlineForm() {
        return form(OBJECT_TYPE, "inlineForm", (body, domain, lang, scope) -> {
            scope.requireObjectTypeForm(body);
            return model.objectTypeForm(body, domain, lang, true, true);
        });
    }

    @Bean
    WorkbenchPanelRead objectTypeOptions() {
        return scopedRead(OBJECT_TYPE, "options", (domain, lang, p, scope) -> Map.of("options",
                scope.visibleObjectTypes(model.objectTypes(domain, lang)).stream().map(OntologyModelPanelReads::objectTypeOption).toList()));
    }

    @Bean
    WorkbenchPanelRead objectTypeResolve() {
        return scopedRead(OBJECT_TYPE, "resolve", (domain, lang, p, scope) -> {
            var options = new LinkedHashMap<String, Map<String, Object>>();
            for (var view : scope.visibleObjectTypes(model.objectTypes(domain, lang)))
                options.put(view.className(), objectTypeOption(view));
            var values = (List<?>) p.get("values");
            return Map.of("options", values.stream().map(OntologyModelPanelReads::optionKey)
                    .map(name -> options.containsKey(name) ? options.get(name)
                            : Map.of("primaryKey", name, "value", name, "label", name, "unavailable",
                                Map.of("reason", messages.get(lang, "panels.ontologyModel.objectTypeUnavailable"))))
                    .toList());
        });
    }

    private static Map<String, Object> objectTypeOption(ObjectTypeView view) {
        var option = new LinkedHashMap<String, Object>();
        String name = view.className();
        String label = view.showName();
        option.put("primaryKey", name);
        option.put("value", name);
        option.put("label", label.isEmpty() || label.equals(name) ? name : label + " (" + name + ")");
        if (!view.classDesc().isEmpty()) option.put("description", view.classDesc());
        return option;
    }

    private static String optionKey(Object value) {
        if (value instanceof List<?> items)
            return items.stream().map(item -> item == null ? "" : optionKey(item)).collect(Collectors.joining(","));
        if (value instanceof Map<?, ?>) return "[object Object]";
        if (value instanceof Number number) {
            var decimal = new java.math.BigDecimal(number.toString()).stripTrailingZeros();
            int exponent = decimal.precision() - decimal.scale() - 1;
            return exponent >= 21 || exponent <= -7
                    ? decimal.toString().replace('E', 'e')
                    : decimal.toPlainString();
        }
        return String.valueOf(value);
    }

    @Bean
    WorkbenchPanelRead attributeList() {
        return scopedRead(ATTRIBUTE, "list", (domain, lang, p, scope) -> {
            String className = (String) p.get("className");
            scope.requireRequestedClass(className);
            var result = model.attributeRows(className, domain, lang);
            var views = scope.visibleAttributes(result.views());
            var labels = result.classLabels();
            if (scope.applies()) {
                labels = new LinkedHashMap<>();
                for (var view : views) labels.put(view.className(), result.classLabels().get(view.className()));
            }
            var facts = new LinkedHashMap<String, Object>();
            facts.put("views", views);
            facts.put("classLabels", labels);
            facts.put("fieldLabels", model.fieldLabels(lang).attribute());
            if (Boolean.TRUE.equals(p.get("includeDeleteFacts")))
                facts.put("relationshipFacts", attributeDeleteFacts(domain, lang, className, scope));
            return facts;
        });
    }

    @Bean
    WorkbenchPanelRead attributeCount() {
        return count(ATTRIBUTE, "attributes");
    }

    @Bean
    WorkbenchPanelRead attributeRecord() {
        return scopedRead(ATTRIBUTE, "record", (domain, lang, p, scope) -> {
            var result = model.attributeRecord((String) p.get("primaryKey"), domain, lang);
            scope.requireClasses(result.view().className());
            return attributePanelRecord(result.view(), result.classLabels().get(result.view().className()),
                    model.fieldLabels(lang).attribute());
        });
    }

    @Bean
    WorkbenchPanelRead attributeForm() {
        return form(ATTRIBUTE, "form", (body, domain, lang, scope) -> {
            scope.requireAttributeForm(body);
            return model.attributeForm(body, domain, lang, false, true);
        });
    }

    @Bean
    WorkbenchPanelRead attributeCreateForm() {
        return form(ATTRIBUTE, "createForm", (body, domain, lang, scope) -> {
            scope.requireAttributeForm(body);
            return model.attributeForm(body, domain, lang, false, true);
        });
    }

    @Bean
    WorkbenchPanelRead attributeInlineForm() {
        return form(ATTRIBUTE, "inlineForm", (body, domain, lang, scope) -> {
            scope.requireAttributeForm(body);
            return model.attributeForm(body, domain, lang, true, true);
        });
    }

    @Bean
    WorkbenchPanelRead relationshipList() {
        return scopedRead(RELATIONSHIP, "list", (domain, lang, p, scope) -> {
            var views = relationshipViews(domain, lang, (String) p.get("className"), scope);
            var labels = model.fieldLabels(lang).relationship();
            return views.stream().map(view -> relationshipPanelRecord(view, labels)).toList();
        });
    }

    private List<RelationshipView> relationshipViews(String domain, String language, String className, OntologyModelReadScope scope) {
        scope.requireRequestedClass(className);
        return scope.visibleRelationships(model.relationships(className, domain, language));
    }

    private Map<String, ?> attributeDeleteFacts(String domain, String language, String className, OntologyModelReadScope scope) {
        try {
            return Map.of("views", relationshipViews(domain, language, className, scope));
        } catch (ResponseStatusException refused) {
            return Map.of("error", java.util.Objects.requireNonNullElse(refused.getReason(),
                    "Owner read returned HTTP " + refused.getStatusCode().value()));
        } catch (OntologyModelException failure) {
            return Map.of("error", failure.getMessage());
        } catch (DataAccessException failure) {
            return Map.of("error", "The owner read failed");
        }
    }

    @Bean
    WorkbenchPanelRead relationshipCount() {
        return count(RELATIONSHIP, "relationships");
    }

    @Bean
    WorkbenchPanelRead relationshipRecord() {
        return scopedRead(RELATIONSHIP, "record", (domain, lang, p, scope) -> {
            String primaryKey = (String) p.get("primaryKey");
            var view = model.relationship(primaryKey, domain, lang);
            scope.requireClasses(view.fromclass(), view.toclass());
            var record = relationshipPanelRecord(view, model.fieldLabels(lang).relationship());
            record.put("outputs", Map.of("modelingPath", "/ontology/visual-modeling?selectedEdge="
                    + URLEncoder.encode(primaryKey, StandardCharsets.UTF_8) + "&back=playground"));
            return record;
        });
    }

    @Bean
    WorkbenchPanelRead relationshipForm() {
        return form(RELATIONSHIP, "form", (body, domain, lang, scope) -> {
            scope.requireRelationshipForm(body, id -> model.relationship(id, domain, lang));
            return model.relationshipForm(body, domain, lang, true);
        });
    }

    @Bean
    WorkbenchPanelRead relationshipCreateForm() {
        return form(RELATIONSHIP, "createForm", (body, domain, lang, scope) -> {
            scope.requireRelationshipForm(body, id -> model.relationship(id, domain, lang));
            return model.relationshipForm(body, domain, lang, true);
        });
    }

    private static Map<String, Object> attributePanelRecord(AttributeView view, String ownerLabel,
            Map<String, String> labels) {
        var fields = new LinkedHashMap<String, Object>();
        fields.put("className", view.className());
        fields.put("classNameLabel", ownerLabel);
        putClassReference(fields, "ownerObject", view.className(), ownerLabel);
        fields.put("name", view.name());
        fields.put("type", view.type());
        fields.put("attrDesc", view.attrDesc());
        fields.put("enable", Boolean.toString(view.enable()));
        fields.put("businessKey", Boolean.toString(view.businessKey()));
        fields.put("primaryKey", Boolean.toString(view.primaryKey()));

        var fieldLabels = recordFieldLabels(fields, labels);
        copyFieldLabel(fieldLabels, fields, "className", "ownerObject", "classNameLabel");
        return Map.of(
                "primaryKey", JSONArray.of(view.className(), view.name()).toJSONString(),
                "label", view.showName().isEmpty() ? view.name() : view.showName(),
                "fields", fields,
                "fieldLabels", fieldLabels,
                "tones", Map.of("primaryKey", view.primaryKey() ? "success" : "default",
                        "businessKey", view.businessKey() ? "info" : "default",
                        "enable", view.enable() ? "success" : "warning"),
                "outputs", Map.of("isPrimaryKey", view.primaryKey(), "className", view.className()));
    }

    private static Map<String, Object> relationshipPanelRecord(RelationshipView view, Map<String, String> labels) {
        String fromLabel = relationshipEndLabel(view.fromShowName(), view.fromclass());
        String toLabel = relationshipEndLabel(view.toShowName(), view.toclass());
        var fields = new LinkedHashMap<String, Object>();
        fields.put("fromclass", view.fromclass());
        fields.put("toclass", view.toclass());
        fields.put("fromclassLabel", fromLabel);
        fields.put("toclassLabel", toLabel);
        putClassReference(fields, "fromObject", view.fromclass(), fromLabel);
        putClassReference(fields, "toObject", view.toclass(), toLabel);
        fields.put("desc", view.desc());
        fields.put("fromField", view.fromField());
        fields.put("toField", view.toField());

        var fieldLabels = recordFieldLabels(fields, labels);
        copyFieldLabel(fieldLabels, fields, "fromclass", "fromObject", "fromclassLabel");
        copyFieldLabel(fieldLabels, fields, "toclass", "toObject", "toclassLabel");
        var record = new LinkedHashMap<String, Object>();
        record.put("primaryKey", view.relationship());
        record.put("label", view.desc().isEmpty() ? view.relationship() : view.desc());
        if (!fromLabel.isEmpty() || !toLabel.isEmpty()) {
            record.put("subtitle", fromLabel.isEmpty() ? toLabel : toLabel.isEmpty() ? fromLabel : fromLabel + " → " + toLabel);
        }
        record.put("fields", fields);
        record.put("fieldLabels", fieldLabels);
        return record;
    }

    private static String relationshipEndLabel(String displayName, String className) {
        String label = displayName.replaceAll("^[\\s\\p{Z}\\uFEFF]+|[\\s\\p{Z}\\uFEFF]+$", "");
        return label.isEmpty() ? className : label;
    }

    private static void putClassReference(Map<String, Object> fields, String key, String className, String label) {
        if (!className.isEmpty()) {
            fields.put(key, Map.of("kind", "reference", "className", OBJECT_TYPE, "primaryKey", className, "label", label));
        }
    }

    private static Map<String, String> recordFieldLabels(Map<String, Object> fields, Map<String, String> labels) {
        var fieldLabels = new LinkedHashMap<>(labels);
        fieldLabels.keySet().retainAll(fields.keySet());
        return fieldLabels;
    }

    private static void copyFieldLabel(Map<String, String> labels, Map<String, Object> fields, String original,
            String reference, String display) {
        String label = labels.get(original);
        if (label != null && !label.isEmpty()) {
            if (fields.containsKey(reference)) labels.put(reference, label);
            labels.put(display, label);
        }
    }

    private WorkbenchPanelRead count(String type, String field) {
        return scopedRead(type, "count", (domain, lang, p, scope) ->
                Map.of("rows", List.of(), "total", scope.countMetadata(model, domain).get(field)));
    }

    private WorkbenchPanelRead form(String type, String name, FormReader reader) {
        return scopedRead(type, name, (domain, lang, parameters, scope) -> {
            var target = "createForm".equals(name) ? new FormTarget("draft", null, null)
                    : new FormTarget("object", type, (String) parameters.get("primaryKey"));
            @SuppressWarnings("unchecked")
            var values = (Map<String, Object>) parameters.get("values");
            return reader.read(new FormRequest(target, values, (String) parameters.get("changedField")), domain, lang, scope);
        });
    }

    private WorkbenchPanelRead scopedRead(String type, String name, ScopedModelReader reader) {
        return WorkbenchPanelRead.callerScopedMetadata(type, name, (subject, parameters, target) -> {
            requireRead(subject);
            return reader.read(subject.identity().domainId(), LocaleContextHolder.getLocale().toLanguageTag(),
                    parameters, new OntologyModelReadScope(target));
        });
    }

    private void requireRead(SubjectContext subject) {
        var decision = authorization.decide(subject, new Management(OntologyModelController.Operations.READ));
        if (!decision.allowed()) throw new ResponseStatusException(HttpStatus.FORBIDDEN, decision.reason());
    }

    private interface ScopedModelReader {
        Object read(String domainId, String lang, Map<String, Object> parameters, OntologyModelReadScope scope);
    }

    private interface FormReader {
        FormDescription read(FormRequest body, String domainId, String lang, OntologyModelReadScope scope);
    }
}
