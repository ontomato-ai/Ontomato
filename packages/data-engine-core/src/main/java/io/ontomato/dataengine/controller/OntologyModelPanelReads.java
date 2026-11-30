package io.ontomato.dataengine.controller;

import static io.ontomato.dataengine.service.OntologyNeighborFacts.ID_PADDING;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONException;
import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OntologyModelException;
import io.ontomato.dataengine.service.OntologyModelService;
import io.ontomato.dataengine.service.OntologyModelReadScope;
import io.ontomato.dataengine.service.OntologyModelService.AttributeView;
import io.ontomato.dataengine.service.OntologyModelService.RelationshipView;
import io.ontomato.dataengine.service.OntologyModelService.ObjectTypeView;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.OntologyModelService.FormDescription;
import io.ontomato.dataengine.service.OntologyModelService.FormRequest;
import io.ontomato.dataengine.service.OntologyModelService.FormTarget;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Management;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.BiPredicate;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.springframework.dao.DataAccessException;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

@Configuration(proxyBeanMethods = false)
public class OntologyModelPanelReads {
    private static final String ONTOLOGY_TYPE = "platform:OntologyType";
    private static final String OBJECT_TYPE = "platform:ObjectType";
    private static final String ATTRIBUTE = "platform:Attribute";
    private static final String RELATIONSHIP = "platform:Relationship";
    private static final String DELETE_ATTRIBUTE = "attributes.delete";
    private static final String SET_PRIMARY_KEY = "attributes.setPrimaryKey";

    private final OntologyModelService model;
    private final AuthorizationService authorization;
    private final LangService messages;

    OntologyModelPanelReads(OntologyModelService model, AuthorizationService authorization, LangService messages) {
        this.model = model;
        this.authorization = authorization;
        this.messages = messages;
    }

    // Normalize identifiers at the persisted rule boundary.
    private static final Pattern RULE_ID_PADDING = Pattern.compile("^[" + ID_PADDING + "]+|[" + ID_PADDING + "]+$");

    @Bean
    WorkbenchPanelRead ontologyModelInstanceDirectory(AdminService admin) {
        return new WorkbenchPanelRead(ONTOLOGY_TYPE, "modelInstanceDirectory", (subject, parameters) -> {
            var type = parameters.get("type");
            if (type != null && !List.of(OBJECT_TYPE, ATTRIBUTE, RELATIONSHIP).contains(type)) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected a model instance directory type");
            }
            requireRead(subject);
            var rule = admin.getJSONRule(subject.identity().domainId());
            if (RELATIONSHIP.equals(type)) {
                return JSONObject.of("relationDef", modelRelationships(rule, (id, row) -> true));
            }
            var classes = classRows(rule, name -> true).map(row -> {
                var fields = ATTRIBUTE.equals(type) ? classIdentity(row) : objectTypeFields(row);
                if (!OBJECT_TYPE.equals(type)) fields.put("attrs", attributeFields(row, name -> true));
                return fields;
            }).toList();
            return type == null ? new ModelScopeFacts(classes, modelRelationships(rule, (id, row) -> true))
                    : JSONObject.of("classDef", classes);
        });
    }

    record ModelScopeFacts(List<JSONObject> classDef, List<JSONObject> relationDef) {}

    record ModelNeighborFacts(ModelScopeFacts center, Map<String, ModelRelationFacts> relations) {}

    record ModelRelationFacts(List<JSONObject> classDef, List<JSONObject> relationDef, List<ModelEdge> edges) {}

    record ModelNode(String className, String primaryKey) {}

    record ModelEdge(ModelNode from, ModelNode to) {}

    private static final String HAS_ATTRIBUTE = "object-type.has-attribute";

    @Bean
    WorkbenchPanelRead ontologyModelNeighbors(AdminService admin) {
        return new WorkbenchPanelRead(ONTOLOGY_TYPE, "modelNeighbors", (subject, parameters) -> {
            if (!(parameters.get("primaryKey") instanceof String id) || id.isEmpty()
                    || !(parameters.get("className") instanceof String type)
                    || !List.of(OBJECT_TYPE, ATTRIBUTE, RELATIONSHIP).contains(type)) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid ontology model center");
            }
            var attribute = ATTRIBUTE.equals(type) ? attributeCenterKey(id) : null;
            var requested = modelRelations(parameters.get("relations"), type);
            requireRead(subject);
            var rule = admin.getJSONRule(subject.identity().domainId());
            var center = switch (type) {
                case OBJECT_TYPE -> new ModelScopeFacts(modelClasses(rule, id::equals), List.of());
                case ATTRIBUTE -> new ModelScopeFacts(modelAttributes(rule, attribute, false), List.of());
                case RELATIONSHIP -> new ModelScopeFacts(List.of(), modelRelationships(rule, (key, row) -> id.equals(key)));
                default -> throw new IllegalStateException("Unexpected ontology model type");
            };

            var relations = new LinkedHashMap<String, ModelRelationFacts>();
            for (var relation : requested) {
                var facts = HAS_ATTRIBUTE.equals(relation.name())
                        ? modelAttributeEdge(rule, id, attribute, relation.outgoing())
                        : modelRelationshipEdge(rule, id, relation.endpoint(), relation.outgoing());
                relations.put(relation.name(), facts);
            }
            return new ModelNeighborFacts(center, relations);
        });
    }

    private record ModelRelation(String name, boolean outgoing, String endpoint) {}

    private static List<ModelRelation> modelRelations(Object value, String centerType) {
        if (!(value instanceof List<?> relations)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected ontology model relations");
        }
        var selected = new ArrayList<ModelRelation>();
        for (var relation : relations) {
            if (!(relation instanceof String kind)) {
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid ontology model relation");
            }
            var scope = switch (kind) {
                case HAS_ATTRIBUTE -> new ModelRelation(kind, modelOutgoing(centerType, OBJECT_TYPE, ATTRIBUTE), null);
                case "relationship.from-object-type" ->
                    new ModelRelation(kind, modelOutgoing(centerType, RELATIONSHIP, OBJECT_TYPE), "fromclass");
                case "relationship.to-object-type" ->
                    new ModelRelation(kind, modelOutgoing(centerType, RELATIONSHIP, OBJECT_TYPE), "toclass");
                default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid ontology model relation");
            };
            selected.add(scope);
        }
        return selected;
    }

    private static boolean modelOutgoing(String centerType, String from, String to) {
        if (from.equals(centerType)) return true;
        if (to.equals(centerType)) return false;
        throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid ontology relation center");
    }

    private static ModelRelationFacts modelAttributeEdge(Map<String, Object> rule, String id,
            AttributeCenterKey attribute, boolean outgoing) {
        var classes = outgoing
                ? classRows(rule, id::equals).map(row -> {
                    var fields = objectTypeFields(row);
                    fields.put("attrs", attributeFields(row, name -> true));
                    return fields;
                }).toList()
                : modelAttributes(rule, attribute, true);
        var edges = classes.stream().flatMap(row -> {
            var from = new ModelNode(OBJECT_TYPE, row.getString("className"));
            return ruleRows(row.get("attrs"))
                    .map(attr -> new ModelEdge(from, new ModelNode(ATTRIBUTE, (String) attr.get("primaryKey"))));
        }).toList();
        return new ModelRelationFacts(classes, List.of(), edges);
    }

    private static ModelRelationFacts modelRelationshipEdge(Map<String, Object> rule, String id, String endpoint, boolean outgoing) {
        var endpointIds = new LinkedHashSet<String>();
        var relationships = modelRelationships(rule, (key, row) -> {
            var target = ruleId(row.get(endpoint));
            if (!outgoing) return id.equals(target);
            if (!id.equals(key) || target.isEmpty()) return false;
            endpointIds.add(target);
            return true;
        });
        var classes = outgoing ? modelClasses(rule, endpointIds::contains) : List.<JSONObject>of();
        var edges = relationships.stream().map(row -> {
            var relationship = row.getString("relationship");
            return new ModelEdge(new ModelNode(RELATIONSHIP, relationship), new ModelNode(OBJECT_TYPE, row.getString(endpoint)));
        }).toList();
        return new ModelRelationFacts(classes, relationships, edges);
    }

    private record AttributeCenterKey(String className, String name) {}

    private static AttributeCenterKey attributeCenterKey(String primaryKey) {
        Object value;
        try {
            value = JSON.parse(primaryKey);
        } catch (JSONException invalidKey) {
            return null;
        }
        if (value instanceof List<?> parts && parts.size() == 2
                && parts.get(0) instanceof String className && parts.get(1) instanceof String name) {
            return new AttributeCenterKey(className, name);
        }
        return null;
    }

    private static Stream<Map<?, ?>> classRows(Map<String, Object> rule, Predicate<String> select) {
        return ruleRows(rule.get("classDef")).filter(row -> {
            var name = ruleId(row.get("className"));
            return !name.isEmpty() && select.test(name);
        });
    }

    static List<JSONObject> modelClasses(Map<String, Object> rule, Predicate<String> select) {
        return classRows(rule, select).map(OntologyModelPanelReads::objectTypeFields).toList();
    }

    private static List<JSONObject> modelAttributes(Map<String, Object> rule, AttributeCenterKey key, boolean includeClassLabel) {
        if (key == null) return List.of();
        return classRows(rule, key.className()::equals).map(row -> {
            var fields = includeClassLabel ? objectTypeFields(row) : classIdentity(row);
            fields.put("attrs", attributeFields(row, key.name()::equals));
            return fields;
        }).toList();
    }

    private static JSONObject objectTypeFields(Map<?, ?> row) {
        var fields = classIdentity(row);
        fields.putAll(directoryFields(row, "showName", "classDesc"));
        return fields;
    }

    private static JSONObject classIdentity(Map<?, ?> row) {
        String className = ruleId(row.get("className"));
        return JSONObject.of("className", className, "displayLabel",
                OntologyModelService.objectTypeLabel(className, Objects.toString(row.get("showName"), null)));
    }

    private static List<JSONObject> attributeFields(Map<?, ?> row, Predicate<String> select) {
        var className = ruleId(row.get("className"));
        return ruleRows(row.get("attrs")).<JSONObject>mapMulti((attr, add) -> {
            var name = ruleId(attr.get("name"));
            if (name.isEmpty() || !select.test(name)) return;
            var fields = directoryFields(attr, "showName");
            fields.put("name", name);
            fields.put("primaryKey", JSON.toJSONString(List.of(className, name)));
            add.accept(fields);
        }).toList();
    }

    private static List<JSONObject> modelRelationships(Map<String, Object> rule, BiPredicate<String, Map<?, ?>> select) {
        var relationships = rule.get("relationDef");
        if (relationships == null) relationships = rule.get("relations");
        if (relationships == null) relationships = rule.get("relationship_rule");
        var rows = new ArrayList<JSONObject>();
        if (relationships instanceof Map<?, ?> keyed) {
            keyed.forEach((key, row) -> {
                if (row instanceof Map<?, ?> fields) addModelRelationship(rows, fields, ruleId(key), select);
            });
        } else {
            ruleRows(relationships).forEach(fields -> addModelRelationship(rows, fields, "", select));
        }
        return rows;
    }

    private static void addModelRelationship(List<JSONObject> rows, Map<?, ?> fields, String mappingId,
            BiPredicate<String, Map<?, ?>> select) {
        var name = ruleId(fields.get("relationship"));
        if (name.isEmpty()) name = mappingId;
        if (name.isEmpty() || !select.test(name, fields)) return;
        var row = directoryFields(fields, "desc");
        row.put("relationship", name);
        row.put("fromclass", ruleId(fields.get("fromclass")));
        row.put("toclass", ruleId(fields.get("toclass")));
        for (String key : List.of("showName", "relationShowName", "relationshipShowName")) {
            var showName = ruleId(fields.get(key));
            if (showName.isEmpty()) continue;
            row.put("showName", showName);
            break;
        }
        rows.add(row);
    }

    private static Stream<Map<?, ?>> ruleRows(Object value) {
        return value instanceof List<?> rows ? rows.stream().mapMulti((row, select) -> {
            if (row instanceof Map<?, ?> fields) select.accept(fields);
        }) : Stream.empty();
    }

    private static String ruleId(Object value) {
        return value instanceof String id ? RULE_ID_PADDING.matcher(id).replaceAll("") : "";
    }

    private static JSONObject directoryFields(Map<?, ?> source, String... fields) {
        var row = new JSONObject();
        for (String field : fields) {
            if (source.containsKey(field)) row.put(field, source.get(field));
        }
        return row;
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
        return Map.of("primaryKey", view.className(), "label", view.displayLabel(),
                "fields", fields, "fieldLabels", fieldLabels, "tones", Map.of("primaryKey", tone), "outputs", outputs);
    }

    public String productGraphLabel(SubjectContext subject, String className) {
        requireRead(subject);
        var view = model.objectType(className, subject.identity().domainId(),
                LocaleContextHolder.getLocale().toLanguageTag());
        return view.displayLabel();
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
        String label = view.displayLabel();
        option.put("primaryKey", name);
        option.put("value", name);
        option.put("label", label.equals(name) ? name : label + " (" + name + ")");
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
        return scopedRowRead(ATTRIBUTE, "list", (domain, lang, p, scope, rowOperations) -> {
            if (!rowOperations.isEmpty()) requireAttributeOperations(rowOperations);
            String className = (String) p.get("className");
            scope.requireRequestedClass(className);
            var result = model.attributeRows(className, domain, lang);
            var views = scope.visibleAttributes(result.views());
            var labels = result.classLabels();
            if (scope.applies()) {
                labels = new LinkedHashMap<>();
                for (var view : views) labels.put(view.className(), result.classLabels().get(view.className()));
            }
            var visibleLabels = labels;
            var fieldLabels = model.fieldLabels(lang).attribute();
            var rows = views.stream().map(view -> attributePanelRecord(view, visibleLabels.get(view.className()), fieldLabels)).toList();
            if (rowOperations.isEmpty() || rows.isEmpty()) return rows;
            return new WorkbenchPanelRead.RowOperationsResult(rows, Map.of(ATTRIBUTE,
                    attributeRowConclusions(views, rowOperations, domain, lang, className, scope)));
        });
    }

    @Bean
    WorkbenchPanelRead attributeOperationRefusals() {
        return WorkbenchPanelRead.callerScopedMetadata(ATTRIBUTE, "operationRefusals", (subject, p, target) -> {
            String operation = (String) p.get("operation");
            var primaryKeys = (List<?>) p.get("primaryKeys");
            if (operation == null || primaryKeys == null)
                throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Expected an attribute operation and its target primary keys");
            requireAttributeOperations(List.of(operation));
            String lang = LocaleContextHolder.getLocale().toLanguageTag();
            try {
                return readScopedModel(subject, p, target, (domain, readLang, parameters, scope) ->
                        attributeIndependentRefusals(domain, readLang, operation, primaryKeys, scope));
            } catch (ResponseStatusException refused) {
                if (refused.getStatusCode().value() == 403) return attributeUnavailableAnswers(operation, primaryKeys.size(), lang);
                throw refused;
            } catch (OntologyModelException failure) {
                if (failure.status() == 404) return attributeUnavailableAnswers(operation, primaryKeys.size(), lang);
                throw failure;
            }
        });
    }

    private static void requireAttributeOperations(List<String> operations) {
        if (!operations.stream().allMatch(operation -> DELETE_ATTRIBUTE.equals(operation) || SET_PRIMARY_KEY.equals(operation)))
            throw new OwnerRefusal("PANEL_OPERATION_READ_UNAVAILABLE", "The attribute list does not carry the requested row operation");
    }

    private List<String> attributeIndependentRefusals(String domain, String lang, String operation, List<?> primaryKeys,
            OntologyModelReadScope scope) {
        var keys = primaryKeys.stream().map(value -> {
            var key = value instanceof String primaryKey ? attributeCenterKey(primaryKey) : null;
            if (key == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid attribute primary key");
            return key;
        }).toList();
        var classNames = keys.stream().map(AttributeCenterKey::className).distinct().toList();
        String className = classNames.size() == 1 ? classNames.getFirst() : null;
        if (className != null) scope.requireRequestedClass(className);
        var views = scope.visibleAttributes(model.attributeRows(className, domain, lang).views());
        var byPrimaryKey = new LinkedHashMap<String, AttributeView>();
        for (var view : views) byPrimaryKey.put(attributePrimaryKey(view), view);
        var targetViews = keys.stream()
                .map(key -> byPrimaryKey.get(attributePrimaryKey(key.className(), key.name())))
                .toList();
        var facts = attributeOperationFacts(List.of(operation), targetViews, domain, lang, className, scope);
        return targetViews.stream().map(view ->
                attributeOperationRefusal(operation, view, facts.uses(), facts.relationshipError(), lang)).toList();
    }

    private List<String> attributeUnavailableAnswers(String operation, int count, String lang) {
        String unavailable = attributeOperationRefusal(operation, null, Map.of(), null, lang);
        return java.util.stream.IntStream.range(0, count).mapToObj(index -> unavailable).toList();
    }

    private record AttributeOperationFacts(Map<String, LinkedHashSet<String>> uses, String relationshipError) {}

    private AttributeOperationFacts attributeOperationFacts(List<String> operations, List<AttributeView> views,
            String domain, String lang, String className, OntologyModelReadScope scope) {
        boolean needsRelationships = operations.contains(DELETE_ATTRIBUTE)
                && views.stream().anyMatch(view -> view != null && !view.primaryKey());
        if (!needsRelationships) return new AttributeOperationFacts(Map.of(), null);
        var deleteFacts = attributeDeleteFacts(domain, lang, className, scope);
        return new AttributeOperationFacts(deleteFacts.views() == null ? Map.of() : attributeRelationshipUses(deleteFacts.views()),
                deleteFacts.error());
    }

    private Map<String, Map<String, WorkbenchPanelRead.RowOperationAvailability>> attributeRowConclusions(
            List<AttributeView> views, List<String> operations, String domain, String lang, String className,
            OntologyModelReadScope scope) {
        var facts = attributeOperationFacts(operations, views, domain, lang, className, scope);
        var conclusions = new LinkedHashMap<String, Map<String, WorkbenchPanelRead.RowOperationAvailability>>();
        for (var view : views) {
            var byOperation = new LinkedHashMap<String, WorkbenchPanelRead.RowOperationAvailability>();
            for (var operation : operations) {
                byOperation.put(operation, new WorkbenchPanelRead.RowOperationAvailability(
                        attributeOperationRefusal(operation, view, facts.uses(), facts.relationshipError(), lang)));
            }
            conclusions.put(attributePrimaryKey(view), byOperation);
        }
        return conclusions;
    }

    private String attributeOperationRefusal(String operation, AttributeView view,
            Map<String, LinkedHashSet<String>> uses, String relationshipError, String lang) {
        if (view == null) return messages.get(lang, "panels.ontologyModel.unavailable.attributeUnavailable");
        if (view.primaryKey()) {
            return messages.get(lang, DELETE_ATTRIBUTE.equals(operation)
                    ? "panels.ontologyModel.unavailable.cannotDeletePrimaryKey"
                    : "panels.ontologyModel.unavailable.alreadyPrimaryKey");
        }
        if (SET_PRIMARY_KEY.equals(operation) && (!"varchar".equals(view.type()) || !view.enable()))
            return messages.get(lang, "panels.ontologyModel.unavailable.primaryKeyInvalid");
        if (!DELETE_ATTRIBUTE.equals(operation)) return null;
        if (relationshipError != null && !relationshipError.isEmpty()) return relationshipError;
        var relationships = uses.get(attributePrimaryKey(view));
        if (relationships != null && !relationships.isEmpty()) {
            return messages.get(lang, "panels.ontologyModel.unavailable.attributeInUse")
                    .replace("{relationships}", String.join(", ", relationships));
        }
        return null;
    }

    private static Map<String, LinkedHashSet<String>> attributeRelationshipUses(List<RelationshipView> relationships) {
        var uses = new LinkedHashMap<String, LinkedHashSet<String>>();
        for (var relationship : relationships) {
            addAttributeUse(uses, relationship.fromclass(), relationship.fromField(), relationship.relationship());
            addAttributeUse(uses, relationship.toclass(), relationship.toField(), relationship.relationship());
        }
        return uses;
    }

    private static void addAttributeUse(Map<String, LinkedHashSet<String>> uses, String className, String field,
            String relationship) {
        if (className == null || className.isEmpty() || field == null || field.isEmpty()) return;
        uses.computeIfAbsent(attributePrimaryKey(className, field), key -> new LinkedHashSet<>()).add(relationship);
    }

    private static String attributePrimaryKey(AttributeView view) {
        return attributePrimaryKey(view.className(), view.name());
    }

    private static String attributePrimaryKey(String className, String name) {
        return JSONArray.of(className, name).toJSONString();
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

    private record AttributeDeleteFacts(List<RelationshipView> views, String error) {}

    private AttributeDeleteFacts attributeDeleteFacts(String domain, String language, String className, OntologyModelReadScope scope) {
        try {
            return new AttributeDeleteFacts(relationshipViews(domain, language, className, scope), null);
        } catch (ResponseStatusException refused) {
            return new AttributeDeleteFacts(null, java.util.Objects.requireNonNullElse(refused.getReason(),
                    "Owner read returned HTTP " + refused.getStatusCode().value()));
        } catch (OntologyModelException failure) {
            return new AttributeDeleteFacts(null, failure.getMessage());
        } catch (DataAccessException failure) {
            return new AttributeDeleteFacts(null, "The owner read failed");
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
                "primaryKey", attributePrimaryKey(view),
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

    private Object readScopedModel(SubjectContext subject, Map<String, Object> parameters, ExecutionTarget target,
            ScopedModelReader reader) {
        requireRead(subject);
        return reader.read(subject.identity().domainId(), LocaleContextHolder.getLocale().toLanguageTag(),
                parameters, new OntologyModelReadScope(target));
    }

    private WorkbenchPanelRead scopedRead(String type, String name, ScopedModelReader reader) {
        return WorkbenchPanelRead.callerScopedMetadata(type, name,
                (subject, parameters, target) -> readScopedModel(subject, parameters, target, reader));
    }

    private WorkbenchPanelRead scopedRowRead(String type, String name, ScopedRowModelReader reader) {
        return WorkbenchPanelRead.callerScopedMetadata(type, name,
                (WorkbenchPanelRead.CallerScopedRowOperationsHandler) (subject, parameters, rowOperations, target) ->
                    readScopedModel(subject, parameters, target,
                        (domain, lang, scopedParameters, scope) -> reader.read(domain, lang, scopedParameters, scope, rowOperations)));
    }

    private void requireRead(SubjectContext subject) {
        var decision = authorization.decide(subject, new Management(OntologyModelController.Operations.READ));
        if (!decision.allowed()) throw new ResponseStatusException(HttpStatus.FORBIDDEN, decision.reason());
    }

    private interface ScopedModelReader {
        Object read(String domainId, String lang, Map<String, Object> parameters, OntologyModelReadScope scope);
    }

    private interface ScopedRowModelReader {
        Object read(String domainId, String lang, Map<String, Object> parameters, OntologyModelReadScope scope,
                List<String> rowOperations);
    }

    private interface FormReader {
        FormDescription read(FormRequest body, String domainId, String lang, OntologyModelReadScope scope);
    }
}
