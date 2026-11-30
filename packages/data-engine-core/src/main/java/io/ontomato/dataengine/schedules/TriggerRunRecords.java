package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.object;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead.ValueResult;
import java.math.BigDecimal;
import java.util.Arrays;
import java.util.List;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.StreamSupport;

final class TriggerRunRecords {
  private static final int REREAD_MS = 5000;
  private static final String PREFIX = "platformSchedules.";
  private static final List<String> FIELDS = List.of("status", "trigger", "startedAt", "scheduledAt",
      "duration", "error", "resultSummary", "snapshotSummary", "result", "executionDetails",
      "resultPath", "executorId", "version", "workflowRunId", "timeZone");
  private static final Pattern FENCE = Pattern.compile("```[\\s\\S]*?```");
  private static final String LINE_PREFIX = "^\\s{0,3}(?:#{1,6}\\s+|>\\s*|[-*+]\\s+)";
  private final Function<String, String> labels;

  TriggerRunRecords(Function<String, String> labels) {
    this.labels = labels;
  }

  Object page(List<TaskStore.Run> runs, String nextCursor, String member) {
    var result = object("rows", runs.stream().map(run -> row(run.wire(member), false)).toList());
    if (nextCursor != null) result.put("nextCursor", nextCursor);
    return answer(result, runs.stream().anyMatch(TriggerRunRecords::running));
  }

  Object detail(TaskStore.Run run, String member, TaskStore.Failure pause) {
    var result = row(run.wire(member), true);
    addPause((ObjectNode) result.get("fields"), pause);
    return answer(result, running(run));
  }

  ObjectNode noRun(String taskId, String timeZone, TaskStore.Failure pause) {
    var fields = object("timeZone", timeZone);
    addPause(fields, pause);
    return object("primaryKey", taskId, "label", "", "fields", fields,
        "outputs", object("status", "", "resultPath", "", "isRunning", false));
  }

  private static void addPause(ObjectNode fields, TaskStore.Failure pause) {
    if (pause != null) fields.put("pauseMessage", pause.message());
  }

  private static boolean running(TaskStore.Run run) {
    return "running".equals(run.status());
  }

  private static Object answer(ObjectNode value, boolean running) {
    return running ? new ValueResult(value, REREAD_MS, null) : value;
  }

  private String text(String key) {
    return labels.apply(PREFIX + key);
  }

  private ObjectNode row(JsonNode run, boolean focused) {
    var snapshot = run.get("snapshot");
    var status = run.get("status").asText();
    var statusKey = "completed".equals(status) && "workflow".equals(snapshot.get("targetKind").asText())
        ? "workflowStarted" : status;
    var statusLabel = text("runStatus." + statusKey);
    var trigger = run.get("trigger").asText();
    var triggerLabel = text("trigger." + trigger);
    var path = run.path("resultLink").path("path").asText("");
    var resultLink = run.get("resultLink");
    var execution = run.get("executionDetails");
    var fieldLabels = object();
    for (var field : FIELDS) fieldLabels.put(field, text("runFields." + field));
    fieldLabels.put("resultLink", text("runFields.resultPath"));
    var viewResult = text("card.viewResult");
    fieldLabels.put("resultObject", viewResult);
    var fields = object("status", statusLabel,
        "executorId", snapshot.get("executorId").asText(text("runFields.unknownExecutor")),
        "version", snapshot.get("version"), "timeZone", snapshot.get("timeZone"),
        "trigger", triggerLabel, "startedAt", run.get("startedAt"), "hasResultLink", !resultLink.isNull());
    if (execution.path("workflowRunId").isTextual()) fields.set("workflowRunId", execution.get("workflowRunId"));
    copyNonNull(fields, run, "finishedAt");
    if ("schedule".equals(trigger)) copyNonNull(fields, run, "scheduledAt");
    if (!run.get("spendTime").isNull()) fields.put("duration", duration(run.get("spendTime").longValue()));
    var tones = object("status", switch (status) {
      case "completed" -> "success";
      case "failed" -> "danger";
      case "skipped" -> "warning";
      default -> "info";
    });
    var error = run.get("error");
    if (!error.isNull()) {
      var title = text("runError." + error.get("code").asText());
      var description = error.get("message").asText("").strip();
      fields.put("error", description.isEmpty() || description.equals(title) ? title : title + ": " + description);
      tones.put("error", "skipped".equals(status) ? "warning" : "danger");
    }
    var summary = run.get("resultSummary").asText("");
    if (!summary.isEmpty()) fields.put("resultSummary", summary);
    var settings = snapshot.get("summary");
    if (!settings.isEmpty()) {
      var joined = StreamSupport.stream(settings.spliterator(), false)
          .map(item -> item.get("label").asText() + ": " + item.get("value").asText())
          .collect(Collectors.joining("; "));
      fields.put("snapshotSummary", joined);
    }
    var output = run.get("result");
    if (focused && output.isNull()) output = run.get("resultSummary");
    if (!output.isNull()) fields.put("result", focused ? paragraphs(output.asText()) : output.asText());
    if (!execution.isNull()) fields.set("executionDetails", object("kind", "json", "value", execution));
    if (!path.isEmpty()) fields.put("resultPath", path);
    if (!resultLink.isNull()) fields.set("resultLink", object("kind", "json", "value", resultLink));
    if (resultLink.has("object")) {
      var ref = resultLink.get("object");
      fields.set("resultObject", object("kind", "reference", "className", ref.get("className"),
          "primaryKey", ref.get("primaryKey"), "label", viewResult));
    }
    var result = object("primaryKey", run.get("id"), "label", focused ? "" : triggerLabel + " · " + statusLabel,
        "fieldLabels", fieldLabels, "fields", fields, "tones", tones,
        "outputs", object("status", status, "resultPath", path, "isRunning", "running".equals(status)));
    if (!focused) {
      var subtitle = fields.has("error") ? fields.get("error").asText() : preview(summary);
      if (!subtitle.isEmpty()) result.put("subtitle", subtitle);
    }
    return result;
  }

  private static void copyNonNull(ObjectNode target, JsonNode source, String key) {
    if (!source.get(key).isNull()) target.set(key, source.get(key));
  }

  private String duration(long ms) {
    if (ms < 60_000) {
      var seconds = BigDecimal.valueOf(Math.round(ms / 100.0), 1).stripTrailingZeros().toPlainString();
      return text("duration.seconds").replace("{n}", seconds);
    }
    var seconds = Math.round(ms / 1000.0);
    if (seconds < 3600)
      return text("duration.minutes").replace("{m}", Long.toString(seconds / 60)).replace("{s}", Long.toString(seconds % 60));
    return text("duration.hours").replace("{h}", Long.toString(seconds / 3600)).replace("{m}", Long.toString((seconds % 3600) / 60));
  }

  private static String links(String value) {
    return value.replaceAll("!\\[[^\\]]*\\]\\([^)]*\\)", "")
        .replaceAll("\\[([^\\]]+)\\]\\([^)]*\\)", "$1");
  }

  private static String emphasis(String value) {
    return value.replaceAll("(\\*\\*|__|`+)(.*?)\\1", "$2");
  }

  private static String preview(String value) {
    return emphasis(links(value).replaceAll("(?mU)" + LINE_PREFIX, "")).replaceAll("(?U)\\s+", " ").strip();
  }

  private static String paragraphs(String value) {
    var unfenced = FENCE.matcher(value).replaceAll(match ->
        Matcher.quoteReplacement(match.group().replaceAll("^```[^\\n]*\\n?|\\n?```$", "")));
    return Arrays.stream(emphasis(links(unfenced)).split("\\n{2,}"))
        .map(paragraph -> Arrays.stream(paragraph.split("\\n"))
            .map(line -> line.replaceFirst(LINE_PREFIX, "").strip())
            .filter(line -> !line.isEmpty()).collect(Collectors.joining("\n")))
        .filter(paragraph -> !paragraph.isEmpty()).collect(Collectors.joining("\n\n"));
  }
}
