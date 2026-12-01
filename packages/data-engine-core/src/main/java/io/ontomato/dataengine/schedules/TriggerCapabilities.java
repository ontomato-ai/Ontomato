package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.*;
import static io.ontomato.dataengine.service.authorization.CapabilityDefinitions.access;

import com.fasterxml.jackson.databind.JsonNode;
import io.ontomato.dataengine.bean.action.Action;
import io.ontomato.dataengine.bean.trigger.Trigger;
import io.ontomato.dataengine.bean.workflow.Workflow;
import io.ontomato.dataengine.core.bean.User;
import io.ontomato.dataengine.bean.function.Parameter;
import io.ontomato.dataengine.service.ActionService;
import io.ontomato.dataengine.service.ExecutionTarget;
import io.ontomato.dataengine.service.FunctionPackage;
import io.ontomato.dataengine.service.PythonProgramProtocol;
import io.ontomato.dataengine.service.WorkflowService;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import io.ontomato.dataengine.service.authorization.AuthorizationService.Standalone;
import io.ontomato.dataengine.service.authorization.AuthorizationService.SubjectContext;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/** Starts native capability targets through their owning execution services. */
@Component
class TriggerCapabilities {
  private final ActionService actions;
  private final ActionAuthorization actionAccess;
  private final WorkflowService workflows;
  private final CapabilityDefinitions definitions;
  private final URI praxisBase;
  private final URI praxisRuns;
  private final URI praxisMailbox;
  private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

  TriggerCapabilities(ActionService actions, ActionAuthorization actionAccess, WorkflowService workflows,
      CapabilityDefinitions definitions, @Value("${ONTOPRAXIS_BASE_URL:http://127.0.0.1:18600}") String praxis) {
    this.actions = actions;
    this.actionAccess = actionAccess;
    this.workflows = workflows;
    this.definitions = definitions;
    this.praxisBase = URI.create(praxis.replaceAll("/+$", ""));
    this.praxisRuns = praxisBase.resolve("/runs");
    this.praxisMailbox = praxisBase.resolve("/agent-mailbox/items");
  }

  private static ScheduleException missing() {
    return new ScheduleException(422, "TARGET_UNAVAILABLE", "The trigger target is missing or not published");
  }

  private static ScheduleException denied() {
    return new ScheduleException(403, "PERMISSION_DENIED", "The member cannot use the trigger target");
  }

  private Action action(TaskDefinition definition, String domain, String locale) {
    var action = actions.queryById(definition.activation().id());
    if (action == null || !domain.equals(action.getDomainId()) || !Action.STATUS_PUBLISHED.equals(action.getStatus()))
      throw missing();
    var function = action.getFunction();
    if (function == null || !domain.equals(function.getDomainId())) throw missing();
    if (Parameter.hasFileParameter(function.getParameters()))
      throw new ScheduleException(422, "TARGET_UNAVAILABLE",
          "Actions with file upload parameters cannot be run by triggers");
    String unavailable = PythonProgramProtocol.unavailableReason(FunctionPackage.entryContent(function.getFiles()), locale);
    if (unavailable != null) throw new ScheduleException(422, "TARGET_UNAVAILABLE", unavailable);
    for (var name : definition.activationConfig().path("runStartParameters")) {
      if (function.getParameters().stream().noneMatch(parameter ->
          name.asText().equals(parameter.getName()) && Parameter.TYPE_TIME.equals(parameter.getType())))
        throw new ScheduleException(422, "TARGET_UNAVAILABLE", "Not a scalar date parameter: " + name.asText());
    }
    return action;
  }

  private Workflow workflow(TaskDefinition definition, String domain) {
    var workflow = workflows.queryActiveById(definition.activation().id(), domain);
    if (workflow == null) throw missing();
    return workflow;
  }

  void verifyTarget(TaskDefinition definition, String domain, String locale) {
    switch (definition.activation().kind()) {
      case "action" -> action(definition, domain, locale);
      case "workflow" -> workflow(definition, domain);
      case "application", "agentMailbox" -> {}
      default -> throw new IllegalArgumentException("Not a native trigger target");
    }
  }

  void authorize(TaskDefinition definition, User user, String locale) {
    var subject = definitions.subject(user);
    if ("action".equals(definition.activation().kind())) {
      try {
        actionAccess.requireExecution(subject, action(definition, user.getDomainId(), locale),
            new Standalone(), ExecutionTarget.LIVE);
      } catch (ActionAuthorization.Denied refused) {
        throw new ScheduleException(403, "PERMISSION_DENIED", refused.getMessage());
      }
    } else if ("workflow".equals(definition.activation().kind())
        && !definitions.allows(subject, access(workflow(definition, user.getDomainId()), Verb.USE))) {
      throw denied();
    }
  }

  JsonNode targets(SubjectContext subject) {
    String domain = subject.identity().domainId();
    return object("actions", actions.queryList(Action.STATUS_PUBLISHED, null, null, domain).stream()
        .filter(action -> action.getFunction() == null || !Parameter.hasFileParameter(action.getFunction().getParameters()))
        .filter(action -> actionAccess.standalone(subject, action, ExecutionTarget.LIVE).admitted())
        .map(action -> object("id", action.getId(), "name", action.getName(), "description", action.getDescription())).toList(),
        "workflows", workflows.queryList(Workflow.STATUS_ACTIVE, domain).stream()
        .filter(workflow -> definitions.allows(subject, access(workflow, Verb.USE)))
        .map(workflow -> object("id", workflow.getId(), "name", workflow.getName(), "description", workflow.getDescription())).toList());
  }

  record Names(Map<String, String> actions, Map<String, String> workflows) {
    String forTarget(TaskDefinition definition) {
      return switch (definition.targetKind()) {
        case "action" -> actions.get(definition.activation().id());
        case "workflow" -> workflows.get(definition.activation().id());
        case "agentMailbox" -> definition.activation().id();
        default -> definition.appId();
      };
    }
  }

  Names names(String domain, List<Trigger> list) {
    var actionNames = new HashMap<String, String>();
    var workflowNames = new HashMap<String, String>();
    if (list.stream().anyMatch(row -> "action".equals(row.definition().targetKind())))
      actions.queryList(null, null, null, domain).forEach(action -> actionNames.put(action.getId(), action.getName()));
    if (list.stream().anyMatch(row -> "workflow".equals(row.definition().targetKind())))
      workflows.queryList(null, domain).forEach(workflow -> workflowNames.put(workflow.getId(), workflow.getName()));
    return new Names(actionNames, workflowNames);
  }

  JsonNode start(ScheduleApplication.Execution execution, ScheduleApplication.Actor actor) throws Exception {
    var definition = execution.definition();
    if ("action".equals(definition.activation().kind())) {
      var action = action(definition, execution.domainId(), execution.locale());
      var started = java.time.Instant.now().toString();
      var config = definition.activationConfig();
      var parameters = com.alibaba.fastjson2.JSON.parseObject(config.get("parameters").toString());
      config.path("runStartParameters").forEach(name -> parameters.put(name.asText(), started));
      var output = actions.executeScheduled(action, parameters, execution.locale(), actor.user(), actor.permission(), 60, execution.runId());
      boolean failed = output.getError() != null && !output.getError().isBlank();
      var state = failed ? failed("run_failed", output.getError()) : ScheduleForms.execution("completed");
      state.put("result", output.getResult());
      state.set("spendTime", ScheduleJson.JSON.valueToTree(output.getSpendTime()));
      state.set("executionDetails", object("parameters", parameters, "executionAt", started, "executionId", execution.runId()));
      return state;
    }
    if ("agentMailbox".equals(definition.activation().kind())) {
      var response = http.send(agentMailboxRequest(execution, actor), HttpResponse.BodyHandlers.ofString());
      var body = parse(response.body());
      if (response.statusCode() == 401)
        throw new ScheduleException(401, "UNAUTHENTICATED", text(body, "error"));
      if (response.statusCode() >= 300) return failed("start_failed", text(body, "error"));
      var running = ScheduleForms.execution("running");
      String itemId = body.path("id").asText(execution.runId().toString());
      running.set("handle", object("agentMailboxItemId", itemId));
      running.set("executionDetails", object("agentMailboxItemId",
          body.path("id").asText(execution.runId().toString())));
      return running;
    }
    authorize(definition, actor.user(), execution.locale());
    var response = http.send(praxisRunRequest(execution, actor), HttpResponse.BodyHandlers.ofString());
    var body = parse(response.body());
    if (response.statusCode() == 401)
      throw new ScheduleException(401, "UNAUTHENTICATED", text(body, "error"));
    if (response.statusCode() >= 300) return failed("start_failed", text(body, "error"));
    String runId = text(body, "id");
    var running = ScheduleForms.execution("running");
    running.set("handle", object("workflowRunId", runId));
    running.set("executionDetails", object("workflowRunId", runId));
    return running;
  }

  HttpRequest praxisRunRequest(ScheduleApplication.Execution execution, ScheduleApplication.Actor actor) {
    var definition = execution.definition();
    var content = definition.activationConfig();
    String requester = "manual".equals(execution.trigger()) ? actor.user().getLoginCode()
        : content.path("requester").asText(actor.user().getLoginCode());
    if (requester.isBlank()) requester = actor.user().getLoginCode();
    var body = object("workflowId", definition.targetId(), "requester", requester,
        "triggerRef", "trigger:" + execution.taskId(), "triggerKey", execution.taskId() + ":" +
            (execution.scheduledAt() == null ? execution.runId().toString() : execution.scheduledAt().getEpochSecond()),
        "inputs", content.path("inputs").isObject() ? content.get("inputs") : object(),
        "variables", content.path("variables").isObject() ? content.get("variables") : object());
    if (content.path("goalText").isTextual()) body.set("goalText", content.get("goalText"));
    return HttpRequest.newBuilder(praxisRuns).header("content-type", "application/json")
        .header("x-ontomato-domain-id", execution.domainId()).header("authorization", "Bearer " + actor.apiKey())
        .timeout(Duration.ofSeconds(60)).POST(HttpRequest.BodyPublishers.ofString(body.toString())).build();
  }

  HttpRequest agentMailboxRequest(ScheduleApplication.Execution execution, ScheduleApplication.Actor actor) {
    var definition = execution.definition();
    var config = definition.activationConfig();
    String executeAs = config.path("executeAs").asText(actor.user().getId());
    String onBehalfOf = config.path("onBehalfOf").asText(actor.user().getId());
    if (!actor.user().getId().equals(executeAs) || !actor.user().getId().equals(onBehalfOf))
      throw new ScheduleException(403, "PERMISSION_DENIED",
          "AgentMailbox delegation requires a scoped delegation grant");
    var body = object("agentId", definition.activation().id(),
        "instruction", text(config, "instruction"),
        "outputMode", config.path("outputMode").asText("text"),
        "timeoutMs", config.path("timeoutMs").asInt(90_000),
        "sourceKind", execution.trigger(),
        "sourceRef", execution.taskId(),
        "executeAs", executeAs,
        "onBehalfOf", onBehalfOf,
        "input", config.path("input").isObject() ? config.get("input") : object());
    return HttpRequest.newBuilder(praxisMailbox).header("content-type", "application/json")
        .header("Idempotency-Key", execution.runId().toString())
        .header("x-ontomato-domain-id", execution.domainId())
        .header("authorization", "Bearer " + actor.apiKey())
        .timeout(Duration.ofSeconds(30)).POST(HttpRequest.BodyPublishers.ofString(body.toString())).build();
  }

  JsonNode workflowStatus(
      ScheduleApplication.Execution execution,
      ScheduleApplication.Actor actor,
      JsonNode handle
  ) throws Exception {
    String runId = handle == null ? "" : handle.path("workflowRunId").asText("");
    if (runId.isBlank()) throw new ScheduleException(404, "WORKFLOW_RUN_NOT_FOUND", "Workflow run handle is missing");
    var request = HttpRequest.newBuilder(praxisBase.resolve("/runs/" + runId))
        .header("x-ontomato-domain-id", execution.domainId())
        .header("authorization", "Bearer " + actor.apiKey())
        .timeout(Duration.ofSeconds(15)).GET().build();
    var response = http.send(request, HttpResponse.BodyHandlers.ofString());
    var body = parse(response.body());
    if (response.statusCode() == 401)
      throw new ScheduleException(401, "UNAUTHENTICATED", text(body, "error"));
    if (response.statusCode() == 404)
      throw new ScheduleException(404, "WORKFLOW_RUN_NOT_FOUND", "Workflow run was not found");
    if (response.statusCode() >= 300)
      throw new ScheduleException(503, "DEPENDENCY_UNAVAILABLE", text(body, "error"));
    String status = body.path("status").asText();
    if (Set.of("completed", "failed", "cancelled").contains(status)) {
      var state = switch (status) {
        case "completed" -> ScheduleForms.execution("completed");
        case "cancelled" -> ScheduleForms.execution("cancelled");
        default -> failed("workflow_failed", text(body, "error"));
      };
      state.set("executionDetails", object("workflowRunId", runId));
      return state;
    }
    var state = ScheduleForms.execution("running");
    state.set("handle", object("workflowRunId", runId));
    state.set("executionDetails", object("workflowRunId", runId));
    return state;
  }

  JsonNode agentMailboxStatus(
      ScheduleApplication.Execution execution,
      ScheduleApplication.Actor actor,
      JsonNode handle
  ) throws Exception {
    String itemId = handle == null ? "" : handle.path("agentMailboxItemId").asText("");
    if (itemId.isBlank())
      throw new ScheduleException(404, "AGENT_MAILBOX_NOT_FOUND", "AgentMailbox handle is missing");
    var request = HttpRequest.newBuilder(praxisMailbox.resolve("/agent-mailbox/items/" + itemId))
        .header("x-ontomato-domain-id", execution.domainId())
        .header("authorization", "Bearer " + actor.apiKey())
        .timeout(Duration.ofSeconds(15)).GET().build();
    var response = http.send(request, HttpResponse.BodyHandlers.ofString());
    var body = parse(response.body());
    if (response.statusCode() == 401)
      throw new ScheduleException(401, "UNAUTHENTICATED", text(body, "error"));
    if (response.statusCode() == 404)
      throw new ScheduleException(404, "AGENT_MAILBOX_NOT_FOUND", "AgentMailbox item was not found");
    if (response.statusCode() >= 300)
      throw new ScheduleException(503, "DEPENDENCY_UNAVAILABLE", text(body, "error"));
    String status = body.path("status").asText();
    if (List.of("pending", "running", "waiting_input").contains(status)) {
      var state = ScheduleForms.execution("running");
      state.set("handle", object("agentMailboxItemId", itemId));
      state.set("executionDetails", object("agentMailboxItemId", itemId));
      return state;
    }
    var state = switch (status) {
      case "completed" -> ScheduleForms.execution("completed");
      case "cancelled" -> ScheduleForms.execution("cancelled");
      default -> failed("agent_mailbox_failed", text(body, "error"));
    };
    state.set("executionDetails", object("agentMailboxItemId", itemId, "status", status));
    return state;
  }

  void cancelWorkflow(
      ScheduleApplication.Execution execution,
      ScheduleApplication.Actor actor,
      JsonNode handle
  ) throws Exception {
    String runId = handle == null ? "" : handle.path("workflowRunId").asText("");
    if (runId.isBlank())
      throw new ScheduleException(404, "WORKFLOW_RUN_NOT_FOUND", "Workflow run handle is missing");
    cancel(praxisBase.resolve("/runs/" + runId + "/cancel"), execution, actor, "workflow run");
  }

  void cancelAgentMailbox(
      ScheduleApplication.Execution execution,
      ScheduleApplication.Actor actor,
      JsonNode handle
  ) throws Exception {
    String itemId = handle == null ? "" : handle.path("agentMailboxItemId").asText("");
    if (itemId.isBlank())
      throw new ScheduleException(404, "AGENT_MAILBOX_NOT_FOUND", "AgentMailbox handle is missing");
    cancel(praxisMailbox.resolve("/agent-mailbox/items/" + itemId + "/cancel"),
        execution, actor, "agent mailbox item");
  }

  private void cancel(
      URI target,
      ScheduleApplication.Execution execution,
      ScheduleApplication.Actor actor,
      String label
  ) throws Exception {
    var request = HttpRequest.newBuilder(target)
        .header("content-type", "application/json")
        .header("x-ontomato-domain-id", execution.domainId())
        .header("authorization", "Bearer " + actor.apiKey())
        .timeout(Duration.ofSeconds(15))
        .POST(HttpRequest.BodyPublishers.ofString("{}")).build();
    var response = http.send(request, HttpResponse.BodyHandlers.ofString());
    if (response.statusCode() == 401)
      throw new ScheduleException(401, "UNAUTHENTICATED", "Cancellation was not authenticated");
    if (response.statusCode() == 403)
      throw new ScheduleException(403, "PERMISSION_DENIED", "Cancellation was not permitted for the " + label);
    if (response.statusCode() == 404)
      throw new ScheduleException(404, "TARGET_UNAVAILABLE", "The " + label + " was not found");
    if (response.statusCode() >= 300) {
      var body = parse(response.body());
      throw new ScheduleException(response.statusCode(), "CANCEL_FAILED",
          text(body, "error"));
    }
  }

  private static com.fasterxml.jackson.databind.node.ObjectNode failed(String code, String message) {
    var state = ScheduleForms.execution("failed");
    state.set("error", object("code", code, "message", message));
    return state;
  }
}
