package io.ontomato.dataengine.schedules;

import static io.ontomato.dataengine.schedules.ScheduleJson.*;
import static io.ontomato.dataengine.service.authorization.AuthorizationService.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import com.fasterxml.jackson.databind.JsonNode;
import io.ontomato.dataengine.applications.ApplicationCatalog;
import io.ontomato.dataengine.bean.trigger.Trigger;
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

class TriggerPanelReadsTest {
  private final TaskStore store = mock(TaskStore.class);
  private final IdentityService identity = mock(IdentityService.class);
  private final UserCredentials credentials = mock(UserCredentials.class);
  private final CapabilityDefinitions definitions = mock(CapabilityDefinitions.class);
  private final TriggerCapabilities capabilities = mock(TriggerCapabilities.class);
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

    var failure = assertThrows(ScheduleException.class, () -> reads.triggerPanelRunRecord()
        .handler().read(subject, Map.of("primaryKey", "readable", "runId", id.toString())));
    assertEquals("TASK_NOT_FOUND", failure.code);
    verifyNoInteractions(identity);
  }

  @Test
  void formsReadStoredTriggersAndResolveEditAndTargetsForTheSameActor() {
    var task = trigger("editable");
    when(task.definition()).thenReturn(new TaskDefinition("Saved", "agents", object(), null,
        object("kind", "daily", "time", "09:00"), "UTC", null, null, "application", null));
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

    var result = (JsonNode) reads.triggerPanelForm().handler().read(subject, Map.of("primaryKey", "editable"));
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
      when(task.definition()).thenReturn(new TaskDefinition(id, null, object(), null,
          object("kind", "daily", "time", "09:00"), "UTC", null, null, "workflow", "wf-1"));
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
