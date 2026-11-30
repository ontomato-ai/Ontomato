package io.ontomato.dataengine.service;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter.Feature;
import io.ontomato.dataengine.bean.function.FunctionFile;
import io.ontomato.dataengine.bean.workflow.RunContract;
import io.ontomato.dataengine.util.DslPermissionUtil;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** The stored projections of a workflow run; the pending projection alone is inert without an actor. */
public final class WorkflowRunQueries {
    private WorkflowRunQueries() {}

    public static final String DETAIL_MAIN_PY =
            "# ontomato-python:2\n"
                    + "import json\n"
                    + "from pathlib import Path\n"
                    + "from query_runtime import parameters, query\n\n"
                    + "dsl = json.loads(Path(\"query.json\").read_text(encoding=\"utf-8\"))\n"
                    + "dsl[\"answer\"][\"steps\"][0][\"graph\"][\"patterns\"][0][\"objects\"][0][\"conditions\"][\"properties\"][\"value\"] = parameters[\"runId\"]\n"
                    + "print(json.dumps({\"answer\": query(dsl)}, ensure_ascii=False))\n";

    public static JSONObject pendingDsl(RunContract contract) {
        return dsl(contract, JSONArray.of(DslPermissionUtil.alwaysFalse(contract.getIdField())), false);
    }

    public static List<FunctionFile> pendingFiles(RunContract contract) {
        return FunctionPackage.fromDsl(pendingDsl(contract));
    }

    public static JSONObject detailDsl(RunContract contract) {
        return dsl(contract, JSONArray.of(JSONObject.of(
                "field", contract.getIdField(), "operator", "=", "value", "{{runId}}")), true);
    }

    public static List<FunctionFile> detailFiles(RunContract contract) {
        return FunctionPackage.normalize(List.of(
                new FunctionFile(FunctionPackage.ENTRY_PATH, DETAIL_MAIN_PY),
                new FunctionFile(FunctionPackage.PURE_DSL_QUERY_PATH, detailDsl(contract).toJSONString(Feature.WriteMapNullValue))));
    }

    public static JSONObject dsl(RunContract contract, JSONArray conditions, boolean includeAssignee) {
        JSONObject properties = conditions.size() == 1
                ? JSONObject.of("properties", conditions.getJSONObject(0))
                : JSONObject.of("properties", JSONObject.of("operator", "logic", "and", conditions));
        JSONObject object = JSONObject.of(
                "idx", 0,
                "variable", "r",
                "class", contract.getClassName(),
                "conditions", properties);
        JSONObject pattern = JSONObject.of(
                "objects", JSONArray.of(object),
                "pattern_logic", "and");
        JSONObject step = JSONObject.of(
                "graph", JSONObject.of("patterns", JSONArray.of(pattern), "pattern_logic", "and"),
                "output", JSONObject.of(
                        "to_user", true,
                        "fields", fields(contract, includeAssignee),
                        "limit", JSONObject.of("offset", 0, "count", 200)));
        return JSONObject.of(
                "problem", "",
                "answer", JSONObject.of("steps", JSONArray.of(step)));
    }

    /** The projected fields, in reading order and without duplicates. */
    private static JSONArray fields(RunContract contract, boolean includeAssignee) {
        Set<String> names = new LinkedHashSet<>();
        names.add(contract.getIdField());
        names.add(contract.getStepField());
        names.add(contract.getStatusField());
        if (includeAssignee && contract.getAssigneeField() != null) names.add(contract.getAssigneeField());

        JSONArray fields = new JSONArray();
        for (String name : names) {
            if (name == null) continue;
            fields.add(JSONObject.of("variable", "r", "field", name, "as", name));
        }
        return fields;
    }

}
