package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

@Component
final class ModelOptionPanelReads {
    private static final String DEFAULT_KEY = "@default";
    private static final String MESSAGE_PREFIX = "panels.agentOptions.";
    // Model names are trimmed using the same whitespace as the Runtime's string schema.
    private static final Pattern MODEL_NAME_WHITESPACE = Pattern.compile("^[\\s\\p{Zs}\\x{2028}\\x{2029}\\x{FEFF}]+|[\\s\\p{Zs}\\x{2028}\\x{2029}\\x{FEFF}]+$");

    private final LangService messages;

    ModelOptionPanelReads(LangService messages) {
        this.messages = messages;
    }

    JSONObject options(JSONObject facts, String language) {
        var chat = chatOptions(facts);
        var options = new ArrayList<JSONObject>(chat.size() + 1);
        options.add(defaultOption(facts, chat, language));
        options.addAll(chat.values());
        return JSONObject.of("options", options);
    }

    JSONObject resolve(JSONObject facts, Map<String, Object> parameters, String language) {
        if (!(parameters.get("values") instanceof List<?> values)) {
            throw new OwnerRefusal("PANEL_READ_INPUT_INVALID", "Selected model values must be an array");
        }
        var chat = chatOptions(facts);
        var options = new ArrayList<JSONObject>(values.size());
        for (var value : values) {
            if (value == null) {
                options.add(defaultOption(facts, chat, language));
                continue;
            }
            if (!(value instanceof String text)) {
                throw new OwnerRefusal("PANEL_READ_INPUT_INVALID", "Selected model value must be a name or null");
            }
            String name = MODEL_NAME_WHITESPACE.matcher(text).replaceAll("");
            if (name.isEmpty()) {
                throw new OwnerRefusal("PANEL_READ_INPUT_INVALID", "Selected model name must not be blank");
            }
            var option = chat.get(name);
            if (option == null) {
                option = JSONObject.of("primaryKey", name, "value", name, "label", name,
                        "unavailable", Map.of("reason", messages.get(language, MESSAGE_PREFIX + "unavailable")));
            }
            options.add(option);
        }
        return JSONObject.of("options", options);
    }

    private static Map<String, JSONObject> chatOptions(JSONObject facts) {
        var options = new LinkedHashMap<String, JSONObject>();
        var models = facts.getJSONArray("models");
        for (int index = 0; index < models.size(); index++) {
            var model = models.getJSONObject(index);
            if (!"chat".equals(model.getString("type"))) continue;
            String name = model.getString("name");
            options.put(name, JSONObject.of("primaryKey", name, "value", name, "label", name));
        }
        return options;
    }

    private JSONObject defaultOption(JSONObject facts, Map<String, JSONObject> chat, String language) {
        String model = facts.getString("defaultModel");
        String label = chat.containsKey(model)
                ? messages.get(language, MESSAGE_PREFIX + "domainDefaultModel").replace("{model}", model)
                : messages.get(language, MESSAGE_PREFIX + "domainDefault");
        return JSONObject.of("primaryKey", DEFAULT_KEY, "value", null, "label", label);
    }
}
