package io.ontomato.dataengine.controller;

import com.alibaba.fastjson2.JSONObject;
import io.ontomato.dataengine.service.LangService;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.springframework.stereotype.Component;

/**
 * The choices of one chat model selection ({@code {modelId, reasoningLevel?}}), offered wherever a domain default, a
 * background task or an agent picks its chat model: each configured chat model with the reasoning levels it supports,
 * the null choice (follow the domain default, or no default), in the owner's language.
 *
 * <p>Each choice is a select option whose value is the selection itself, grouped under its model when it has levels to
 * pick from. Leaving the level out and {@code "default"} both send no reasoning parameters for a named model, so the
 * choice takes whichever of the two the held selection uses. A held selection no longer offered (its model removed, or
 * its level unsupported) stays selected as it is: it is listed as an unavailable choice with the reason and reported,
 * never replaced, until someone chooses again.
 */
@Component
final class ChatModelChoices {
    private static final String PREFIX = "panels.modelSettings.";
    private static final String DEFAULT_LEVEL = "default";

    record Model(String name, List<String> levels) {}

    /** The domain's chat models in their configured order, with the domain default the null choice follows. */
    record Library(List<Model> models, String defaultModel, String defaultLevel) {
        static Library fromSettings(JSONObject settings, String defaultModel, String defaultLevel) {
            var descriptions = Objects.requireNonNullElse(settings.getJSONObject("descriptions"), new JSONObject());
            var models = new ArrayList<Model>();
            var configured = settings.getJSONObject("models");
            for (String name : configured.keySet()) {
                if (!"chat".equals(configured.getJSONObject(name).getString("type"))) continue;
                var description = descriptions.getJSONObject(name);
                models.add(new Model(name, description == null ? List.of() : description.getJSONArray("levels").toJavaList(String.class)));
            }
            return new Library(models, defaultModel, defaultLevel);
        }

        /** From the runtime's model options, whose levels begin with {@code "default"}. */
        static Library fromOptions(JSONObject options) {
            var models = new ArrayList<Model>();
            for (var item : options.getJSONArray("models")) {
                var model = (JSONObject) item;
                if (!"chat".equals(model.getString("type"))) continue;
                models.add(new Model(model.getString("name"), model.getJSONArray("levels").toJavaList(String.class).stream()
                        .filter(level -> !DEFAULT_LEVEL.equals(level)).toList()));
            }
            return new Library(models, options.getString("defaultModel"), options.getString("defaultReasoningLevel"));
        }

        List<String> levels(String name) {
            return models.stream().filter(model -> model.name().equals(name)).findFirst().map(Model::levels).orElse(List.of());
        }

        boolean has(String name) {
            return models.stream().anyMatch(model -> model.name().equals(name));
        }
    }

    /** The options, and the report when the held selection is no longer offered. */
    record Choices(List<JSONObject> options, String warning) {}

    private final LangService messages;

    ChatModelChoices(LangService messages) {
        this.messages = messages;
    }

    /**
     * @param follows whether the null choice follows the domain default (an agent or task) or means no default chat
     *     model (the domain default itself)
     * @param held the selection the field holds
     */
    Choices choices(Library library, boolean follows, JSONObject held, String language) {
        var choices = new Builder(held);
        String heldModel = held.getString("modelId");
        String heldLevel = held.getString("reasoningLevel");
        String followGroup = null;
        if (!follows) {
            choices.add(null, text(language, "usage.noDefaultChat"), null, selection(null, null), heldModel == null);
        } else {
            followGroup = library.defaultModel() == null ? text(language, "usage.followDefault")
                    : text(language, "usage.followDefaultNamed").replace("{name}", library.defaultModel());
            var levels = library.levels(library.defaultModel());
            if (levels.isEmpty()) {
                choices.add(null, followGroup, null, selection(null, null), heldModel == null && omits(heldLevel));
            } else {
                choices.add(followGroup, text(language, "usage.followDefault"),
                        text(language, "usage.followDefaultCurrent").replace("{level}", levelLabel(library.defaultLevel(), language)),
                        selection(null, null), heldModel == null && heldLevel == null);
                choices.add(followGroup, levelLabel(DEFAULT_LEVEL, language), null, selection(null, DEFAULT_LEVEL),
                        heldModel == null && DEFAULT_LEVEL.equals(heldLevel));
                for (String level : levels)
                    choices.add(followGroup, levelLabel(level, language), null, selection(null, level),
                            heldModel == null && level.equals(heldLevel));
            }
        }
        for (var model : library.models()) {
            String name = model.name();
            boolean heldHere = name.equals(heldModel);
            if (model.levels().isEmpty()) {
                choices.add(null, name, null, selection(name, null), heldHere && omits(heldLevel));
                continue;
            }
            choices.add(name, levelLabel(DEFAULT_LEVEL, language), null, selection(name, null), heldHere && omits(heldLevel));
            for (String level : model.levels())
                choices.add(name, levelLabel(level, language), null, selection(name, level), heldHere && level.equals(heldLevel));
        }
        if (choices.matched) return new Choices(choices.options, null);

        if (heldModel != null && !library.has(heldModel)) {
            String label = text(language, "usage.unavailable").replace("{name}", heldModel);
            choices.unavailable(null, heldLevel == null ? label : label + " · " + levelLabel(heldLevel, language),
                    text(language, "usage.unavailableReason"));
            return new Choices(choices.options, text(language, "usage.missingWarning").replace("{name}", heldModel));
        }
        String reason = text(language, "usage.reasoningUnavailable");
        boolean grouped = !library.levels(heldModel == null ? library.defaultModel() : heldModel).isEmpty();
        String owner = heldModel == null ? followGroup : heldModel;
        if (grouped) choices.unavailable(owner, levelLabel(heldLevel, language), reason);
        else choices.unavailable(null, owner + " · " + levelLabel(heldLevel, language), reason);
        return new Choices(choices.options, reason);
    }

    private static boolean omits(String level) {
        return level == null || DEFAULT_LEVEL.equals(level);
    }

    private static JSONObject selection(String model, String level) {
        var selection = new JSONObject(new LinkedHashMap<>());
        selection.put("modelId", model);
        if (level != null) selection.put("reasoningLevel", level);
        return selection;
    }

    private String levelLabel(String level, String language) {
        return level == null || DEFAULT_LEVEL.equals(level) ? text(language, "usage.reasoningDefault")
                : text(language, "reasoning." + level);
    }

    private String text(String language, String key) {
        return messages.get(language, PREFIX + key);
    }

    private static final class Builder {
        private final JSONObject held;
        private final List<JSONObject> options = new ArrayList<>();
        private boolean matched;

        Builder(JSONObject held) {
            this.held = held;
        }

        /**
         * A choice equivalent to the held selection carries (a copy of) the held value, so the field shows it selected;
         * a shared instance would be written as a JSON reference.
         */
        void add(String group, String label, String description, JSONObject value, boolean holds) {
            matched |= holds;
            options.add(option(group, label, description, holds ? new JSONObject(held) : value, null));
        }

        void unavailable(String group, String label, String reason) {
            options.add(option(group, label, null, new JSONObject(held), reason));
        }

        private static JSONObject option(String group, String label, String description, Map<String, Object> value, String disabledReason) {
            var option = JSONObject.of("value", value, "label", label, "description", description,
                    "disabled", disabledReason != null, "disabledReason", disabledReason);
            if (group != null) option.put("groupPath", List.of(group));
            return option;
        }
    }
}
