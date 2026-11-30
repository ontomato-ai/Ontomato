package io.ontomato.dataengine.dataAdapter;

import io.ontomato.dataengine.config.DataRagConfig;
import io.ontomato.dataengine.dao.VectorResourceDao;
import io.ontomato.dataengine.service.sys.bean.permission.RowPermission;
import io.ontomato.dataengine.service.sys.bean.permission.UserDataPermission;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import com.alibaba.fastjson2.JSONWriter;
import java.util.function.Consumer;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** A source adapter is created for one operation, with its own ontomap and execution target. */
public abstract class SandboxDataAdapter implements DataAdapter {
    protected SandboxTarget sandboxTarget;

    @Override
    public final DataAdapter forSandbox(SandboxTarget target) {
        this.sandboxTarget = Objects.requireNonNull(target);
        return this;
    }

    protected final List<Map<String, Object>> sandboxClasses(List<Map<String, Object>> definitions) {
        if (sandboxTarget == null) return definitions;
        return definitions.stream()
            .filter(definition -> sandboxTarget.classTables().containsKey((String) definition.get("className")))
            .<Map<String, Object>>map(java.util.LinkedHashMap::new).toList();
    }

    @Override
    public Map<String, Object> query(JSONObject dsl, String sandboxId, String domainId,
            VectorResourceDao vectors, DataRagConfig config) throws Exception {
        return query(dsl, sandboxId, domainId, vectors, config, new UserDataPermission());
    }

    @Override
    public abstract Map<String, Object> query(JSONObject dsl, String sandboxId, String domainId,
            VectorResourceDao vectors, DataRagConfig config, UserDataPermission permission) throws Exception;

    /** Rebind logical row rules to the sandbox class names used by the DSL executor. */
    protected final UserDataPermission sandboxRows(
            String namespace, List<Map<String, Object>> classes, UserDataPermission permission) {
        var rows = new UserDataPermission();
        rows.setFullData(permission.isFullData() || permission.getFullRowPermissions().contains("*"));
        if (rows.isFullData()) return rows;
        for (var definition : classes) {
            String name = (String) definition.get("className");
            String physical = sandboxClassName(namespace, name);
            if (permission.getFullRowPermissions().contains(name)) {
                rows.getFullRowPermissions().add(physical);
                continue;
            }
            for (var rule : permission.getRowPermissionByClassName(name))
                rows.getRowPermissions().add(new RowPermission(rule.getPostId(), physical, rule.getCustomMqlFragment()));
        }
        return rows;
    }

    protected final String rewriteSandboxDsl(String source, String namespace) {
        return rewriteSandboxDsl(source, namespace, object -> {});
    }

    protected final String rewriteSandboxDsl(String source, String namespace, Consumer<JSONObject> rewriteObject) {
        var dsls = JSON.parseArray(source);
        for (var dsl : dsls.toJavaList(JSONObject.class)) {
            var steps = dsl.getJSONObject("answer").getJSONArray("steps");
            var intermediateTables = new HashSet<String>();
            for (var step : steps.toJavaList(JSONObject.class)) {
                var graph = step.getJSONObject("graph");
                if (graph == null) continue;
                for (var pattern : graph.getJSONArray("patterns").toJavaList(JSONObject.class)) {
                    for (var object : pattern.getJSONArray("objects").toJavaList(JSONObject.class)) {
                        String name = object.getString("class");
                        if (name != null && !name.isBlank() && !intermediateTables.contains(name)) {
                            object.put("class", sandboxClassName(namespace, name));
                            rewriteObject.accept(object);
                        }
                    }
                }
                var output = step.getJSONObject("output");
                if (output != null && output.getString("save_table") != null)
                    intermediateTables.add(output.getString("save_table"));
                if (step.getString("ref_name") != null)
                    intermediateTables.add("$" + step.getString("ref_name"));
            }
        }
        return JSON.toJSONString(dsls, JSONWriter.Feature.WriteMapNullValue);
    }

    @Override
    public JSONObject sandboxEdgeArtifact(String name) {
        return JSONObject.of("kind", "table", "name", sandboxTarget.edgeTable(name));
    }

    @Override
    public String sandboxVectorTable(String physicalClass, String attribute) {
        if (sandboxTarget == null) return null;
        String logicalClass = sandboxTarget.classTables().keySet().stream()
            .filter(name -> sandboxClassName(sandboxTarget.namespace(), name).equals(physicalClass))
            .findFirst().orElseThrow();
        return sandboxTarget.vectorTable(logicalClass, attribute);
    }
}
