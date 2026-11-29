package io.ontomato.dataengine.controller;

import static com.alibaba.fastjson2.JSONWriter.Feature.WriteMapNullValue;
import static io.ontomato.dataengine.bean.action.Action.STATUS_PUBLISHED;
import static io.ontomato.dataengine.bean.workflow.StepActorPolicy.MODE_AGENT;
import static io.ontomato.dataengine.bean.workflow.StepActorPolicy.MODE_NONE;
import static io.ontomato.dataengine.bean.workflow.StepActorPolicy.MODE_RULE;
import static io.ontomato.dataengine.bean.workflow.WorkflowStep.ACTION_TYPE_EXECUTE;
import static io.ontomato.dataengine.bean.workflow.WorkflowStep.INVOCATION_AUTOMATIC;
import static io.ontomato.dataengine.bean.workflow.WorkflowStep.INVOCATION_MANUAL;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.workflow.GrantScope;
import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.bean.workflow.WorkflowStep;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.PanelFormFields;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Objects;

final class WorkflowPanelForm {
    private static final String FIXED = "fixed";
    private static final String DRAFT_07 = "http://json-schema.org/draft-07/schema#";
    private static final List<String> SCOPES = Arrays.stream(GrantScope.Kind.values()).map(Enum::name).toList();
    private static final List<String> INVOCATIONS = List.of(INVOCATION_MANUAL, INVOCATION_AUTOMATIC, FIXED);
    private static final List<String> POLICY_MODES = List.of(MODE_NONE, MODE_RULE, MODE_AGENT);
    private static final List<String> CONTRACT_FIELDS = List.of(
            "className", "idField", "stepField", "statusField", "orgField", "initiatorField",
            "assigneeField", "workflowRefField");
    private static final List<String> POLICY_TEXT_FIELDS = List.of(
            "metricViewId", "metricRevision", "principalField", "executionPrincipalId", "agentId", "instruction");
    private static final List<String> POLICY_OBJECT_FIELDS = List.of("parameters", "parameterBindings", "valueMap");

    private final LangService langService;
    private final String locale;
    private final boolean readOnly;

    private WorkflowPanelForm(LangService langService, String locale, boolean readOnly) {
        this.langService = langService;
        this.locale = locale;
        this.readOnly = readOnly;
    }

    static JSONObject describe(LangService langService, String locale, JSONObject facts, Workflow workflow,
                               Map<String, Object> values) {
        boolean readOnly = workflow != null;
        JSONObject current;
        if (readOnly) {
            current = detailValues(workflow);
        } else {
            current = values == null
                    ? JSONObject.of("name", "", "description", "", "runClassName", null, "runContract", null,
                            "steps", new JSONArray())
                    : new JSONObject(values);
        }
        var form = new WorkflowPanelForm(langService, locale, readOnly);
        return JSONObject.of("fields", form.fields(facts, current), "values", current, "errors", new JSONArray(),
                "save", JSONObject.of("method", "POST", "path", "/workflow/save", "bodySchema", saveBodySchema()));
    }

    private JSONArray fields(JSONObject facts, JSONObject values) {
        JSONObject invocation = field("invocationChoice", "invocationChoice", choices("invocation", INVOCATIONS),
                enumSchema(INVOCATIONS), false, null, true);
        if (values.get("steps") instanceof List<?> steps && steps.stream().anyMatch(step ->
                step instanceof Map<?, ?> item && INVOCATION_AUTOMATIC.equals(item.get("invocationChoice")))) {
            invocation.put("warning", text("automaticReserved"));
        }

        JSONObject action = PanelFormFields.select(actionOptions(facts.getJSONArray("actions")));
        action.put("allowCreate", true);
        JSONArray itemFields = JSONArray.of(
                textField("name", "stepName"),
                textField("roleCode", "roleCode"),
                field("actionId", "actionName", action, optional(nullableType("string")), false, null, false),
                field("scope", choices("scope", SCOPES), enumSchema(SCOPES)),
                invocation,
                policyField(facts.getJSONArray("subjects")));
        JSONObject defaultStep = JSONObject.of("name", "", "roleCode", "", "actionId", "", "scope", "all",
                "invocationChoice", INVOCATION_MANUAL, "actorPolicy", JSONObject.of("mode", MODE_NONE));

        JSONArray contractFields = new JSONArray();
        for (String name : CONTRACT_FIELDS) contractFields.add(textField(name, name));
        contractFields.add(field("statusOpen", PanelFormFields.stringArray(), optional(statusOpenSchema())));
        JSONObject contract = PanelFormFields.object(contractFields,
                JSONObject.of("className", "", "statusOpen", new JSONArray()));

        return JSONArray.of(
                field("name", "name", PanelFormFields.text(false, text("namePlaceholder")), nonemptyText(),
                        true, null, false),
                field("description", multiline(2), optional(nullableType("string"))),
                field("runContract", contract, optional(nullable(contractSchema(
                        nullableType("string"), "#/anyOf/1/anyOf/0/properties/className")))),
                field("steps", PanelFormFields.objectArray(itemFields, defaultStep, null),
                        stepsSchema(nullableType("string"), "#/items/properties/name")));
    }

    private JSONObject policyField(JSONArray subjects) {
        JSONObject principalControl = PanelFormFields.select(subjectOptions(subjects));
        principalControl.put("allowCreate", true);
        principalControl.put("placeholder", text("systemPrincipal"));
        JSONObject principal = field("executionPrincipalId", "executionPrincipalId", principalControl,
                optional(nullableType("string")), false, text("executionPrincipalHelp"), false);

        JSONArray rule = JSONArray.of(textField("metricViewId", "metricViewId"),
                textField("metricRevision", "metricRevision"), textField("principalField", "principalField"), principal);
        for (String name : POLICY_OBJECT_FIELDS)
            rule.add(field(name, PanelFormFields.code("json"), jsonObjectSchema("#/additionalProperties")));
        JSONArray agent = JSONArray.of(principal, textField("agentId", "agentId"),
                field("instruction", multiline(3), optional(nullableType("string"))));
        JSONObject mode = field("mode", "policyMode", choices("policy", POLICY_MODES),
                enumSchema(POLICY_MODES), false, null, false);
        JSONObject control = PanelFormFields.object(JSONArray.of(mode), JSONObject.of("mode", MODE_NONE), "/mode",
                JSONObject.of(MODE_NONE, new JSONArray(), MODE_RULE, rule, MODE_AGENT, agent));
        return field("actorPolicy", "actorPolicy", control,
                actorPolicySchema(nullableType("string"), "#/properties/metricViewId"), true, null, false);
    }

    private JSONObject textField(String name, String label) {
        return field(name, label, PanelFormFields.text(false), optional(nullableType("string")), false, null, false);
    }

    private JSONObject field(String name, JSONObject control, JSONObject valueSchema) {
        return field(name, name, control, valueSchema, false, null, false);
    }

    private JSONObject field(String name, String label, JSONObject control, JSONObject valueSchema, boolean required,
                             String help, boolean refreshOnChange) {
        JSONObject result = PanelFormFields.field("/" + name, text("fields." + label), control, draft07(valueSchema),
                required, readOnly, null, help, refreshOnChange);
        result.put("help", help);
        return result;
    }

    private String text(String key) {
        return langService.get(locale, "panels.workflow." + key);
    }

    private JSONObject choices(String group, List<String> names) {
        JSONArray options = new JSONArray();
        for (String name : names) options.add(PanelFormFields.option(name, text(group + "." + name)));
        return PanelFormFields.select(options);
    }

    private static JSONObject multiline(int rows) {
        JSONObject control = PanelFormFields.text(true);
        control.put("rows", rows);
        return control;
    }

    private static JSONArray actionOptions(JSONArray actions) {
        JSONArray options = new JSONArray();
        for (int i = 0; i < actions.size(); i++) {
            JSONObject action = actions.getJSONObject(i);
            String id = action.getString("id");
            String status = action.getString("status");
            if (id != null && !id.isEmpty() && (status == null || status.isEmpty() || STATUS_PUBLISHED.equals(status)))
                options.add(PanelFormFields.option(id, action.getString("name")));
        }
        return options;
    }

    private static JSONArray subjectOptions(JSONArray subjects) {
        JSONArray options = new JSONArray();
        for (int i = 0; i < subjects.size(); i++) {
            JSONObject subject = subjects.getJSONObject(i);
            String id = subject.getString("id");
            String login = orIfEmpty(subject.getString("loginCode"), id);
            String name = orIfEmpty(subject.getString("displayName"), login);
            options.add(PanelFormFields.option(id, name + " (" + login + ")"));
        }
        return options;
    }

    private static String orIfEmpty(String value, String fallback) {
        return value == null || value.isEmpty() ? fallback : value;
    }

    private static JSONObject detailValues(Workflow workflow) {
        JSONObject contract = JSONObject.from(workflow.getRunContract(), WriteMapNullValue);
        if (contract != null && contract.get("statusOpen") == null) contract.put("statusOpen", new JSONArray());
        JSONArray steps = new JSONArray();
        if (workflow.getSteps() != null)
            for (WorkflowStep step : workflow.getSteps()) steps.add(stepValues(step));
        return JSONObject.of("id", workflow.getId(), "name", workflow.getName(),
                "description", Objects.requireNonNullElse(workflow.getDescription(), ""),
                "runClassName", workflow.getRunClassName(), "runContract", contract, "temporary", workflow.getTemporary(),
                "caseFormSchema", workflow.getCaseFormSchema(), "steps", steps);
    }

    private static JSONObject stepValues(WorkflowStep step) {
        JSONObject policy = step.getActorPolicy() == null ? new JSONObject()
                : JSONObject.from(step.getActorPolicy(), WriteMapNullValue);
        String mode = Objects.requireNonNullElse(policy.getString("mode"), MODE_NONE);
        policy.put("mode", mode);
        if (MODE_RULE.equals(mode))
            for (String name : POLICY_OBJECT_FIELDS)
                if (policy.get(name) == null) policy.put(name, new JSONObject());
        String invocation = ACTION_TYPE_EXECUTE.equals(step.getActionType()) ? FIXED
                : Objects.requireNonNullElse(step.getInvocationMode(), INVOCATION_MANUAL);
        return JSONObject.of(
                "stepNo", step.getStepNo(), "name", step.getName(), "roleCode", step.getRoleCode(),
                "actionId", step.getActionId(), "scope", step.getScope() == null ? null : step.getScope().name(),
                "description", step.getDescription(), "inputBindings", step.getInputBindings(), "locked", step.getLocked(),
                "invocationChoice", invocation, "caseScoped", Boolean.TRUE.equals(step.getCaseScoped()), "actorPolicy", policy);
    }

    // These are the standalone draft-07 field schemas and the save body schema exposed to form consumers.
    private static JSONObject saveBodySchema() {
        String descriptionRef = "#/properties/description";
        JSONObject steps = stepsSchema(ref(descriptionRef), descriptionRef);
        steps.put("default", new JSONArray());
        JSONObject properties = JSONObject.of(
                "name", nonemptyText(),
                "description", nullableType("string"),
                "runClassName", ref(descriptionRef),
                "runContract", nullable(contractSchema(ref(descriptionRef), descriptionRef)),
                "temporary", nullableType("boolean"),
                "caseFormSchema", nullable(jsonObjectSchema("#/properties/caseFormSchema/anyOf/0/additionalProperties")),
                "id", nonemptyText(),
                "steps", steps);
        JSONObject schema = objectSchema(properties, false);
        schema.put("required", JSONArray.of("name"));
        return draft07(schema);
    }

    private static JSONObject contractSchema(JSONObject className, String textRef) {
        JSONObject properties = JSONObject.of("className", className);
        for (String name : CONTRACT_FIELDS.subList(1, CONTRACT_FIELDS.size())) properties.put(name, ref(textRef));
        properties.put("statusOpen", statusOpenSchema());
        return objectSchema(properties, true);
    }

    private static JSONObject statusOpenSchema() {
        return nullable(PanelFormFields.arraySchema(PanelFormFields.schema("string")));
    }

    private static JSONObject stepsSchema(JSONObject nameSchema, String textRef) {
        JSONObject invocation = enumSchema(INVOCATIONS);
        invocation.put("default", INVOCATION_MANUAL);
        JSONObject properties = JSONObject.of(
                "stepNo", nullable(JSONObject.of("type", "integer", "exclusiveMinimum", 0)),
                "name", nameSchema,
                "roleCode", ref(textRef),
                "actionId", ref(textRef),
                "scope", nullable(enumSchema(SCOPES)),
                "caseScoped", nullableType("boolean"),
                "actorPolicy", nullable(actorPolicySchema(ref(textRef), textRef)),
                "invocationChoice", invocation);
        return PanelFormFields.arraySchema(objectSchema(properties, true));
    }

    private static JSONObject actorPolicySchema(JSONObject metricViewId, String textRef) {
        JSONObject properties = JSONObject.of("mode", nullable(enumSchema(POLICY_MODES)), "metricViewId", metricViewId);
        for (String name : POLICY_TEXT_FIELDS.subList(1, POLICY_TEXT_FIELDS.size())) properties.put(name, ref(textRef));
        return objectSchema(properties, true);
    }

    private static JSONObject jsonObjectSchema(String valueRef) {
        return JSONObject.of("type", "object", "additionalProperties", JSONObject.of("anyOf", JSONArray.of(
                PanelFormFields.schema("null"), PanelFormFields.schema("boolean"), PanelFormFields.schema("number"),
                PanelFormFields.schema("string"), PanelFormFields.arraySchema(ref(valueRef)),
                JSONObject.of("type", "object", "additionalProperties", ref(valueRef)))));
    }

    private static JSONObject objectSchema(JSONObject properties, boolean additionalProperties) {
        return JSONObject.of("type", "object", "properties", properties, "additionalProperties", additionalProperties);
    }

    private static JSONObject enumSchema(List<String> values) {
        return JSONObject.of("type", "string", "enum", values);
    }

    private static JSONObject nonemptyText() {
        return JSONObject.of("type", "string", "minLength", 1);
    }

    private static JSONObject nullableType(String type) {
        return JSONObject.of("type", JSONArray.of(type, "null"));
    }

    private static JSONObject nullable(JSONObject schema) {
        return JSONObject.of("anyOf", JSONArray.of(schema, PanelFormFields.schema("null")));
    }

    private static JSONObject optional(JSONObject schema) {
        return JSONObject.of("anyOf", JSONArray.of(JSONObject.of("not", new JSONObject()), schema));
    }

    private static JSONObject ref(String path) {
        return JSONObject.of("$ref", path);
    }

    private static JSONObject draft07(JSONObject schema) {
        schema.put("$schema", DRAFT_07);
        return schema;
    }
}
