package io.ontomato.dataengine.controller;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.workflow.RunContract;
import io.ontomato.dataengine.bean.workflow.StepActorPolicy;
import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.bean.workflow.WorkflowStep;
import io.ontomato.dataengine.service.LangService;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class WorkflowPanelFormTest {
    private static final LangService TEXT = (locale, key) -> locale + "|" + key;
    private static final String WARNING = "en|panels.workflow.automaticReserved";

    @Test
    void detailPresentsStoredValuesAndMakesAllNestedFieldsReadOnly() {
        var contract = new RunContract();
        contract.setClassName("Order");
        contract.setStatusDone(List.of("done"));

        var rule = new StepActorPolicy();
        rule.setMode("rule");
        rule.setParameters(Map.of("amount", 10));
        var fixed = new WorkflowStep();
        fixed.setActionType("execute");
        fixed.setInvocationMode("automatic");
        fixed.setCaseScoped(true);
        fixed.setActorPolicy(rule);
        fixed.setInputBindings(Map.of("amount", "requestedAmount"));

        var automatic = new WorkflowStep();
        automatic.setInvocationMode("automatic");
        var workflow = new Workflow();
        workflow.setId("wf-1");
        workflow.setName("Restock flow");
        workflow.setRunContract(contract);
        workflow.setSteps(List.of(fixed, automatic));

        JSONObject form = WorkflowPanelForm.describe(TEXT, "en", emptyFacts(), workflow, Map.of("name", "Draft"));

        assertReadOnly(form.getJSONArray("fields"), true);
        assertEquals(WARNING, invocation(form).getString("warning"));
        JSONObject values = form.getJSONObject("values");
        assertEquals("Restock flow", values.getString("name"));
        JSONObject contractValues = values.getJSONObject("runContract");
        assertEquals("Order", contractValues.getString("className"));
        assertEquals(List.of("done"), contractValues.get("statusDone"));
        assertTrue(contractValues.getJSONArray("statusOpen").isEmpty());
        JSONArray steps = values.getJSONArray("steps");
        JSONObject projected = steps.getJSONObject(0);
        assertEquals("fixed", projected.getString("invocationChoice"));
        assertFalse(projected.containsKey("actionType"));
        assertFalse(projected.containsKey("invocationMode"));
        assertTrue(projected.getBooleanValue("caseScoped"));
        assertEquals(Map.of("amount", "requestedAmount"), projected.get("inputBindings"));
        JSONObject policy = projected.getJSONObject("actorPolicy");
        assertEquals(Map.of("amount", 10), policy.get("parameters"));
        assertTrue(policy.getJSONObject("parameterBindings").isEmpty());
        assertTrue(policy.getJSONObject("valueMap").isEmpty());
        JSONObject automaticValues = steps.getJSONObject(1);
        assertEquals("automatic", automaticValues.getString("invocationChoice"));
        assertFalse(automaticValues.getBooleanValue("caseScoped"));
        assertEquals("none", automaticValues.getJSONObject("actorPolicy").getString("mode"));
    }

    @Test
    void createKeepsRequestValuesAndOffersOnlyAdmittedOptions() {
        JSONObject facts = JSONObject.of(
                "subjects", JSONArray.of(
                        JSONObject.of("id", "alice", "loginCode", "a", "displayName", "Alice"),
                        JSONObject.of("id", "bob", "loginCode", "bob-login")),
                "actions", List.of(
                        JSONObject.of("id", "act-1", "name", "Buy", "status", "PUBLISHED"),
                        JSONObject.of("id", "act-2", "name", "Ship", "status", "PENDING_REVIEW"),
                        JSONObject.of("id", "act-3", "name", "Inspect"),
                        JSONObject.of("id", null, "name", "Unknown")));
        Map<String, Object> values = new LinkedHashMap<>();
        values.put("name", "Work in progress");
        values.put("runContract", null);
        values.put("steps", List.of(Map.of("invocationChoice", "automatic")));

        JSONObject form = WorkflowPanelForm.describe(TEXT, "en", facts, null, values);

        assertEquals(values, form.getJSONObject("values"));
        assertReadOnly(form.getJSONArray("fields"), false);
        JSONObject invocation = invocation(form);
        assertTrue(invocation.getBooleanValue("refreshOnChange"));
        assertEquals(WARNING, invocation.getString("warning"));

        JSONObject actions = actionControl(form);
        assertTrue(actions.getBooleanValue("allowCreate"));
        assertEquals(List.of(Map.of("value", "act-1", "label", "Buy"), Map.of("value", "act-3", "label", "Inspect")),
                optionLabels(actions));
        JSONObject principals = principalControl(form, "rule");
        assertTrue(principals.getBooleanValue("allowCreate"));
        assertEquals(List.of(Map.of("value", "alice", "label", "Alice (a)"),
                Map.of("value", "bob", "label", "bob-login (bob-login)")), optionLabels(principals));
        assertEquals(optionLabels(principals), optionLabels(principalControl(form, "agent")));
    }

    @Test
    void createWithAnEmptyDirectoryAndNoAutomaticStepKeepsSelectorsWithoutOptions() {
        JSONObject form = WorkflowPanelForm.describe(TEXT, "en", emptyFacts(), null, null);

        assertTrue(actionControl(form).getJSONArray("options").isEmpty());
        assertTrue(principalControl(form, "agent").getJSONArray("options").isEmpty());
        assertFalse(invocation(form).containsKey("warning"));
        assertTrue(form.getJSONArray("errors").isEmpty());
    }

    @Test
    void exposesTheWorkflowSaveSchemaForFormConsumers() {
        JSONObject form = WorkflowPanelForm.describe(TEXT, "en", emptyFacts(), null, null);
        JSONObject save = form.getJSONObject("save");
        assertEquals("POST", save.getString("method"));
        assertEquals("/workflow/save", save.getString("path"));
        JSONObject schema = save.getJSONObject("bodySchema");
        assertEquals(List.of("name"), schema.getJSONArray("required"));
        assertFalse(schema.getBooleanValue("additionalProperties"));
        JSONObject steps = schema.getJSONObject("properties").getJSONObject("steps");
        JSONObject step = steps.getJSONObject("items");
        assertTrue(step.getBooleanValue("additionalProperties"));
        JSONObject properties = step.getJSONObject("properties");
        assertEquals("#/properties/description", properties.getJSONObject("name").getString("$ref"));
        assertTrue(properties.getJSONObject("invocationChoice").getJSONArray("enum").contains("fixed"));
        assertFalse(properties.containsKey("invocationMode"));
        assertFalse(properties.containsKey("actionType"));
    }

    private static JSONObject emptyFacts() {
        return JSONObject.of("subjects", new JSONArray(), "actions", new JSONArray());
    }

    private static void assertReadOnly(JSONArray fields, boolean expected) {
        for (int i = 0; i < fields.size(); i++) {
            JSONObject field = fields.getJSONObject(i);
            assertEquals(expected, field.getBooleanValue("readOnly"), field.getString("path"));
            JSONObject control = field.getJSONObject("control");
            switch (control.getString("kind")) {
                case "object" -> {
                    assertReadOnly(control.getJSONArray("fields"), expected);
                    JSONObject variants = control.getJSONObject("variants");
                    if (variants != null)
                        for (String variant : variants.keySet()) assertReadOnly(variants.getJSONArray(variant), expected);
                }
                case "object-array" -> assertReadOnly(control.getJSONArray("itemFields"), expected);
                default -> {}
            }
        }
    }

    private static List<Map<String, String>> optionLabels(JSONObject control) {
        return control.getJSONArray("options").stream().map(item -> (JSONObject) item)
                .map(option -> Map.of("value", option.getString("value"), "label", option.getString("label")))
                .toList();
    }

    private static JSONObject invocation(JSONObject form) {
        return field(stepFields(form), "/invocationChoice");
    }

    private static JSONObject actionControl(JSONObject form) {
        return field(stepFields(form), "/actionId").getJSONObject("control");
    }

    private static JSONObject principalControl(JSONObject form, String mode) {
        JSONObject variants = field(stepFields(form), "/actorPolicy").getJSONObject("control").getJSONObject("variants");
        return field(variants.getJSONArray(mode), "/executionPrincipalId").getJSONObject("control");
    }

    private static JSONArray stepFields(JSONObject form) {
        return field(form.getJSONArray("fields"), "/steps").getJSONObject("control").getJSONArray("itemFields");
    }

    private static JSONObject field(JSONArray fields, String path) {
        for (int i = 0; i < fields.size(); i++) {
            JSONObject field = fields.getJSONObject(i);
            if (path.equals(field.getString("path"))) return field;
        }
        throw new AssertionError("No field " + path);
    }
}
