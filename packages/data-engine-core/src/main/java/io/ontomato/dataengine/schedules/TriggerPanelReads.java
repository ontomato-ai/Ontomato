package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.*;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.bean.trigger.Trigger;
import io.ontomato.dataengine.dao.ActionDao;
import io.ontomato.dataengine.panelreads.OntologyNeighborScope;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead;
import io.ontomato.dataengine.service.IdentityPrincipalDirectory;
import io.ontomato.dataengine.service.IdentityPrincipalDirectory.PrincipalOption;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OntologyNeighborFacts.Name;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.WorkflowService;
import io.ontomato.dataengine.service.authorization.ActionAuthorization;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Function;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.i18n.LocaleContextHolder;

@Configuration(proxyBeanMethods = false)
class TriggerPanelReads {
  private static final String TYPE = "platform:Trigger";
  private static final String ONTOLOGY = "platform:OntologyType";
  private static final String ACTION = "platform:Action";
  private static final String WORKFLOW = "platform:Workflow";
  private static final int MEMBER_SEARCH_MAX = 100;
  private final PlatformTasks tasks;

  TriggerPanelReads(PlatformTasks tasks) {
    this.tasks = tasks;
  }

  @Bean
  WorkbenchPanelRead ontologyTriggerCenter() {
    return new WorkbenchPanelRead(ONTOLOGY, "triggerCenter", (subject, parameters) ->
        tasks.ontologyCenter(subject.asJavaUser(), required(parameters, "primaryKey"))
            .stream().map(TriggerPanelReads::neighborRow).toList());
  }

  @Bean
  WorkbenchPanelRead ontologyIncomingWorkflowTriggers() {
    return incomingTriggers("workflow", WORKFLOW);
  }

  @Bean
  WorkbenchPanelRead ontologyIncomingActionTriggers() {
    return incomingTriggers("action", ACTION);
  }

  private WorkbenchPanelRead incomingTriggers(String targetKind, String targetClass) {
    return new WorkbenchPanelRead(ONTOLOGY, "trigger.targets-" + targetKind, (subject, parameters) -> {
      var scope = OntologyNeighborScope.parse(parameters, TYPE, targetClass);
      if (!scope.incoming()) throw bad("Expected a trigger target center");
      return tasks.ontologyIncoming(subject.asJavaUser(), targetKind, scope.centerId())
          .stream().map(TriggerPanelReads::neighborRow).toList();
    });
  }

  @Bean
  WorkbenchPanelRead ontologyTriggerTargetNames(WorkflowService workflows, ActionDao actions,
      ActionAuthorization authorization) {
    return new WorkbenchPanelRead(ONTOLOGY, "triggerTargetNames", (subject, parameters) -> {
      var id = required(parameters, "primaryKey");
      if (!(parameters.get("targetKinds") instanceof List<?> kinds)
          || kinds.isEmpty() || kinds.stream().anyMatch(kind -> !"workflow".equals(kind) && !"action".equals(kind)))
        throw bad("Expected workflow or action target kinds");
      var viewer = subject.asJavaUser();
      var domain = viewer.identity().domainId();
      return tasks.ontologyCenter(viewer, id).stream().findFirst()
          .map(Trigger::definition)
          .filter(target -> kinds.contains(target.targetKind()))
          .map(target -> switch (target.targetKind()) {
            case "workflow" -> new TargetNames(WORKFLOW, workflows.directoryEntries(domain, Set.of(target.targetId()))
                .stream().map(row -> new Name(row.id(), row.name(), null,
                    row.version() == null ? row.status() : "v" + row.version())).toList());
            case "action" -> new TargetNames(ACTION, actions.definitionDirectoryEntry(domain, target.targetId())
                .stream().filter(action -> authorization.allowsDefinition(viewer, action))
                .map(action -> new Name(action.getId(), action.getName(), null, action.getStatus())).toList());
            default -> throw new IllegalStateException("Unexpected ontology trigger target");
          }).stream().toList();
    });
  }

  private record TargetNames(String className, List<Name> names) {}

  private record NeighborRow(String id, String title, String targetKind, String targetId) {}

  private static NeighborRow neighborRow(Trigger trigger) {
    var target = trigger.definition();
    return new NeighborRow(trigger.id(), target.title(), target.targetKind(), target.targetId());
  }

  @Bean
  WorkbenchPanelRead triggerPanelCount() {
    return new WorkbenchPanelRead(TYPE, "count", (subject, parameters) -> {
      var count = tasks.list(subject.asJavaUser(), null, null, null, false, true);
      return object("rows", array(), "total", count.get("total"));
    });
  }

  @Bean
  WorkbenchPanelRead triggerInstanceDirectory() {
    return new WorkbenchPanelRead(TYPE, "instanceDirectory", (subject, parameters) -> {
      var directory = array();
      tasks.list(subject.asJavaUser(), null, null, null, false, false).get("tasks").forEach(task ->
          directory.add(object("id", task.get("id"), "title", task.get("title"), "targetKind", task.get("targetKind"),
              "enabled", task.get("enabled"), "status", task.get("status"), "version", task.get("version"))));
      return directory;
    });
  }

  @Bean
  WorkbenchPanelRead triggerPanelList(IdentityPrincipalDirectory directory) {
    return new WorkbenchPanelRead(TYPE, "list", (subject, parameters) -> withExecutorNames(subject.identity().domainId(),
        tasks.panelRows(subject.asJavaUser(), null, null, null, null, null), directory));
  }

  @Bean
  WorkbenchPanelRead triggerPanelCatalogue(IdentityPrincipalDirectory directory) {
    return new WorkbenchPanelRead(TYPE, "catalogue", (subject, parameters) -> withExecutorNames(subject.identity().domainId(),
        tasks.panelRows(subject.asJavaUser(), optional(parameters, "scope"), optional(parameters, "status"),
            optional(parameters, "workspace"), optional(parameters, "selectedTask"), optional(parameters, "workspaceAgent")), directory));
  }

  private static List<PlatformTasks.PanelRow> withExecutorNames(String domain, List<PlatformTasks.PanelRow> rows,
      IdentityPrincipalDirectory directory) {
    var ids = rows.stream().map(row -> row.task().path("executorId").asText()).collect(java.util.stream.Collectors.toSet());
    var names = directory.principalNames(domain, ids);
    for (var row : rows) executorName(row.task(), names);
    return rows;
  }

  private static ObjectNode withExecutorName(String domain, JsonNode task,
      IdentityPrincipalDirectory directory) {
    var id = task.path("executorId").asText();
    executorName(task, directory.principalNames(domain, Set.of(id)));
    return (ObjectNode) task;
  }

  private static void executorName(JsonNode task, Map<String, String> names) {
    var id = task.path("executorId").asText();
    var name = names.get(id);
    ((ObjectNode) task).put("executorName", name == null || name.isBlank() ? id : name);
  }

  @Bean
  WorkbenchPanelRead triggerPanelCounts(LangService lang) {
    return new WorkbenchPanelRead(TYPE, "counts", (subject, parameters) ->
        tasks.panelCounts(subject.asJavaUser(), optional(parameters, "by"), labels(lang)));
  }

  private static Function<String, String> labels(LangService lang) {
    var locale = LocaleContextHolder.getLocale().toLanguageTag();
    return key -> lang.get(locale, key);
  }

  @Bean
  WorkbenchPanelRead triggerPanelStatus(ApplicationCatalog applications) {
    return new WorkbenchPanelRead(TYPE, "status", (subject, parameters) ->
        tasks.panelStatus(subject.asJavaUser(), applications.builtinName("schedules", LocaleContextHolder.getLocale())));
  }

  @Bean
  WorkbenchPanelRead triggerPanelRecord(IdentityPrincipalDirectory directory) {
    return new WorkbenchPanelRead(TYPE, "record", (subject, parameters) -> withExecutorName(subject.identity().domainId(),
        tasks.detail(subject.asJavaUser(), required(parameters, "primaryKey")), directory));
  }

  @Bean
  WorkbenchPanelRead triggerPanelRecordFacts(IdentityPrincipalDirectory directory) {
    return new WorkbenchPanelRead(TYPE, "panelRecord", (subject, parameters) -> {
      var row = tasks.panelRecord(subject.asJavaUser(), required(parameters, "primaryKey"));
      executorName(row.task(),
          directory.principalNames(subject.identity().domainId(), Set.of(row.task().path("executorId").asText())));
      return row;
    });
  }

  private static ObjectNode withFormFacts(ObjectNode form, Map<String, Object> parameters, LangService lang) {
    form.set("targetKindLabels", JSON.valueToTree(PlatformTasks.targetKindLabels(labels(lang))));
    form.set("frequencyValueSchema", TaskDefinition.frequencyValueSchema());
    var frequency = parameters.containsKey("frequency") ? JSON.valueToTree(parameters.get("frequency"))
        : form.path("task").path("frequency");
    form.set("frequencyErrors", JSON.valueToTree(TaskDefinition.frequencyErrors(frequency)));
    return form;
  }

  @Bean
  WorkbenchPanelRead triggerPanelForm(LangService lang) {
    return new WorkbenchPanelRead(TYPE, "form", (subject, parameters) ->
        withFormFacts(tasks.panelForm(subject.asJavaUser(), required(parameters, "primaryKey")), parameters, lang));
  }

  @Bean
  WorkbenchPanelRead triggerPanelCreateForm(LangService lang) {
    return new WorkbenchPanelRead(TYPE, "createForm", (subject, parameters) -> withFormFacts(tasks.panelCreateForm(), parameters, lang));
  }

  @Bean
  WorkbenchPanelRead triggerPanelTargets() {
    return new WorkbenchPanelRead(TYPE, "targets", (subject, parameters) -> tasks.targets(subject.asJavaUser()));
  }

  @Bean
  WorkbenchPanelRead triggerPanelRuns() {
    return new WorkbenchPanelRead(TYPE, "runs", (subject, parameters) -> {
      var cursor = optional(parameters, "cursor");
      return tasks.history(subject.asJavaUser(), required(parameters, "primaryKey"), cursor, 20);
    });
  }

  @Bean
  WorkbenchPanelRead triggerPanelRun() {
    return new WorkbenchPanelRead(TYPE, "run", (subject, parameters) ->
        tasks.detail(subject.asJavaUser(), required(parameters, "primaryKey"),
            UUID.fromString(required(parameters, "runId"))));
  }

  @Bean
  WorkbenchPanelRead triggerPanelRunRecords(LangService lang) {
    return new WorkbenchPanelRead(TYPE, "runRecords", (subject, parameters) ->
        tasks.panelRunRecords(subject.asJavaUser(), required(parameters, "primaryKey"),
            optional(parameters, "cursor"), labels(lang)));
  }

  @Bean
  WorkbenchPanelRead triggerPanelRunRecord(LangService lang) {
    return new WorkbenchPanelRead(TYPE, "runRecord", (subject, parameters) -> {
      var runId = optional(parameters, "runId");
      return tasks.panelRunRecord(subject.asJavaUser(), required(parameters, "primaryKey"),
          runId == null ? null : UUID.fromString(runId), labels(lang));
    });
  }

  @Bean
  WorkbenchPanelRead triggerMemberOptions(IdentityPrincipalDirectory directory) {
    return new WorkbenchPanelRead(TYPE, "memberOptions", (subject, parameters) -> {
      var page = (Map<?, ?>) parameters.getOrDefault("page", Map.of("number", 1, "size", 50));
      double number = ((Number) page.get("number")).doubleValue();
      double size = ((Number) page.get("size")).doubleValue();
      double end = number * size;
      var keyword = ((String) parameters.getOrDefault("keyword", "")).strip();
      var candidates = directory.searchPrincipals(subject.identity().domainId(), keyword,
          (int) Math.min(end, MEMBER_SEARCH_MAX));
      int from = (int) Math.min((number - 1) * size, candidates.size());
      int to = (int) Math.min(end, candidates.size());
      return object("options", candidates.subList(from, to).stream().map(TriggerPanelReads::memberOption).toList());
    });
  }

  @Bean
  WorkbenchPanelRead triggerMemberResolve(IdentityPrincipalDirectory directory, LangService langService) {
    return new WorkbenchPanelRead(TYPE, "memberResolve", (subject, parameters) -> {
      var ids = memberIds(parameters.get("values"));
      var domain = subject.identity().domainId();
      var language = LocaleContextHolder.getLocale().toLanguageTag();
      var options = new HashMap<String, ObjectNode>();
      for (var id : ids.stream().distinct().toList()) {
        var option = directory.searchPrincipals(domain, id.strip(), MEMBER_SEARCH_MAX).stream()
            .filter(candidate -> candidate.id().equals(id)).findFirst()
            .map(TriggerPanelReads::memberOption)
            .orElseGet(() -> object("primaryKey", id, "value", id, "label", id, "unavailable",
                object("reason", langService.get(language, "platformSchedules.form.memberUnavailable"))));
        options.put(id, option);
      }
      return object("options", ids.stream().map(options::get).toList());
    });
  }

  private static List<String> memberIds(Object values) {
    var ids = new ArrayList<String>();
    if (!(values instanceof List<?> list))
      throw new OwnerRefusal("PANEL_READ_INPUT_INVALID", "Expected a list of member IDs");
    for (var value : list) {
      if (!(value instanceof String id) || id.isEmpty())
        throw new OwnerRefusal("PANEL_READ_INPUT_INVALID", "Expected nonempty member IDs");
      ids.add(id);
    }
    return ids;
  }

  private static ObjectNode memberOption(PrincipalOption member) {
    var id = member.id();
    return object("primaryKey", id, "value", id, "label", member.name(), "description", id);
  }

  private static String required(Map<String, Object> parameters, String key) {
    var value = optional(parameters, key);
    if (value == null || value.isBlank()) throw bad("Missing " + key);
    return value;
  }

  private static String optional(Map<String, Object> parameters, String key) {
    var value = parameters.get(key);
    if (value != null && !(value instanceof String)) throw bad("Invalid " + key);
    return (String) value;
  }
}
