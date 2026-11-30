<script setup lang="ts">
import { computed, inject, provide, ref, toRef, useSlots, watch } from "vue";
import type { AgentArtifactTarget, AgentHostAgent } from "@ontomato/contracts/agent-host";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { fileName } from "../artifacts";
import { artifactTargetOf } from "../artifact-trail";
import { displayQuestions, shellContextKey, shellQuestions, type ShellContext } from "../context";
import { displayLink, type ConversationDisplay } from "../conversation-display";
import { conversationStreamShell, pageSessionStream } from "../session-run-notices";
import type { ComposerEntry } from "../page-composer-entry";
import { registeredConversationItems } from "../view";
import type {
  ArtifactRendererOverride,
  ConversationArtifacts,
  ConversationInputRun,
  RegisteredConversation,
  RegisteredConversationActions,
  ShellFeedbackPort,
  ShellLabels,
  ShellPanelOperationsPort,
  ToolRendererOverride,
} from "../types";
import ShellConversation from "./ShellConversation.vue";

/** The shared conversation surface for a registered AgentChat member. */
const props = withDefaults(
  defineProps<{
    conversation: RegisteredConversation;
    actions: RegisteredConversationActions;
    artifacts: ConversationArtifacts;
    agent: AgentHostAgent | null;
    labels: ShellLabels;
    artifact?: AgentArtifactTarget | null;
    display?: () => ConversationDisplay | null;
    pageLinks?: ShellContext["pageLink"];
    collapsed?: boolean;
    greeting?: string;
    description?: string;
    entry?: ComposerEntry | null;
    feedback?: ShellFeedbackPort;
    panelOperations?: ShellPanelOperationsPort;
    customInput?: (text: string) => boolean;
    artifactRenderers?: readonly ArtifactRendererOverride[];
    inlineArtifactAlreadyShown?: ShellContext["inlineArtifactAlreadyShown"];
  }>(),
  { artifact: null },
);
const emit = defineEmits<{
  "update:artifact": [target: AgentArtifactTarget | null];
  expand: [];
}>();
const draft = defineModel<string>("draft");
const slots = useSlots();

const stream = inject(pageSessionStream, null);
const display = () => props.display?.() ?? null;
watch(display, (current, _, onCleanup) => {
  if (current && stream) {
    onCleanup(stream.attach(conversationStreamShell(current, () => props.conversation.sessionId)));
  }
}, { immediate: true });

const items = computed(() => registeredConversationItems(props.conversation));
const artifactRevision = ref(0);
watch(() => props.conversation.artifacts.map((artifact) => artifact.id).join(":"), () => {
  artifactRevision.value++;
});
const artifactRenderers = computed(() => props.artifactRenderers ?? []);
const toolRenderers = ref<readonly ToolRendererOverride[]>([]);
const openArtifactKey = computed(() => (props.artifact ? `${props.artifact.runId}:${props.artifact.path}` : null));
const unstarted = computed(() => !props.conversation.sending && props.conversation.sessionId === null);

function inputRun(inputId: string | null): ConversationInputRun | null {
  const { messages, runs, artifacts, sessionId } = props.conversation;
  const runId = messages.find((record) => record.id === inputId)?.runId;
  const run = runs.find((record) => record.id === runId);
  return run ? {
    id: run.id, status: run.status, stopReason: run.stopReason, errorMessage: run.errorMessage,
    artifacts: artifacts.filter((artifact) => artifact.sessionId === sessionId && artifact.runId === run.id),
  } : null;
}

function inputPreparationFailed(inputId: string | null) {
  const { sessionId, tasks } = props.conversation;
  return tasks?.sessionId === sessionId && tasks.preparationFailures.some((failure) => failure.inputId === inputId);
}

async function resolveArtifact(runId: string, path: string) {
  const { sessionId, artifacts } = props.conversation;
  if (sessionId === null) return null;
  let found: RuntimeArtifact | null = null;
  for (const artifact of artifacts) {
    if (artifact.sessionId === sessionId && artifact.runId === runId && artifact.path === path
      && (!found || artifact.seq >= found.seq)) found = artifact;
  }
  return found ?? props.artifacts.resolveArtifact(sessionId, runId, path);
}

const questions = shellQuestions(
  computed(() => props.conversation.pendingQuestions),
  computed(() => props.conversation.sending),
  (requestId, text, selectedOption) => props.actions.answerQuestion(requestId, text, selectedOption),
);
provide(shellContextKey, {
  labels: toRef(props, "labels"),
  get workspaceId() { return props.conversation.session?.workspaceId ?? null; },
  artifactRenderers,
  toolRenderers,
  slots: {
    get artifactActions() { return slots["artifact-actions"]; },
    get artifactLink() { return slots["artifact-link"]; },
    get artifact() { return slots.artifact; },
    get messageActions() { return slots["message-actions"]; },
  },
  resolveArtifact,
  inlineArtifactAlreadyShown: (runId, path) => props.inlineArtifactAlreadyShown?.(runId, path) ?? false,
  artifactRevision,
  readArtifact: (artifact) => props.artifacts.readArtifact(artifact),
  observeTaskProcess: (target, consume, fail) => props.actions.observeTaskProcess(target, consume, fail),
  openArtifact: (open) => emit("update:artifact", artifactTargetOf(open)),
  openArtifactKey,
  nameOpenArtifact: (key, title) => {
    const current = props.artifact;
    if (!current || `${current.runId}:${current.path}` !== key) return;
    if (current.title && current.title !== fileName(current.path)) return;
    if (title && title !== current.title) emit("update:artifact", { ...current, title });
  },
  pageLink: (href) => {
    const current = display();
    return current ? displayLink(current, props.pageLinks)(href) : props.pageLinks?.(href) ?? null;
  },
  questions: displayQuestions(questions, display, () => props.conversation.sessionId, props.panelOperations),
});
</script>

<template>
  <div class="agent-chat" :class="{ collapsed }">
    <div v-if="slots['conversation-empty'] && unstarted && !collapsed" class="conversation-empty">
      <slot name="conversation-empty" />
    </div>
    <ShellConversation
      v-else
      :items="items"
      :session-id="conversation.sessionId"
      :agent="agent"
      :loading="conversation.loading"
      :load-error="conversation.loadError"
      :has-older="conversation.hasOlder"
      :loading-older="conversation.loadingOlder"
      :older-error="conversation.olderError"
      :history-revision="conversation.historyRevision"
      :send-error="conversation.sendError"
      :pending-input="conversation.pendingInput"
      :custom-input="slots.input ? customInput : undefined"
      :busy="conversation.busy"
      :sending="conversation.sending"
      :feedback="feedback"
      :collapsed="collapsed"
      :greeting="greeting"
      :description="description"
      :entry="entry"
      :question-dock="display()?.questionDock.value"
      v-model:draft="draft"
      @expand="emit('expand')"
      @send="actions.send"
      @stop="actions.cancel"
      @retry="actions.retry"
      @load-older="actions.loadOlder"
    >
      <template v-if="slots.welcome" #welcome="scope"><slot name="welcome" v-bind="scope" /></template>
      <template v-if="slots.input" #input="scope">
        <slot name="input" v-bind="scope" :run="inputRun(scope.inputId)" :preparation-failed="inputPreparationFailed(scope.inputId)" />
      </template>
      <template v-if="slots['composer-context']" #composer-context><slot name="composer-context" /></template>
    </ShellConversation>
  </div>
</template>

<style scoped>
.agent-chat {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.agent-chat.collapsed { height: auto; }
.conversation-empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}
</style>
