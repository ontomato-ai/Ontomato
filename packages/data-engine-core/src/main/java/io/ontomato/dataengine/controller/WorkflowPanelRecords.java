package io.ontomato.dataengine.controller;

import static io.ontomato.dataengine.bean.workflow.StepActorPolicy.MODE_NONE;
import static io.ontomato.dataengine.bean.workflow.Workflow.STATUS_ACTIVE;
import static io.ontomato.dataengine.bean.workflow.Workflow.STATUS_INACTIVE;
import static io.ontomato.dataengine.bean.workflow.WorkflowStep.ACTION_TYPE_EXECUTE;
import static io.ontomato.dataengine.bean.workflow.WorkflowStep.INVOCATION_MANUAL;
import static io.ontomato.dataengine.controller.WorkflowController.actionName;
import static io.ontomato.dataengine.controller.WorkflowController.caseScopedSteps;
import static io.ontomato.dataengine.controller.WorkflowController.orElse;
import static io.ontomato.dataengine.controller.WorkflowController.panelGrantRole;
import static io.ontomato.dataengine.controller.WorkflowController.workflowSteps;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.bean.workflow.WorkflowStep;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead.RowOperationAvailability;
import io.ontomato.dataengine.service.CapabilityGrantQuery.Grant;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.function.Function;

final class WorkflowPanelRecords {
    private static final String ACTIVATE = "workflows.activate";
    private static final String DEACTIVATE = "workflows.deactivate";
    private static final String DELETE = "workflows.delete";
    static final List<String> LIFECYCLE_OPERATIONS = List.of(ACTIVATE, DEACTIVATE, DELETE);
    private static final List<String> SEARCH_FIELDS = List.of(
            "stepsSummary", "createdBy", "reviewedBy", "status", "hasDraftLabel");

    private final Function<String, String> translate;
    private final JSONArray subjects;
    private final List<JSONObject> actions;
    private final Map<String, List<Grant>> grantsByWorkflow;
    private final Map<String, String> subjectNames = new LinkedHashMap<>();

    WorkflowPanelRecords(Function<String, String> translate, JSONArray subjects, List<JSONObject> actions, List<Grant> grants) {
        this.translate = translate;
        this.subjects = subjects;
        this.actions = actions;
        for (int i = 0; i < subjects.size(); i++) {
            var subject = subjects.getJSONObject(i);
            subjectNames.put(subject.getString("id"), subjectLabel(subject));
        }
        this.grantsByWorkflow = grants == null ? null
                : grants.stream().collect(java.util.stream.Collectors.groupingBy(Grant::workflowId));
    }

    JSONObject describe(Workflow workflow, String reviewedBy) {
        boolean active = refusal(workflow, DEACTIVATE) == null;
        boolean inactive = STATUS_INACTIVE.equals(workflow.getStatus());
        String statusCode = active ? STATUS_ACTIVE : inactive ? STATUS_INACTIVE : Workflow.STATUS_DRAFT;
        String statusLabel = translate.apply("status." + statusCode);
        String tone = active ? "success" : inactive ? "info" : "warning";
        boolean hasDraft = Boolean.TRUE.equals(workflow.getHasDraft());
        String draftLabel = hasDraft && !Workflow.STATUS_DRAFT.equals(statusCode) ? translate.apply("status.DRAFT") : null;
        var fields = JSONObject.of("status", statusLabel,
                "statusBadges", draftLabel == null ? List.of(statusLabel) : List.of(statusLabel, draftLabel),
                "statusCode", statusCode, "hasDraft", hasDraft);
        if (draftLabel != null) fields.put("hasDraftLabel", draftLabel);
        fields.put("version", "v" + Objects.requireNonNullElse(workflow.getVersion(), 0));

        var inForce = grantsByWorkflow == null ? List.<Grant>of() : grantsByWorkflow.getOrDefault(workflow.getId(), List.of());
        if (!inForce.isEmpty()) {
            var revision = inForce.getFirst().activatedByWorkflowVersion();
            if (revision != null) fields.put("activeGrantVersion", "v" + revision);
            else if (workflow.getVersion() != null) fields.put("activeGrantVersion", "v" + workflow.getVersion());
        }
        int scopedSteps = caseScopedSteps(workflow).size();
        boolean noGrants = grantsByWorkflow != null && inForce.isEmpty() && scopedSteps == 0;
        fields.put("stepsSummary", stepSummary(workflow));
        fields.put("grantsSummary", grantSummary(inForce, scopedSteps, noGrants));
        fields.put("createdBy", subjectNames.getOrDefault(workflow.getCreatedBy(), translate.apply("unspecified")));
        fields.put("reviewedBy", subjectNames.getOrDefault(reviewedBy, translate.apply("unspecified")));
        fields.put("canActivate", refusal(workflow, ACTIVATE) == null);
        fields.put("canDeactivate", active);

        var labels = new JSONObject();
        fields.keySet().forEach(key -> labels.put(key, translate.apply("fields." + key)));
        var tones = JSONObject.of("status", tone, "statusBadges", tone);
        if (noGrants) tones.put("grantsSummary", "warning");
        var row = JSONObject.of("primaryKey", workflow.getId(), "label", workflow.getName(),
                "fields", fields, "fieldLabels", labels, "tones", tones);
        if (workflow.getDescription() != null && !workflow.getDescription().isEmpty())
            row.put("subtitle", workflow.getDescription());
        return row;
    }

    static JSONObject graph(Workflow workflow) {
        var definition = workflow.getDefinition();
        var nodes = definition == null ? new JSONArray() : definition.getJSONArray("nodes");
        var transitions = definition == null ? new JSONArray() : definition.getJSONArray("transitions");
        var graph = JSONObject.of(
                "schema", definition == null ? null : definition.getString("schema"),
                "startNode", definition == null ? null : definition.getString("startNode"),
                "nodes", nodes == null ? new JSONArray() : nodes,
                "transitions", transitions == null ? new JSONArray() : transitions);
        var fields = JSONObject.of("graph", JSONObject.of("kind", "json", "value", graph));
        return JSONObject.of("primaryKey", workflow.getId(), "label", workflow.getName(),
                "fields", fields, "fieldLabels", JSONObject.of("graph", "Workflow graph"));
    }

    private String stepSummary(Workflow workflow) {
        var steps = workflowSteps(workflow);
        if (steps.isEmpty()) return translate.apply("noSteps");
        return String.join(" → ", steps.stream().map(this::stepLabel).toList());
    }

    private String stepLabel(WorkflowStep step) {
        String name = orElse(step.getName(), actionName(actions, step.getActionId()));
        String invocation = ACTION_TYPE_EXECUTE.equals(step.getActionType()) ? "fixed"
                : Objects.requireNonNullElse(step.getInvocationMode(), INVOCATION_MANUAL);
        var badges = new ArrayList<String>();
        badges.add(translate.apply("invocation." + invocation));
        var policy = step.getActorPolicy();
        if (policy != null && policy.getMode() != null && !MODE_NONE.equals(policy.getMode())) {
            badges.add(translate.apply("policy." + policy.getMode()));
            badges.add(principalLabel(policy.getExecutionPrincipalId()));
        }
        if (Boolean.TRUE.equals(step.getCaseScoped())) badges.add(translate.apply("fields.caseScoped"));
        return name + " [" + String.join(" · ", badges) + "]";
    }

    private String principalLabel(String id) {
        String configured = id == null ? "" : trim(id);
        if (configured.isEmpty()) return translate.apply("systemPrincipal");
        for (int i = 0; i < subjects.size(); i++) {
            var subject = subjects.getJSONObject(i);
            if (configured.equals(subject.getString("id")) || configured.equals(subject.getString("loginCode")))
                return subjectLabel(subject) + " (" + orElse(subject.getString("loginCode"), subject.getString("id")) + ")";
        }
        return configured;
    }

    private static String subjectLabel(JSONObject subject) {
        return orElse(subject.getString("displayName"), orElse(subject.getString("loginCode"), subject.getString("id")));
    }

    private String grantSummary(List<Grant> inForce, int scopedSteps, boolean noGrants) {
        if (grantsByWorkflow == null) return translate.apply("grantsUnavailable");
        if (noGrants) return translate.apply("noGrants");
        var parts = new ArrayList<String>();
        if (!inForce.isEmpty()) {
            long roles = inForce.stream().map(WorkflowController::panelGrantRole).distinct().count();
            parts.add(translate.apply("grantsSummary").replace("{capabilities}", Integer.toString(inForce.size()))
                    .replace("{roles}", Long.toString(roles)));
        }
        if (scopedSteps > 0) parts.add(translate.apply("caseScopedSummary").replace("{steps}", Integer.toString(scopedSteps)));
        return String.join(" · ", parts);
    }

    Map<String, RowOperationAvailability> lifecycle(Workflow workflow, List<String> operations) {
        return lifecycle(workflow, operations, translate);
    }

    static Map<String, RowOperationAvailability> lifecycle(Workflow workflow, List<String> operations,
                                                            Function<String, String> translate) {
        var results = new LinkedHashMap<String, RowOperationAvailability>();
        for (var operation : operations) {
            var reason = refusal(workflow, operation);
            results.put(operation, new RowOperationAvailability(reason == null ? null : translate.apply(reason)));
        }
        return results;
    }

    private static String refusal(Workflow workflow, String operation) {
        boolean active = STATUS_ACTIVE.equals(workflow.getStatus());
        return switch (operation) {
            case ACTIVATE -> active && !Boolean.TRUE.equals(workflow.getHasDraft()) ? "unavailable.alreadyActive" : null;
            case DEACTIVATE -> active ? null : "unavailable.notActive";
            case DELETE -> active ? "unavailable.activeCannotDelete" : null;
            default -> throw new OwnerRefusal("PANEL_OPERATION_READ_UNAVAILABLE", "Workflow does not own operation " + operation);
        };
    }

    record Paging(String term, int offset, Integer size) {
        static Paging from(Map<String, Object> parameters) {
            var cursor = (String) parameters.get("cursor");
            if (cursor != null && !cursor.matches("[0-9]+"))
                throw new OwnerRefusal("INVALID_CURSOR", "The cursor does not name a position in the list");
            var search = (String) parameters.get("search");
            var offset = cursor == null ? BigInteger.ZERO : new BigInteger(cursor);
            var size = (Number) parameters.get("size");
            return new Paging(search == null ? "" : trim(search).toLowerCase(Locale.ROOT),
                    offset.min(BigInteger.valueOf(Integer.MAX_VALUE)).intValue(),
                    size == null ? null : (int) Math.min(size.longValue(), Integer.MAX_VALUE));
        }

        List<JSONObject> filter(List<JSONObject> rows) {
            return term.isEmpty() ? rows : rows.stream().filter(row -> {
                var fields = row.getJSONObject("fields");
                var fragments = new ArrayList<String>();
                fragments.add(Objects.requireNonNullElse(row.getString("label"), ""));
                fragments.add(Objects.requireNonNullElse(row.getString("subtitle"), ""));
                for (var field : SEARCH_FIELDS) fragments.add(Objects.requireNonNullElse(fields.getString(field), ""));
                return String.join(" ", fragments).toLowerCase(Locale.ROOT).contains(term);
            }).toList();
        }

        List<JSONObject> rows(List<JSONObject> filtered) {
            int start = Math.min(offset, filtered.size());
            int end = size == null ? filtered.size() : (int) Math.min((long) start + size, filtered.size());
            return filtered.subList(start, end);
        }

        JSONObject result(List<JSONObject> filtered, List<JSONObject> rows) {
            var payload = JSONObject.of("rows", rows, "total", filtered.size());
            if (size != null && (long) offset + size < filtered.size())
                payload.put("nextCursor", Integer.toString(offset + size));
            return payload;
        }
    }

    private static String trim(String value) {
        return value.replaceAll("^[\\s\\p{Z}\\uFEFF]+|[\\s\\p{Z}\\uFEFF]+\\z", "");
    }
}
