package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;

@Component
final class ModelUsagePanelReads {
    private static final Set<String> BACKGROUND_TASKS = Set.of("quality", "describe", "explain", "metric");
    private static final String MODEL_SETTINGS = "panels.modelSettings.";

    private final LangService messages;

    ModelUsagePanelReads(LangService messages) {
        this.messages = messages;
    }

    List<Map<String, Object>> connectionUsages(String connection, JSONObject settings, JSONObject agentModels, String language) {
        if (!settings.getJSONObject("connections").containsKey(connection)) {
            throw new OwnerRefusal("NOT_FOUND", "Connection '" + connection + "' not found");
        }
        var models = settings.getJSONObject("models");
        var names = models.keySet().stream()
                .filter(name -> connection.equals(models.getJSONObject(name).getString("connection")))
                .collect(Collectors.toSet());
        var labels = Map.of(
                "where", messages.get(language, MODEL_SETTINGS + "usages.where"),
                "model", messages.get(language, MODEL_SETTINGS + "usages.model"));
        var rows = new ArrayList<Map<String, Object>>();
        String defaultModel = settings.getString("defaultModel");
        if (names.contains(defaultModel)) {
            String label = messages.get(language, MODEL_SETTINGS + "fields.defaultModel");
            rows.add(usage("default:" + defaultModel, label, defaultModel, labels));
        }
        String embeddingModel = settings.getString("embeddingModel");
        if (names.contains(embeddingModel)) {
            String label = messages.get(language, MODEL_SETTINGS + "fields.embeddingModel");
            rows.add(usage("embedding:" + embeddingModel, label, embeddingModel, labels));
        }
        var agents = agentModels.getJSONArray("agents");
        for (int index = 0; index < agents.size(); index++) {
            var agent = agents.getJSONObject(index);
            String model = agent.getJSONObject("modelSelection").getString("modelId");
            if (names.contains(model)) {
                String kind = agent.getString("kind");
                rows.add(usage("agent:" + agent.getString("id"), agentLabel(kind, language), model, labels));
            }
        }
        return rows;
    }

    private static Map<String, Object> usage(String key, String label, String model, Map<String, String> fieldLabels) {
        return Map.of("primaryKey", key, "label", label, "fields", Map.of("where", label, "model", model),
                "fieldLabels", fieldLabels);
    }

    private String agentLabel(String kind, String language) {
        return messages.get(language, BACKGROUND_TASKS.contains(kind)
                ? MODEL_SETTINGS + "usage.tasks." + kind + ".label"
                : "panels.agentDefinition." + kind + "Name");
    }
}
