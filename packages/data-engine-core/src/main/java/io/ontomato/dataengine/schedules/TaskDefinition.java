package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.object;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.service.LangService;
import java.time.*;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.scheduling.support.CronExpression;

public record TaskDefinition(
    String title,
    String appId,
    JsonNode content,
    String formRevision,
    JsonNode frequency,
    String timeZone,
    String notifyEmail,
    String description,
    String targetKind,
    String targetId) {
  public record SourceBinding(
      String kind,
      String queueName,
      String orderingKey,
      Integer maxConcurrency,
      Integer windowSeconds) {}
  public record ActivationBinding(String kind, String id) {}
  private static final List<String> SOURCE_KINDS =
      List.of("schedule", "queue", "httpService", "domainEvent", "agentSignal", "manual");
  private static final List<String> ACTIVATION_KINDS =
      List.of("workflow", "action", "application", "agentMailbox");
  private static final int FREQUENCY_MIN = 1;
  private static final int INTERVAL_MAX = 1000;
  private static final int WEEKDAY_MAX = 7;
  private static final int MONTH_DAY_MAX = 31;
  private static final String CLOCK_TIME = "([01]\\d|2[0-3]):[0-5]\\d";

  record FrequencyBound(String field, boolean above, int limit) {
    ObjectNode localized(LangService language, String locale) {
      var key = above ? "platformSchedules.frequency.aboveMaximum" : "platformSchedules.frequency.belowMinimum";
      return object("field", "/frequency/" + field, "code", "invalid_number",
          "message", language.get(locale, key).replace("{limit}", String.valueOf(limit)));
    }
  }

  private static FrequencyBound bound(JsonNode number, String field, int max) {
    if (!number.canConvertToExactIntegral()) return null;
    var value = number.decimalValue();
    if (value.compareTo(java.math.BigDecimal.valueOf(max)) > 0)
      return new FrequencyBound(field, true, max);
    if (value.compareTo(java.math.BigDecimal.valueOf(FREQUENCY_MIN)) < 0)
      return new FrequencyBound(field, false, FREQUENCY_MIN);
    return null;
  }

  static List<String> frequencyErrors(JsonNode frequency) {
    var problem = switch (frequency.path("kind").asText()) {
      case "interval" -> bound(frequency.path("every"), "every", INTERVAL_MAX);
      case "weekly" -> bound(frequency.path("weekday"), "weekday", WEEKDAY_MAX);
      case "monthly" -> bound(frequency.path("day"), "day", MONTH_DAY_MAX);
      default -> null;
    };
    return problem == null ? List.of() : List.of(problem.field());
  }

  static ObjectNode frequencyValueSchema() {
    var time = object("type", "string", "pattern", "^" + CLOCK_TIME + "$");
    var timeRef = object("$ref", "#/anyOf/1/properties/time");
    return object("anyOf", List.of(
        frequencyKind("interval", object("every", frequencyNumber(INTERVAL_MAX),
            "unit", object("type", "string", "enum", List.of("minute", "hour", "day")))),
        frequencyKind("daily", object("time", time)),
        frequencyKind("weekly", object("weekday", frequencyNumber(WEEKDAY_MAX), "time", timeRef)),
        frequencyKind("monthly", object("day", frequencyNumber(MONTH_DAY_MAX), "time", timeRef)),
        frequencyKind("cron", object("expression", object("type", "string", "minLength", 1))),
        frequencyKind("event", object())),
        "$schema", "http://json-schema.org/draft-07/schema#");
  }

  private static ObjectNode frequencyNumber(int max) {
    return object("type", "integer", "minimum", FREQUENCY_MIN, "maximum", max);
  }

  private static ObjectNode frequencyKind(String kind, ObjectNode properties) {
    var fields = object("kind", object("type", "string", "const", kind)).setAll(properties);
    var required = new java.util.ArrayList<String>();
    fields.fieldNames().forEachRemaining(required::add);
    return object("type", "object", "properties", fields, "required", required, "additionalProperties", false);
  }

  public boolean application() { return "application".equals(targetKind); }
  public ActivationBinding activation() {
    JsonNode activation = content.path("activation");
    if (activation.isObject()) {
      String kind = activation.path("kind").asText("");
      String id = ScheduleJson.optionalText(activation, "id");
      if (!kind.isBlank() && id != null) return new ActivationBinding(kind, id);
    }
    throw new IllegalStateException(
        "Trigger definition is not canonical; run the Trigger v2 migration");
  }
  JsonNode activationConfig() {
    JsonNode activation = content.path("activation");
    if (!activation.isObject())
      throw new IllegalStateException(
          "Trigger definition is not canonical; run the Trigger v2 migration");
    return activation;
  }
  public String mode() {
    String source = content.path("source").path("kind").asText("");
    if (source.isBlank())
      throw new IllegalStateException(
          "Trigger definition has no canonical source; run the Trigger v2 migration");
    return source;
  }
  public SourceBinding source() {
    JsonNode source = content.path("source");
    if (!source.isObject())
      throw new IllegalStateException(
          "Trigger definition has no canonical source; run the Trigger v2 migration");
    return new SourceBinding(mode(), ScheduleJson.optionalText(source, "queueName"),
        ScheduleJson.optionalText(source, "orderingKey"),
        source.has("maxConcurrency") ? source.get("maxConcurrency").intValue() : null,
        source.has("windowSeconds") ? source.get("windowSeconds").intValue() : null);
  }
  public boolean eventDriven() { return !"schedule".equals(mode()) && !"manual".equals(mode()); }
  public boolean scheduled() { return "schedule".equals(mode()); }
  public String orderingKey(JsonNode payload) {
    String path = source().orderingKey();
    if (path == null || path.isBlank()) return null;
    JsonNode value = payload;
    String pointer = path.startsWith("/") ? path : "/" + path.replace('.', '/');
    value = payload.at(pointer);
    if (value.isMissingNode() || value.isNull() || value.isContainerNode())
      throw new ScheduleException(422, "EVENT_ORDERING_KEY_MISSING",
          "Event payload has no scalar ordering key at " + path);
    String key = value.asText().trim();
    if (key.isEmpty())
      throw new ScheduleException(422, "EVENT_ORDERING_KEY_MISSING",
          "Event ordering key at " + path + " is empty");
    return key;
  }
  static ScheduleException bad(String message) {
    return ScheduleJson.bad(message);
  }

  static TaskDefinition input(JsonNode value, String defaultZone, boolean update) {
    var fields = new java.util.ArrayList<>(java.util.List.of("title", "content",
        "frequency", "timeZone", "notifyEmail", "description", "executorId", "coauthorIds"));
    if (update) fields.add("revision");
    ScheduleJson.keys(value, fields.toArray(String[]::new));
    if (!value.has("notifyEmail")
        || (!value.get("notifyEmail").isNull() && !value.get("notifyEmail").isTextual()))
      throw bad("Notification email must be text or null");
    if (value.has("timeZone") && !value.get("timeZone").isTextual()) throw bad("Invalid time zone");
    JsonNode content = value.get("content");
    if (content == null || !content.isObject()) throw bad("Trigger content must be an object");
    JsonNode activation = content.path("activation");
    if (!activation.isObject())
      throw bad("A canonical activation target is required; run the Trigger v2 migration");
    ScheduleJson.keys(activation, "kind", "id", "formRevision", "inputs", "variables", "requester",
        "goalText", "parameters", "runStartParameters", "instruction", "outputMode", "timeoutMs",
        "input", "executeAs", "onBehalfOf");
    String targetKind = ScheduleJson.text(activation, "kind");
    String canonicalId = ScheduleJson.text(activation, "id");
    if (!ACTIVATION_KINDS.contains(targetKind))
      throw bad("Invalid activation kind");
    String targetId = canonicalId;
    String appId = null;
    String formRevision = null;
    if ("application".equals(targetKind)) {
      appId = canonicalId;
      formRevision = ScheduleJson.optionalText(activation, "formRevision");
      targetId = null;
    } else if (activation.has("formRevision")) {
      throw bad("Activation targets other than application do not use formRevision");
    }
    String mode = value.path("content").path("source").path("kind").asText(
        value.path("content").path("mode").asText("schedule"));
    JsonNode frequency = value.get("frequency");
    if (("queue".equals(mode) || "httpService".equals(mode)) && frequency == null) {
      frequency = object("kind", "event");
    }
    var result =
        new TaskDefinition(
            ScheduleJson.text(value, "title").trim(),
            appId,
            content,
            formRevision,
            frequency,
            value.has("timeZone") ? value.get("timeZone").asText() : defaultZone,
            ScheduleJson.optionalText(value, "notifyEmail"),
            ScheduleJson.optionalText(value, "description"),
            targetKind,
            targetId);
    result.validate();
    return result;
  }

  TaskDefinition validated(ScheduleApplication.Validation validation) {
    return new TaskDefinition(
        title,
        appId,
        validation.content(),
        validation.formRevision(),
        frequency,
        timeZone,
        notifyEmail,
        description,
        targetKind,
        targetId);
  }

  TaskDefinition withEvent(UUID eventId, JsonNode payload) {
    ObjectNode nextContent = (ObjectNode) content.deepCopy();
    if (!nextContent.path("activation").isObject())
      throw new IllegalStateException(
          "Trigger definition is not canonical; run the Trigger v2 migration");
    ObjectNode target = (ObjectNode) nextContent.get("activation").deepCopy();
    ObjectNode event = object("id", eventId.toString(), "payload", payload);
    if ("agentMailbox".equals(activation().kind())) {
      ObjectNode input = target.has("input") && target.get("input").isObject()
          ? (ObjectNode) target.get("input").deepCopy()
          : target.objectNode();
      input.set("event", event);
      target.set("input", input);
    } else {
      ObjectNode variables = target.has("variables") && target.get("variables").isObject()
          ? (ObjectNode) target.get("variables").deepCopy()
          : target.objectNode();
      variables.set("event", event);
      target.set("variables", variables);
    }
    nextContent.set("activation", target);
    return new TaskDefinition(title, appId, nextContent, formRevision, frequency, timeZone,
        notifyEmail, description, targetKind, targetId);
  }

  void validate() {
    if (title.isBlank() || title.length() > (application() ? 200 : 255)
        || frequency == null || !frequency.isObject() || timeZone.isBlank())
      throw bad("Title, frequency and time zone are required");
    if (application()) {
      if (appId == null || !appId.matches("[a-z][a-z0-9-]{0,63}") || formRevision == null
          || formRevision.isBlank() || targetId != null)
        throw bad("An application target requires an application ID and form revision");
      ScheduleJson.keys(content, "source", "activation");
    } else {
      if (appId != null || formRevision != null || targetId == null || targetId.isBlank())
        throw bad("A capability target requires its ID and no application fields");
      if (eventDriven() && !List.of("workflow", "agentMailbox").contains(targetKind))
        throw bad("Event triggers require a workflow or agentMailbox target");
      switch (targetKind) {
        case "action" -> {
          JsonNode config = activationConfig();
          ScheduleJson.keys(content, "source", "activation");
          if (!config.path("parameters").isObject()) throw bad("Action parameters must be an object");
          if (config.has("runStartParameters")) {
            var names = config.get("runStartParameters");
            if (!names.isArray()) throw bad("runStartParameters must be a parameter name array");
            var used = new java.util.HashSet<String>();
            for (var name : names) {
              if (!name.isTextual() || name.textValue().isBlank() || !used.add(name.textValue())
                  || config.get("parameters").has(name.textValue()))
                throw bad("Run-start and static action parameters must have distinct names");
            }
          }
        }
        case "workflow" -> {
          JsonNode config = activationConfig();
          ScheduleJson.keys(content, "source", "activation");
          if (!config.path("inputs").isObject()) throw bad("Workflow inputs must be an object");
          if (config.has("variables") && !config.path("variables").isObject())
            throw bad("Workflow variables must be an object");
          ScheduleJson.optionalText(config, "requester");
          ScheduleJson.optionalText(config, "goalText");
        }
        case "agentMailbox" -> {
          JsonNode config = activationConfig();
          ScheduleJson.keys(content, "source", "activation");
          if (!config.path("instruction").isTextual() || config.path("instruction").asText().isBlank())
            throw bad("AgentMailbox activation requires instruction");
          if (config.has("outputMode")
              && !List.of("text", "json").contains(config.path("outputMode").asText()))
            throw bad("AgentMailbox outputMode must be text or json");
          if (config.has("timeoutMs")
              && (!config.path("timeoutMs").isIntegralNumber() || config.path("timeoutMs").asInt() < 1000))
            throw bad("AgentMailbox timeoutMs must be at least 1000");
          if (config.has("input") && !config.path("input").isObject())
            throw bad("AgentMailbox input must be an object");
          ScheduleJson.optionalText(config, "executeAs");
          ScheduleJson.optionalText(config, "onBehalfOf");
        }
        default -> throw bad("Invalid target kind");
      }
    }
    validateSource();
    switch (frequency.path("kind").asText()) {
      case "interval" -> ScheduleJson.keys(frequency, "kind", "every", "unit");
      case "daily" -> ScheduleJson.keys(frequency, "kind", "time");
      case "weekly" -> ScheduleJson.keys(frequency, "kind", "weekday", "time");
      case "monthly" -> ScheduleJson.keys(frequency, "kind", "day", "time");
      case "cron" -> ScheduleJson.keys(frequency, "kind", "expression");
      case "event" -> ScheduleJson.keys(frequency, "kind");
      default -> throw bad("Invalid frequency");
    }
    if (notifyEmail != null
        && (notifyEmail.length() > 320 || !notifyEmail.matches("[^\\s@]+@[^\\s@]+\\.[^\\s@]+")))
      throw bad("Invalid notification address");
    if (scheduled()) next(Instant.now(), Instant.now());
  }

  private void validateSource() {
    JsonNode source = content.path("source");
    if (!source.isObject())
      throw bad("A canonical Trigger source is required; run the Trigger v2 migration");
    ScheduleJson.keys(source, "kind", "queueName", "orderingKey", "maxConcurrency", "windowSeconds");
    if (!SOURCE_KINDS.contains(mode())) throw bad("Invalid event source kind");
    for (String number : List.of("maxConcurrency", "windowSeconds")) {
      JsonNode field = source.get(number);
      if (field != null && (!field.isIntegralNumber() || field.asInt() < 1))
        throw bad(number + " must be a positive integer");
    }
    if (source.has("windowSeconds"))
      throw bad("windowSeconds is reserved; this runtime does not batch events yet");
    if ("queue".equals(mode()) && source().queueName() == null)
      throw bad("Queue triggers require queueName");
    if ("httpService".equals(mode()) && source().queueName() != null)
      throw bad("HTTP-service triggers do not use queueName");
    if (eventDriven() && !"event".equals(frequency.path("kind").asText()))
      throw bad("Event triggers must use frequency.kind=event");
    if (!eventDriven() && !"schedule".equals(mode()))
      throw bad("Invalid trigger mode");
  }

  private int number(String field, int max) {
    var n = frequency.path(field);
    var problem = bound(n, field, max);
    if (problem != null)
      throw new ScheduleException(400, "INVALID_REQUEST", "Invalid " + field, Map.of("fields", problem));
    if (!n.isIntegralNumber()) throw bad("Invalid " + field);
    return n.intValue();
  }

  Instant next(Instant slot, Instant now) {
    try {
      var zone = ZoneId.of(timeZone);
      var wall = now.atZone(zone);
      var day = wall.toLocalDate();
      String kind = frequency.path("kind").asText();
      if (kind.equals("interval")) {
        long unit =
            switch (frequency.path("unit").asText()) {
              case "minute" -> 60;
              case "hour" -> 3600;
              case "day" -> 86400;
              default -> throw bad("Invalid interval unit");
            };
        long step = number("every", INTERVAL_MAX) * unit;
        return slot.plusSeconds(
            (Math.max(0, Duration.between(slot, now).getSeconds()) / step + 1) * step);
      }
      if (kind.equals("cron")) {
        var next = CronExpression.parse(frequency.path("expression").asText()).next(wall);
        if (next == null) throw bad("Cron has no future slot");
        return next.toInstant();
      }
      String time = frequency.path("time").asText();
      if (!time.matches(CLOCK_TIME)) throw bad("Invalid wall-clock time");
      LocalTime at = LocalTime.parse(time);
      switch (kind) {
        case "daily" -> {
          if (!day.atTime(at).atZone(zone).toInstant().isAfter(now)) day = day.plusDays(1);
        }
        case "weekly" -> {
          day =
              day.plusDays(Math.floorMod(number("weekday", WEEKDAY_MAX) - day.getDayOfWeek().getValue(), 7));
          if (!day.atTime(at).atZone(zone).toInstant().isAfter(now)) day = day.plusWeeks(1);
        }
        case "monthly" -> {
          int desired = number("day", MONTH_DAY_MAX);
          day = day.withDayOfMonth(Math.min(desired, day.lengthOfMonth()));
          if (!day.atTime(at).atZone(zone).toInstant().isAfter(now)) {
            day = day.plusMonths(1);
            day = day.withDayOfMonth(Math.min(desired, day.lengthOfMonth()));
          }
        }
        default -> throw bad("Invalid frequency");
      }
      return day.atTime(at).atZone(zone).toInstant();
    } catch (DateTimeException | IllegalArgumentException e) {
      throw bad("Invalid time zone or frequency: " + e.getMessage());
    }
  }
}
