package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;

@Component
final class ModelUsagePanelReads {
    private static final Set<String> BACKGROUND_TASKS = Set.of("quality", "describe", "explain", "metric");
    private static final String MODEL_SETTINGS = "panels.modelSettings.";
    private static final String NO_MODEL = "@none";
    private static final List<String> LEVELS = reasoningLevels();

    private final LangService messages;
    private final ChatModelChoices choices;

    ModelUsagePanelReads(LangService messages, ChatModelChoices choices) {
        this.messages = messages;
        this.choices = choices;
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

    JSONObject form(JSONObject settings, JSONObject agents, boolean retrieverEditable, Object drafts, String language) {
        var visibleAgents = agents.getJSONArray("agents").stream().map(JSONObject.class::cast).toList();
        var values = values(settings, visibleAgents, drafts);
        var tasks = values.getJSONObject("taskSelections");
        var defaultSelection = values.getJSONObject("defaultSelection");
        var library = ChatModelChoices.Library.fromSettings(settings, defaultSelection.getString("modelId"),
                defaultSelection.getString("reasoningLevel"));
        String embeddingModel = selectedModel(values.get("embeddingModel"));

        var fields = new ArrayList<JSONObject>();
        var chat = choices.choices(library, false, defaultSelection, language);
        var chatField = field("/defaultSelection", "defaults", text(language, "fields.defaultModel"), false, false,
                schema(selectionSchema()), cascade(chat.options()));
        chatField.put("help", text(language, "fields.defaultModelHelp"));
        if (chat.warning() != null) chatField.put("warning", chat.warning());
        else if (library.defaultModel() == null) chatField.put("warning", text(language, "usage.defaultChatUnset"));
        fields.add(chatField);

        var embeddings = new ArrayList<JSONObject>();
        var models = settings.getJSONObject("models");
        for (String name : models.keySet()) {
            var model = models.getJSONObject(name);
            if ("chat".equals(model.getString("type"))) continue;
            String dimensions = text(language, "specs.dimensions").replace("{n}", model.getString("dimensions"));
            embeddings.add(option(name, name + " · " + dimensions, model.getString("connection") + " · " + model.getString("model"), null));
        }
        boolean embeddingMissing = embeddingModel != null && embeddings.stream()
                .noneMatch(option -> embeddingModel.equals(option.getString("value")));
        var embeddingOptions = new ArrayList<JSONObject>();
        embeddingOptions.add(option(NO_MODEL, text(language, "usage.noEmbedding"), null, null));
        embeddingOptions.addAll(embeddings);
        if (embeddingMissing) embeddingOptions.add(option(embeddingModel, text(language, "usage.unavailable").replace("{name}", embeddingModel),
                null, text(language, "usage.unavailableReason")));
        var select = JSONObject.of("kind", "select", "options", embeddingOptions, "placeholder", text(language, "usage.noEmbedding"));
        var embeddingField = field("/embeddingModel", "defaults", text(language, "fields.embeddingModel"), false, false,
                schema(JSONObject.of("type", "string")), select);
        String embeddingHelp = text(language, "fields.embeddingModelHelp");
        if (embeddingModel != null && !embeddingMissing) embeddingHelp += " " + text(language, "fields.embeddingRebuildHint");
        embeddingField.put("help", embeddingHelp);
        if (embeddingMissing) embeddingField.put("warning", missing(embeddingModel, language));
        fields.add(embeddingField);

        var sections = new ArrayList<JSONObject>();
        sections.add(JSONObject.of("key", "defaults", "title", text(language, "usage.sections.defaults")));
        if (visibleAgents.stream().anyMatch(agent -> BACKGROUND_TASKS.contains(agent.getString("kind")))) {
            sections.add(JSONObject.of("key", "backgroundTasks", "title", text(language, "usage.sections.backgroundTasks"),
                    "hint", text(language, "usage.sections.backgroundTasksHint")));
        }
        if (visibleAgents.stream().anyMatch(agent -> !BACKGROUND_TASKS.contains(agent.getString("kind")))) {
            sections.add(JSONObject.of("key", "ontologyAgents", "title", text(language, "usage.sections.ontologyAgents")));
        }
        for (var agent : visibleAgents) {
            String kind = agent.getString("kind");
            boolean background = BACKGROUND_TASKS.contains(kind);
            boolean readOnly = "retrieval".equals(kind) && !retrieverEditable;
            var task = choices.choices(library, true, tasks.getJSONObject(kind), language);
            var taskField = field("/taskSelections/" + kind, background ? "backgroundTasks" : "ontologyAgents",
                    agentLabel(kind, language), true, readOnly, schema(selectionSchema()), cascade(task.options()));
            JSONObject taskDefault = JSONObject.of("modelId", null);
            if ("explain".equals(kind) && library.defaultModel() != null) {
                var levels = library.levels(library.defaultModel());
                if (!levels.isEmpty()) {
                    taskDefault = JSONObject.of("modelId", library.defaultModel(), "reasoningLevel", levels.getFirst());
                }
            }
            taskField.put("defaultValue", taskDefault);
            if (background) taskField.put("help", text(language, "usage.tasks." + kind + ".help"));
            if (task.warning() != null) taskField.put("warning", task.warning());
            fields.add(taskField);
        }

        return JSONObject.of("sections", sections, "values", values, "fields", fields, "errors", List.of(),
                "save", JSONObject.of("method", "POST", "path", "/api/data-query/model-settings/save", "bodySchema", bodySchema()));
    }

    private static JSONObject values(JSONObject settings, List<JSONObject> agents, Object draft) {
        var tasks = new JSONObject();
        for (var agent : agents) tasks.put(agent.getString("kind"), new JSONObject(agent.getJSONObject("modelSelection")));
        if (draft instanceof Map<?, ?> fields) {
            var values = JSONObject.from(fields);
            if (values.containsKey("taskSelections")) {
                if (!(values.get("taskSelections") instanceof Map<?, ?> draftTasks)
                        || draftTasks.values().stream().anyMatch(selection -> !(selection instanceof Map<?, ?>))) {
                    throw new OwnerRefusal("PANEL_READ_OWNER_RESPONSE_INVALID", "Task selections must be an object of model selections");
                }
                tasks.putAll(JSONObject.from(draftTasks));
            }
            if (!(values.get("defaultSelection") instanceof Map<?, ?>)) {
                throw new OwnerRefusal("PANEL_READ_OWNER_RESPONSE_INVALID", "The default selection must be a model selection");
            }
            values.put("taskSelections", tasks);
            return values;
        }
        var defaultSelection = new JSONObject(new LinkedHashMap<>());
        defaultSelection.put("modelId", settings.getString("defaultModel"));
        if (settings.containsKey("defaultReasoningLevel")) defaultSelection.put("reasoningLevel", settings.get("defaultReasoningLevel"));
        return JSONObject.of("defaultSelection", defaultSelection,
                "embeddingModel", Objects.requireNonNullElse(settings.getString("embeddingModel"), NO_MODEL),
                "taskSelections", tasks);
    }

    private static String selectedModel(Object value) {
        return value instanceof String text && !text.isEmpty() && !NO_MODEL.equals(text) ? text : null;
    }

    private static JSONObject cascade(List<JSONObject> options) {
        return JSONObject.of("kind", "select", "presentation", "cascade", "options", options);
    }

    private static JSONObject option(String value, String label, String description, String disabledReason) {
        return JSONObject.of("value", value, "label", label, "description", description,
                "disabled", disabledReason != null, "disabledReason", disabledReason);
    }

    private static JSONObject field(String path, String section, String label, boolean required, boolean readOnly,
            JSONObject schema, JSONObject control) {
        return JSONObject.of("path", path, "section", section, "label", label, "required", required, "readOnly", readOnly,
                "refreshOnChange", true, "valueSchema", schema, "control", control);
    }

    /** A fresh schema each time it is used: a shared instance would be written as a JSON reference. */
    private static JSONObject selectionSchema() {
        return JSONObject.of("type", "object", "additionalProperties", false, "required", List.of("modelId"), "properties",
                JSONObject.of("modelId", JSONObject.of("type", List.of("string", "null")),
                        "reasoningLevel", JSONObject.of("type", "string", "enum", LEVELS)));
    }

    private static List<String> reasoningLevels() {
        try (var input = ModelUsagePanelReads.class.getResourceAsStream("/ontology-contracts/model-reasoning-levels.json")) {
            return List.copyOf(JSONObject.parseObject(new String(input.readAllBytes(), StandardCharsets.UTF_8)).keySet());
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    private static JSONObject schema(JSONObject data) {
        data.put("$schema", "http://json-schema.org/draft-07/schema#");
        return data;
    }

    private static JSONObject bodySchema() {
        return schema(JSONObject.of("type", "object", "additionalProperties", false, "properties", JSONObject.of(
                "defaultSelection", selectionSchema(), "embeddingModel", JSONObject.of("type", List.of("string", "null")),
                "taskSelections", JSONObject.of("type", "object", "additionalProperties", selectionSchema()))));
    }

    private String missing(String model, String language) {
        return text(language, "usage.missingWarning").replace("{name}", model);
    }

    private String text(String language, String key) {
        return messages.get(language, MODEL_SETTINGS + key);
    }

    private String agentLabel(String kind, String language) {
        return messages.get(language, BACKGROUND_TASKS.contains(kind)
                ? MODEL_SETTINGS + "usage.tasks." + kind + ".label"
                : "panels.agentDefinition." + kind + "Name");
    }
}
