package io.ontomato.dataengine.service.impl;

import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.WorkflowRunQueries;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.metricView.MetricView.WorkflowSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;

import org.springframework.stereotype.Component;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;

import io.ontomato.dataengine.bean.function.Function;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.bean.function.ReturnDef;
import io.ontomato.dataengine.bean.metricView.MetricView;
import io.ontomato.dataengine.bean.workflow.RunContract;
import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.service.AdminService;
import io.ontomato.dataengine.service.MetricViewService;

/**
 * Turns a workflow's declared run contract into the queries its participants need.
 *
 * <p>Without this, every answer to "what are my pending items" is a query an agent improvises from the
 * schema. Improvised queries fail quietly: a misspelt field matches nothing, and "nothing" reads as "you
 * have no pending items". Generating the query once, from a contract the platform verified, removes the
 * improvisation — the agent retrieves a published specification instead of writing one.</p>
 *
 * <p>These are <em>read</em> capabilities, not authority: they convey nothing, and a workflow that stops
 * being active keeps them. They are regenerated on every activation so their steps and statuses follow
 * the revision in force; a stale query naming a step the process no longer has would be worse than none.</p>
 */
@Component
public class WorkflowMetricGenerator {

    /** The locale used for stored labels; the labels themselves are supplied explicitly. */
    private static final String LANG = "zh-CN";

    private final MetricViewService metrics;
    private final AdminService admin;

    public WorkflowMetricGenerator(MetricViewService metrics, AdminService admin) {
        this.metrics = metrics;
        this.admin = admin;
    }

    /** What generation produced, and what it could not. Warnings never stop an activation. */
    public record Generated(List<String> names, List<String> warnings) {}

    /**
     * Generate (or refresh) this workflow's read capabilities.
     *
     * <p>Idempotent by workflow and purpose: activating again updates the same two metrics instead of accumulating a new
     * pair every time. A failure for one metric is reported and the other still proceeds, because losing
     * a convenience query must not cost the process its authority.</p>
     */
    public Generated generate(Workflow workflow) {
        List<String> names = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        RunContract contract = workflow.getRunContract();
        if (contract == null) return new Generated(names, warnings);
        contract.normalized();
        if (contract.getClassName() == null) {
            warnings.add("运行契约未声明类名，未生成查询");
            return new Generated(names, warnings);
        }

        Map<String, Object> rule = admin.getJSONRule(workflow.getDomainId());
        List<Map<String, Object>> classDefs = classDefs(rule);
        Map<String, String> labels = labels(rule, contract);
        List<MetricView> existing = metrics.queryList(null, null, null, workflow.getDomainId());

        try {
            names.add(upsert(existing, myPending(workflow, contract, labels, classDefs)));
        } catch (Exception error) {
            warnings.add("「我的待办」生成失败: " + error.getMessage());
        }
        try {
            names.add(upsert(existing, runById(workflow, contract, labels, classDefs)));
        } catch (Exception error) {
            warnings.add("「单据详情」生成失败: " + error.getMessage());
        }
        return new Generated(names, warnings);
    }

    // ---------------------------------------------------------------- the two definitions

    private MetricView myPending(Workflow workflow, RunContract contract, Map<String, String> labels,
                                 List<Map<String, Object>> classDefs) {
        // A standalone copy of the files has no authenticated workflow grant context.
        JSONObject dsl = WorkflowRunQueries.pendingDsl(contract);
        List<FunctionFile> files = WorkflowRunQueries.pendingFiles(contract);
        var pendingLabels = new LinkedHashMap<String, String>();
        for (String field : List.of(contract.getIdField(), contract.getStepField(), contract.getStatusField()))
            pendingLabels.put(field, labels.get(field));
        var explanation = FunctionPackage.buildPlatformGeneratedExplanation(
                files,
                dsl,
                new JSONObject(new LinkedHashMap<>(pendingLabels)),
                classDefs,
                "查询当前用户在流程中的待办单据",
                "读取 query.json 中的待办查询定义，并在运行时按当前用户的流程节点权限过滤结果。",
                LANG);
        var metric = metric(workflow.getDomainId(), "我的待办 · " + workflow.getName(),
                "当前用户在本流程有权处理的开放单据。", "我有什么待办",
                List.of("我有什么待办", "我的待办", "待办列表", workflow.getName()),
                files, List.of(), explanation);
        metric.setWorkflowSource(new WorkflowSource(workflow.getId(), workflow.getVersion(), WorkflowSource.Purpose.pending));
        return metric;
    }

    private MetricView runById(Workflow workflow, RunContract contract, Map<String, String> labels,
                               List<Map<String, Object>> classDefs) {
        JSONObject dsl = WorkflowRunQueries.detailDsl(contract);
        List<FunctionFile> files = WorkflowRunQueries.detailFiles(contract);
        Parameter runId = new Parameter();
        runId.setName("runId");
        runId.setType(Parameter.TYPE_STRING);
        runId.setValue("");
        runId.setDescription("单据主键");
        runId.setClassNames(List.of(contract.getClassName()));
        var explanation = FunctionPackage.buildPlatformGeneratedExplanation(
                files,
                dsl,
                new JSONObject(new LinkedHashMap<>(labels)),
                classDefs,
                "按主键查询流程单据详情",
                "读取 query.json 并以参数 runId 替换主键条件后查询单据当前节点与状态。",
                LANG);
        var metric = metric(
                workflow.getDomainId(),
                "单据详情 · " + workflow.getName(),
                "按主键查看" + workflow.getName() + "的一张单据的当前节点与状态。",
                "这张单现在到哪一步了",
                List.of("这张单到什么状态了", "查单据进度", "单据详情", workflow.getName()),
                files,
                List.of(runId),
                explanation);
        metric.setWorkflowSource(new WorkflowSource(workflow.getId(), workflow.getVersion(), WorkflowSource.Purpose.detail));
        return metric;
    }

    private MetricView metric(
            String domainId,
            String name,
            String description,
            String originQuestion,
            List<String> matchQuestions,
            List<FunctionFile> files,
            List<Parameter> parameters,
            FunctionPackage.DeterministicExplanation explanation) {
        Function function = new Function();
        function.setName(name);
        function.setOperation(Function.OPERATION_READ);
        function.setOrigin(Function.ORIGIN_USER);
        function.setDescription(description);
        function.setFiles(files);
        function.setParameters(new ArrayList<>(parameters));
        function.setCodeSegments(explanation.codeSegments());
        function.setBusinessMeaning(explanation.businessMeaning());
        function.setCodeHash(explanation.codeHash());
        function.setExplanationVersion(explanation.explanationVersion());
        ReturnDef returns = new ReturnDef();
        returns.setSourceAnalysis(explanation.sourceAnalysis());
        returns.setColumnLabels(FunctionPackage.extractLabels(explanation.sourceAnalysis()));
        returns.setClassNames(FunctionPackage.sourceClasses(explanation.sourceAnalysis()));
        returns.setIsVoid(false);
        function.setReturnDef(returns);

        MetricView metric = new MetricView();
        metric.setDomainId(domainId);
        metric.setName(name);
        metric.setDescription(description);
        metric.setOriginQuestion(originQuestion);
        metric.setStatus(MetricView.STATUS_PUBLISHED);
        metric.setMatchQuestions(new LinkedHashSet<>(matchQuestions));
        metric.setFunction(function);
        metric.setBindings(new ArrayList<>());
        return metric;
    }

    private String upsert(List<MetricView> existing, MetricView metric) throws Exception {
        MetricView same = existing.stream()
                .filter(candidate -> candidate.getWorkflowSource() != null
                        && candidate.getWorkflowSource().workflowId().equals(metric.getWorkflowSource().workflowId())
                        && candidate.getWorkflowSource().purpose() == metric.getWorkflowSource().purpose())
                .findFirst()
                .orElse(null);
        if (same != null) {
            metric.setId(same.getId());
            if (same.getFunction() != null) metric.getFunction().setId(same.getFunction().getId());
        }
        MetricView saved = metrics.publishWorkflowMetric(metric, LANG);
        return saved == null ? metric.getName() : saved.getName();
    }

    /**
     * Readable labels for the projected fields only.
     *
     * <p>The label map must describe exactly the query's output columns: an extra entry fails the
     * package contract, and a missing one leaves a column unlabelled for the agent to guess at.</p>
     */
    private Map<String, String> labels(Map<String, Object> rule, RunContract contract) {
        String className = contract.getClassName();
        Map<String, String> declared = declaredLabels(rule, className);
        Map<String, String> labels = new LinkedHashMap<>();
        for (String field : List.of(
                contract.getIdField(), contract.getStepField(), contract.getStatusField(),
                contract.getAssigneeField() == null ? contract.getStepField() : contract.getAssigneeField())) {
            if (field == null) continue;
            labels.put(field, declared.getOrDefault(field, field));
        }
        return labels;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> classDefs(Map<String, Object> rule) {
        return rule != null && rule.get("classDef") instanceof List<?> list
                ? (List<Map<String, Object>>) list : List.of();
    }

    /** Every attribute label the class definition declares. */
    private Map<String, String> declaredLabels(Map<String, Object> rule, String className) {
        Map<String, String> labels = new LinkedHashMap<>();
        if (rule == null || !(rule.get("classDef") instanceof List<?> definitions)) return labels;
        for (Object definition : definitions) {
            if (!(definition instanceof Map<?, ?> candidate)) continue;
            if (!className.equals(candidate.get("className"))) continue;
            if (candidate.get("attrs") instanceof List<?> attrs) {
                for (Object attr : attrs) {
                    if (!(attr instanceof Map<?, ?> field) || field.get("name") == null) continue;
                    Object show = field.get("showName");
                    labels.put(String.valueOf(field.get("name")),
                            show == null ? String.valueOf(field.get("name")) : String.valueOf(show));
                }
            }
            break;
        }
        return labels;
    }
}
