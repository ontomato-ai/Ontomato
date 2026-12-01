<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  AgentChat as ShellAgentChat,
  servePageComposerKey,
  usePanelChatHost,
  writtenText,
  type AgentArtifactTarget,
  type AgentHostAgent,
  type AgentRunComplete,
  type ArtifactActionsSlotScope,
  type ArtifactLinkSlotScope,
  type ArtifactRendererOverride,
  type ArtifactSlotScope,
  type ComposerEntry,
  type ConversationInputRun,
  type MessageActionContext,
  type PageComposerExpand,
  type ShellFeedbackPort,
  type ShellLabels,
} from "@ontomato/agent-shell-ui";
import type { AgentHostSession } from "@ontomato/contracts/agent-host";
import { panelOperationConfirmationResultSchema } from "@ontomato/contracts/panel-agent";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { DefaultAgent } from "@ontomato/contracts/default-agent";
import { CLOSED_TARGET, carriedTargetIn, fileContextLine, pageContextLine, samePageAddress } from "@ontomato/contracts/page-context";
import { panelRecordListSchema } from "@ontomato/contracts/panel-read-values";
import { useShellLabels } from "@ontomato/workbench-ui/composables/useShellLabels";
import { panelContextKey } from "../panel/context";
import { observePanelInvocation, type PanelWriteResult } from "../panel/instance";
import { panelMemberKey, useMemberData, useMemberOutput, useMemberParam, useMemberRead } from "../panel/member";
import { memberReadError, usePanelAgentConversation } from "./usePanelAgentConversation";

import { agentSessionRunArtifactsShape } from "@ontomato/contracts/agent-session-read-values";
import AgentResultActions from "./AgentResultActions.vue";
import { replyResultPaths } from "./result-actions";

const props = withDefaults(
  defineProps<{
    /** Show the built-in header bar (session/agent title, header actions and New chat action). */
    showHeader?: boolean;
    /** Offer dashboard, PPT and PDF actions for reply result files. */
    resultActions?: boolean;
    /** Optional panel message key (`content.messages`) overriding the input placeholder. */
    placeholderKey?: string;
    /** Direct input placeholder; takes precedence over `placeholderKey`. */
    placeholder?: string;
    /** Active conversation session ID; bind via `state: { sessionId: "..." }` to persist or deep-link a session. */
    sessionId?: string | null;
    /** When supplied, the session address must belong to this application before opening. */
    sessionApplicationId?: string;
    /** Active agent ID override; overrides the declared target and follows cross-agent sessions. */
    agentId?: string | null;
    /** Request an agent by kind from the registered candidates when no agentId is supplied. */
    agentKind?: string | null;
    /** Active artifact target selected from conversation cards; bind with `AgentArtifactPreview`. */
    artifact?: AgentArtifactTarget | null;
    sessionContext?: Record<string, RuntimeJsonValue>;
    /** The unsent text, when the member binds it to panel state. */
    draft?: string;
    collapsed?: boolean;
    greeting?: string;
    greetingKey?: string;
    description?: string;
    descriptionKey?: string;
    /** Predicate selecting user messages rendered through the `#input` slot instead of the default bubble. */
    customInput?: (text: string) => boolean;
    /** Custom artifact renderers overriding shell defaults inside inline conversation artifacts. */
    artifactRenderers?: readonly ArtifactRendererOverride[];
    /** Predicate suppressing Markdown artifact cards already rendered inline by the host (e.g. custom input cards). */
    inlineArtifactAlreadyShown?: (runId: string, path: string) => boolean;
    /** Localized shell labels override. */
    labels?: ShellLabels;
    /** Optional message feedback port. */
    feedback?: ShellFeedbackPort;
  }>(),
  {
    showHeader: true,
    resultActions: false,
    collapsed: false,
    placeholderKey: undefined,
    sessionId: null,
    agentId: null,
    agentKind: null,
    artifact: null,
    customInput: undefined,
    artifactRenderers: undefined,
    inlineArtifactAlreadyShown: undefined,
    labels: undefined,
    feedback: undefined,
  },
);

const emit = defineEmits<{
  /** Emitted when a session is created, opened, or reset to `null`. */
  "update:sessionId": [id: string | null];
  /** Emitted when opening a historical session reveals it belongs to another agent. */
  "update:agentId": [id: string];
  /** Emitted when the reader opens an artifact card or an open artifact receives its title. */
  "update:artifact": [target: AgentArtifactTarget | null];
  "update:draft": [value: string];
  /** Emitted when a run settles, carrying persisted run artifacts when available. */
  runComplete: [payload: AgentRunComplete];
  /** Emitted when loading the agent, reading run artifacts, or running a turn fails. */
  error: [message: string];
  /** Emitted when the reader expands a collapsed conversation surface. */
  expand: [];
  /** Emitted after a sibling `ConversationEntry` activates this chat. */
  entryTriggered: [payload: { slot?: string; submit?: boolean; newSession?: boolean; sessionId?: string | null }];
}>();

defineSlots<{
  /** Actions rendered beside the built-in header title with current session metadata and initial instruction reader. */
  "header-actions"?(scope: {
    sessionId: string | null;
    agentId: string | null;
    title: string | undefined;
    origin: AgentHostSession["origin"];
    hasInitialInstruction: boolean;
    initialInstruction: () => Promise<string>;
  }): unknown;
  /** Custom welcome block above the composer when no session has started yet (keeps the composer). */
  welcome?(scope: { agent: AgentHostAgent | null }): unknown;
  /** Full empty-state replacement when no session has started yet (omits the composer). */
  "conversation-empty"?(): unknown;
  /** Custom rendering for user messages matched by `customInput`. */
  input?(scope: {
    inputId: string | null;
    text: string;
    queued: boolean;
    run: ConversationInputRun | null;
    preparationFailed: boolean;
  }): unknown;
  /** Context strip rendered directly above the composer. */
  "composer-context"?(): unknown;
  /** Custom actions rendered in the reply footer alongside copy and feedback actions. */
  "message-actions"?(scope: MessageActionContext): unknown;
  /** Custom Markdown artifact card renderer with fallback component and props. */
  "artifact-link"?(scope: ArtifactLinkSlotScope): unknown;
  /** Custom inline artifact body renderer with fallback component and props. */
  artifact?(scope: ArtifactSlotScope): unknown;
  /** Custom actions rendered in inline artifact headers. */
  "artifact-actions"?(scope: ArtifactActionsSlotScope): unknown;
}>();


const { t } = useI18n();
const panel = inject(panelContextKey, null);
const member = inject(panelMemberKey, null)?.();
const chatHost = usePanelChatHost();
const defaultLabels = useShellLabels();
const hostArtifactActions = computed(() => chatHost?.artifactActions ?? null);
const serve = inject(servePageComposerKey, null);
const currentArtifact = shallowRef<AgentArtifactTarget | null>(props.artifact);
const artifactPort = chatHost?.artifacts;
const activeFeedback = computed(() => props.feedback ?? chatHost?.feedback);

const hasReads = member && ["candidates", "history", "reply", "taskSnapshot", "taskProcess", "runArtifacts"]
  .every(name => Object.hasOwn(member.projection.data, name));
const candidateData = hasReads ? useMemberData("candidates") : null;
const resultArtifactRead = hasReads ? useMemberRead("runArtifacts") : null;
async function readResultArtifacts(runId: string, text: string, sessionId: string): Promise<RuntimeArtifact[]> {
  if (artifactPort) {
    const resolved = await Promise.allSettled(replyResultPaths(text)
      .map(path => artifactPort.resolveArtifact(sessionId, runId, path)));
    return resolved.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  }
  if (!resultArtifactRead) return [];
  const result = await resultArtifactRead({ runId });
  if (result.status !== "ready") throw new Error(memberReadError(result, effectiveLabels.value.loadFailed));
  return agentSessionRunArtifactsShape.schema.parse(result.value);
}

const draftBinding = member && (Object.hasOwn(member.projection.inputs, "draft") || Object.hasOwn(member.projection.outputs, "draft"))
  ? useMemberParam("draft")
  : null;
const incomingDraft = computed(() => {
  const value = draftBinding?.value.value;
  return typeof value === "string" ? value : props.draft ?? "";
});
const draftText = ref(incomingDraft.value);
let draftRevision = 0;
let draftScopeRevision = 0;
let createdSessionForDraft: string | null = null;

function setDraft(value: string, publish = true) {
  if (value === draftText.value) return;
  draftText.value = value;
  draftRevision++;
  if (!publish) return;
  if (draftBinding && draftBinding.value.value !== value) void draftBinding.set(value);
  emit("update:draft", value);
}

const composerDraft = computed({ get: () => draftText.value, set: value => setDraft(value) });

/** Only the still-empty draft of the same submission can be restored. */
function takeDraft(message: string) {
  const previous = draftText.value || message;
  setDraft("");
  const revision = draftRevision;
  return () => {
    if (revision === draftRevision && (!draftBinding || draftBinding.value.value === "")) setDraft(previous);
  };
}
const candidates = computed(() => {
  const answer = candidateData?.value;
  return answer?.status === "ready" ? panelRecordListSchema.safeParse(answer.value) : null;
});
const agents = computed<AgentHostAgent[]>(() => (candidates.value?.data ?? []).map(row => ({
  id: row.primaryKey,
  name: row.label,
  description: row.subtitle ?? "",
  icon: typeof row.fields.icon === "string" ? row.fields.icon || null : null,
  enabled: true,
  applicationId: typeof row.outputs?.applicationId === "string" ? row.outputs.applicationId : null,
  ...(typeof row.outputs?.kind === "string" ? { kind: row.outputs.kind } : {}),
})));
const agentRequest = computed<DefaultAgent | null>(() => {
  if (props.agentId) return { kind: "id", id: props.agentId };
  return props.agentKind ? { kind: "preset", agentKind: props.agentKind } : null;
});
function matchingAgent(target: DefaultAgent) {
  return agents.value.find(agent => target.kind === "id" ? agent.id === target.id : agent.kind === target.agentKind) ?? null;
}

function writeOutput(name: string, value: RuntimeJsonValue) {
  if (panel && member && !member.scoped) void panel.instance.output(member.key, name, value);
}

const chat: ReturnType<typeof usePanelAgentConversation> | null = hasReads ? usePanelAgentConversation({
  agentId: () => activeAgent.value?.id ?? null,
  createInput: () => props.sessionContext ? { context: props.sessionContext } : {},
  display: () => chatHost?.display?.() ?? null,
  sessionApplicationId: () => props.sessionApplicationId,
  otherApplication: () => t("assistant.sessionOtherApplication"),
  loadFailed: () => t("assistant.loadFailed"),
  error: message => emit("error", message),
  complete: payload => emit("runComplete", payload),
  sessionChanged(id) {
    writeOutput("sessionId", id);
    emit("update:sessionId", id);
  },
  sessionRevoked(id) {
    if (currentArtifact.value?.sessionId === id) handleArtifactUpdate(null);
  },
}) : null;
type ShellProps = InstanceType<typeof ShellAgentChat>["$props"];
const model = computed<NonNullable<ShellProps["conversation"]> | null>(() => chat?.conversation.value ?? null);
const currentSessionId = computed(() => chat?.sessionId.value ?? null);
const currentSession = computed(() => model.value?.session ?? null);
const entry = shallowRef<ComposerEntry | null>(null);
const historyAgentId = computed(() => currentSession.value?.agentId ?? null);
const requestedAgentId = computed(() => {
  const request = agentRequest.value;
  if (props.sessionApplicationId === undefined && request) {
    return request.kind === "id" ? request.id : matchingAgent(request)?.id ?? null;
  }
  return chat?.agentTargetId.value ?? null;
});
const draftAgentId = computed(() => historyAgentId.value ?? requestedAgentId.value);
watch([draftAgentId, currentSessionId, incomingDraft], ([agent, session, text], [previousAgent, previousSession, previousText]) => {
  // The first accepted creation rebinds this same submission. A reader-opened session starts with its own draft.
  const firstCreation = previousSession === null && session !== null
    && (model.value?.sending || session === createdSessionForDraft);
  const changedScope = (previousAgent !== null && agent !== previousAgent) || (session !== previousSession && !firstCreation);
  if (changedScope || session !== previousSession) createdSessionForDraft = null;
  if (changedScope) {
    draftScopeRevision++;
    draftRevision++;
    if (text === previousText) {
      setDraft("");
      return;
    }
  }
  setDraft(text, false);
});
const activeAgent = computed(() => {
  const id = historyAgentId.value ?? requestedAgentId.value;
  const target = member?.projection.conversationEntry?.target;
  if (id) return agents.value.find(agent => agent.id === id) ?? null;
  if (props.sessionApplicationId === undefined && agentRequest.value) return null;
  const defaultAgent = target?.kind === "page-default"
    ? (chatHost?.defaultAgent ?? { kind: "preset" as const, agentKind: "regular" })
    : target;
  if (!defaultAgent) return null;
  return matchingAgent(defaultAgent);
});
const status = computed(() => {
  if (!chat || !artifactPort || chat.accessDenied.value) return "error";
  if (currentSessionId.value) return "ready";
  const data = candidateData?.value;
  if (data?.status === "error" || candidates.value?.success === false) return "error";
  if (data?.status === "loading" || data?.status === "awaiting") return "loading";
  return activeAgent.value ? "ready" : "forbidden";
});
const loadFailure = computed(() => {
  if (!chat) return "AgentChat requires a registered conversation member";
  if (!artifactPort) return "The panel has no conversation artifact service";
  if (chat.accessDenied.value) return model.value?.loadError || t("assistant.loadFailed");
  const parseError = candidates.value?.error;
  if (parseError) return parseError.message;
  return candidateData ? memberReadError(candidateData.value, t("assistant.loadFailed")) : "";
});

watch(() => props.artifact, next => { currentArtifact.value = next; });
const admission = ref<"loading" | "ready" | "forbidden" | "other-application" | "error" | null>(null);
const agentAdmission = ref<"loading" | "ready" | "forbidden" | "error" | null>(null);
watch([agentRequest, () => candidateData?.value], ([request, data], _old, onCleanup) => {
  if (!chat || props.sessionApplicationId === undefined || !request) { agentAdmission.value = null; return; }
  if (!data || data.status === "loading" || data.status === "awaiting") { agentAdmission.value = "loading"; return; }
  if (data.status === "error") { agentAdmission.value = "error"; return; }
  const selected = matchingAgent(request);
  if (!selected) {
    agentAdmission.value = "forbidden";
    report(t("assistant.agentUnavailable"));
    return;
  }
  const { id } = selected;
  if (chat.agentTargetId.value === id) { agentAdmission.value = "ready"; return; }
  agentAdmission.value = "loading";
  let requested = true;
  onCleanup(() => { requested = false; });
  // Move the existing target only after this placement's authorized candidate read includes it.
  void chat.bindAgent(id).then(bound => {
    if (requested) agentAdmission.value = bound ? "ready" : "error";
  }).catch(reason => {
    if (!requested) return;
    agentAdmission.value = "error";
    report(reason);
  });
}, { immediate: true });
watch(() => [props.sessionId, props.sessionApplicationId] as const, ([next, application], old, onCleanup) => {
  if (!chat) return;
  if (application !== undefined) {
    admission.value = null;
    if (!next || next === currentSessionId.value) return;
    let requested = true;
    onCleanup(() => { requested = false; });
    admission.value = "loading";
    void chat.openSession(next, application, () => requested).then(result => {
      if (!requested || !result) return;
      admission.value = result.status;
      if ("message" in result) report(result.message);
    }).catch(reason => {
      if (!requested) return;
      admission.value = "error";
      report(reason);
    });
    return;
  }
  const previous = old?.[0];
  if (previous === undefined && (next === null || currentSessionId.value)) return;
  if (chat && next !== currentSessionId.value) void chat.bindSession(next).catch(report);
}, { immediate: true });
watch(() => activeAgent.value?.id, id => {
  if (id && chat && !historyAgentId.value && chat.agentTargetId.value !== id) void chat.bindAgent(id).catch(report);
}, { immediate: true });
watch(historyAgentId, id => {
  if (!id || !chat || id === requestedAgentId.value) return;
  void chat.bindAgent(id).catch(report);
  writeOutput("agentId", id);
  emit("update:agentId", id);
});
watch(status, value => {
  if (value === "error" && !chat?.accessDenied.value) emit("error", loadFailure.value);
}, { immediate: true });

const releaseComposerClaim = chat ? chatHost?.claimComposer?.() : undefined;
onBeforeUnmount(() => releaseComposerClaim?.());

function report(reason: unknown) {
  emit("error", reason instanceof Error ? reason.message : String(reason));
}

function translated(key: string | undefined) {
  if (!key || !panel) return undefined;
  const value = panel.t(key);
  return value === key ? undefined : value;
}

const effectiveLabels = computed<ShellLabels>(() => {
  const base = props.labels ?? defaultLabels.value;
  return { ...base, placeholder: props.placeholder ?? translated(props.placeholderKey) ?? base.placeholder };
});
const greeting = computed(() => translated(props.greetingKey) ?? props.greeting);
const description = computed(() => translated(props.descriptionKey) ?? props.description);
const innerBusy = computed(() => model.value?.busy ?? false);
const hasInitialInstruction = computed(() => chat?.hasInitialInstruction.value ?? false);
const headerTitle = computed(() => currentSession.value?.title || activeAgent.value?.name || "");
const headerAgentId = computed(() => historyAgentId.value ?? activeAgent.value?.id ?? null);

function contextPrompts() {
  const labels = effectiveLabels.value;
  return {
    page: labels.pageContext,
    pageAddress: labels.pageContextAddress,
    selection: labels.selectionContext,
    highlight: labels.highlightContext,
    state: labels.stateContext,
    forms: labels.formsContext,
    file: labels.fileContext,
    closed: labels.pageContextClosed,
  };
}

async function readInitialInstruction() {
  const prompts = contextPrompts();
  return await chat?.initialInstruction(text => writtenText(text, prompts).trim()) ?? "";
}

if (chat) {
  useMemberOutput("status", () => admission.value ?? agentAdmission.value ?? status.value);
  useMemberOutput("sessionId", () => currentSessionId.value);
  useMemberOutput("busy", () => innerBusy.value);
  useMemberOutput("cancelRunId", () => chat.cancelRun.value);
}

function handleArtifactUpdate(target: AgentArtifactTarget | null) {
  currentArtifact.value = target;
  writeOutput("artifact", target);
  emit("update:artifact", target);
}

function prefill(text: string) {
  setDraft(text);
  entry.value = { text: null, seq: (entry.value?.seq ?? 0) + 1 };
}

async function reset() {
  if (!chat) return false;
  try {
    if (!await chat.bindSession(null, true)) return false;
    draftScopeRevision++;
    draftRevision++;
    createdSessionForDraft = null;
    prefill("");
    return true;
  } catch (reason) {
    report(reason);
    return false;
  }
}

// Retain the last accepted context only until its message reaches the registered history.
const acceptedContext = shallowRef<{ messageId: string; target: string } | null>(null);
watch(currentSessionId, () => { acceptedContext.value = null; }, { flush: "sync" });

const lastCarriedTarget = computed(() => {
  const records = model.value?.messages ?? [];
  const observed = acceptedContext.value;
  if (observed && !records.some(record => record.id === observed.messageId)) return observed.target;
  return carriedTargetIn(
    records.flatMap(({ message }) => message.role === "user" && typeof message.content === "string" ? [message.content] : []),
    contextPrompts(),
  );
});

const messageContext = computed(() => {
  const display = chatHost?.display?.();
  if (!display) return null;
  const prompts = contextPrompts();
  const previous = lastCarriedTarget.value;
  const page = display.feature.value?.withConversation ? display.pageContext.value : null;
  if (page) {
    const target = samePageAddress(page.url);
    return { target, line: pageContextLine(page, prompts, previous !== target) };
  }
  const shown = display.target.value;
  if (shown?.kind === "artifact") {
    const { title, artifact: { path } } = shown.open;
    const label = title || (path.split("/").at(-1) ?? path);
    return { target: path, line: previous === path ? "" : fileContextLine({ label, path }, prompts.file) };
  }
  if (previous !== null && previous !== CLOSED_TARGET) return { target: CLOSED_TARGET, line: prompts.closed };
  return null;
});

if (chat) useMemberOutput("contextSuffix", () => chat.accessDenied.value ? null : {
  sessionId: currentSessionId.value, suffix: messageContext.value?.line ?? "",
});

async function send(text: string) {
  entry.value = null;
  if (!text.trim()) return currentSessionId.value;
  const restore = takeDraft(text);
  const context = messageContext.value;
  const delivery = await chat?.deliver(context?.line ? `${text}\n\n${context.line}` : text);
  if (!delivery) restore();
  else if (context?.line) acceptedContext.value = { messageId: delivery.messageId, target: context.target };
  return currentSessionId.value;
}

function successfulInvocation(value: unknown) {
  if (!value || typeof value !== "object" || !("decision" in value)) return null;
  const result = panelOperationConfirmationResultSchema.safeParse({
    decision: value.decision,
    ...("response" in value ? { response: value.response } : {}),
  });
  if (!result.success || result.data.decision !== "confirm" || result.data.response.kind !== "dispatched") return null;
  return result.data.response.outcome?.kind === "success" ? result.data.response.outcome.data : null;
}

if (hasReads && panel && member && !member.scoped) {
  const instance = panel.instance;
  const removeCreateObserver = observePanelInvocation(instance, instance.operationIdOf(member.key, "createSession"), () => {
    const scope = draftScopeRevision;
    return result => {
      if (scope !== draftScopeRevision || currentSessionId.value !== null || result.kind !== "returned") return;
      const id = successfulInvocation(result.value)?.sessionId;
      if (typeof id === "string") createdSessionForDraft = id;
    };
  });
  const removeSendObserver = observePanelInvocation(instance, instance.operationIdOf(member.key, "send"), input => {
    if (typeof input.message !== "string") return;
    const scope = draftScopeRevision;
    const sessionId = currentSessionId.value;
    const prompts = contextPrompts();
    const message = input.message;
    // A page can send its own instruction while the composer holds a different question.
    const text = draftText.value;
    const restore = text && (message === text || writtenText(message, prompts) === text) ? takeDraft(text) : undefined;
    return result => {
      if (scope !== draftScopeRevision || sessionId !== currentSessionId.value) return;
      const accepted = result.kind === "returned" ? successfulInvocation(result.value) : null;
      if (!accepted) restore?.();
      else if (accepted.sessionId === sessionId) {
        const delivery = accepted.delivery;
        const target = carriedTargetIn([message], prompts);
        if (target !== null && delivery && typeof delivery === "object" && "messageId" in delivery && typeof delivery.messageId === "string") {
          acceptedContext.value = { messageId: delivery.messageId, target };
        }
        if (result.kind === "returned") void chat?.refreshTail(result.value as PanelWriteResult);
      }
    };
  });
  const removeAnswerObserver = observePanelInvocation(instance, instance.operationIdOf(member.key, "answer"), () => {
    const scope = draftScopeRevision;
    const sessionId = currentSessionId.value;
    return result => {
      if (scope === draftScopeRevision && sessionId && sessionId === currentSessionId.value && result.kind === "returned"
        && successfulInvocation(result.value)?.sessionId === sessionId) void chat?.refreshTail(result.value as PanelWriteResult);
    };
  });
  onBeforeUnmount(() => {
    draftScopeRevision++;
    draftRevision++;
    removeCreateObserver();
    removeSendObserver();
    removeAnswerObserver();
  });
}

function retry() {
  if (currentSessionId.value) void chat?.retry();
  else if (candidateData?.value.status === "error") candidateData.value.retry?.();
}

const actions: NonNullable<ShellProps["actions"]> | null = chat ? {
  send,
  cancel: chat.cancel,
  loadOlder: chat.loadOlder,
  retry: chat.retry,
  answerQuestion: async (replyTo, text, selectedOption) =>
    Boolean(await chat.deliver(text, { replyTo, ...(selectedOption === undefined ? {} : { selectedOption }) })),
  observeTaskProcess: chat.observeTaskProcess,
} : null;

async function requestArtifactAction(message: string) {
  const sessionId = currentSessionId.value;
  if (!chat || !sessionId || innerBusy.value) throw new Error(effectiveLabels.value.working);
  const delivery = await chat.deliver(message);
  if (delivery?.delivery !== "run") throw new Error(model.value?.sendError ?? effectiveLabels.value.working);
}

const expandEntry: PageComposerExpand = async request => {
  const target = request.target;
  if ((target.kind === "id" && target.id !== headerAgentId.value)
      || (target.kind === "preset" && target.agentKind !== activeAgent.value?.kind)) {
    if (props.collapsed) emit("expand");
    return;
  }
  if (request.newSession && !await reset()) return;
  if (props.collapsed) emit("expand");
  const text = request.prefill?.trim();
  if (request.submit && text) await send(text);
  else if (request.prefill !== undefined) prefill(request.prefill);
  emit("entryTriggered", {
    slot: request.slot,
    submit: request.submit,
    newSession: request.newSession,
    sessionId: currentSessionId.value,
  });
};
watch(
  () => Boolean(chat && status.value === "ready" && (chatHost?.shown?.() ?? true)),
  (serving, _, onCleanup) => {
    if (serving && serve) onCleanup(serve(expandEntry));
  },
  { immediate: true },
);

defineExpose({
  reset,
  send,
  cancel: () => chat?.cancel(),
  requestArtifactAction,
  busy: innerBusy,
  session: currentSession,
  hasInitialInstruction,
  initialInstruction: readInitialInstruction,
});
</script>

<template>
  <div class="sdk-agent-chat" :class="{ collapsed }">
    <div v-if="status === 'loading'" class="sdk-agent-chat-state" role="status" aria-busy="true">
      {{ t("common.loading") }}
    </div>
    <div v-else-if="status === 'forbidden'" class="sdk-agent-chat-state" role="status">
      <p class="sdk-agent-chat-message">{{ t("assistant.agentUnavailable") }}</p>
    </div>
    <div v-else-if="status === 'error'" class="sdk-agent-chat-state" role="alert">
      <p class="sdk-agent-chat-message">{{ loadFailure || t("assistant.loadFailed") }}</p>
      <button type="button" class="sdk-agent-chat-btn" @click="retry">
        {{ t("assistant.retry") }}
      </button>
    </div>
    <template v-else-if="model && actions && artifactPort">
      <header v-if="showHeader && !collapsed" class="sdk-agent-chat-header">
        <span class="sdk-agent-chat-title">{{ headerTitle }}</span>
        <div class="sdk-agent-chat-header-actions">
          <slot
            name="header-actions"
            :session-id="currentSessionId"
            :agent-id="headerAgentId"
            :title="currentSession?.title"
            :origin="currentSession?.origin"
            :has-initial-instruction="hasInitialInstruction"
            :initial-instruction="readInitialInstruction"
          />
          <button
            type="button"
            class="sdk-agent-chat-btn"
            :disabled="!currentSessionId || innerBusy"
            @click="reset"
          >
            {{ t("assistant.newConversation") }}
          </button>
        </div>
      </header>
      <div class="sdk-agent-chat-body">
        <ShellAgentChat
          :conversation="model"
          :actions="actions"
          :artifacts="artifactPort"
          :agent="activeAgent"
          :labels="effectiveLabels"
          :artifact="currentArtifact"
          :display="chatHost?.display"
          :page-links="chatHost?.pageLinks"
          :collapsed="collapsed"
          :greeting="greeting"
          :description="description"
          :entry="entry"
          v-model:draft="composerDraft"
          :feedback="activeFeedback"
          :panel-operations="chatHost?.panelOperations"
          :custom-input="customInput"
          :artifact-renderers="artifactRenderers ?? chatHost?.artifactRenderers"
          :inline-artifact-already-shown="inlineArtifactAlreadyShown"
          @expand="emit('expand')"
          @update:artifact="handleArtifactUpdate"
        >
          <template v-if="$slots.welcome" #welcome="scope"><slot name="welcome" v-bind="scope" /></template>
          <template v-if="$slots['conversation-empty']" #conversation-empty><slot name="conversation-empty" /></template>
          <template v-if="$slots.input" #input="scope"><slot name="input" v-bind="scope" /></template>
          <template v-if="$slots['composer-context']" #composer-context><slot name="composer-context" /></template>
          <template v-if="resultActions || $slots['message-actions']" #message-actions="scope">
            <AgentResultActions v-if="resultActions && scope.sessionId === currentSessionId" :scope="scope"
              :artifacts="model?.artifacts ?? []" :busy="innerBusy" :load-artifacts="readResultArtifacts"
              :pdf-operation="Boolean(member?.projection.operations?.downloadReportPdf)"
              :dashboard-operation="Boolean(member?.projection.operations?.createReportDashboard)"
              :request="requestArtifactAction" />
            <slot name="message-actions" v-bind="scope" />
          </template>
          <template v-if="$slots['artifact-link']" #artifact-link="scope"><slot name="artifact-link" v-bind="scope" /></template>
          <template v-if="$slots.artifact" #artifact="scope"><slot name="artifact" v-bind="scope" /></template>
          <template v-if="$slots['artifact-actions'] || hostArtifactActions" #artifact-actions="scope">
            <slot v-if="$slots['artifact-actions']" name="artifact-actions" v-bind="scope" />
            <component v-else :is="hostArtifactActions" v-bind="scope" />
          </template>
        </ShellAgentChat>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sdk-agent-chat {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 360px;
  min-width: 0;
  background: var(--sdk-bg-color, var(--el-bg-color, #ffffff));
  border: 1px solid var(--sdk-border-color, var(--el-border-color-lighter, #e4e7ed));
  border-radius: var(--el-border-radius-base, 6px);
  overflow: hidden;
}

.sdk-agent-chat.collapsed {
  min-height: 0;
  height: auto;
}
.sdk-agent-chat-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--sdk-border-color, var(--el-border-color-lighter, #e4e7ed));
}

.sdk-agent-chat-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.sdk-agent-chat-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--sdk-text-primary, var(--el-text-color-primary, #1f2329));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sdk-agent-chat-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.sdk-agent-chat-state {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px 16px;
  text-align: center;
  color: var(--sdk-text-secondary, var(--el-text-color-secondary, #646a73));
  font-size: 13px;
}

.sdk-agent-chat-message {
  margin: 0;
  max-width: 420px;
  line-height: 1.5;
}

.sdk-agent-chat-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px 10px;
  border-radius: var(--el-border-radius-base, 6px);
  border: 1px solid var(--sdk-border-color, var(--el-border-color, #d4d7de));
  background: var(--sdk-bg-color, var(--el-fill-color-blank, #ffffff));
  color: var(--sdk-text-primary, var(--el-text-color-primary, #1f2329));
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sdk-agent-chat-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
