package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.text.NumberFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import org.springframework.stereotype.Component;

@Component
final class ModelLibraryPanelReads {
    private static final String TEXT = "panels.modelSettings.";
    private static final Map<String, String> CAPABILITY_ICONS = Map.of("vision", "◉", "reasoning", "✦", "toolUse", "⚒");

    private final LangService messages;

    ModelLibraryPanelReads(LangService messages) {
        this.messages = messages;
    }

    List<Map<String, Object>> connections(JSONObject settings, String language) {
        return settings.getJSONObject("connections").keySet().stream()
                .map(name -> connection(name, settings, language)).toList();
    }

    Map<String, Object> connection(String name, JSONObject settings, String language) {
        var connection = requireConnection(settings, name);
        var models = modelsForConnection(settings, name);
        String provider = connection.getString("provider");
        var rules = settings.getJSONObject("providers").getJSONObject(provider);
        String providerLabel = text(language, "providers." + provider);
        int count = models.size();
        String summary = providerLabel + " · " + text(language, "modelCount").replace("{count}", Integer.toString(count));
        String apiBase = Objects.toString(connection.getString("apiBase"), "");
        String state = connection.getString("apiKey").isBlank() ? "draft"
                : count > 0 && (!rules.getBooleanValue("requiresApiBase") || !apiBase.isBlank()) ? "ready" : "incomplete";
        String tone = switch (state) {
            case "ready" -> "success";
            case "incomplete" -> "warning";
            default -> "default";
        };
        var names = new LinkedHashSet<String>();
        for (var model : models) {
            names.add(model.getKey());
            names.add(((JSONObject) model.getValue()).getString("model"));
        }
        return Map.of(
                "primaryKey", name, "label", name, "subtitle", summary,
                "fields", Map.of(
                        "provider", provider, "providerLabel", providerLabel, "apiBase", apiBase,
                        "modelCount", Integer.toString(count), "summary", summary, "status", state,
                        "statusLabel", text(language, "connectionStates." + state)),
                "fieldLabels", Map.of(
                        "providerLabel", text(language, "fields.provider"), "apiBase", text(language, "fields.apiBase"),
                        "modelCount", text(language, "fields.models"), "statusLabel", text(language, "fields.status")),
                "tones", Map.of("statusLabel", tone),
                "outputs", Map.of("provider", provider, "supportsEmbeddings", rules.getBooleanValue("supportsEmbeddings"),
                        "modelCount", count, "existingModelIds", JSON.toJSONString(names)));
    }

    List<Map<String, Object>> connectionModels(String name, JSONObject settings, String language) {
        requireConnection(settings, name);
        return modelsForConnection(settings, name).stream().map(row -> {
            String modelName = row.getKey();
            var model = (JSONObject) row.getValue();
            String upstream = model.getString("model");
            String type = model.getString("type");
            String tag = modelName.equals(settings.getString("defaultModel")) ? text(language, "tags.defaultChat")
                    : modelName.equals(settings.getString("embeddingModel")) ? text(language, "tags.defaultEmbedding") : "";
            return Map.<String, Object>of(
                    "primaryKey", modelName, "className", "platform:ModelEntry", "label", modelName, "subtitle", upstream,
                    "fields", Map.of("nameParts", List.of(modelName, upstream, tag), "upstreamModel", upstream,
                            "type", type, "typeLabel", text(language, "types." + type), "defaultTag", tag,
                            "specs", specs(modelName, model, settings, language)),
                    "fieldLabels", Map.of("nameParts", text(language, "fields.modelName"),
                            "upstreamModel", text(language, "fields.upstreamModel"), "typeLabel", text(language, "fields.modelType"),
                            "specs", text(language, "fields.specs"), "defaultTag", text(language, "fields.defaultRole")));
        }).toList();
    }

    Map<String, Object> model(String name, JSONObject settings, String language) {
        var model = settings.getJSONObject("models").getJSONObject(name);
        if (model == null) throw new OwnerRefusal("NOT_FOUND", "Model '" + name + "' not found");
        String upstream = model.getString("model");
        return Map.of(
                "primaryKey", name, "label", name, "subtitle", upstream,
                "fields", Map.of("connection", model.getString("connection"), "upstreamModel", upstream,
                        "typeLabel", text(language, "types." + model.getString("type")),
                        "specs", specs(name, model, settings, language)),
                "fieldLabels", Map.of("connection", text(language, "fields.connectionName"),
                        "upstreamModel", text(language, "fields.upstreamModel"), "typeLabel", text(language, "fields.modelType"),
                        "specs", text(language, "fields.specs")));
    }

    private Map<String, Object> specs(String name, JSONObject model, JSONObject settings, String language) {
        if ("embedding".equals(model.getString("type"))) {
            return Map.of("kind", "json", "value", Map.of("text",
                    text(language, "specs.dimensions").replace("{n}", model.getString("dimensions"))));
        }
        long window = Objects.requireNonNullElse(model.getLong("contextWindow"), settings.getLong("defaultContextWindow"));
        var description = settings.getJSONObject("descriptions").getJSONObject(name);
        var capabilities = description == null ? List.of() : description.getJSONArray("capabilities").stream()
                .map(value -> Map.of("icon", CAPABILITY_ICONS.get(value), "label", text(language, "capability." + value))).toList();
        String context = window % 1024 == 0 ? window / 1024 + "K" : NumberFormat.getIntegerInstance(Locale.US).format(window);
        return Map.of("kind", "json", "value", Map.of("text", context, "capabilities", capabilities));
    }

    private static JSONObject requireConnection(JSONObject settings, String name) {
        var connection = settings.getJSONObject("connections").getJSONObject(name);
        if (connection == null) throw new OwnerRefusal("NOT_FOUND", "Connection '" + name + "' not found");
        return connection;
    }

    private static List<Map.Entry<String, Object>> modelsForConnection(JSONObject settings, String name) {
        return settings.getJSONObject("models").entrySet().stream()
                .filter(entry -> name.equals(((JSONObject) entry.getValue()).getString("connection"))).toList();
    }

    private String text(String language, String key) {
        return messages.get(language, TEXT + key);
    }
}
