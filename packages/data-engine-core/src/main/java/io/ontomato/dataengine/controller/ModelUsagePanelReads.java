package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient.ChatModelSelection;
import io.ontomato.dataengine.service.agent.AgentRuntimeClient.ChatModelSelectionCheck;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;

@Component
final class ModelUsagePanelReads {
    private static final Set<String> BACKGROUND_TASKS = Set.of("quality", "describe", "explain", "metric");
    private static final String MODEL_SETTINGS = "panels.modelSettings.";
    private static final String FOLLOW_DEFAULT = "@default";
    private static final String NO_MODEL = "@none";
    private static final List<String> LEVELS = reasoningLevels();
    private static final Pattern MODEL_NAME_EDGE_WHITESPACE =
            Pattern.compile("^[\\s\\p{Zs}\\x{2028}\\x{2029}\\x{FEFF}]|[\\s\\p{Zs}\\x{2028}\\x{2029}\\x{FEFF}]$");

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

    JSONObject form(JSONObject settings, JSONObject agents, boolean retrieverEditable,
            Object drafts, String language, Function<List<ChatModelSelection>, List<ChatModelSelectionCheck>> check) {
        var visibleAgents = agents.getJSONArray("agents").stream().map(JSONObject.class::cast).toList();
        var values = values(settings, visibleAgents, drafts);
        var selected = values.getJSONObject("taskModels");
        var taskLevels = values.getJSONObject("taskReasoningLevels");
        var defaultModel = selectedModel(values.get("defaultModel"));
        var embeddingModel = selectedModel(values.get("embeddingModel"));
        var explicit = new LinkedHashSet<String>();
        if (defaultModel != null) explicit.add(defaultModel);
        for (var agent : visibleAgents) {
            String name = selected.getString(agent.getString("kind"));
            if (!FOLLOW_DEFAULT.equals(name)) explicit.add(name);
        }
        var requests = explicit.stream().filter(name -> !name.isEmpty() && !MODEL_NAME_EDGE_WHITESPACE.matcher(name).find())
                .map(name -> new ChatModelSelection(name, null)).toList();
        var allowed = new LinkedHashSet<String>();
        if (!requests.isEmpty()) {
            var decisions = check.apply(requests);
            for (int index = 0; index < requests.size(); index++) {
                if (decisions.get(index).modelAllowed()) allowed.add(requests.get(index).modelId());
            }
        }

        var levels = new LinkedHashMap<String, List<String>>();
        var descriptions = settings.getJSONObject("descriptions");
        for (var name : descriptions.keySet()) {
            levels.put(name, descriptions.getJSONObject(name).getJSONArray("levels").toJavaList(String.class));
        }
        var models = settings.getJSONObject("models");
        var chat = new ArrayList<JSONObject>();
        var embeddings = new ArrayList<JSONObject>();
        for (String name : models.keySet()) {
            var model = models.getJSONObject(name);
            String description = model.getString("connection") + " · " + model.getString("model");
            if ("chat".equals(model.getString("type"))) {
                chat.add(option(name, name, description, null));
            } else {
                String dimensions = text(language, "specs.dimensions").replace("{n}", model.getString("dimensions"));
                embeddings.add(option(name, name + " · " + dimensions, description, null));
            }
        }
        boolean chatMissing = defaultModel != null && !allowed.contains(defaultModel);
        boolean embeddingMissing = embeddingModel != null && embeddings.stream()
                .noneMatch(option -> embeddingModel.equals(option.getString("value")));
        var fields = new ArrayList<JSONObject>();
        var defaultChoices = choices(NO_MODEL, text(language, "usage.noDefaultChat"), chat, chatMissing ? defaultModel : null, language);
        var chatField = field("/defaultModel", "defaults", text(language, "fields.defaultModel"), false, false,
                true, schema(JSONObject.of("type", "string")), defaultChoices, text(language, "usage.noDefaultChat"));
        chatField.put("help", text(language, "fields.defaultModelHelp"));
        if (chatMissing) chatField.put("warning", missing(defaultModel, language));
        else if (defaultModel == null) chatField.put("warning", text(language, "usage.defaultChatUnset"));
        fields.add(chatField);
        fields.add(reasoningField("/defaultReasoningLevel", "defaults", levels.get(defaultModel), values.get("defaultReasoningLevel"),
                levelLabel(null, language), false, language));

        var embeddingChoices = choices(NO_MODEL, text(language, "usage.noEmbedding"), embeddings,
                embeddingMissing ? embeddingModel : null, language);
        var embeddingField = field("/embeddingModel", "defaults", text(language, "fields.embeddingModel"), false, false,
                true, schema(JSONObject.of("type", "string")), embeddingChoices, text(language, "usage.noEmbedding"));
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
        String followDefaultLabel = defaultModel == null ? text(language, "usage.followDefault")
                : text(language, "usage.followDefaultNamed").replace("{name}", defaultModel);
        for (var agent : visibleAgents) {
            String kind = agent.getString("kind");
            boolean background = BACKGROUND_TASKS.contains(kind);
            String section = background ? "backgroundTasks" : "ontologyAgents";
            boolean readOnly = "retrieval".equals(kind) && !retrieverEditable;
            String model = selected.getString(kind);
            boolean following = FOLLOW_DEFAULT.equals(model);
            boolean unavailable = !following && !allowed.contains(model);
            var options = choices(FOLLOW_DEFAULT, followDefaultLabel, chat, unavailable ? model : null, language);
            var taskField = field("/taskModels/" + kind, section, agentLabel(kind, language), true, readOnly,
                    true, schema(JSONObject.of("type", "string", "minLength", 1)), options, null);
            taskField.put("defaultValue", FOLLOW_DEFAULT);
            if (background) taskField.put("help", text(language, "usage.tasks." + kind + ".help"));
            if (unavailable) taskField.put("warning", missing(model, language));
            fields.add(taskField);
            String placeholder = following
                    ? text(language, "usage.reasoningFollowDomain").replace("{level}", levelLabel(values.get("defaultReasoningLevel"), language))
                    : text(language, "usage.reasoningFollowModel");
            fields.add(reasoningField("/taskReasoningLevels/" + kind, section, levels.get(following ? defaultModel : model),
                    taskLevels == null ? null : taskLevels.get(kind), placeholder, readOnly, language));
        }

        return JSONObject.of("sections", sections, "values", values, "fields", fields, "errors", List.of(),
                "save", JSONObject.of("method", "POST", "path", "/api/data-query/model-settings/save", "bodySchema", bodySchema()));
    }

    private static JSONObject values(JSONObject settings, List<JSONObject> agents, Object draft) {
        var tasks = new JSONObject();
        var levels = new JSONObject();
        for (var agent : agents) {
            String kind = agent.getString("kind");
            var selection = agent.getJSONObject("modelSelection");
            tasks.put(kind, Objects.requireNonNullElse(selection.getString("modelId"), FOLLOW_DEFAULT));
            if (selection.containsKey("reasoningLevel")) levels.put(kind, selection.get("reasoningLevel"));
        }
        if (draft instanceof Map<?, ?> fields) {
            var values = JSONObject.from(fields);
            if (values.containsKey("taskModels")) {
                if (!(values.get("taskModels") instanceof Map<?, ?> draftTasks)
                        || draftTasks.values().stream().anyMatch(model -> !(model instanceof String))) {
                    throw new OwnerRefusal("PANEL_READ_OWNER_RESPONSE_INVALID", "Task models must be an object of model names");
                }
                tasks.putAll(JSONObject.from(draftTasks));
            }
            if (values.containsKey("taskReasoningLevels") && !(values.get("taskReasoningLevels") instanceof Map<?, ?>)) {
                throw new OwnerRefusal("PANEL_READ_OWNER_RESPONSE_INVALID", "Task reasoning levels must be an object");
            }
            values.put("taskModels", tasks);
            return values;
        }
        var values = JSONObject.of(
                "defaultModel", Objects.requireNonNullElse(settings.getString("defaultModel"), NO_MODEL),
                "embeddingModel", Objects.requireNonNullElse(settings.getString("embeddingModel"), NO_MODEL),
                "taskModels", tasks, "taskReasoningLevels", levels);
        if (settings.containsKey("defaultReasoningLevel")) values.put("defaultReasoningLevel", settings.get("defaultReasoningLevel"));
        return values;
    }

    private static String selectedModel(Object value) {
        return value instanceof String text && !text.isEmpty() && !NO_MODEL.equals(text) ? text : null;
    }

    private JSONObject reasoningField(String path, String section, List<String> supported, Object selected,
            String placeholder, boolean readOnly, String language) {
        var options = new LinkedHashSet<String>();
        options.add("default");
        if (supported != null) options.addAll(supported);
        boolean unavailable = selected != null && !options.contains(selected);
        var field = field(path, section, text(language, "usage.reasoningLevel"), false, readOnly,
                "/defaultReasoningLevel".equals(path) || unavailable, schema(levelSchema()),
                options.stream().map(level -> option(level, levelLabel(level, language), null, null)).toList(), placeholder);
        if (unavailable) field.put("warning", text(language, "usage.reasoningUnavailable"));
        return field;
    }

    private String levelLabel(Object level, String language) {
        return level == null || "default".equals(level) ? text(language, "usage.reasoningDefault")
                : text(language, "reasoning." + level);
    }

    private List<JSONObject> choices(String empty, String emptyLabel, List<JSONObject> models, String unavailable, String language) {
        var options = new ArrayList<JSONObject>();
        options.add(option(empty, emptyLabel, null, null));
        options.addAll(models);
        if (unavailable != null) options.add(option(unavailable, text(language, "usage.unavailable").replace("{name}", unavailable),
                null, text(language, "usage.unavailableReason")));
        return options;
    }

    private static JSONObject option(String value, String label, String description, String disabledReason) {
        return JSONObject.of("value", value, "label", label, "description", description,
                "disabled", disabledReason != null, "disabledReason", disabledReason);
    }

    private static JSONObject field(String path, String section, String label, boolean required, boolean readOnly,
            boolean refresh, JSONObject schema, List<JSONObject> options, String placeholder) {
        var control = JSONObject.of("kind", "select", "options", options);
        if (placeholder != null) control.put("placeholder", placeholder);
        return JSONObject.of("path", path, "section", section, "label", label, "required", required, "readOnly", readOnly,
                "refreshOnChange", refresh, "valueSchema", schema, "control", control);
    }

    private static JSONObject levelSchema() {
        return JSONObject.of("type", "string", "enum", LEVELS);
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
        var nullableText = JSONObject.of("type", List.of("string", "null"));
        var nullableLevel = JSONObject.of("anyOf", List.of(levelSchema(), JSONObject.of("type", "null")));
        var taskLevel = JSONObject.of("anyOf", List.of(
                JSONObject.of("$ref", "#/properties/defaultReasoningLevel/anyOf/0"), JSONObject.of("type", "null")));
        return schema(JSONObject.of("type", "object", "additionalProperties", false, "properties", JSONObject.of(
                "defaultModel", nullableText, "defaultReasoningLevel", nullableLevel, "embeddingModel", nullableText,
                "taskModels", JSONObject.of("type", "object", "additionalProperties", JSONObject.of("type", "string", "minLength", 1)),
                "taskReasoningLevels", JSONObject.of("type", "object", "additionalProperties", taskLevel))));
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
