package io.ontomato.dataengine.service.vector;

import io.ontomato.dataengine.service.LangService;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

@Component
public final class VectorRebuildPanel {
    private static final String KEY = "panels.modelSettings.vectorRebuild.";
    private static final Pattern PLACEHOLDER = Pattern.compile("\\{(\\w+)\\}");

    private final LangService messages;

    public VectorRebuildPanel(LangService messages) {
        this.messages = messages;
    }

    public Map<String, Object> record(VectorRebuildStatus status, String language) {
        var state = status.getState();
        String label = message(language, "states." + Objects.toString(state, "UNCONFIGURED"));
        String progress = status.isConfigured() ? status.getDone() + " / " + status.getTotal() : "-";
        String message = detail(status, language);
        boolean alive = state == VectorRebuildStatus.State.RUNNING || state == VectorRebuildStatus.State.PAUSING;
        String tone = state == null || alive ? "info" : switch (state) {
            case READY -> "success";
            case FAILED -> "danger";
            default -> "warning";
        };
        return Map.of(
                "primaryKey", "domain",
                "label", label,
                "subtitle", message,
                "fields", Map.of("stateLabel", label, "progress", progress, "message", message, "tone", tone),
                "fieldLabels", Map.of("stateLabel", message(language, "state"),
                        "progress", message(language, "progress"), "message", message(language, "detail")),
                "tones", Map.of("stateLabel", tone, "tone", tone),
                "outputs", Map.of("configured", status.isConfigured(), "state", Objects.toString(state, ""),
                        "tone", tone, "alive", alive, "canRebuild", status.isCanRebuild(),
                        "canResume", status.isCanResume(), "canPause", status.isCanPause()));
    }

    private String detail(VectorRebuildStatus status, String language) {
        if (!status.isConfigured()) return message(language, "unconfigured");
        var state = status.getState();
        if (state == VectorRebuildStatus.State.FAILED) {
            var failure = status.getError();
            String type = failure.getItemType() == null ? "" : message(language, "types." + failure.getItemType());
            String step = format(message(language, "steps." + failure.getPhase()),
                    Map.of("type", type, "id", Objects.toString(failure.getItemId(), "")));
            return format(message(language, "failed"),
                    Map.of("done", status.getDone(), "total", status.getTotal(), "step", step, "reason", failure.getReason()));
        }
        return format(message(language, "messages." + state), Map.of("done", status.getDone(), "total", status.getTotal()));
    }

    private String message(String language, String key) {
        return messages.get(language, KEY + key);
    }

    private static String format(String template, Map<String, ?> values) {
        return PLACEHOLDER.matcher(template).replaceAll(match ->
                Matcher.quoteReplacement(Objects.toString(values.get(match.group(1)), match.group())));
    }
}
