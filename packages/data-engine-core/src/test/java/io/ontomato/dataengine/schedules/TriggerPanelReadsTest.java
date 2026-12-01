package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.*;
import static io.ontomato.dataengine.service.authorization.AuthorizationService.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import com.fasterxml.jackson.databind.JsonNode;
import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.bean.trigger.Trigger;
import io.ontomato.dataengine.panelreads.WorkbenchPanelRead.ValueResult;
import io.ontomato.dataengine.service.IdentityPrincipalDirectory;
import io.ontomato.dataengine.service.IdentityPrincipalDirectory.PrincipalOption;
import io.ontomato.dataengine.service.IdentityService;
import io.ontomato.dataengine.service.LangService;
import io.ontomato.dataengine.service.OwnerRefusal;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.RoleResolution;
import io.ontomato.dataengine.service.authorization.AuthorizationTypes.Verb;
import io.ontomato.dataengine.service.authorization.CapabilityDefinitions;
import io.ontomato.dataengine.service.identity.UserCredentials;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.springframework.context.i18n.LocaleContextHolder;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class TriggerPanelReadsTest {
  private final TaskStore store = mock(TaskStore.class);
  private final IdentityService identity = mock(IdentityService.class);
  private final UserCredentials credentials = mock(UserCredentials.class);
  private final CapabilityDefinitions definitions = mock(CapabilityDefinitions.class);
  private final TriggerCapabilities capabilities = mock(TriggerCapabilities.class);
  private final IdentityPrincipalDirectory principalNames = mock(IdentityPrincipalDirectory.class);
  private final TriggerPanelReads reads = new TriggerPanelReads(
      new PlatformTasks(store, identity, null, credentials, null, capabilities, definitions, null));
  private final SubjectContext subject = new SubjectContext(
      new VerifiedIdentity("tenant", "system", CredentialLimit.UNRESTRICTED),
      new RoleResolution(Set.of(), Set.of(), List.of(), Set.of(), Map.of(), false),
      Map.of(), Set.of(), Set.of()).withJavaUserId("admin");

  @Test
  void countsOnlyDefinitionsThatTheVerifiedJavaActorMayRead() {
    var visible = trigger("readable");
    var hidden = trigger("hidden");
    when(store.candidates("tenant", null, null, null)).thenReturn(List.of(visible, hidden));
    when(definitions.canRead(any(), argThat(access -> access != null && access.target().id().equals("readable"))))
        .thenAnswer(call -> {
          SubjectContext actor = call.getArgument(0);
          assertEquals("admin", actor.identity().userId());
          assertSame(subject.roles(), actor.roles());
          return true;
        });

    var result = (JsonNode) reads.triggerPanelCount().handler().read(subject, Map.of());
    assertEquals(1, result.get("total").asInt());
    verifyNoInteractions(identity);
    verify(definitions, never()).subject(any());
  }

  @Test
  void statusUsesReadablePausesAndTheJavaActorsOwnCredentialsIndependently() {
    var paused = trigger("paused");
    var unpaused = trigger("unpaused");
    when(paused.enabled()).thenReturn(true);
    when(paused.pause()).thenReturn(new TaskStore.Failure("credential_invalid", "Expired"));
    when(store.candidates("tenant", null, null, null)).thenReturn(List.of(paused, unpaused));
    when(definitions.canRead(any(), any())).thenAnswer(call -> {
      SubjectContext actor = call.getArgument(0);
      ObjectAccess access = call.getArgument(1);
      assertEquals("tenant", actor.identity().domainId());
      assertSame(subject.roles(), actor.roles());
      return "admin".equals(actor.identity().userId()) && "paused".equals(access.target().id());
    });
    when(store.executedBy("tenant", "admin")).thenReturn(List.of(unpaused));
    when(credentials.hasValidKey("tenant", "admin")).thenReturn(true);
    when(store.executedBy("tenant", "executor")).thenReturn(List.of(paused));
    var db = mock(JdbcTemplate.class);
    when(db.queryForObject(anyString(), eq(String.class), eq("schedules")))
        .thenReturn("""
            {"en":"Registered English name","zh-CN":"登记的中文名"}
            """);
    var applications = new ApplicationCatalog(db, null, null, "{}", null, null, null);
    var handler = reads.triggerPanelStatus(applications).handler();

    var previousLocale = LocaleContextHolder.getLocaleContext();
    try {
      LocaleContextHolder.setLocale(Locale.ENGLISH);
      assertEquals(object("primaryKey", "schedules-status", "label", "Registered English name", "fields", object(),
          "outputs", object("hasCredentialPaused", true, "credentialStatus", "valid")), handler.read(subject, Map.of()));
      LocaleContextHolder.setLocale(Locale.SIMPLIFIED_CHINESE);
      assertEquals(object("primaryKey", "schedules-status", "label", "登记的中文名", "fields", object(),
          "outputs", object("hasCredentialPaused", false, "credentialStatus", "renewal-required")),
          handler.read(subject.withJavaUserId("executor"), Map.of()));
    } finally {
      LocaleContextHolder.setLocaleContext(previousLocale);
    }
    verifyNoInteractions(identity);
  }

  @Test
  void countsAndPanelRowsUseTheSameAttentionWithExistingVisibilityAndFilter() {
    var paused = trigger("paused");
    var recent = trigger("recent");
    var hidden = trigger("hidden");
    for (var task : List.of(paused, recent)) {
      when(task.summary()).thenReturn(array());
      when(task.executor()).thenReturn("admin");
      when(task.updatedAt()).thenReturn(Instant.EPOCH);
    }
    when(recent.executor()).thenReturn("member-no-name");
    var frequency = object("kind", "daily", "time", "09:00");
    when(paused.definition()).thenReturn(new TaskDefinition("paused", null,
        object("source", object("kind", "schedule"),
            "activation", object("kind", "workflow", "id", "wf", "inputs", object())),
        null, frequency, "UTC", null, null, "workflow", "wf"));
    when(recent.definition()).thenReturn(new TaskDefinition("recent", "agents",
        object("source", object("kind", "schedule"),
            "activation", object("kind", "application", "id", "agents", "formRevision", "v1")),
        "v1", frequency, "UTC", null, null, "application", null));
    when(paused.pause()).thenReturn(new TaskStore.Failure("credential_invalid", "Expired"));
    when(store.candidates("tenant", null, null, null)).thenReturn(List.of(paused, recent, hidden));
    when(store.candidates("tenant", null, null, Trigger.PUBLISHED)).thenReturn(List.of(paused, recent, hidden));
    when(definitions.canRead(argThat(actor -> actor.identity().userId().equals("admin")),
        argThat(access -> !access.target().id().equals("hidden")))).thenReturn(true);
    var activeId = UUID.randomUUID();
    var completed = mock(TaskStore.Run.class);
    when(completed.status()).thenReturn("completed");
    when(completed.summaryView("admin")).thenReturn(object("status", "completed"));
    when(store.runViews(List.of("paused", "recent"), "admin")).thenReturn(List.of(
        new TaskStore.RunViews("paused", activeId, null, null, null),
        new TaskStore.RunViews("recent", null, null, null, completed)));
    when(capabilities.names("tenant", List.of(paused, recent))).thenReturn(new TriggerCapabilities.Names(Map.of(), Map.of()));
    when(principalNames.principalNames("tenant", Set.of("admin", "member-no-name"))).thenReturn(Map.of("admin", "Administrator"));

    var catalogue = reads.triggerPanelCatalogue(principalNames).handler();
    var rows = JSON.valueToTree(catalogue.read(subject, Map.of("status", Trigger.PUBLISHED)));
    assertEquals("paused", rows.at("/0/task/id").asText());
    assertEquals(object("isRunning", true, "needsIntervention", true, "attentionGroup", "issues"), rows.at("/0/attention"));
    assertEquals("Administrator", rows.at("/0/task/executorName").asText());
    assertEquals("member-no-name", rows.at("/1/task/executorName").asText());
    assertEquals("results", rows.at("/1/attention/attentionGroup").asText());
    when(store.runViews(List.of("recent"), "admin"))
        .thenReturn(List.of(new TaskStore.RunViews("recent", null, null, null, completed)));
    when(capabilities.names("tenant", List.of(recent))).thenReturn(new TriggerCapabilities.Names(Map.of(), Map.of()));
    var selected = JSON.valueToTree(catalogue.read(subject, Map.of(
        "scope", "agents", "workspace", "agent", "selectedTask", "recent", "workspaceAgent", "another-agent")));
    assertEquals(1, selected.size());
    assertEquals("recent", selected.at("/0/task/id").asText());
    var lang = mock(LangService.class);
    when(lang.get(anyString(), anyString())).thenAnswer(call -> call.getArgument(1));
    var counts = reads.triggerPanelCounts(lang).handler();
    assertEquals(array().add(object("key", "issues", "label", "platformSchedules.attention.issues", "count", 1L))
        .add(object("key", "results", "label", "platformSchedules.attention.results", "count", 1L))
        .add(object("key", "running", "label", "platformSchedules.attention.running", "count", 0L)),
        counts.read(subject, Map.of("by", "attention")));
    var kinds = (JsonNode) counts.read(subject, Map.of());
    assertEquals(2, kinds.at("/0/count").asInt());
    assertEquals(1, kinds.at("/1/count").asInt());
    assertEquals(0, kinds.at("/2/count").asInt());
    assertEquals(1, kinds.at("/3/count").asInt());
  }

  @Test
  void reportsFrequencyBoundsFromTheSameRuleOnDraftAndStandaloneRest() throws Exception {
    var schedules = mock(PlatformTasks.class);
    when(schedules.create(any(), any(), anyString(), anyBoolean())).thenAnswer(call ->
        TaskDefinition.input(call.getArgument(1), "UTC", false));
    var lang = mock(LangService.class);
    when(lang.get("en", "platformSchedules.frequency.aboveMaximum"))
        .thenReturn("Number must be less than or equal to {limit}");
    when(lang.get("zh-CN", "platformSchedules.frequency.belowMinimum"))
        .thenReturn("数字必须大于或等于 {limit}");
    var http = MockMvcBuilders.standaloneSetup(new PlatformTaskController(schedules, lang)).build();

    var draftTasks = mock(PlatformTasks.class);
    when(draftTasks.panelCreateForm()).thenAnswer(call -> object("timeZone", "UTC"));
    var formReader = new TriggerPanelReads(draftTasks).triggerPanelCreateForm(lang).handler();
    var published = (JsonNode) formReader.read(subject, Map.of());
    var frequencySchema = published.path("frequencyValueSchema");
    var baseline = parse("""
        {
        "anyOf": [
          {"type": "object", "properties": {
              "kind": {"type": "string", "const": "interval"},
              "every": {"type": "integer", "minimum": 1, "maximum": 1000},
              "unit": {"type": "string", "enum": ["minute", "hour", "day"]}
            }, "required": ["kind", "every", "unit"], "additionalProperties": false},
          {"type": "object", "properties": {
              "kind": {"type": "string", "const": "daily"},
              "time": {"type": "string", "pattern": "^([01]\\\\d|2[0-3]):[0-5]\\\\d$"}
            }, "required": ["kind", "time"], "additionalProperties": false},
          {"type": "object", "properties": {
              "kind": {"type": "string", "const": "weekly"},
              "weekday": {"type": "integer", "minimum": 1, "maximum": 7},
              "time": {"$ref": "#/anyOf/1/properties/time"}
            }, "required": ["kind", "weekday", "time"], "additionalProperties": false},
          {"type": "object", "properties": {
              "kind": {"type": "string", "const": "monthly"},
              "day": {"type": "integer", "minimum": 1, "maximum": 31},
              "time": {"$ref": "#/anyOf/1/properties/time"}
            }, "required": ["kind", "day", "time"], "additionalProperties": false},
          {"type": "object", "properties": {
              "kind": {"type": "string", "const": "cron"},
              "expression": {"type": "string", "minLength": 1}
            }, "required": ["kind", "expression"], "additionalProperties": false},
          {"type": "object", "properties": {
              "kind": {"type": "string", "const": "event"}
            }, "required": ["kind"], "additionalProperties": false}
        ],
        "$schema": "http://json-schema.org/draft-07/schema#"
        }
        """);
    assertEquals(baseline.toString(), frequencySchema.toString());
    var every = frequencySchema.at("/anyOf/0/properties/every");
    assertEquals(1, every.path("minimum").intValue());
    assertEquals(1000, every.path("maximum").intValue());
    for (int accepted : List.of(every.path("minimum").intValue(), every.path("maximum").intValue())) {
      var form = (JsonNode) formReader.read(subject, Map.of("frequency",
          Map.of("kind", "interval", "every", accepted, "unit", "hour")));
      assertTrue(form.path("frequencyErrors").isEmpty());
      TaskDefinition.input(intervalDraft(accepted), "UTC", false);
    }
    for (var violation : List.of(
        new FrequencyCase(1001, Locale.ENGLISH, "Number must be less than or equal to 1000"),
        new FrequencyCase(1e21, Locale.ENGLISH, "Number must be less than or equal to 1000"),
        new FrequencyCase(0, Locale.SIMPLIFIED_CHINESE, "数字必须大于或等于 1"))) {
      var form = (JsonNode) formReader.read(subject, Map.of("frequency",
          Map.of("kind", "interval", "every", violation.every(), "unit", "hour")));
      assertEquals("every", form.at("/frequencyErrors/0").asText());
      http.perform(post("/platform/triggers").locale(violation.locale()).header("Idempotency-Key", UUID.randomUUID())
              .contentType(MediaType.APPLICATION_JSON).content(intervalDraft(violation.every()).toString()))
          .andExpect(status().isBadRequest())
          .andExpect(jsonPath("$.error.code").value("INVALID_REQUEST"))
          .andExpect(jsonPath("$.error.message").value("Invalid every"))
          .andExpect(jsonPath("$.error.fields[0].field").value("/frequency/every"))
          .andExpect(jsonPath("$.error.fields[0].code").value("invalid_number"))
          .andExpect(jsonPath("$.error.fields[0].message").value(violation.message()));
    }
  }

  private record FrequencyCase(Number every, Locale locale, String message) {}

  private static JsonNode intervalDraft(Number every) {
    return object("title", "Report", "notifyEmail", null,
        "content", object(
            "source", object("kind", "schedule"),
            "activation", object("kind", "workflow", "id", "workflow", "inputs", object())),
        "frequency", object("kind", "interval", "every", every, "unit", "hour"));
  }

  @Test
  void masksAnotherExecutorsRunEvenForAReadableDefinition() {
    var id = UUID.randomUUID();
    var readable = trigger("readable");
    when(store.get("readable", false)).thenReturn(readable);
    when(definitions.canRead(any(), any())).thenReturn(true);
    var run = mock(TaskStore.Run.class);
    var snapshot = mock(TaskStore.Snapshot.class);
    when(store.run(id)).thenReturn(run);
    when(run.taskId()).thenReturn("readable");
    when(run.snapshot()).thenReturn(snapshot);
    when(snapshot.domainId()).thenReturn("tenant");
    when(snapshot.executorId()).thenReturn("someone-else");

    var failure = assertThrows(ScheduleException.class, () -> reads.triggerPanelRunRecord((language, key) -> key)
        .handler().read(subject, Map.of("primaryKey", "readable", "runId", id.toString())));
    assertEquals("TASK_NOT_FOUND", failure.code);
    verifyNoInteractions(identity);
  }

  @Test
  void runRecordsRereadOnlyVisibleRunningRowsAndPreserveTheHistoryCursor() {
    var task = trigger("readable");
    when(store.get("readable", false)).thenReturn(task);
    when(definitions.canRead(any(), any())).thenReturn(true);
    var running = run(task, "running", "admin");
    var earlier = IntStream.range(0, 20).mapToObj(index -> run(task, "completed", "admin")).toList();
    var firstPage = new java.util.ArrayList<TaskStore.Run>();
    firstPage.add(running);
    firstPage.addAll(earlier);
    var last = earlier.get(18);
    when(store.history(task, "admin", null, null, 21)).thenReturn(firstPage);
    when(store.run(last.id())).thenReturn(last);
    when(store.history(task, "admin", last.startedAt(), last.id(), 21)).thenReturn(List.of(earlier.getLast()));
    var history = reads.triggerPanelRunRecords((language, key) -> key).handler();

    var active = assertInstanceOf(ValueResult.class, history.read(subject, Map.of("primaryKey", task.id())));
    assertEquals(5000, active.rereadAfterMs());
    assertNull(active.sourceObjectTypes());
    var page = (JsonNode) active.payload();
    assertEquals(20, page.get("rows").size());
    assertEquals(last.id().toString(), page.get("nextCursor").asText());
    assertEquals("running", page.at("/rows/0/outputs/status").asText());
    var older = assertInstanceOf(JsonNode.class, history.read(subject,
        Map.of("primaryKey", task.id(), "cursor", last.id().toString())));
    assertEquals(earlier.getLast().id().toString(), older.at("/rows/0/primaryKey").asText());
    assertFalse(older.has("nextCursor"));
  }

  @Test
  void runRecordKeepsTheRequestedRunAndOnlyPollsUntilItsOwnTerminalAnswer() {
    var task = trigger("readable");
    when(store.get("readable", false)).thenReturn(task);
    when(definitions.canRead(any(), any())).thenReturn(true);
    when(task.executor()).thenReturn("other");
    when(task.definition()).thenReturn(runDefinition());
    when(task.pause()).thenReturn(new TaskStore.Failure("credential_invalid", "Private pause reason"));
    var active = run(task, "running", "admin");
    var completed = run(task, "completed", "admin");
    when(store.history(task, "admin", null, null, 2)).thenReturn(List.of(active), List.of());
    when(store.run(completed.id())).thenReturn(completed);
    var record = reads.triggerPanelRunRecord((language, key) -> key).handler();

    var current = assertInstanceOf(ValueResult.class, record.read(subject, Map.of("primaryKey", task.id())));
    assertEquals(5000, current.rereadAfterMs());
    assertEquals("The trigger is paused", ((JsonNode) current.payload()).at("/fields/pauseMessage").asText());
    var focused = assertInstanceOf(JsonNode.class, record.read(subject,
        Map.of("primaryKey", task.id(), "runId", completed.id().toString())));
    assertEquals(completed.id().toString(), focused.get("primaryKey").asText());
    assertEquals("platformSchedules.runStatus.completed", focused.at("/fields/status").asText());
    assertEquals("Earlier result\n\nSecond paragraph", focused.at("/fields/result").asText());
    assertEquals("/agents/chat?sessionId=old", focused.at("/outputs/resultPath").asText());
    assertEquals(object("kind", "json", "value", completed.resultLink()), focused.at("/fields/resultLink"));
    assertEquals(object("kind", "reference", "className", "platform:AgentSession", "primaryKey", "old",
        "label", "platformSchedules.card.viewResult"), focused.at("/fields/resultObject"));
    assertTrue(focused.at("/fields/pauseMessage").isMissingNode());

    var empty = assertInstanceOf(JsonNode.class, record.read(subject, Map.of("primaryKey", task.id())));
    assertEquals("UTC", empty.at("/fields/timeZone").asText());
    assertEquals("The trigger is paused", empty.at("/fields/pauseMessage").asText());
    assertFalse(empty.at("/outputs/isRunning").asBoolean());
  }

  private static TaskDefinition runDefinition() {
    return new TaskDefinition("Schedule", null,
        object("source", object("kind", "schedule"),
            "activation", object("kind", "workflow", "id", "workflow", "inputs", object())),
        null, object(), "UTC", null, null, "workflow", "workflow");
  }

  private static TaskStore.Run run(Trigger task, String status, String executor) {
    var started = Instant.parse("2026-11-29T00:00:00Z");
    return new TaskStore.Run(UUID.randomUUID(), task.id(),
        new TaskStore.Snapshot("tenant", "admin", runDefinition(), array(), "en", 1, executor, 1, null),
        "manual", status, null, started, null, null, null, null,
        object("appId", "agents", "path", "/agents/chat?sessionId=old",
            "object", object("className", "platform:AgentSession", "primaryKey", "old")),
        "Summary", object("workflowRunId", "workflow-run"), null, "# Earlier **result**\n\nSecond paragraph", 4599L);
  }

  @Test
  void formsReadStoredTriggersAndResolveEditAndTargetsForTheSameActor() {
    var task = trigger("editable");
    when(task.definition()).thenReturn(new TaskDefinition("Saved", "agents",
        object("source", object("kind", "schedule"),
            "activation", object("kind", "application", "id", "agents", "formRevision", "v1")),
        "v1", object("kind", "daily", "time", "09:00"), "UTC", null, null, "application", null));
    when(store.get("editable", false)).thenReturn(task);
    when(store.runViews(List.of("editable"), "admin")).thenReturn(
        List.of(new TaskStore.RunViews("editable", null, null, null, null)));
    when(capabilities.names("tenant", List.of(task))).thenReturn(new TriggerCapabilities.Names(Map.of(), Map.of()));
    when(definitions.canRead(any(), any())).thenReturn(true);
    when(definitions.decide(any(), argThat(request -> request instanceof ObjectAccess access
        && access.verb() == Verb.EDIT && access.target().id().equals("editable"))))
        .thenReturn(new Decision(false, "OBJECT_FORBIDDEN", "Edit refused"));
    var targets = object("actions", array(), "workflows", array());
    when(capabilities.targets(argThat(actor -> actor.identity().userId().equals("admin")
        && actor.identity().domainId().equals("tenant") && actor.roles() == subject.roles()))).thenReturn(targets);

    var result = (JsonNode) reads.triggerPanelForm(mock(LangService.class)).handler().read(subject, Map.of("primaryKey", "editable"));
    assertEquals("agents", result.at("/task/appId").asText());
    assertEquals("Edit refused", result.at("/edit/reason").asText());
    assertSame(targets, reads.triggerPanelTargets().handler().read(subject, Map.of()));
    verifyNoInteractions(identity);
    verify(definitions, never()).subject(any());
  }

  @Test
  void incomingTriggersPutTheFailedRunFirstForOneEdgePages() {
    var earlier = trigger("earlier");
    var failed = trigger("failed");
    when(earlier.nextRunAt()).thenReturn(Instant.parse("2026-11-27T03:00:00Z"));
    when(failed.nextRunAt()).thenReturn(Instant.parse("2026-11-27T04:00:00Z"));
    for (var task : List.of(earlier, failed)) {
      var id = task.id();
      when(task.definition()).thenReturn(new TaskDefinition(id, null,
          object("source", object("kind", "schedule"),
              "activation", object("kind", "workflow", "id", "wf-1", "inputs", object())),
          null, object("kind", "daily", "time", "09:00"), "UTC", null, null, "workflow", "wf-1"));
    }
    when(store.ontologyIncoming("tenant", "workflow", "wf-1")).thenReturn(List.of(earlier, failed));
    when(definitions.canRead(any(), any())).thenReturn(true);
    when(store.lastRunStatuses(List.of("earlier", "failed")))
        .thenReturn(Map.of("earlier", "completed", "failed", "failed"));

    JsonNode rows = JSON.valueToTree(reads.ontologyIncomingWorkflowTriggers().handler().read(subject, Map.of(
        "className", "platform:Workflow", "primaryKey", "wf-1",
        "from", "platform:Trigger", "to", "platform:Workflow", "direction", "incoming")));
    assertEquals("failed", rows.at("/0/id").asText());
    assertEquals("earlier", rows.at("/1/id").asText());
  }

  @Test
  void searchesMembersInTheVerifiedDomainAndSlicesTheDirectoryOrder() {
    var directory = mock(IdentityPrincipalDirectory.class);
    var handler = reads.triggerMemberOptions(directory).handler();
    when(directory.searchPrincipals("tenant", "Kai", 50))
        .thenReturn(List.of(new PrincipalOption("member-k", "Kai")));
    var defaults = (JsonNode) handler.read(subject, Map.of("keyword", "\u2003Kai "));
    assertEquals(object("options", List.of(
        object("primaryKey", "member-k", "value", "member-k", "label", "Kai", "description", "member-k"))), defaults);

    var candidates = IntStream.range(0, 100)
        .mapToObj(index -> new PrincipalOption("member-" + (99 - index), "Member " + (99 - index))).toList();
    when(directory.searchPrincipals("tenant", "", 100)).thenReturn(candidates);
    var page = (JsonNode) handler.read(subject, Map.of("page", Map.of("number", 3, "size", 40)));
    assertEquals(20, page.get("options").size());
    assertEquals("member-19", page.at("/options/0/value").asText());
    assertEquals("member-0", page.at("/options/19/value").asText());
  }

  @Test
  void resolvesHeldMemberIdsByExactMatchInInputOrderIncludingUnavailableDuplicates() {
    var directory = mock(IdentityPrincipalDirectory.class);
    var langService = mock(LangService.class);
    var handler = reads.triggerMemberResolve(directory, langService).handler();
    var jordan = new PrincipalOption("member-jordan", "Jordan");
    var partial = new PrincipalOption("member-jordan-other", "Other Jordan");
    var inactive = "member-disabled";
    when(directory.searchPrincipals("tenant", inactive, 100)).thenReturn(List.of(jordan));
    when(directory.searchPrincipals("tenant", jordan.id(), 100)).thenReturn(List.of(partial, jordan));
    when(langService.get(LocaleContextHolder.getLocale().toLanguageTag(), "platformSchedules.form.memberUnavailable"))
        .thenReturn("Localized reason");

    assertEquals(object("options", array()), handler.read(subject, Map.of("values", List.of())));
    for (var invalid : List.of("", 123)) {
      var failure = assertThrows(OwnerRefusal.class,
          () -> handler.read(subject, Map.of("values", List.of(jordan.id(), invalid))));
      assertEquals("PANEL_READ_INPUT_INVALID", failure.code());
    }
    verifyNoInteractions(directory);

    var held = handler.read(subject, Map.of("values", List.of(inactive, jordan.id(), inactive)));
    var unavailable = object("primaryKey", inactive, "value", inactive, "label", inactive,
        "unavailable", object("reason", "Localized reason"));
    assertEquals(object("options", List.of(unavailable,
        object("primaryKey", jordan.id(), "value", jordan.id(), "label", jordan.name(), "description", jordan.id()),
        unavailable)), held);
    verify(directory).searchPrincipals("tenant", inactive, 100);
    verify(directory).searchPrincipals("tenant", jordan.id(), 100);
    verifyNoMoreInteractions(directory);
  }

  private static Trigger trigger(String id) {
    var task = mock(Trigger.class);
    when(task.id()).thenReturn(id);
    when(task.domain()).thenReturn("tenant");
    when(task.creator()).thenReturn("admin");
    when(task.coauthors()).thenReturn(List.of());
    when(task.status()).thenReturn(Trigger.PUBLISHED);
    return task;
  }
}
