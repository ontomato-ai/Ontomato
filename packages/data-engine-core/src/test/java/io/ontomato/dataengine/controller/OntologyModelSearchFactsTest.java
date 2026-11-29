package io.ontomato.dataengine.controller;

import static io.ontomato.dataengine.service.authorization.AuthorizationService.*;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.*;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.authorization.AuthorizationService;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;

class OntologyModelSearchFactsTest {
    @Test
    void readsTheOriginalMetadataOwnerAndProjectsOnlyTheRequestedDirectoryFields() {
        var admin = mock(AdminService.class);
        var authorization = mock(AuthorizationService.class);
        var subject = mock(SubjectContext.class);
        var operation = new Management(OntologyModelController.Operations.READ);
        when(authorization.decide(subject, operation)).thenReturn(new Decision(true, null, null));
        when(subject.identity()).thenReturn(new VerifiedIdentity("tenant", "reader", CredentialLimit.UNRESTRICTED));
        when(admin.getJSONRule("tenant")).thenReturn(Map.of(
            "classDef", List.of(Map.of("className", "Order", "classDesc", "Orders", "unrelated", "hidden",
                "attrs", List.of(Map.of("name", "amount", "showName", "Amount", "enable", false)))),
            "relationship_rule", Map.of("contains", Map.of("relationShowName", "Contains",
                "fromclass", "Order", "toclass", "Item", "privateMetadata", "hidden"))));
        var handler = new OntologyModelPanelReads(null, authorization, null).ontologyModelInstanceDirectory(admin).handler();

        assertEquals(Map.of("classDef", List.of(Map.of("className", "Order", "classDesc", "Orders"))),
            handler.read(subject, Map.of("type", "platform:ObjectType")));
        assertEquals(Map.of("classDef", List.of(Map.of("className", "Order",
            "attrs", List.of(Map.of("name", "amount", "showName", "Amount", "primaryKey", "[\"Order\",\"amount\"]"))))),
            handler.read(subject, Map.of("type", "platform:Attribute")));
        assertEquals(Map.of("relationDef", List.of(
            Map.of("relationship", "contains", "showName", "Contains", "fromclass", "Order", "toclass", "Item"))),
            handler.read(subject, Map.of("type", "platform:Relationship")));
        var full = (OntologyModelPanelReads.ModelScopeFacts) handler.read(subject, Map.of());
        assertEquals(List.of(JSONObject.of("className", "Order", "classDesc", "Orders", "attrs", List.of(
            Map.of("name", "amount", "showName", "Amount", "primaryKey", "[\"Order\",\"amount\"]")))), full.classDef());
        assertEquals(List.of(JSONObject.of("relationship", "contains", "showName", "Contains",
            "fromclass", "Order", "toclass", "Item")), full.relationDef());
        var invalid = assertThrows(ResponseStatusException.class,
            () -> handler.read(subject, Map.of("type", "platform:Workflow")));
        assertEquals(400, invalid.getStatusCode().value());
        var order = inOrder(authorization, admin);
        for (int i = 0; i < 4; i++) {
            order.verify(authorization).decide(subject, operation);
            order.verify(admin).getJSONRule("tenant");
        }
    }
}
