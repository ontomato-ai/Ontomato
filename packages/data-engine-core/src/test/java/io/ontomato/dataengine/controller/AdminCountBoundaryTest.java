package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.dao.JSONRuleDao;
import io.ontomato.dataengine.dao.KnowledgeEntity;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.KnowledgeService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import io.ontomato.dataengine.service.authorization.AuthorizationService.CredentialLimit;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Decision;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Management;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationService.VerifiedIdentity;
import io.ontomato.dataengine.service.agent.PendingKnowledgeService;
import io.ontomato.dataengine.service.authorization.ManagementRequestAccess;
import io.ontomato.dataengine.service.impl.AdminServiceImpl;
import io.ontomato.dataengine.util.SpringBeanUtil;
import jakarta.servlet.ServletException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.context.support.GenericApplicationContext;
import org.springframework.http.MediaType;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;

class AdminCountBoundaryTest {
    private final AdminService admin = mock(AdminService.class);
    private final KnowledgeService knowledge = mock(KnowledgeService.class);
    private MockMvc mvc;
    private AdminController controller;

    @BeforeEach
    void wire() {
        var user = mock(User.class);
        when(user.getDomainId()).thenReturn("current-domain");
        var identity = mock(IdentityService.class);
        when(identity.getCurrentUser()).thenReturn(user);
        var context = new GenericApplicationContext();
        context.registerBean(IdentityService.class, () -> identity);
        context.refresh();
        new SpringBeanUtil().setApplicationContext(context);

        controller = new AdminController();
        ReflectionTestUtils.setField(controller, "adminService", admin);
        ReflectionTestUtils.setField(controller, "knowledgeService", knowledge);
        var submissions = mock(PendingKnowledgeService.class);
        when(submissions.submissions("current-domain")).thenReturn(Map.of());
        ReflectionTestUtils.setField(controller, "pendingKnowledgeService", submissions);
        mvc = MockMvcBuilders.standaloneSetup(controller)
                .setMessageConverters(new MappingJackson2HttpMessageConverter()).build();
    }

    @Test
    void countsUseTheAuthenticatedDomainWithoutLoadingDefinitionsOrEntries() throws Exception {
        when(admin.countOntologyMetadata("current-domain"))
                .thenReturn(Map.of("objectTypes", 2, "attributes", 4, "relationships", 1));
        when(knowledge.countBusinessKnowledge("current-domain")).thenReturn(3);
        var payload = "{\"countOnly\":true,\"domainId\":\"other-domain\"}";

        mvc.perform(post("/admin/getMetas").contentType(MediaType.APPLICATION_JSON).content(payload))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.success").value(true))
                .andExpect(jsonPath("$.data.objectTypes").value(2))
                .andExpect(jsonPath("$.data.attributes").value(4))
                .andExpect(jsonPath("$.data.relationships").value(1));
        mvc.perform(post("/admin/getBussinessKnowledge").contentType(MediaType.APPLICATION_JSON).content(payload))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.success").value(true))
                .andExpect(jsonPath("$.data.total").value(3));

        verify(admin, never()).getJSONRule("current-domain");
        verify(knowledge, never()).getBussinessKnowledge("current-domain");
    }

    @Test
    void panelKnowledgeCountRequiresTheKnowledgeReadOperationAndUsesTheVerifiedDomain() {
        var authorization = mock(AuthorizationService.class);
        var subject = new SubjectContext(new VerifiedIdentity("current-domain", "reader", CredentialLimit.UNRESTRICTED),
                null, Map.of(), Set.of(), Set.of());
        var operation = new Management("business-knowledge.read");
        var read = controller.businessKnowledgePanelCount(new ManagementRequestAccess(null, authorization, null)).handler();
        when(authorization.decide(subject, operation)).thenReturn(new Decision(false, "MANAGEMENT_FORBIDDEN", "denied"));
        var params = Map.<String, Object>of("domainId", "other-domain");
        assertEquals(403, assertThrows(ResponseStatusException.class, () -> read.read(subject, params)).getStatusCode().value());
        verifyNoInteractions(knowledge);

        when(authorization.decide(subject, operation)).thenReturn(new Decision(true, null, null));
        when(knowledge.countBusinessKnowledge("current-domain")).thenReturn(3);
        assertEquals(Map.of("rows", List.of(), "total", 3), read.read(subject, params));
    }

    @Test
    void namedKnowledgeReadsShareSearchAndRequireKnowledgeAccess() {
        var authorization = mock(AuthorizationService.class);
        var subject = new SubjectContext(new VerifiedIdentity("current-domain", "reader", CredentialLimit.UNRESTRICTED),
                null, Map.of(), Set.of(), Set.of());
        var operation = new Management("business-knowledge.read");
        var management = new ManagementRequestAccess(null, authorization, null);
        var query = controller.businessKnowledgePanelQuery(management).handler();
        var counts = controller.businessKnowledgePanelCounts(management).handler();
        var record = controller.businessKnowledgePanelRecord(management).handler();
        var queryParams = Map.<String, Object>of("search", " CAFÉ　rule ", "cursor", "1", "size", 1);
        var countParams = Map.<String, Object>of("by", "status", "search", "CAFÉ  \t rule");
        var recordParams = Map.<String, Object>of("primaryKey", "ranked", "search", "café absent");
        when(authorization.decide(subject, operation)).thenReturn(new Decision(false, "MANAGEMENT_FORBIDDEN", "denied"));
        for (var denied : List.of(
                assertThrows(ResponseStatusException.class, () -> query.read(subject, queryParams)),
                assertThrows(ResponseStatusException.class, () -> counts.read(subject, countParams)),
                assertThrows(ResponseStatusException.class, () -> record.read(subject, recordParams)))) {
            assertEquals(403, denied.getStatusCode().value());
        }
        verifyNoInteractions(knowledge);

        when(authorization.decide(subject, operation)).thenReturn(new Decision(true, null, null));
        ReflectionTestUtils.setField(controller, "langService", (LangService) (lang, key) -> key);
        var entries = new LinkedHashMap<String, KnowledgeEntity>();
        entries.put("pending-b", knowledgeEntry("pending-b", "Rule B", "second source", List.of("CAFÉ"), 2));
        entries.put("pending-a", knowledgeEntry("pending-a", "Rule A", "first source", List.of("Café"), 0));
        String content = "x".repeat(25) + "😀CAFÉrule";
        entries.put("ranked", knowledgeEntry("ranked", "😀CAFÉ rule", content, null, 1));
        entries.put("skipped", knowledgeEntry("skipped", "Only rule", "", List.of(), 1));
        when(knowledge.getBussinessKnowledge("current-domain")).thenReturn(entries);
        var submissions = mock(PendingKnowledgeService.class);
        when(submissions.submissions("current-domain")).thenReturn(Map.of("ranked",
                JSONObject.of("session_id", "session", "run_id", "run", "quote", "original wording")));
        ReflectionTestUtils.setField(controller, "pendingKnowledgeService", submissions);

        var result = (JSONObject) query.read(subject, queryParams);
        var rows = result.getJSONArray("rows");
        assertEquals(3, result.getIntValue("total"));
        assertEquals(List.of("ranked", "pending-b", "pending-a"), rows.toJavaList(JSONObject.class).stream()
                .map(row -> row.getString("primaryKey")).toList());
        var top = rows.getJSONObject(0);
        assertEquals("…" + "x".repeat(10) + "😀CAFÉrule", top.getString("subtitle"));
        assertEquals(Map.of("label", List.of(range(2, 6), range(7, 11)),
                "subtitle", List.of(range(13, 21)), "knowledgeText", List.of(range(27, 35))), top.get("highlights"));
        assertEquals(Map.of("knowledgeTags", List.of()), top.get("tags"));
        assertEquals(Map.of("status", "success"), top.get("tones"));
        assertEquals("session / run", top.getJSONObject("fields").getString("submissionConversation"));
        assertEquals("original wording", top.getJSONObject("fields").getString("submissionQuote"));
        assertEquals("Admin.knowledge.panel.submissionQuote", top.getJSONObject("fieldLabels").getString("submissionQuote"));
        assertFalse(rows.getJSONObject(1).getJSONObject("fields").containsKey("submissionQuote"));
        assertEquals(Map.of("status", "warning"), rows.getJSONObject(1).get("tones"));
        assertEquals(List.of(range(0, 4)), rows.getJSONObject(1).getJSONObject("highlights").get("knowledgeTags"));

        var pending = new LinkedHashMap<>(queryParams);
        pending.put("status", "pending");
        assertEquals(2, ((JSONObject) query.read(subject, pending)).getIntValue("total"));
        assertEquals(List.of(
                JSONObject.of("key", "all", "label", "Admin.knowledge.panel.statusAll", "count", 3),
                JSONObject.of("key", "pending", "label", "Admin.knowledge.form.pending", "count", 2),
                JSONObject.of("key", "approved", "label", "Admin.knowledge.form.approved", "count", 1)
        ), counts.read(subject, countParams));

        var unmatched = (JSONObject) record.read(subject, recordParams);
        assertEquals(top.get("fields"), unmatched.get("fields"));
        assertEquals(top.get("subtitle"), unmatched.get("subtitle"));
        assertFalse(unmatched.containsKey("highlights"));
        assertEquals(top, record.read(subject, Map.of("primaryKey", "ranked", "search", "CAFÉ rule")));
        var missing = assertThrows(OwnerRefusal.class,
                () -> record.read(subject, Map.of("primaryKey", "outside")));
        assertEquals("KNOWLEDGE_UNAVAILABLE", missing.code());
    }

    @Test
    void namedKnowledgeReadsRejectNullTagElementsInTheirReadScope() {
        var authorization = mock(AuthorizationService.class);
        var subject = new SubjectContext(new VerifiedIdentity("current-domain", "reader", CredentialLimit.UNRESTRICTED),
                null, Map.of(), Set.of(), Set.of());
        when(authorization.decide(subject, new Management("business-knowledge.read"))).thenReturn(new Decision(true, null, null));
        var management = new ManagementRequestAccess(null, authorization, null);
        ReflectionTestUtils.setField(controller, "langService", (LangService) (lang, key) -> key);
        when(knowledge.getBussinessKnowledge("current-domain")).thenReturn(Map.of(
                "valid", knowledgeEntry("valid", "Current rule", "", List.of("policy"), 1),
                "invalid", knowledgeEntry("invalid", "Old entry", "", Arrays.asList("topic", null), 0)));
        var query = controller.businessKnowledgePanelQuery(management).handler();
        var counts = controller.businessKnowledgePanelCounts(management).handler();
        var record = controller.businessKnowledgePanelRecord(management).handler();

        for (var refusal : List.of(
                assertThrows(OwnerRefusal.class, () -> query.read(subject, Map.of("status", "approved", "search", "rule"))),
                assertThrows(OwnerRefusal.class, () -> counts.read(subject, Map.of("by", "status"))),
                assertThrows(OwnerRefusal.class, () -> record.read(subject, Map.of("primaryKey", "invalid"))))) {
            assertEquals("PANEL_READ_OWNER_RESPONSE_INVALID", refusal.code());
        }
        var valid = (JSONObject) record.read(subject, Map.of("primaryKey", "valid"));
        assertEquals("policy", valid.getJSONObject("fields").getString("knowledgeTags"));
    }

    @ParameterizedTest
    @CsvSource({
            "客户订单, 订单, 2, 4",
            "Customer Order, ORDER, 9, 14",
            "RÉSUMÉ, résumé, 0, 6",
            "Straße, straße, 0, 6",
            "Straße, STRASSE, -1, -1",
            "STRAẞE, straße, 0, 6",
            "カタカナ, タカ, 1, 3",
            "カタカナ, かた, -1, -1",
            "مرحبا بالعالم, العالم, 7, 13",
            "É-Σ, σ, 2, 3",
            "É:Σ, ς, 2, 3",
            "😀CAFÉ, café, 2, 6",
            "İ, i, 0, 1",
    })
    void namedKnowledgeReadsCompareOriginalText(String title, String search, int start, int end) {
        var authorization = mock(AuthorizationService.class);
        var subject = new SubjectContext(new VerifiedIdentity("current-domain", "reader", CredentialLimit.UNRESTRICTED),
                null, Map.of(), Set.of(), Set.of());
        when(authorization.decide(subject, new Management("business-knowledge.read"))).thenReturn(new Decision(true, null, null));
        var management = new ManagementRequestAccess(null, authorization, null);
        ReflectionTestUtils.setField(controller, "langService", (LangService) (lang, key) -> key);
        when(knowledge.getBussinessKnowledge("current-domain")).thenReturn(Map.of(
                "entry", knowledgeEntry("entry", title, "", List.of(), 1)));
        var params = Map.<String, Object>of("search", search);
        var query = (JSONObject) controller.businessKnowledgePanelQuery(management).handler().read(subject, params);
        var counts = (List<?>) controller.businessKnowledgePanelCounts(management).handler().read(subject,
                Map.of("search", search, "by", "status"));
        var record = (JSONObject) controller.businessKnowledgePanelRecord(management).handler().read(subject,
                Map.of("primaryKey", "entry", "search", search));

        int expected = start < 0 ? 0 : 1;
        assertEquals(expected, query.getIntValue("total"));
        assertEquals(expected, ((JSONObject) counts.getFirst()).getIntValue("count"));
        assertEquals(title, record.getString("label"));
        if (start < 0) assertFalse(record.containsKey("highlights"));
        else assertEquals(Map.of("label", List.of(range(start, end))), record.get("highlights"));
    }

    private static KnowledgeEntity knowledgeEntry(String id, String title, String content, List<String> tags, int status) {
        var entry = new KnowledgeEntity();
        entry.setKnowledgeID(id);
        entry.setKnowledgeTitle(title);
        entry.setKnowledgeText(content);
        entry.setKnowledgeTags(tags);
        entry.setStatus(status);
        return entry;
    }

    private static JSONObject range(int start, int end) {
        return JSONObject.of("start", start, "end", end);
    }

    @Test
    void modelCentersUseTheVerifiedDomainAndRequireOntologyModelRead() {
        var authorization = mock(AuthorizationService.class);
        var subject = new SubjectContext(new VerifiedIdentity("current-domain", "reader", CredentialLimit.UNRESTRICTED),
                null, Map.of(), Set.of(), Set.of());
        var operation = new Management(OntologyModelController.Operations.READ);
        var read = new OntologyModelPanelReads(null, authorization, null).ontologyModelNeighbors(admin).handler();
        var params = Map.<String, Object>of("className", "platform:ObjectType", "primaryKey", "Order",
                "domainId", "outside", "relations", List.of());
        when(authorization.decide(subject, operation)).thenReturn(new Decision(false, "MANAGEMENT_FORBIDDEN", "denied"));
        assertEquals(403, assertThrows(ResponseStatusException.class, () -> read.read(subject, params)).getStatusCode().value());
        verifyNoInteractions(admin);

        when(authorization.decide(subject, operation)).thenReturn(new Decision(true, null, null));
        when(admin.getJSONRule("current-domain")).thenReturn(modelRule());
        var center = ((OntologyModelPanelReads.ModelNeighborFacts) read.read(subject, params)).center();
        assertEquals(List.of(Map.of("className", "Order", "displayLabel", "Order", "classDesc", "Orders")), center.classDef());
        assertEquals(List.of(), center.relationDef());
        var missing = new OntologyModelPanelReads.ModelNeighborFacts(new OntologyModelPanelReads.ModelScopeFacts(List.of(), List.of()), Map.of());
        assertEquals(missing, read.read(subject,
                Map.of("className", "platform:Attribute", "primaryKey", "bad-key", "relations", List.of())));
        assertEquals(missing, read.read(subject,
                Map.of("className", "platform:ObjectType", "primaryKey", " ", "relations", List.of())));
    }

    @Test
    void modelEdgesReadOneAuthorizedRuleForTheCenterAndAllRequestedRelations() {
        var authorization = mock(AuthorizationService.class);
        var subject = new SubjectContext(new VerifiedIdentity("current-domain", "reader", CredentialLimit.UNRESTRICTED),
                null, Map.of(), Set.of(), Set.of());
        var operation = new Management(OntologyModelController.Operations.READ);
        when(authorization.decide(subject, operation)).thenReturn(new Decision(true, null, null));
        when(admin.getJSONRule("current-domain")).thenReturn(modelRule());

        String object = "platform:ObjectType", attribute = "platform:Attribute", relationship = "platform:Relationship";
        String hasAttribute = "object-type.has-attribute", from = "relationship.from-object-type", to = "relationship.to-object-type";
        var read = new OntologyModelPanelReads(null, authorization, null).ontologyModelNeighbors(admin).handler();
        var order = (OntologyModelPanelReads.ModelNeighborFacts) read.read(subject, Map.of(
                "className", object, "primaryKey", "Order", "domainId", "outside",
                "relations", List.of(hasAttribute,
                        from, to)));
        verify(authorization).decide(subject, operation);
        verify(admin).getJSONRule("current-domain");
        assertEquals(List.of(Map.of("className", "Order", "displayLabel", "Order", "classDesc", "Orders")), order.center().classDef());
        assertEquals(List.of(Map.of("className", "Order", "displayLabel", "Order", "classDesc", "Orders",
                "attrs", List.of(Map.of("name", "code", "showName", "Code", "primaryKey", "[\"Order\",\"code\"]"),
                        Map.of("name", "amount", "primaryKey", "[\"Order\",\"amount\"]")))),
                order.relations().get(hasAttribute).classDef());
        assertEquals(Set.of("SHIPS", "DANGLING"), order.relations().get(from).relationDef().stream()
                .map(row -> row.getString("relationship")).collect(java.util.stream.Collectors.toSet()));
        assertEquals(List.of("RETURNS"), order.relations().get(to).relationDef().stream()
                .map(row -> row.getString("relationship")).toList());
        assertEquals(List.of(new OntologyModelPanelReads.ModelEdge(
                new OntologyModelPanelReads.ModelNode(relationship, "RETURNS"),
                new OntologyModelPanelReads.ModelNode(object, "Order"))),
                order.relations().get(to).edges());

        var code = (OntologyModelPanelReads.ModelNeighborFacts) read.read(subject, Map.of(
                "className", attribute, "primaryKey", "[\"Order\",\"code\"]",
                "relations", List.of(hasAttribute)));
        assertEquals(List.of(Map.of("className", "Order", "displayLabel", "Order", "classDesc", "Orders",
                "attrs", List.of(Map.of("name", "code", "showName", "Code", "primaryKey", "[\"Order\",\"code\"]")))),
                code.relations().get(hasAttribute).classDef());

        var ships = (OntologyModelPanelReads.ModelNeighborFacts) read.read(subject, Map.of(
                "className", relationship, "primaryKey", "SHIPS",
                "relations", List.of(from, to)));
        assertEquals(List.of(Map.of("className", "Order", "displayLabel", "Order", "classDesc", "Orders")), ships.relations().get(from).classDef());
        assertEquals(List.of(Map.of("className", "Customer", "displayLabel", "Customers", "showName", "Customers")), ships.relations().get(to).classDef());

        var dangling = (OntologyModelPanelReads.ModelNeighborFacts) read.read(subject, Map.of(
                "className", relationship, "primaryKey", "DANGLING", "relations", List.of(to)));
        assertEquals(List.of(), dangling.relations().get(to).classDef());
        assertEquals(List.of(new OntologyModelPanelReads.ModelEdge(
                new OntologyModelPanelReads.ModelNode(relationship, "DANGLING"),
                new OntologyModelPanelReads.ModelNode(object, "Missing"))),
                dangling.relations().get(to).edges());
    }

    private static Map<String, Object> modelRule() {
        return Map.of("classDef", List.of(
                Map.of("className", "Order", "classDesc", "Orders", "attrs", List.of(
                        Map.of("name", "code", "showName", "Code", "type", "STRING"), Map.of("name", "amount"))),
                Map.of("className", "Customer", "showName", "Customers"),
                Map.of("className", "Unrelated", "attrs", List.of(Map.of("name", "secret")))),
                "relationship_rule", Map.of(
                        "stored-key", Map.of("relationship", "\u00a0SHIPS\uFEFF", "relationShowName", "Ships",
                                "fromclass", " Order ", "toclass", "Customer"),
                        "RETURNS", Map.of("fromclass", "Customer", "toclass", "Order"),
                        "DANGLING", Map.of("fromclass", "Order", "toclass", "Missing"),
                        "UNRELATED", Map.of("fromclass", "Unrelated", "toclass", "Unrelated")));
    }

    @Test
    void absentOrFalseCountOnlyStillReturnsTheOriginalData() throws Exception {
        when(admin.getJSONRule("current-domain")).thenReturn(Map.of("classDef", List.of(Map.of("className", "Room", "showName", "  Room title  "),
                Map.of("className", "Order", "showName", "  ", "classDesc", "Orders"), Map.of("className", "Empty"))));
        var entry = new KnowledgeEntity();
        entry.setKnowledgeID("k1");
        when(knowledge.getBussinessKnowledge("current-domain")).thenReturn(Map.of("k1", entry));

        mvc.perform(post("/admin/getMetas").contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.success").value(true))
                .andExpect(jsonPath("$.data.classDef[0].showName").value("  Room title  "))
                .andExpect(jsonPath("$.data.classDef[0].displayLabel").value("Room title"))
                .andExpect(jsonPath("$.data.classDef[1].classDesc").value("Orders"))
                .andExpect(jsonPath("$.data.classDef[1].displayLabel").value("Order"))
                .andExpect(jsonPath("$.data.classDef[2].displayLabel").value("Empty"));
        mvc.perform(post("/admin/getBussinessKnowledge").contentType(MediaType.APPLICATION_JSON)
                        .content("{\"countOnly\":false}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.success").value(true))
                .andExpect(jsonPath("$.data.k1.knowledgeID").value("k1"));
    }

    @Test
    void aMissingOntologyRuleFailsTheSameWayInBothOwnerReads() {
        var dao = mock(JSONRuleDao.class);
        when(dao.query("current-domain")).thenReturn(null);
        when(dao.countMetadata("current-domain")).thenReturn(null);
        var service = new AdminServiceImpl();
        ReflectionTestUtils.setField(service, "jsonRuleDao", dao);

        var original = assertThrows(IllegalStateException.class, () -> service.getJSONRule("current-domain"));
        when(admin.countOntologyMetadata("current-domain")).thenAnswer(call -> service.countOntologyMetadata("current-domain"));
        var failure = assertThrows(ServletException.class, () -> mvc.perform(post("/admin/getMetas")
                .contentType(MediaType.APPLICATION_JSON).content("{\"countOnly\":true}")));
        assertEquals(original.getClass(), failure.getCause().getClass());
        assertEquals(original.getMessage(), failure.getCause().getMessage());
    }

    @Test
    void knowledgeCountDoesNotCatchStorageFailures() {
        var storageFailure = new IllegalStateException("Storage failed");
        when(knowledge.countBusinessKnowledge("current-domain")).thenThrow(storageFailure);

        var failure = assertThrows(ServletException.class, () -> mvc.perform(post("/admin/getBussinessKnowledge")
                .contentType(MediaType.APPLICATION_JSON).content("{\"countOnly\":true}")));
        assertSame(storageFailure, failure.getCause());
    }
}
