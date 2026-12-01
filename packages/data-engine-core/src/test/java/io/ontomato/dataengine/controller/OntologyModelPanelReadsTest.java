package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.DataService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.sys.bean.permission.FieldPermission;
import io.ontomato.dataengine.service.DslService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.OntologyModelException;
import io.ontomato.dataengine.service.OntologyModelService;
import io.ontomato.dataengine.service.OntologyModelService.AttributeRecord;
import io.ontomato.dataengine.service.OntologyModelService.AttributeRows;
import io.ontomato.dataengine.service.OntologyModelService.AttributeView;
import io.ontomato.dataengine.service.OntologyModelService.FieldLabels;
import io.ontomato.dataengine.service.OntologyModelService.FormDescription;
import io.ontomato.dataengine.service.OntologyModelService.ObjectTypeView;
import io.ontomato.dataengine.service.OntologyModelService.RelationshipView;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.CredentialLimit;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Decision;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Management;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.ArrayList;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

class OntologyModelPanelReadsTest {
    private static final ExecutionTarget MODEL_SCOPE = new ExecutionTarget(null, null, List.of("Order", "Item"), null);
    private final AuthorizationService authorization = mock(AuthorizationService.class);
    private final LangService messages = mock(LangService.class);
    private final OntologyModelService model = mock(OntologyModelService.class);
    private final OntologyModelPanelReads panel = new OntologyModelPanelReads(model, authorization, messages);
    private final SubjectContext subject = new SubjectContext(new VerifiedIdentity("d1", "u1", CredentialLimit.UNRESTRICTED),
            null, Map.of(), Set.of(), Set.of());

    @Test
    void deniedManagementReadDoesNotReadTheModel() {
        when(authorization.decide(subject, new Management("ontology-model.read")))
                .thenReturn(new Decision(false, "MANAGEMENT_FORBIDDEN", "denied"));
        var error = assertThrows(ResponseStatusException.class,
                () -> panel.attributeList().handler().read(subject, Map.of("className", "Device")));
        assertEquals(403, error.getStatusCode().value());
        verifyNoInteractions(model);
    }

    @Test
    void scopedModelReadsFilterCataloguesAndCheckBothRelationshipEndpoints() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        String language = LocaleContextHolder.getLocale().toLanguageTag();
        var fields = new FieldLabels(Map.of(), Map.of(),
                Map.of("fromclass", "Source", "toclass", "Target", "relationship", "Relationship"));
        when(model.fieldLabels(language)).thenReturn(fields);
        var order = new ObjectTypeView("Order", "Order", "", 1, 0, 1, Map.of("status", "ok", "name", "id", "count", 1), List.of());
        var customer = new ObjectTypeView("Customer", "Customer", "", 1, 0, 1, Map.of(), List.of());
        when(model.objectTypes("d1", language)).thenReturn(List.of(order, customer));
        when(model.objectType("Order", "d1", language)).thenReturn(order);
        var allowed = new RelationshipView("items", "Order", "Item", "", "id", "id", " Order display ", "");
        var outgoing = new RelationshipView("customer", "Order", "Customer", "", "id", "id", "", "");
        var incoming = new RelationshipView("owns", "Customer", "Order", "", "id", "id", "", "");
        when(model.relationships("Order", "d1", language)).thenReturn(List.of(allowed, outgoing, incoming));
        when(model.relationship("items", "d1", language)).thenReturn(allowed);
        when(model.relationship("customer", "d1", language)).thenReturn(outgoing);
        when(model.relationship("owns", "d1", language)).thenReturn(incoming);
        var orderAttribute = attribute("Order", "id", true, false);
        var customerAttribute = attribute("Customer", "id", true, false);
        var labels = Map.of("Order", "Order", "Customer", "Hidden label");
        when(model.attributeRows(null, "d1", language)).thenReturn(new AttributeRows(List.of(orderAttribute, customerAttribute), labels));

        var list = (List<?>) scoped(panel.objectTypeList(), Map.of());
        assertEquals(1, list.size());
        var row = (Map<?, ?>) list.getFirst();
        assertEquals("Order", row.get("primaryKey"));
        assertEquals(Map.of("primaryKey", "success"), row.get("tones"));
        var option = Map.of("primaryKey", "Order", "label", "Order", "value", "Order");
        assertEquals(Map.of("options", List.of(option)), scoped(panel.objectTypeOptions(), Map.of()));
        when(messages.get(language, "panels.ontologyModel.objectTypeUnavailable")).thenReturn("Type no longer exists");
        var unavailable = Map.of("primaryKey", "Customer", "label", "Customer", "value", "Customer",
                "unavailable", Map.of("reason", "Type no longer exists"));
        assertEquals(Map.of("options", List.of(option, unavailable)), scoped(panel.objectTypeResolve(),
                Map.of("values", List.of("Order", "Customer"))));
        var record = (Map<?, ?>) scoped(panel.objectTypeRecord(), Map.of("primaryKey", "Order"));
        assertEquals(row.get("fields"), record.get("fields"));
        assertEquals("/ontology/visual-modeling?selectedNode=Order&back=playground",
                ((Map<?, ?>) record.get("outputs")).get("modelingPath"));
        assertScopeDenied(panel.objectTypeRecord(), Map.of("primaryKey", "Customer"));
        verify(model, never()).objectType("Customer", "d1", language);
        var attributes = (List<?>) scoped(panel.attributeList(), Map.of());
        assertEquals(1, attributes.size());
        assertEquals("[\"Order\",\"id\"]", ((Map<?, ?>) attributes.getFirst()).get("primaryKey"));
        assertScopeDenied(panel.attributeList(), Map.of("className", "Customer"));
        verify(model, never()).attributeRows("Customer", "d1", language);
        var relationship = Map.of("primaryKey", "items", "label", "items", "subtitle", "Order display → Item",
                "fields", Map.of("fromclass", "Order", "toclass", "Item", "fromclassLabel", "Order display",
                        "toclassLabel", "Item", "desc", "", "fromField", "id", "toField", "id",
                        "fromObject", Map.of("kind", "reference", "className", "platform:ObjectType",
                                "primaryKey", "Order", "label", "Order display"),
                        "toObject", Map.of("kind", "reference", "className", "platform:ObjectType",
                                "primaryKey", "Item", "label", "Item")),
                "fieldLabels", Map.of("fromclass", "Source", "toclass", "Target", "fromObject", "Source",
                        "toObject", "Target", "fromclassLabel", "Source", "toclassLabel", "Target"));
        assertEquals(List.of(relationship), scoped(panel.relationshipList(), Map.of("className", "Order")));
        assertScopeDenied(panel.relationshipList(), Map.of("className", "Customer"));
        var detail = new LinkedHashMap<>(relationship);
        detail.put("outputs", Map.of("modelingPath", "/ontology/visual-modeling?selectedEdge=items&back=playground"));
        assertEquals(detail, scoped(panel.relationshipRecord(), Map.of("primaryKey", "items")));
        assertScopeDenied(panel.relationshipRecord(), Map.of("primaryKey", "customer"));
        assertScopeDenied(panel.relationshipRecord(), Map.of("primaryKey", "owns"));
        assertEquals(Map.of("options", List.of(option, Map.of("primaryKey", "Customer", "label", "Customer", "value", "Customer"))),
                panel.objectTypeOptions().handler().read(subject, Map.of()));
    }

    @Test
    void modelCountsUseTheCallerClassScopeAndKeepLiveTotals() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        when(model.countMetadata("d1", List.of("Order", "Item")))
                .thenReturn(Map.of("objectTypes", 2, "attributes", 4, "relationships", 1));
        when(model.countMetadata("d1", null)).thenReturn(Map.of("objectTypes", 3, "attributes", 6, "relationships", 4));

        assertEquals(Map.of("rows", List.of(), "total", 2), scoped(panel.objectTypeCount(), Map.of()));
        assertEquals(Map.of("rows", List.of(), "total", 4), scoped(panel.attributeCount(), Map.of()));
        assertEquals(Map.of("rows", List.of(), "total", 1), scoped(panel.relationshipCount(), Map.of()));
        assertEquals(Map.of("rows", List.of(), "total", 3), panel.objectTypeCount().handler().read(subject, Map.of()));
        assertEquals(Map.of("rows", List.of(), "total", 6), panel.attributeCount().handler().read(subject, Map.of()));
        assertEquals(Map.of("rows", List.of(), "total", 4), panel.relationshipCount().handler().read(subject, Map.of()));
    }

    @Test
    void attributeRecordChecksItsOwnerClassOnlyWhenScoped() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        String language = LocaleContextHolder.getLocale().toLanguageTag();
        var order = attribute("Order", "id", true, false);
        var customer = attribute("Customer", "id", true, false);
        var orderParams = Map.<String, Object>of("primaryKey", "[\"Order\",\"id\"]");
        var customerParams = Map.<String, Object>of("primaryKey", "[\"Customer\",\"id\"]");
        var orderLabels = Map.of("Order", "Order display");
        var customerLabels = Map.of("Customer", "Customer");
        when(model.attributeRecord((String) orderParams.get("primaryKey"), "d1", language)).thenReturn(new AttributeRecord(order, orderLabels));
        when(model.attributeRecord((String) customerParams.get("primaryKey"), "d1", language))
                .thenReturn(new AttributeRecord(customer, customerLabels));
        when(model.fieldLabels(language)).thenReturn(new FieldLabels(Map.of(),
                Map.of("className", "Owner", "showName", "Display name"), Map.of()));

        assertEquals(Map.of("primaryKey", orderParams.get("primaryKey"), "label", "id",
                "fields", Map.of("className", "Order", "classNameLabel", "Order display", "name", "id",
                        "type", "varchar", "attrDesc", "", "enable", "true", "businessKey", "false",
                        "primaryKey", "true", "ownerObject", Map.of("kind", "reference", "className", "platform:ObjectType",
                                "primaryKey", "Order", "label", "Order display")),
                "fieldLabels", Map.of("className", "Owner", "classNameLabel", "Owner", "ownerObject", "Owner"),
                "tones", Map.of("primaryKey", "success", "businessKey", "default", "enable", "success"),
                "outputs", Map.of("isPrimaryKey", true, "className", "Order")), scoped(panel.attributeRecord(), orderParams));
        assertScopeDenied(panel.attributeRecord(), customerParams);
        var unscoped = (Map<?, ?>) panel.attributeRecord().handler().read(subject, customerParams);
        assertEquals(customerParams.get("primaryKey"), unscoped.get("primaryKey"));
    }

    @Test
    void scopedModelFormsCheckExistingTargetsAndSubmittedClassesBeforeDescribingTheForm() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        String language = LocaleContextHolder.getLocale().toLanguageTag();
        var form = new FormDescription(List.of(), Map.of(), null, List.of());
        when(model.objectTypeForm(any(), eq("d1"), eq(language), any(Boolean.class), eq(true))).thenReturn(form);
        when(model.attributeForm(any(), eq("d1"), eq(language), any(Boolean.class), eq(true))).thenReturn(form);
        when(model.relationshipForm(any(), eq("d1"), eq(language), eq(true))).thenReturn(form);
        when(model.relationship("items", "d1", language))
                .thenReturn(new RelationshipView("items", "Order", "Item", "", "id", "id", "", ""));
        when(model.relationship("customer", "d1", language))
                .thenReturn(new RelationshipView("customer", "Order", "Customer", "", "id", "id", "", ""));

        for (var read : List.of(panel.objectTypeForm(), panel.objectTypeInlineForm(), panel.attributeForm(), panel.attributeInlineForm())) {
            boolean attribute = read.type().equals("platform:Attribute");
            String allowed = attribute ? "[\"Order\",\"id\"]" : "Order";
            String denied = attribute ? "[\"Customer\",\"id\"]" : "Customer";
            assertSame(form, scoped(read, Map.of("primaryKey", allowed, "values", Map.of("className", " Item "))), read.name());
            assertScopeDenied(read, Map.of("primaryKey", denied));
            assertScopeDenied(read, Map.of("primaryKey", allowed, "values", Map.of("className", " Customer ")));
        }
        for (var read : List.of(panel.objectTypeCreateForm(), panel.attributeCreateForm())) {
            assertSame(form, scoped(read, Map.of("values", Map.of("className", "Order"))));
            assertScopeDenied(read, Map.of("values", Map.of("className", "Customer")));
        }
        assertSame(form, scoped(panel.relationshipForm(), Map.of("primaryKey", "items", "values", Map.of("toclass", " Item "))));
        assertScopeDenied(panel.relationshipForm(), Map.of("primaryKey", "customer"));
        assertScopeDenied(panel.relationshipForm(), Map.of("primaryKey", "items", "values", Map.of("toclass", "Customer")));
        assertSame(form, scoped(panel.relationshipCreateForm(), Map.of("values", Map.of("fromclass", "Order", "toclass", "Item"))));
        assertScopeDenied(panel.relationshipCreateForm(), Map.of("values", Map.of("fromclass", "Customer", "toclass", "Item")));
        assertScopeDenied(panel.relationshipCreateForm(), Map.of("values", Map.of("fromclass", "Order", "toclass", "Customer")));
        verify(model, times(3)).objectTypeForm(any(), eq("d1"), eq(language), any(Boolean.class), eq(true));
        verify(model, times(3)).attributeForm(any(), eq("d1"), eq(language), any(Boolean.class), eq(true));
        verify(model, times(2)).relationshipForm(any(), eq("d1"), eq(language), eq(true));
    }

    @Test
    void attributeListReturnsRowsAndScopedRelationshipConclusions() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        String language = LocaleContextHolder.getLocale().toLanguageTag();
        var attributes = List.of(attribute("Order", "item", false, false));
        when(model.attributeRows("Order", "d1", language)).thenReturn(new AttributeRows(attributes, Map.of("Order", "Order")));
        when(model.fieldLabels(language)).thenReturn(new FieldLabels(Map.of(), Map.of(), Map.of()));
        when(messages.get(language, "panels.ontologyModel.unavailable.attributeInUse")).thenReturn("Used by {relationships}");
        var allowed = new RelationshipView("items", "Order", "Item", "", "item", "id", "", "");
        var outside = new RelationshipView("customer", "Order", "Customer", "", "item", "id", "", "");
        when(model.relationships("Order", "d1", language))
                .thenReturn(List.of(allowed, outside))
                .thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, "Relationship read denied"))
                .thenThrow(new org.springframework.dao.DataRetrievalFailureException("Database error"))
                .thenReturn(List.of(allowed, outside));

        var read = panel.attributeList();
        var parameters = Map.<String, Object>of("className", "Order");
        var setResult = (WorkbenchPanelRead.RowOperationsResult) scopedRows(read, parameters, List.of("attributes.setPrimaryKey"));
        var rows = (List<?>) setResult.payload();
        assertEquals(1, rows.size());
        assertEquals("[\"Order\",\"item\"]", ((Map<?, ?>) rows.getFirst()).get("primaryKey"));
        verify(model, never()).relationships("Order", "d1", language);

        var primaryKey = "[\"Order\",\"item\"]";
        var withDelete = (WorkbenchPanelRead.RowOperationsResult) scopedRows(read, parameters, List.of("attributes.delete"));
        assertEquals(rows, withDelete.payload());
        var conclusion = withDelete.rowOperations().get("platform:Attribute").get(primaryKey).get("attributes.delete");
        assertEquals("Used by items", conclusion.unavailable().reason());
        for (var error : List.of("Relationship read denied", "The owner read failed")) {
            var denied = (WorkbenchPanelRead.RowOperationsResult) scopedRows(read, parameters, List.of("attributes.delete"));
            assertEquals(error, denied.rowOperations().get("platform:Attribute").get(primaryKey).get("attributes.delete").unavailable().reason());
        }
        var unrestricted = (WorkbenchPanelRead.CallerScopedRowOperationsHandler) read.handler();
        var unbounded = new ExecutionTarget(null, null, List.of(), 100L);
        var all = (WorkbenchPanelRead.RowOperationsResult) unrestricted.read(subject, parameters, List.of("attributes.delete"), unbounded);
        assertEquals("Used by items, customer",
                all.rowOperations().get("platform:Attribute").get(primaryKey).get("attributes.delete").unavailable().reason());
    }

    private Object scopedRows(WorkbenchPanelRead read, Map<String, Object> parameters, List<String> operations) {
        return ((WorkbenchPanelRead.CallerScopedRowOperationsHandler) read.handler()).read(subject, parameters, operations, MODEL_SCOPE);
    }

    private Object scoped(WorkbenchPanelRead read, Map<String, Object> parameters) {
        return ((WorkbenchPanelRead.CallerScopedHandler) read.handler()).read(subject, parameters, MODEL_SCOPE);
    }

    private void assertScopeDenied(WorkbenchPanelRead read, Map<String, Object> parameters) {
        assertEquals(403, assertThrows(ResponseStatusException.class, () -> scoped(read, parameters)).getStatusCode().value(), read.name());
    }

    @Test
    void instanceGraphReadsDelegateToTheLiveDataOwnerWithCapturedPermission() {
        var permission = new UserDataPermission();
        var captured = subject.withLiveDataPermission(permission);
        var data = mock(DataService.class);
        var owner = new CustomerRecordPanelReads(model, data, mock(DslService.class), messages);
        record GraphRead(WorkbenchPanelRead read, String operation, Map<String, Object> parameters,
                         Map<String, Object> request, JSONObject data, Object expected) {}
        var sample = Map.<String, Object>of("version", "schema-v1", "sampleToken", "sample-v1");
        var search = Map.<String, Object>of("search", "Pump", "className", "Device", "version", "schema-v1");
        var searchRequest = Map.<String, Object>of("term", "Pump", "class", "Device", "version", "schema-v1");
        var ref = Map.of("className", "Device", "primaryKey", "p1");
        var node = Map.<String, Object>of("node", ref, "targetClass", "Device");
        var nodeRequest = Map.<String, Object>of("node", ref, "neighborClass", "Device");
        var rawNodes = JSONArray.of(JSONObject.of("class", "Device", "primaryKey", "p1", "name", "Pump"));
        var graphNodes = List.of(JSONObject.of("className", "Device", "primaryKey", "p1", "label", "Pump",
                "typeLabel", "Device", "layer", "fact"));
        var groups = JSONArray.of(JSONObject.of("class", "Device", "instanceCount", 4, "sampleCount", 1));
        var overview = JSONObject.of("version", "schema-v1", "sampleToken", "sample-v1", "nodeCount", 4,
                "relationTypes", JSONArray.of(), "overviewNodes", rawNodes, "classes", groups);
        for (String field : List.of("className", "classLabel", "primaryKey", "instanceCount", "sampleCount"))
            when(messages.get(LocaleContextHolder.getLocale().toLanguageTag(), "panels.objectDetail." + field)).thenReturn(field);
        var reads = List.of(
                new GraphRead(owner.objectTypeInstanceGraphOverview(), "nodes", Map.of(), Map.of(), overview, graphNodes),
                new GraphRead(owner.objectTypeInstanceGraphClasses(), "nodes", Map.of(), Map.of(), overview, "Device"),
                new GraphRead(owner.objectTypeInstanceGraphConnections(), "connections", sample, sample,
                        JSONObject.of("version", "schema-v1", "overviewEdges", JSONArray.of(), "overviewEdgesTruncated", true), true),
                new GraphRead(owner.objectTypeInstanceGraphStatistics(), "statistics", Map.of(), Map.of(), JSONObject.of("classes", groups), 4L),
                new GraphRead(owner.objectTypeInstanceGraphSearch(), "search", search, searchRequest,
                        JSONObject.of("nodes", rawNodes, "total", 8, "hasMore", true), 8L),
                new GraphRead(owner.objectTypeInstanceNeighbors(), "neighborhood", node, nodeRequest,
                        JSONObject.of("nodes", rawNodes, "edges", JSONArray.of(), "version", "schema-v1"), graphNodes.getFirst()));
        for (var graph : reads) {
            when(data.queryInstanceGraph(graph.operation(), new JSONObject(graph.request()), permission, "d1", MODEL_SCOPE))
                    .thenReturn(JSONObject.of("success", true, "status", "READY", "data", graph.data()));
            assertTrue(graph.read().requiresLiveData());
            var result = ((WorkbenchPanelRead.CallerScopedHandler) graph.read().handler())
                    .read(captured, graph.parameters(), MODEL_SCOPE);
            Object resultField = switch (graph.read().name()) {
                case "instanceGraphOverview" -> ((Map<?, ?>) result).get("nodes");
                case "instanceGraphClasses" -> ((Map<?, ?>) ((List<?>) result).getFirst()).get("primaryKey");
                case "instanceGraphConnections" -> ((Map<?, ?>) result).get("truncated");
                case "instanceGraphStatistics" -> ((Map<?, ?>) ((List<?>) ((Map<?, ?>) result).get("counts")).getFirst()).get("count");
                case "instanceGraphSearch" -> ((Map<?, ?>) result).get("total");
                default -> ((Map<?, ?>) result).get("node");
            };
            assertEquals(graph.expected(), resultField);
        }
        verifyNoInteractions(authorization, model);
    }

    @Test
    void customerRecordReportsRemovedObjectTypesWithTheOwnerCode() {
        var data = mock(DataService.class);
        var owner = new CustomerRecordPanelReads(model, data, mock(DslService.class), messages);
        var captured = subject.withLiveDataPermission(fullPermission());
        when(model.attributes("Removed", "d1", LocaleContextHolder.getLocale().toLanguageTag()))
                .thenThrow(OntologyModelException.notFound("OBJECT_TYPE_NOT_FOUND", "Object type removed"));
        var refusal = assertThrows(OwnerRefusal.class, () -> owner.customerRecord().handler()
                .read(captured, Map.of("className", "Removed", "primaryKey", "id")));
        assertEquals("OBJECT_TYPE_NOT_FOUND", refusal.code());
        verifyNoInteractions(data);
    }

    @Test
    void customerRelationshipUsesTheStoredTargetKeyAndAllEnabledBusinessKeysFromTheIncomingEnd() {
        var data = mock(DataService.class);
        var dsl = mock(DslService.class);
        var permission = fullPermission();
        var captured = subject.withLiveDataPermission(permission);
        var owner = new CustomerRecordPanelReads(model, data, dsl, messages).customerRelationshipNeighbors();
        String lang = LocaleContextHolder.getLocale().toLanguageTag();
        when(model.attributes("org", "d1", lang)).thenReturn(List.of(attribute("org", "orgId", true, false)));
        var personAttributes = List.of(attribute("person", "personId", true, false), attribute("person", "name", false, true),
                attribute("person", "team", false, true), new AttributeView("person", "disabled", "", "varchar", "", false, true, false));
        when(model.attributes("person", "d1", lang)).thenReturn(personAttributes);
        when(model.relationships("org", "d1", lang)).thenReturn(List.of(
                new RelationshipView("staff", "person", "org", "Staff", "department", "orgId", "Person", "Organization")));
        when(data.queryInfoByNode(JSONObject.of("class", "org", "id", "org:o1"), lang, permission, "d1"))
                .thenReturn(centerRecord());
        var rows = JSONArray.of(JSONObject.of("personId", "p3", "name", "Bob", "team", "Ops"));
        when(dsl.executeV1ForDomain(any(), eq(permission), eq("d1"))).thenAnswer(call -> {
            JSONObject query = call.getArgument(0);
            var step = firstStep(query);
            var pattern = step.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0);
            var center = pattern.getJSONArray("objects").getJSONObject(0);
            assertEquals(JSONObject.of("field", "orgId", "operator", "=", "value", "o1"),
                    center.getJSONObject("conditions").getJSONObject("properties"));
            assertEquals(JSONObject.of("from", 1, "to", 0, "type", JSONArray.of("staff")),
                    pattern.getJSONArray("relationship").getJSONObject(0));
            var detail = step.getJSONObject("output");
            assertFalse(detail.getBooleanValue("to_user"));
            assertFalse(detail.containsKey("sort"));
            assertFalse(detail.containsKey("limit"));
            assertEquals(JSONArray.of(
                    JSONObject.of("variable", "target", "field", "personId", "as", "personId"),
                    JSONObject.of("variable", "target", "field", "name", "as", "name"),
                    JSONObject.of("variable", "target", "field", "team", "as", "team")), detail.getJSONArray("fields"));
            var result = query.getJSONObject("answer").getJSONArray("steps").getJSONObject(1);
            var reader = result.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0)
                    .getJSONArray("objects").getJSONObject(0);
            assertEquals(detail.getString("save_table"), reader.getString("class"));
            var output = result.getJSONObject("output");
            assertEquals(JSONArray.of(
                    JSONObject.of("variable", "rows", "field", "personId", "as", "personId", "distinct", true),
                    JSONObject.of("variable", "rows", "field", "name", "as", "name"),
                    JSONObject.of("variable", "rows", "field", "team", "as", "team")), output.getJSONArray("fields"));
            assertEquals(JSONObject.of("variable", "rows", "field", "personId", "order", "asc"),
                    output.getJSONObject("sort").getJSONArray("fields").getJSONObject(0));
            assertEquals(2, output.getJSONObject("limit").getIntValue("count"));
            assertEquals(1, output.getJSONObject("limit").getIntValue("offset"));
            return JSONObject.of("data", JSONArray.of(JSONObject.of("answer", rows)));
        });

        assertTrue(owner.requiresLiveData());
        var facts = (CustomerRecordPanelReads.NeighborFacts) owner.handler().read(captured, neighbors("staff", "org", "o1", 1, 1));
        assertEquals("Staff", facts.label());
        assertEquals(List.of(new CustomerRecordPanelReads.DirectionFacts("incoming", "person", "ok",
                List.of(new CustomerObjectPanelRows.Reference("p3", "Bob / Ops")), null)), facts.directions());
        assertEquals("o1", facts.anchorLabel());
    }

    @Test
    void customerSelfRelationshipReadsBothPrefixesAndKeepsTheOtherDirectionWhenOneIsRefused() {
        var data = mock(DataService.class);
        var dsl = mock(DslService.class);
        var permission = fullPermission();
        var captured = subject.withLiveDataPermission(permission);
        var owner = new CustomerRecordPanelReads(model, data, dsl, messages).customerRelationshipNeighbors();
        String lang = LocaleContextHolder.getLocale().toLanguageTag();
        when(model.attributes("person", "d1", lang)).thenReturn(List.of(attribute("person", "id", true, false)));
        when(model.relationships("person", "d1", lang)).thenReturn(List.of(
                new RelationshipView("friends", "person", "person", "", "id", "id", "Person", "Person")));
        when(data.queryInfoByNode(JSONObject.of("class", "person", "id", "person:p1"), lang, permission, "d1"))
                .thenReturn(centerRecord());
        var from = new ArrayList<Integer>();
        var rows = JSONArray.of(JSONObject.of("id", "p1"));
        when(dsl.executeV1ForDomain(any(), eq(permission), eq("d1"))).thenAnswer(call -> {
            JSONObject query = call.getArgument(0);
            var step = firstStep(query);
            var limit = query.getJSONObject("answer").getJSONArray("steps").getJSONObject(1)
                    .getJSONObject("output").getJSONObject("limit");
            assertEquals(3, limit.getIntValue("count"));
            assertEquals(0, limit.getIntValue("offset"));
            var pattern = step.getJSONObject("graph").getJSONArray("patterns").getJSONObject(0);
            int direction = pattern.getJSONArray("relationship").getJSONObject(0).getIntValue("from");
            from.add(direction);
            if (direction == 1) throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Incoming refused");
            return JSONObject.of("data", JSONArray.of(JSONObject.of("answer", rows)));
        });
        var facts = (CustomerRecordPanelReads.NeighborFacts) owner.handler().read(captured, neighbors("friends", "person", "p1", 1, 1));
        assertEquals(List.of(0, 1), from);
        assertEquals(List.of(
                new CustomerRecordPanelReads.DirectionFacts("outgoing", "person", "ok",
                        List.of(new CustomerObjectPanelRows.Reference("p1", "p1")), null),
                new CustomerRecordPanelReads.DirectionFacts("incoming", "person", "refused", null, "Incoming refused")), facts.directions());
    }

    @Test
    void customerRelationshipReturnsTheOwnersCenterRefusalBeforeAnyDirectionRead() {
        var data = mock(DataService.class);
        var dsl = mock(DslService.class);
        var permission = fullPermission();
        var captured = subject.withLiveDataPermission(permission);
        var owner = new CustomerRecordPanelReads(model, data, dsl, messages).customerRelationshipNeighbors();
        String lang = LocaleContextHolder.getLocale().toLanguageTag();
        when(model.attributes("person", "d1", lang)).thenReturn(List.of(attribute("person", "id", true, false)));
        var refusal = JSONObject.of("success", false, "code", "DATA_PERMISSION_DENIED", "message", "Hidden center");
        when(data.queryInfoByNode(JSONObject.of("class", "person", "id", "person:p1"), lang, permission, "d1")).thenReturn(refusal);
        var error = assertThrows(OntologyModelException.class,
                () -> owner.handler().read(captured, neighbors("friends", "person", "p1", 1, 0)));
        assertEquals(403, error.status());
        assertEquals("CUSTOMER_DATA_PERMISSION", error.code());
        assertEquals("Hidden center", error.getMessage());
        verifyNoInteractions(dsl);
    }

    @Test
    void scopedCustomerRelationshipReadsOnlyWhenBothEndpointsAndCenterAreInScope() {
        var data = mock(DataService.class);
        var dsl = mock(DslService.class);
        var permission = fullPermission();
        var captured = subject.withLiveDataPermission(permission);
        var owner = new CustomerRecordPanelReads(model, data, dsl, messages).customerRelationshipNeighbors();
        var handler = (WorkbenchPanelRead.CallerScopedHandler) owner.handler();
        String lang = LocaleContextHolder.getLocale().toLanguageTag();
        when(model.attributes("org", "d1", lang)).thenReturn(List.of(attribute("org", "id", true, false)));
        when(model.attributes("person", "d1", lang)).thenReturn(List.of(attribute("person", "id", true, false)));
        when(model.relationships("org", "d1", lang)).thenReturn(List.of(
                new RelationshipView("staff", "person", "org", "Staff", "team", "id", "Person", "Organization")));
        when(data.queryInfoByNode(JSONObject.of("class", "org", "id", "org:o1"), lang, permission, "d1"))
                .thenReturn(centerRecord());
        var rows = JSONArray.of(JSONObject.of("id", "p1"));
        when(dsl.executeV1ForDomain(any(), eq(permission), eq("d1")))
                .thenReturn(JSONObject.of("data", JSONArray.of(JSONObject.of("answer", rows))));
        var params = neighbors("staff", "org", "o1", 1, 0);
        long expiry = System.currentTimeMillis() + 60_000;
        var both = new ExecutionTarget(null, null, List.of("org", "person"), expiry, "u1", "initiator");
        var centerOnly = new ExecutionTarget(null, null, List.of("org"), expiry, "u1", "initiator");
        var outside = new ExecutionTarget(null, null, List.of("person"), expiry, "u1", "initiator");

        var matching = (CustomerRecordPanelReads.NeighborFacts) handler.read(captured, params, both);
        assertEquals(List.of(new CustomerRecordPanelReads.DirectionFacts("incoming", "person", "ok",
                List.of(new CustomerObjectPanelRows.Reference("p1", "p1")), null)), matching.directions());
        var hidden = (CustomerRecordPanelReads.NeighborFacts) handler.read(captured, params, centerOnly);
        assertNull(hidden.label());
        assertEquals(List.of(), hidden.directions());
        assertEquals(Map.of(), hidden.typeLabels());
        assertEquals(403, assertThrows(ResponseStatusException.class, () -> handler.read(captured, params, outside))
                .getStatusCode().value());
        verify(model, times(2)).attributes("org", "d1", lang);
        verify(model).attributes("person", "d1", lang);
        verify(data, times(2)).queryInfoByNode(JSONObject.of("class", "org", "id", "org:o1"), lang, permission, "d1");
        verify(dsl).executeV1ForDomain(any(), eq(permission), eq("d1"));
        verify(dsl, never()).executeV1(any(), any(), any());

        permission.setFullData(false);
        var fields = new FieldPermission("org");
        fields.getVisibleFields().add("id");
        permission.addFieldPermission(fields);
        assertEquals(hidden, handler.read(captured, params, both));
        verify(dsl).executeV1ForDomain(any(), eq(permission), eq("d1"));
    }

    @Test
    void browsableTypesAndInstancePagesShareTheReaderAndCallerClassScope() {
        var data = mock(DataService.class);
        var owner = new CustomerRecordPanelReads(model, data, mock(DslService.class), messages);
        var read = owner.objectTypeBrowsable();
        assertEquals("platform:ObjectType", read.type());
        assertEquals("browsable", read.name());
        assertTrue(read.requiresLiveData());
        var catalogue = (WorkbenchPanelRead.CallerScopedHandler) read.handler();
        var instances = (WorkbenchPanelRead.CallerScopedHandler) owner.objectTypeInstances().handler();
        String lang = LocaleContextHolder.getLocale().toLanguageTag();
        var types = List.of(
                new ObjectTypeView("person", "Person", "", 0, 0, 0, Map.of(), List.of()),
                new ObjectTypeView("ticket", "  ", "Ticket description", 0, 0, 0, Map.of(), List.of()),
                new ObjectTypeView("expense", "  Expenses  ", "", 0, 0, 0, Map.of(), List.of()));
        when(model.objectTypes("d1", lang)).thenReturn(types);
        var permission = new UserDataPermission();
        var viewer = subject.withLiveDataPermission(permission);
        assertEquals(List.of(), catalogue.read(viewer, Map.of(), ExecutionTarget.LIVE));

        for (var name : List.of("expense", "ticket")) {
            var fields = new FieldPermission(name);
            fields.getVisibleFields().add("id");
            permission.addFieldPermission(fields);
        }
        var ticket = Map.of("primaryKey", "ticket", "label", "ticket", "fields", Map.of());
        var expense = Map.of("primaryKey", "expense", "label", "Expenses", "fields", Map.of());
        assertEquals(List.of(ticket, expense), catalogue.read(viewer, Map.of(), ExecutionTarget.LIVE));
        var scope = new ExecutionTarget(null, null, List.of("expense", "person"), null);
        assertEquals(List.of(expense), catalogue.read(viewer, Map.of(), scope));
        var page = JSONObject.of("success", true, "data", JSONArray.of(), "total_count", 0, "readable_fields", JSONArray.of());
        for (var row : List.of(ticket, expense)) {
            var params = Map.<String, Object>of("classname", row.get("primaryKey"), "pagenum", 1, "pagecount", 20);
            when(data.getWholeClassDataByPage(new JSONObject(params), lang, permission, "d1")).thenReturn(page);
            assertEquals(Map.of("rows", List.of(), "fieldLabels", Map.of(), "total", 0L),
                    instances.read(viewer, params, ExecutionTarget.LIVE));
        }
        var hidden = Map.<String, Object>of("classname", "person", "pagenum", 1, "pagecount", 20);
        assertEquals(HttpStatus.FORBIDDEN, assertThrows(ResponseStatusException.class,
                () -> instances.read(viewer, hidden, scope)).getStatusCode());

        when(authorization.decide(viewer, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        assertEquals(types.size(), ((List<?>) ((Map<?, ?>) panel.objectTypeOptions().handler().read(viewer, Map.of())).get("options")).size());
        assertEquals(List.of(ticket, expense), catalogue.read(viewer, Map.of(), ExecutionTarget.LIVE));
    }

    @Test
    void browsableAttributesReturnTheSameOrderedDefinitionsWithinThePermittedClass() {
        var owner = new CustomerRecordPanelReads(model, mock(DataService.class), mock(DslService.class), messages);
        var read = owner.attributeBrowsable();
        assertEquals("platform:Attribute", read.type());
        assertEquals("browsable", read.name());
        assertTrue(read.requiresLiveData());
        var handler = (WorkbenchPanelRead.CallerScopedHandler) read.handler();
        var fields = new FieldPermission("org");
        fields.getVisibleFields().add("id");
        var permission = new UserDataPermission();
        permission.addFieldPermission(fields);
        var viewer = subject.withLiveDataPermission(permission);
        var params = Map.<String, Object>of("className", "org");
        var lang = LocaleContextHolder.getLocale().toLanguageTag();
        var allowed = new ExecutionTarget(null, null, List.of("org"), null);
        var other = new ExecutionTarget(null, null, List.of("person"), null);

        when(messages.get(lang, "Data.dataPermission.noPermission")).thenReturn("No data permission");
        var denied = assertThrows(ResponseStatusException.class, () -> handler.read(viewer, Map.of("className", "person"), ExecutionTarget.LIVE));
        assertEquals(HttpStatus.FORBIDDEN, denied.getStatusCode());
        assertEquals("No data permission", denied.getReason());
        var outside = assertThrows(ResponseStatusException.class, () -> handler.read(viewer, params, other));
        assertEquals(HttpStatus.FORBIDDEN, outside.getStatusCode());
        assertEquals("Execution exceeds the caller class scope", outside.getReason());
        verifyNoInteractions(model);

        when(model.attributes("org", "d1", lang)).thenReturn(List.of(
                new AttributeView("org", "title", "Organization", "varchar", "", false, false, false),
                new AttributeView("org", "id", "", "varchar", "", true, false, true)));
        var expected = List.of(
                Map.of("primaryKey", "[\"org\",\"title\"]", "label", "Organization", "fields", Map.of()),
                Map.of("primaryKey", "[\"org\",\"id\"]", "label", "id", "fields", Map.of()));
        assertEquals(expected, handler.read(viewer, params, allowed));
        assertEquals(expected, handler.read(subject.withLiveDataPermission(fullPermission()), params, ExecutionTarget.LIVE));

        when(model.attributes("org", "d1", lang)).thenReturn(List.of());
        assertEquals(List.of(), handler.read(viewer, params, allowed));
    }

    @Test
    void browsableAttributeUsesTheManagementCompositeKeyForAnEscapedApiName() {
        var owner = new CustomerRecordPanelReads(model, mock(DataService.class), mock(DslService.class), messages);
        var attribute = new AttributeView("expense", "费用 \"税额\"\\明细", "Tax details", "varchar", "", true, false, false);
        when(model.attributes("expense", "d1", LocaleContextHolder.getLocale().toLanguageTag())).thenReturn(List.of(attribute));

        var rows = (List<?>) owner.attributeBrowsable().handler().read(
                subject.withLiveDataPermission(fullPermission()), Map.of("className", "expense"));
        var row = (Map<?, ?>) rows.getFirst();
        assertEquals("[\"expense\",\"费用 \\\"税额\\\"\\\\明细\"]", row.get("primaryKey"));
    }

    @Test
    void customerRowsPreserveMasksKeysDisplayValuesAndOptions() {
        var attributes = List.of(
                attribute("order", "id", true, false),
                attribute("order", "name", false, true),
                new AttributeView("order", "amount", "Amount", "double", "", true, false, false, List.of(
                        new OntologyModelService.AttributeOption(1.5, "One and a half", "info"),
                        new OntologyModelService.AttributeOption(1, "One", null))),
                new AttributeView("order", "code", "Code", "varchar", "", true, false, false, List.of(
                        new OntologyModelService.AttributeOption("007", "Agent", "warning"))),
                new AttributeView("order", "hidden", "Hidden", "varchar", "", true, false, false, List.of(
                        new OntologyModelService.AttributeOption("secret-value", "Secret", "danger"))),
                new AttributeView("order", "disabled", "Disabled", "varchar", "", false, true, false),
                new AttributeView("order", "tags", "Tags", "array", "", true, false, false));
        var owner = new CustomerObjectPanelRows("order", attributes);
        var first = JSONObject.of("id", "o:1", "name", "Order", "amount", "1.50", "code", "007",
                "hidden", "****", "disabled", "Disabled key", "tags", JSONArray.of("north", null));
        var second = JSONObject.of("id", "o:2", "name", null, "amount", JSONObject.of("value", 30), "code", 7);
        var visible = JSONArray.of("id", "name", "amount", "code", "disabled", "tags");
        var payload = owner.page(JSONObject.of("success", true, "data", JSONArray.of(first, second),
                "total_count", 42, "readable_fields", visible), true);
        assertEquals(42L, payload.get("total"));
        var rows = (List<?>) payload.get("rows");
        var a = (Map<?, ?>) rows.getFirst();
        var b = (Map<?, ?>) rows.getLast();
        assertEquals("Order", a.get("label"));
        assertEquals("o:2", b.get("label"));
        assertEquals(Map.of("id", "o:1", "name", "Order", "amount", "1.50", "code", "007",
                "hidden", "****", "disabled", "Disabled key", "tags", "[\"north\",null]"), a.get("fields"));
        assertEquals(Map.of("id", "o:2", "name", "", "amount", "{\"value\":30}", "code", "7"), b.get("fields"));
        assertEquals(Map.of("amount", "One and a half", "code", "Agent"), a.get("valueLabels"));
        assertEquals(Map.of("amount", "info", "code", "warning"), a.get("tones"));
        assertFalse(b.containsKey("valueLabels"));
        assertFalse(b.containsKey("tones"));
        assertEquals(Map.of("id", "id", "name", "name", "amount", "Amount", "code", "Code"), payload.get("fieldLabels"));
        assertEquals(Map.of("detailPath", "/browser/views?selected=order~o:1"), a.get("outputs"));
        assertEquals("/browser/views?selected=order~%E7%94%B2+%26%2F%2B:~", CustomerObjectPanelRows.detailPath("order", "甲 &/+:~"));
        var detail = owner.record("o:1", JSONObject.of("success", true, "data", JSONObject.of("data",
                JSONObject.of("name", "Order", "amount", "1.50", "code", "007",
                        "hidden", "****", "disabled", "Disabled key", "tags", JSONArray.of("north", null)))));
        assertEquals(a.get("fields"), detail.get("fields"));
        assertEquals(a.get("tones"), detail.get("tones"));
        var numericOption = owner.record("o:3", JSONObject.of("success", true, "data",
                JSONObject.of("data", JSONObject.of("amount", 1))));
        assertEquals(Map.of("amount", "One"), numericOption.get("valueLabels"));
        assertFalse(numericOption.containsKey("tones"));
        var malformedOption = owner.record("o:4", JSONObject.of("success", true, "data",
                JSONObject.of("data", JSONObject.of("amount", "1f"))));
        assertFalse(malformedOption.containsKey("valueLabels"));
        var empty = owner.page(JSONObject.of("success", true, "data", JSONArray.of(),
                "total_count", 0, "readable_fields", visible), false);
        assertEquals(payload.get("fieldLabels"), empty.get("fieldLabels"));
        var unreadableKey = assertThrows(OwnerRefusal.class, () -> owner.page(JSONObject.of("success", true,
                "data", JSONArray.of(first), "total_count", 1, "readable_fields", JSONArray.of("name")), false));
        assertEquals("NO_READABLE_OBJECT_KEY", unreadableKey.code());
        var noFields = assertThrows(OwnerRefusal.class, () -> owner.page(JSONObject.of("success", false,
                "code", "NO_VISIBLE_FIELDS", "message", "No visible fields"), false));
        assertEquals("NO_VISIBLE_FIELDS", noFields.code());
        for (var refused : Map.of("OBJECT_NOT_FOUND", "OBJECT_NOT_FOUND", "QUERY_FAILED", "CUSTOMER_OBJECT_READ_FAILED").entrySet()) {
            var error = assertThrows(OwnerRefusal.class, () -> owner.record("o:5", JSONObject.of(
                    "success", false, "code", refused.getKey(), "message", "Owner reason")));
            assertEquals(refused.getValue(), error.code());
            assertEquals("Owner reason", error.getMessage());
        }
    }

    @Test
    void customerObjectRegistrationsUseExistingOwnersWithinScopeAndRejectOutsideIt() {
        var data = mock(DataService.class);
        var dsl = mock(DslService.class);
        var permission = new UserDataPermission();
        var fields = new FieldPermission("org");
        fields.getVisibleFields().add("id");
        permission.addFieldPermission(fields);
        var captured = subject.withLiveDataPermission(permission);
        var owner = new CustomerRecordPanelReads(model, data, dsl, messages);
        String lang = LocaleContextHolder.getLocale().toLanguageTag();
        var attributes = List.of(attribute("org", "id", true, false), attribute("org", "name", false, true));
        var type = new ObjectTypeView("org", "Organization", "", 2, 1, 0, Map.of(), List.of());
        var center = centerRecord();
        var page = JSONObject.of("success", true, "data", JSONArray.of(), "total_count", 0, "readable_fields", JSONArray.of("id"));
        when(model.attributes("org", "d1", lang)).thenReturn(attributes);
        when(model.objectType("org", "d1", lang)).thenReturn(type);
        var pageParams = Map.<String, Object>of("classname", "org", "pagenum", 1, "pagecount", 20);
        var recordParams = Map.<String, Object>of("className", "org", "primaryKey", "o1");
        when(data.getWholeClassDataByPage(new JSONObject(pageParams), lang, permission, "d1")).thenReturn(page);
        when(data.queryInfoByNode(JSONObject.of("class", "org", "id", "org:o1"), lang, permission, "d1")).thenReturn(center);
        var record = new CustomerRecordPanelReads.Facts(attributes, center);
        var rows = Map.of("rows", List.of(), "fieldLabels", Map.of("id", "id"), "total", 0L);
        var rendered = Map.of("className", "org", "primaryKey", "o1", "label", "Center",
                "fields", Map.of("id", "o1", "name", "Center"), "fieldLabels", Map.of("id", "id", "name", "name"));
        var instanceRecord = new java.util.HashMap<String, Object>(rendered);
        instanceRecord.put("outputs", Map.of("typeLabel", "Organization", "detailPath", "/browser/views?selected=org~o1"));
        record Read(WorkbenchPanelRead registration, Map<String, Object> params, Object expected) {}
        var reads = List.of(
                new Read(owner.customerQuery(), pageParams, rows),
                new Read(owner.customerRecord(), recordParams, rendered),
                new Read(owner.customerForm(), recordParams, record),
                new Read(owner.customerCreateForm(), Map.of("className", "org"), Map.of("attributes", attributes)),
                new Read(owner.objectTypeInstances(), pageParams, rows),
                new Read(owner.objectTypeInstanceRecord(), recordParams, instanceRecord));
        long expiry = System.currentTimeMillis() + 60_000;
        var allowed = new ExecutionTarget(null, null, List.of("org"), expiry, "u1", "initiator");
        var outside = new ExecutionTarget(null, null, List.of("person"), expiry, "u1", "initiator");
        for (var read : reads) {
            var registration = read.registration();
            var handler = (WorkbenchPanelRead.CallerScopedHandler) registration.handler();
            assertTrue(registration.requiresLiveData());
            var viewer = captured;
            assertEquals(read.expected(), handler.read(viewer, read.params(), allowed), registration.name());
            assertEquals(403, assertThrows(ResponseStatusException.class,
                    () -> handler.read(viewer, read.params(), outside)).getStatusCode().value(), registration.name());
        }
        var noData = subject.withLiveDataPermission(new UserDataPermission());
        when(authorization.decide(noData, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        when(messages.get(lang, "Data.dataPermission.noPermission")).thenReturn("No data permission");
        var allReads = new ArrayList<>(reads);
        allReads.add(new Read(owner.customerRelationshipNeighbors(), neighbors("staff", "org", "o1", 1, 0), null));
        for (var read : allReads) {
            var denied = assertThrows(ResponseStatusException.class, () -> read.registration().handler().read(noData, read.params()));
            assertEquals(HttpStatus.FORBIDDEN, denied.getStatusCode());
            assertEquals("No data permission", denied.getReason());
        }
        verify(model, times(6)).attributes("org", "d1", lang);
        verify(model).objectType("org", "d1", lang);
        verify(data, times(2)).getWholeClassDataByPage(new JSONObject(pageParams), lang, permission, "d1");
        verify(data, times(3)).queryInfoByNode(JSONObject.of("class", "org", "id", "org:o1"), lang, permission, "d1");
        verifyNoInteractions(dsl);
    }

    private static UserDataPermission fullPermission() {
        var permission = new UserDataPermission();
        permission.setFullData(true);
        return permission;
    }

    private static Map<String, Object> neighbors(String relation, String className, String key, int limit, int offset) {
        return Map.of("relationshipId", relation, "node", Map.of("className", className, "primaryKey", key),
                "limit", limit, "offset", offset);
    }

    private static AttributeView attribute(String className, String name, boolean primaryKey, boolean businessKey) {
        return new AttributeView(className, name, name, "varchar", "", true, businessKey, primaryKey);
    }

    private static JSONObject centerRecord() {
        return JSONObject.of("success", true, "data",
                JSONObject.of("classDef", JSONObject.of("unneeded", true), "data", JSONObject.of("name", "Center")));
    }

    private static JSONObject firstStep(JSONObject dsl) {
        return dsl.getJSONObject("answer").getJSONArray("steps").getJSONObject(0);
    }

    @Test
    void attributeListUsesVerifiedDomainAndReturnsViewsWithLocalizedLabels() {
        when(authorization.decide(subject, new Management("ontology-model.read")))
                .thenReturn(new Decision(true, null, null));
        var views = List.of(new AttributeView("Device", "id", "ID", "varchar", "", true, false, true));
        var classLabels = Map.of("Device", "Pump model");
        var fields = Map.of("name", "Name localized");
        when(model.attributeRows("Device", "d1", "de")).thenReturn(new AttributeRows(views, classLabels));
        when(model.fieldLabels("de")).thenReturn(new FieldLabels(Map.of(), fields, Map.of()));

        LocaleContextHolder.setLocale(Locale.GERMAN);
        try {
            var response = (List<?>) panel.attributeList().handler().read(subject, Map.of("className", "Device", "lang", "en"));
            assertEquals(1, response.size());
            var row = (Map<?, ?>) response.getFirst();
            assertEquals("[\"Device\",\"id\"]", row.get("primaryKey"));
            assertEquals("ID", row.get("label"));
            assertEquals(fields, row.get("fieldLabels"));
            assertEquals("Pump model", ((Map<?, ?>) row.get("fields")).get("classNameLabel"));
        } finally {
            LocaleContextHolder.resetLocaleContext();
        }
    }
    @Test
    void attributeOperationRefusalsUseTheSameOwnerRuleAndKeepReadFailures() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        String language = LocaleContextHolder.getLocale().toLanguageTag();
        var size = attribute("Device", "size", false, false);
        var id = attribute("Device", "id", true, false);
        when(model.attributeRows("Device", "d1", language)).thenReturn(new AttributeRows(List.of(size, id), Map.of("Device", "Device")));
        when(messages.get(language, "panels.ontologyModel.unavailable.attributeUnavailable")).thenReturn("Unavailable");
        when(messages.get(language, "panels.ontologyModel.unavailable.alreadyPrimaryKey")).thenReturn("Already primary");
        var read = panel.attributeOperationRefusals();
        var sizeKey = "[\"Device\",\"size\"]";
        var idKey = "[\"Device\",\"id\"]";
        var missingKey = "[\"Device\",\"missing\"]";
        var parameters = Map.<String, Object>of("operation", "attributes.setPrimaryKey", "primaryKeys", List.of(sizeKey, idKey, missingKey));

        assertEquals(java.util.Arrays.asList(null, "Already primary", "Unavailable"), panelAttributeRead(read, parameters));
        assertEquals(List.of("Unavailable"), scoped(read, Map.of("operation", "attributes.setPrimaryKey", "primaryKeys", List.of(sizeKey))));
        assertEquals(400, assertThrows(ResponseStatusException.class, () -> panelAttributeRead(read,
                Map.of("operation", "attributes.setPrimaryKey", "primaryKeys", List.of("bad-key")))).getStatusCode().value());

        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(false, "No access", null));
        assertEquals(List.of("Unavailable", "Unavailable", "Unavailable"), panelAttributeRead(read, parameters));
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        when(model.attributeRows("Device", "d1", language)).thenThrow(OntologyModelException.notFound("OBJECT_TYPE_NOT_FOUND", "Class removed"));
        assertEquals(List.of("Unavailable", "Unavailable", "Unavailable"), panelAttributeRead(read, parameters));
        org.mockito.Mockito.doThrow(OntologyModelException.conflict("OWNER_CONFLICT", "Conflict", Map.of()))
                .when(model).attributeRows("Device", "d1", language);
        assertEquals("OWNER_CONFLICT", assertThrows(OntologyModelException.class, () -> panelAttributeRead(read, parameters)).code());
    }

    @Test
    void attributeOperationEdgeCasesKeepEmptyRowsUnsupportedRefsAndCrossClassTargets() {
        when(authorization.decide(subject, new Management("ontology-model.read"))).thenReturn(new Decision(true, null, null));
        String language = LocaleContextHolder.getLocale().toLanguageTag();
        when(model.attributeRows("Order", "d1", language)).thenReturn(new AttributeRows(List.of(), Map.of("Order", "Order")));
        when(model.fieldLabels(language)).thenReturn(new FieldLabels(Map.of(), Map.of(), Map.of()));
        var listParameters = Map.<String, Object>of("className", "Order");
        assertEquals(List.of(), scopedRows(panel.attributeList(), listParameters, List.of("attributes.delete")));
        assertThrows(OwnerRefusal.class, () -> scopedRows(panel.attributeList(), listParameters, List.of("objects.delete")));

        var device = attribute("Device", "name", false, false);
        var site = attribute("Site", "name", false, false);
        when(model.attributeRows(null, "d1", language)).thenReturn(new AttributeRows(List.of(device, site),
                Map.of("Device", "Device", "Site", "Site")));
        when(model.relationships(null, "d1", language)).thenThrow(new ResponseStatusException(HttpStatus.FORBIDDEN, ""));
        var read = panel.attributeOperationRefusals();
        assertEquals(java.util.Arrays.asList(null, null), panelAttributeRead(read, Map.of("operation", "attributes.delete",
                "primaryKeys", List.of("[\"Device\",\"name\"]", "[\"Site\",\"name\"]"))));
    }

    private Object panelAttributeRead(WorkbenchPanelRead read, Map<String, Object> parameters) {
        return read.handler().read(subject, parameters);
    }

    @Test
    void customerRowsConvertValidVectorFieldsToFilesAndDegradeInvalidOrMaskedValues() {
        var attributes = List.of(
                attribute("doc", "id", true, false),
                new AttributeView("doc", "attachments", "Attachments", "vector", "", true, false, false),
                new AttributeView("doc", "masked_files", "Masked Files", "vector", "", true, false, false),
                new AttributeView("doc", "empty_files", "Empty Files", "vector", "", true, false, false),
                new AttributeView("doc", "plain_text", "Plain Text", "vector", "", true, false, false),
                new AttributeView("doc", "malformed", "Malformed", "vector", "", true, false, false),
                new AttributeView("doc", "nonstandard", "Nonstandard", "vector", "", true, false, false),
                new AttributeView("doc", "json_string", "JSON String", "vector", "", true, false, false),
                new AttributeView("doc", "text_col", "Text Column", "text", "", true, false, false));
        var owner = new CustomerObjectPanelRows("doc", attributes);

        String longText = "  First\tline\n\nSecond\u3000line  " + "a".repeat(260);
        var attachments = JSONArray.of(
                JSONObject.of("path", "http://card/vectorResource/resource/vector-_doc-attachments-d1/u1.pdf",
                        "name", "Q4 Report.pdf",
                        "text", longText),
                JSONObject.of("path", "http://card/vectorResource/resource/vector-_doc-attachments-d1/u2.txt",
                        "text", "   \n\t  "),
                JSONObject.of("path", "http://card/vectorResource/resource/vector-_doc-attachments-d1/u3.png",
                        "name", "   ",
                        "text", "Short summary"));
        String jsonStringValue = "[{\"path\":\"http://card/vectorResource/resource/vector-_doc-json_string-d1/s1.md\",\"name\":\"readme.md\",\"text\":\"hello  world\"}]";
        var nonstandard = JSONArray.of(JSONObject.of("text", "missing path"));
        var textColValue = JSONArray.of(JSONObject.of("path", "http://card/file.pdf", "text", "not a vector attr"));

        var row = JSONObject.of(
                "attachments", attachments,
                "masked_files", "****",
                "empty_files", new JSONArray(),
                "plain_text", "just plain text",
                "malformed", "[{\"path\":\"broken\"",
                "nonstandard", nonstandard,
                "json_string", jsonStringValue,
                "text_col", textColValue);

        var record = owner.record("d1", JSONObject.of("success", true, "data", JSONObject.of("data", row)));
        var fields = (Map<?, ?>) record.get("fields");

        // Standard vector array -> {kind:"files", files:[...]} with normalized/truncated excerpt and optional name.
        var filesValue = (Map<?, ?>) fields.get("attachments");
        assertEquals("files", filesValue.get("kind"));
        var files = (List<?>) filesValue.get("files");
        assertEquals(3, files.size());

        var first = (Map<?, ?>) files.get(0);
        assertEquals("Q4 Report.pdf", first.get("name"));
        assertEquals("http://card/vectorResource/resource/vector-_doc-attachments-d1/u1.pdf", first.get("url"));
        String firstExcerpt = (String) first.get("excerpt");
        assertEquals(240, firstExcerpt.length());
        assertTrue(firstExcerpt.startsWith("First line Second line aaaa"));

        var second = (Map<?, ?>) files.get(1);
        assertFalse(second.containsKey("name"));
        assertEquals("http://card/vectorResource/resource/vector-_doc-attachments-d1/u2.txt", second.get("url"));
        assertFalse(second.containsKey("excerpt"));

        var third = (Map<?, ?>) files.get(2);
        assertFalse(third.containsKey("name"));
        assertEquals("http://card/vectorResource/resource/vector-_doc-attachments-d1/u3.png", third.get("url"));
        assertEquals("Short summary", third.get("excerpt"));

        // JSON string on a vector attribute also parses into {kind:"files"}.
        var fromString = (Map<?, ?>) fields.get("json_string");
        assertEquals("files", fromString.get("kind"));
        assertEquals(List.of(Map.of(
                "name", "readme.md",
                "url", "http://card/vectorResource/resource/vector-_doc-json_string-d1/s1.md",
                "excerpt", "hello world")), fromString.get("files"));

        // Masked vector field MUST remain plain string "****", never a files payload.
        assertEquals("****", fields.get("masked_files"));

        // Empty array, plain text, malformed JSON, nonstandard structure, and non-vector attributes stay plain text.
        assertEquals("[]", fields.get("empty_files"));
        assertEquals("just plain text", fields.get("plain_text"));
        assertEquals("[{\"path\":\"broken\"", fields.get("malformed"));
        assertEquals("[{\"text\":\"missing path\"}]", fields.get("nonstandard"));
        assertEquals("[{\"path\":\"http://card/file.pdf\",\"text\":\"not a vector attr\"}]", fields.get("text_col"));
    }

}
