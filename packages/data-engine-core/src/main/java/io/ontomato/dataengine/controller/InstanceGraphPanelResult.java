package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONArray;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

final class InstanceGraphPanelResult {
    private static final String OBJECT_TYPE = "platform:ObjectType";
    private static final Map<String, String> RELATION_REASONS = Map.of(
            "RELATION_MISSING_JOIN_FIELDS", "relationMissingJoinFields",
            "RELATION_GRAPH_TYPE_UNSUPPORTED", "relationGraphTypeUnsupported",
            "RELATION_CROSS_SOURCE_UNSUPPORTED", "relationCrossSourceUnsupported",
            "RELATION_SOURCE_UNSUPPORTED", "relationSourceUnsupported",
            "RELATION_FORBIDDEN", "relationForbidden",
            "RELATION_READ_FAILED", "relationReadFailed");

    private final LangService messages;
    private final String language;

    InstanceGraphPanelResult(LangService messages, String language) {
        this.messages = messages;
        this.language = language;
    }

    Object answer(String read, JSONObject request, JSONObject reply) {
        if (!reply.getBooleanValue("success")) {
            String code = reply.getString("code");
            if ("GRAPH_VERSION_CHANGED".equals(code)) throw new OwnerRefusal(code, text("graphVersionChanged"));
            if ("GRAPH_SAMPLE_EXPIRED".equals(code)) throw new OwnerRefusal(null, text("graphSampleExpired"));
            throw new OwnerRefusal(null, text("graphReadFailed"));
        }
        String status = reply.getString("status");
        if (!"READY".equals(status)) {
            return switch (read) {
                case "instanceGraphOverview" -> Map.of("status", status, "groups", List.of(), "nodes", List.of());
                case "instanceGraphClasses" -> List.of();
                default -> throw new OwnerRefusal(null, text("graphUnavailable"));
            };
        }
        var data = reply.getJSONObject("data");
        return switch (read) {
            case "instanceGraphOverview" -> overview(data);
            case "instanceGraphConnections" -> connections(data);
            case "instanceGraphStatistics" -> statistics(data);
            case "instanceGraphClasses" -> classes(data);
            case "instanceGraphSearch" -> search(data);
            case "instanceNeighbors" -> neighbors(data, request.getJSONObject("node"));
            default -> throw new IllegalArgumentException("Unknown instance graph read: " + read);
        };
    }

    private JSONObject overview(JSONObject data) {
        var result = JSONObject.of("status", "READY", "version", data.getString("version"),
                "sampleToken", data.getString("sampleToken"), "nodeCount", data.getLongValue("nodeCount"),
                "relationTypes", data.getJSONArray("relationTypes"), "nodes", nodes(data.getJSONArray("overviewNodes")));
        if (data.containsKey("edgeCount")) result.put("edgeCount", data.get("edgeCount"));
        result.put("groups", data.getJSONArray("classes").toJavaList(JSONObject.class).stream().map(group ->
                Map.of("id", group.getString("class"),
                        "label", Objects.requireNonNullElse(group.getString("classLabel"), group.getString("class")),
                        "totalCount", group.getLongValue("instanceCount"), "sampleCount", group.getLongValue("sampleCount")))
                .toList());
        return withRelations(result, data);
    }

    private JSONObject connections(JSONObject data) {
        return withRelations(JSONObject.of("version", data.getString("version"),
                "edges", edges(data.getJSONArray("overviewEdges"), null),
                "truncated", data.getBooleanValue("overviewEdgesTruncated")), data);
    }

    private static Map<String, ?> statistics(JSONObject data) {
        return Map.of("counts", data.getJSONArray("classes").toJavaList(JSONObject.class).stream().map(group ->
                Map.of("type", group.getString("class"), "layer", "fact", "status", "ok", "count", group.getLongValue("instanceCount")))
                .toList());
    }

    private List<JSONObject> classes(JSONObject data) {
        var labels = labels("className", "classLabel", "instanceCount", "sampleCount");
        return data.getJSONArray("classes").toJavaList(JSONObject.class).stream().map(group -> {
            String className = group.getString("class");
            String label = Objects.requireNonNullElse(group.getString("classLabel"), className);
            return JSONObject.of("className", OBJECT_TYPE, "primaryKey", className, "label", label, "fieldLabels", labels,
                    "fields", Map.of("className", className, "classLabel", label,
                        "instanceCount", group.getLongValue("instanceCount"), "sampleCount", group.getLongValue("sampleCount")));
        }).toList();
    }

    private JSONObject search(JSONObject data) {
        var labels = labels("className", "classLabel", "primaryKey");
        var rows = nodes(data.getJSONArray("nodes")).stream().map(node -> {
            String className = node.getString("className");
            String primaryKey = node.getString("primaryKey");
            return JSONObject.of("className", className, "primaryKey", primaryKey, "label", node.getString("label"),
                    "fields", Map.of("className", className, "classLabel", node.getString("typeLabel"), "primaryKey", primaryKey),
                    "fieldLabels", labels);
        }).toList();
        return JSONObject.of("rows", rows, "fieldLabels", labels, "total", data.getLongValue("total"),
                "hasMore", data.getBooleanValue("hasMore"));
    }

    private JSONObject neighbors(JSONObject data, JSONObject anchor) {
        var nodes = nodes(data.getJSONArray("nodes"));
        var edges = edges(data.getJSONArray("edges"), anchor);
        var relationFacts = data.getJSONArray("relations");
        List<JSONObject> relations;
        if (relationFacts != null) {
            relations = relationFacts.toJavaList(JSONObject.class).stream().map(fact -> {
                var result = relation(fact);
                if (fact.containsKey("truncated")) result.put("truncated", fact.get("truncated"));
                return result;
            }).toList();
        } else {
            var counts = new LinkedHashMap<String, Integer>();
            edges.forEach(edge -> counts.merge(edge.getString("relationKind"), 1, Integer::sum));
            relations = counts.entrySet().stream().map(entry -> JSONObject.of("relationKind", entry.getKey(),
                    "edgeCount", entry.getValue(), "status", "ok", "truncated", data.get("nextOffset") != null)).toList();
        }
        return JSONObject.of("node", nodes.getFirst(), "neighbors", nodes.subList(1, nodes.size()), "edges", edges,
                "relations", relations, "nextOffset", data.get("nextOffset"), "total", data.get("total"),
                "version", data.getString("version"));
    }

    private static List<JSONObject> nodes(JSONArray nodes) {
        return nodes.toJavaList(JSONObject.class).stream().map(node -> {
            String className = node.getString("class");
            String primaryKey = node.getString("primaryKey");
            return JSONObject.of("className", className, "primaryKey", primaryKey, "layer", "fact",
                    "label", Objects.requireNonNullElse(node.getString("name"), primaryKey),
                    "typeLabel", Objects.requireNonNullElse(node.getString("classLabel"), className));
        }).toList();
    }

    private static List<JSONObject> edges(JSONArray edges, JSONObject anchor) {
        return edges.toJavaList(JSONObject.class).stream().map(edge -> {
            var from = edge.getJSONObject("from");
            var to = edge.getJSONObject("to");
            String kind = edge.getString("type");
            String direction = anchor == null || sameNode(from, anchor) ? "outgoing" : "incoming";
            String id = JSONArray.of(kind, from.getString("className"), from.getString("primaryKey"),
                    to.getString("className"), to.getString("primaryKey"), direction).toJSONString();
            return JSONObject.of("id", id, "from", from, "to", to, "relationKind", kind,
                    "direction", direction, "derived", false);
        }).toList();
    }

    private static boolean sameNode(JSONObject a, JSONObject b) {
        return a.getString("className").equals(b.getString("className")) && a.getString("primaryKey").equals(b.getString("primaryKey"));
    }

    private JSONObject withRelations(JSONObject result, JSONObject data) {
        var facts = data.getJSONArray("relations");
        if (facts != null) result.put("relations", facts.toJavaList(JSONObject.class).stream().map(this::relation).toList());
        return result;
    }

    private JSONObject relation(JSONObject fact) {
        String status = fact.getString("status");
        var result = JSONObject.of("relationKind", fact.getString("relationKind"), "status", status,
                "edgeCount", fact.getLongValue("edgeCount"));
        String label = fact.getString("label");
        if (label != null && !label.isEmpty()) result.put("label", label);
        if (!"ok".equals(status)) {
            String code = fact.getString("reasonCode");
            String key = code == null ? null : RELATION_REASONS.get(code);
            if (key == null) key = switch (status) {
                case "refused" -> "relationForbidden";
                case "unavailable" -> "relationSourceUnsupported";
                default -> "relationReadFailed";
            };
            result.put("reason", text(key));
        }
        return result;
    }

    private Map<String, String> labels(String... fields) {
        var labels = new LinkedHashMap<String, String>();
        for (String field : fields) labels.put(field, text(field));
        return labels;
    }

    private String text(String field) {
        return messages.get(language, "panels.objectDetail." + field);
    }
}
