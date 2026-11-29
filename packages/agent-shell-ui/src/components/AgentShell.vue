<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, toRef, useId, useSlots, watch } from "vue";
import { ArrowLeft, PanelLeft, PanelRightOpen, X } from "lucide-vue-next";
import { ElDrawer } from "@ontomato/foundation-ui/overlay";
import { displayPlacementKey, shellContextKey, shellQuestions, type ShellContext } from "../context";
import { entryAgent, servePageComposerKey, type ComposerEntry, type PageComposerExpand, type PageComposerRequest } from "../page-composer-entry";
import { displayLink, type ConversationDisplay, type DisplayPage } from "../conversation-display";
import type { AgentHostClient } from "../host";
import { usePageCounter } from "../page-counter";
import type { AgentNav } from "../useAgentNav";
import type {
  ArtifactRendererOverride,
  ShellBottomEntry,
  ShellFeedbackPort,
  ShellLabels,
  ShellPanelOperationsPort,
  ShellRunChange,
  ShellWorkbenchDeclaration,
  ToolRendererOverride,
} from "../types";
import ArtifactPreviewCore from "./ArtifactPreviewCore.vue";
import ShellColumn from "./ShellColumn.vue";
import ShellNavBody from "./ShellNavBody.vue";
import ShellPagePane from "./ShellPagePane.vue";

/**
 * A conversation application inside the area the platform gives it: its own column, then the conversation with the right
 * outlet for an artifact (the page beside it, or the page full).
 *
 * The column belongs to the application (DESIGN.md "Applications and shells"): this component draws its frame and, by
 * default, the application's navigation — the agent switch or the application's name, a new conversation, the
 * application's own pages, the recent conversations and the application's own entry at the foot. A host that needs a
 * different column (the agent platform's settings navigation) fills the `column` slot instead. One `nav` is shared with
 * the conversation, so a conversation created while sending appears in the column and the agents and sessions are read
 * once.
 *
 * Rendering defaults live here; hosts pass overrides and fill the slots `feature` (feature pages) and `artifact-actions`.
 *
 * What sits beside the conversation is the host's `display` (`useConversationDisplay`): this shell draws it and hands every
 * reader gesture on it — a card, a link, the column, closing, enlarging, collapsing — to that one controller.
 *
 * A feature declared `withConversation` follows the agent-app states (DESIGN "Agent apps"): conversation only, the
 * page beside the conversation, or the page full with a composer. Once such a page is closed, the conversation's top
 * right corner opens it beside the conversation again. Messages sent while such a page is open end with the display's
 * page context line, so the agent knows what "this" refers to; the first message after it is no longer shown says so. Such a page may fill `page-header` (its own controls, in
 * the row of the shell's expand and close buttons) and `composer-context` (with whichever composer is in view: above
 * the conversation's, `inline` in the full page's single row; `pageOpen` tells whether a message sent now carries the
 * page context; `unstarted` tells that the conversation in view has not started: the shell holds no session for it and
 * no message is on its way).
 *
 * `run` reports the open conversation's run starting and stopping, with the workspace commit a stopped run saved.
 */
const props = withDefaults(
  defineProps<{
    workbench: ShellWorkbenchDeclaration;
    client: Pick<AgentHostClient, "resolveArtifact" | "readArtifact">;
    conversationReady?: boolean;
    conversationBusy?: boolean;
    conversationSending?: boolean;
    continueConversation?: ShellContext["continueConversation"];
    labels: ShellLabels;
    feedback?: ShellFeedbackPort;
    /** Whether agents ask before they run a panel operation, for a host whose conversations can run them. */
    panelOperations?: ShellPanelOperationsPort;
    artifactRenderers?: readonly ArtifactRendererOverride[];
    inlineArtifactAlreadyShown?: ShellContext["inlineArtifactAlreadyShown"];
    toolRenderers?: readonly ToolRendererOverride[];
    /** What is shown beside the conversation: the one controller this shell's gestures and the host's address go through. */
    display: ConversationDisplay;
    /**
     * Recognises an in-app address in an answer that is no page of the display (another application's page) and returns
     * how to open it; null leaves it as text.
     */
    pageLinks?: ShellContext["pageLink"];
    /**
     * The navigation state the host shares with its column: one instance, so a conversation created while sending
     * appears in the column and the agents and sessions are read once.
     */
    nav: AgentNav;
    /** The application's name, at the top of the column when the application runs on one agent. */
    title?: string;
    /** The application's own entry at the foot of its column (its settings, the model the diagnosis runs on). */
    bottom?: ShellBottomEntry | null;
    /** Whether the reader may hold conversations here; without it the column lists only the pages and the foot. */
    conversations?: boolean;
    /**
     * The application runs on more than one agent (the agent platform), so its column heads with the agent chooser
     * whatever the chooser lists at the moment — a page beside the conversation may narrow it to one. An application that
     * runs on a single agent heads its column with its name.
     */
    agentPicker?: boolean;
    splitNavigation?: boolean;
    inlineArtifacts?: boolean;
    neutralAgentSelection?: boolean;
    /** The selected feature is an item in the history column and takes the place of the conversation. */
    historyPageSelected?: boolean;
    /** Allows the host to return from a conversation opened by another view. */
    conversationBackLabel?: string;
    /** An editor shown over the conversation, with its own form actions. */
    editorTitle?: string;
    formatSessionDate?: (date: string) => string;
    agentSettings?: { label: string; open(): void };
  }>(),
  { artifactRenderers: () => [], toolRenderers: () => [], title: "", bottom: null, conversations: true, agentPicker: false },
);
const slots = useSlots();
const emit = defineEmits<{
  error: [message: string];
  send: [text: string];
  stop: [];
  newConversation: [];
  featureAction: [id: string];
  railAgentSelected: [];
  conversationBack: [];
  openBottom: [];
  run: [change: ShellRunChange];
}>();
const agentId = defineModel<string | null>("agentId", { default: null });
const sessionId = defineModel<string | null>("sessionId", { default: null });
const draft = defineModel<string>("draft");
const display = props.display;
const navOpen = ref(false);
const navId = useId();
const navToggle = ref<HTMLButtonElement>();
const navClose = ref<HTMLButtonElement>();
async function toggleNav() {
  if (navOpen.value) return closeNav(true);
  navOpen.value = true;
  await nextTick();
  navClose.value?.focus();
}
function closeNav(restoreFocus = false) {
  if (!navOpen.value) return;
  navOpen.value = false;
  if (restoreFocus) navToggle.value?.focus();
}
watch([sessionId, () => display.page.value?.featureId], () => closeNav(true));

provide(displayPlacementKey, display.placed);
const pageCounter = usePageCounter();
const nav = props.nav;
const { currentAgent } = nav;
const currentFeature = display.feature;
function setQuestionDock(element: unknown) {
  display.setQuestionDock(element instanceof HTMLElement ? element : null);
}
/**
 * The current placement of the page shown. It narrows who may take a message, and it travels with every message sent
 * while that page is shown.
 */
const pageSkill = computed(() => props.editorTitle || props.historyPageSelected
  ? null
  : (display.pageSkill.value ?? currentFeature.value?.pageSkill ?? null));
/** A page that sits in the agent-app states rather than replacing the conversation. */
const pairedPage = computed(() => currentFeature.value?.withConversation === true);
async function selectNavSession(id: string) {
  if (props.historyPageSelected && !(await display.close())) return;
  nav.selectSession(id);
}
async function startNavConversation() {
  if (props.historyPageSelected && !(await display.close())) return;
  emit("newConversation");
  nav.startNew();
  closeNav(true);
}
const pageFull = computed(() => !props.editorTitle && pairedPage.value && display.view.value === "full");
let closingEditor = false;
async function closeEditor() {
  if (closingEditor) return;
  closingEditor = true;
  try {
    await display.close();
  } finally {
    closingEditor = false;
  }
}
const artifactTrail = display.artifacts;
const openArtifact = computed(() => artifactTrail.value.at(-1) ?? null);
const previewSelected = ref(false);
const historyCollapsed = ref(false);
watch([sessionId, () => props.historyPageSelected], ([id, featureSelected]) => {
  if (id || featureSelected) historyCollapsed.value = true;
}, { immediate: true });
watch(openArtifact, (artifact) => { previewSelected.value = Boolean(artifact); });
const inlinePreview = computed(() => Boolean(props.inlineArtifacts && openArtifact.value && previewSelected.value));
function showArtifactLoad(key: string, load: Parameters<typeof display.loaded>[0]) {
  if (openArtifact.value?.key === key) display.loaded(load);
}
/** The conversation in view has not started: no session yet, and no message on its way to make one. */
const sending = computed(() => props.conversationSending ?? false);
const unstarted = computed(() => !sending.value && sessionId.value === null);
const noQuestions = shellQuestions(computed(() => []), sending, async () => false);

provide(shellContextKey, {
  labels: toRef(props, "labels"),
  get workspaceId() { return nav.currentSession.value?.workspaceId ?? null; },
  artifactRenderers: toRef(props, "artifactRenderers"),
  toolRenderers: toRef(props, "toolRenderers"),
  slots: {
    get artifactActions() {
      return slots["artifact-actions"];
    },
    get artifactLink() {
      return slots["artifact-link"];
    },
    get artifact() {
      return slots.artifact;
    },
  },
  resolveArtifact: (runId, path) => sessionId.value ? props.client.resolveArtifact(sessionId.value, runId, path) : Promise.resolve(null),
  inlineArtifactAlreadyShown: (runId, path) => props.inlineArtifactAlreadyShown?.(runId, path) ?? false,
  artifactRevision: computed(() => 0),
  readArtifact: (artifact) => props.client.readArtifact(artifact),
  openArtifact: (open, parentKey) => {
    void display.openArtifact(open, parentKey).then((opened) => {
      if (opened) previewSelected.value = true;
    });
  },
  openArtifactKey: computed(() => openArtifact.value?.key ?? null),
  nameOpenArtifact: (key, title) => display.nameArtifact(key, title),
  pageLink: (href) => displayLink(display, props.pageLinks)(href),
  get continueConversation() { return props.continueConversation; },
  questions: noQuestions,
});

/**
 * The open conversation's choice whether agents ask before a panel operation, once the host told it; null for a new
 * conversation, while it is being read, and where the host offers none (a reader who does not own the conversation, a
 * conversation that cannot be the root of a panel operation). Its column shows it on the
 * conversation's row and changes it from the row's menu.
 */
const panelConfirmation = ref<{ sessionId: string; confirmBeforeExecute: boolean } | null>(null);
watch(sessionId, async (id) => {
  panelConfirmation.value = null;
  const port = props.panelOperations;
  if (!port || id === null) return;
  try {
    const confirmBeforeExecute = await port.read(id);
    if (sessionId.value === id && confirmBeforeExecute !== null) panelConfirmation.value = { sessionId: id, confirmBeforeExecute };
  } catch (error) {
    if (sessionId.value === id) report(error);
  }
}, { immediate: true });
async function setPanelConfirmation(id: string, confirm: boolean) {
  try {
    const confirmBeforeExecute = await props.panelOperations!.write(id, confirm);
    if (sessionId.value === id) panelConfirmation.value = { sessionId: id, confirmBeforeExecute };
  } catch (error) {
    report(error);
  }
}

function report(error: unknown) {
  emit("error", error instanceof Error ? error.message : String(error));
}

/** The paired page that left the side last, closed or replaced by a card: the conversation's corner reopens it. */
const closedPage = shallowRef<DisplayPage | null>(null);
watch(display.page, (current, previous) => {
  if (!previous || current?.featureId === previous.featureId) return;
  if (props.workbench.features.find((feature) => feature.id === previous.featureId)?.withConversation) closedPage.value = previous;
});

/**
 * The open page's own skill narrows who may take the message: the chooser offers the agents that carry it, and the
 * page's registered default when it has one. A page without the declaration leaves the platform's whole agent list. It
 * applies from the start too: an address that opens with a page beside the conversation narrows the list the same way as
 * opening that page later does.
 */
watch(pageSkill, (page) => void nav.setPage(page).catch(report), { immediate: true });

/**
 * The agent is chosen at the head of the application's column (the user's place for it, 2026-11-06): one chooser for the
 * whole conversation, never a second one in its composers. Switching opens a new blank conversation on the chosen agent;
 * any reply still running keeps its own session and agent in the background.
 */
function chooseAgent(id: string) {
  if (id === agentId.value) return;
  agentId.value = id;
}

async function selectRailAgent(id: string) {
  if (props.historyPageSelected && !(await display.close())) return;
  showHistory();
  emit("railAgentSelected");
  chooseAgent(id);
}

/**
 * A panel's conversation entry on the page beside this conversation (design U18): when the agent it names is this
 * conversation's, its sentence is filled here; when it is another of the page's candidates, or requests a new or preview
 * session, a new conversation starts with that agent and takes the sentence, the open one keeping its own agent and any
 * running reply in the background and the page staying open. When the named agent is unavailable among current
 * candidates, it refuses without switching agents, prefilling, or submitting, and reports the refusal through `error`.
 */
const entry = shallowRef<ComposerEntry | null>(null);
function showEntry(text: string | null) {
  if (text !== null) draft.value = text;
  entry.value = { text: null, seq: (entry.value?.seq ?? 0) + 1 };
}
/** An entry that arrived while the page's agents were being read; it waits for them, the latest one counting. */
let waitingEntry: PageComposerRequest | null = null;
const expandEntry: PageComposerExpand = async (request) => {
  if (nav.agentsState.value === "loading") {
    waitingEntry = request;
    return;
  }
  const resolved = entryAgent(request.target, nav.agents.value, nav.pageAgents.value?.defaultAgentId, nav.pageAgents.value?.presetAgentIds);
  if (!resolved.ok) {
    emit("error", props.labels.pageAgentUnavailable);
    return;
  }
  const named = resolved.agentId;
  const text = request.prefill?.trim();
  if (request.preview) {
    if (request.submit && text && pageCounter) {
      await pageCounter.ask(named, text, display.page.value?.address,
        { submit: true, newSession: true, preview: true, pageSkill: pageSkill.value ?? undefined });
    }
    return;
  }
  const startsNew = named !== agentId.value || request.newSession === true;
  if (startsNew) {
    emit("newConversation");
    nav.beginWith(named);
    await nextTick();
  }
  if (request.submit && text) {
    await display.setView("side");
    emit("send", text);
  } else {
    showEntry(request.prefill ?? (startsNew ? "" : null));
  }
};
watch(() => nav.agentsState.value, (state) => {
  const asked = waitingEntry;
  if (state === "loading" || !asked) return;
  waitingEntry = null;
  // Read: the entry takes effect among them. Failed: it ends here, the read's error shown where it failed.
  if (state === "ready") void expandEntry(asked);
});
const serveEntry = inject(servePageComposerKey, null);
const withdrawEntry = serveEntry?.(expandEntry);
onBeforeUnmount(() => withdrawEntry?.());

/** Sending from a full page brings the conversation back beside it, so the reply is visible. */
function sendFromPage(text: string) {
  emit("send", text);
}
function showHistory() {
  historyCollapsed.value = false;
}

defineExpose({ reloadAgents: () => nav.loadAgents().catch(report), showHistory });

onMounted(() => {
  // An address that names both a conversation and a paired page reopens them side by side.
  if (sessionId.value && pairedPage.value) void display.setView("side");
});
</script>

<template>
  <div class="agent-shell" :class="{ 'panel-open': openArtifact && !inlineArtifacts, 'split-navigation': splitNavigation, 'history-collapsed': historyCollapsed }" @keydown.esc="closeNav(true)">
    <div class="compact-nav">
      <button ref="navToggle" type="button" class="compact-nav-toggle" :aria-expanded="navOpen"
        :aria-controls="navId" @click="toggleNav">
        <PanelLeft :size="16" aria-hidden="true" />
        <span>{{ title || workbench.label || labels.sessions }}</span>
      </button>
    </div>
    <!-- The application's own column. A host with its own navigation (the agent settings) fills the slot. -->
    <div v-if="navOpen" class="compact-nav-scrim" aria-hidden="true" @click="closeNav(true)" />
    <ShellColumn :id="navId" :label="title || workbench.label" :class="{ 'compact-nav-open': navOpen }">
      <div class="compact-nav-heading">
        <span>{{ title || workbench.label || labels.sessions }}</span>
        <button ref="navClose" type="button" class="compact-nav-close" :aria-label="labels.close" @click="closeNav(true)">
          <X :size="16" aria-hidden="true" />
        </button>
      </div>
      <slot name="column">
        <ShellNavBody
          :workbench="workbench"
          :title="title"
          :agents="nav.agents.value"
          :agent-id="neutralAgentSelection ? null : agentId"
          :current-agent="currentAgent"
          :sessions="nav.sessions.value"
          :sessions-state="nav.sessionsState.value"
          :has-more="nav.nextCursor.value !== null"
          :session-id="historyPageSelected ? null : sessionId"
          :feature-id="display.page.value?.featureId ?? null"
          :bottom="bottom"
          :conversations="conversations"
          :panel-confirmation="panelConfirmation"
          :agent-picker="agentPicker"
          :split-navigation="splitNavigation"
          :format-session-date="formatSessionDate"
          :agent-settings="agentSettings"
          :labels="labels"
          @new-conversation="startNavConversation"
          @select-feature="display.openFeature($event)"
          @feature-action="emit('featureAction', $event)"
          @select-agent="selectRailAgent"
          @select-session="selectNavSession"
          @delete-session="(id) => nav.removeSession(id).catch(report)"
          @rename-session="(id, title) => nav.renameSession(id, title).catch(report)"
          @set-panel-confirmation="setPanelConfirmation"
          @open-bottom="emit('openBottom')"
          @load-more="void nav.loadSessions(true)"
          @retry="void nav.loadSessions()"
        >
          <template v-if="slots.brand" #brand><slot name="brand" /></template>
          <template v-if="slots.account" #account><slot name="account" /></template>
          <template v-if="slots.shortcuts" #shortcuts><slot name="shortcuts" /></template>
          <template v-if="slots['agent-picker']" #agent-picker><slot name="agent-picker" /></template>
          <template v-if="slots['before-history']" #before-history><slot name="before-history" /></template>
          <template v-if="slots['session-list']" #session-list><slot name="session-list" /></template>
        </ShellNavBody>
      </slot>
    </ShellColumn>

    <button v-if="splitNavigation" type="button" class="mobile-history-toggle" :aria-expanded="!historyCollapsed" @click="historyCollapsed = !historyCollapsed">
      <PanelLeft :size="16" aria-hidden="true" />
      {{ labels.sessions }}
    </button>
    <main v-show="!pageFull" class="shell-main">
      <nav v-if="inlineArtifacts && !display.page.value && openArtifact" class="artifact-switcher" :aria-label="labels.fileTab">
        <button type="button" :aria-pressed="!previewSelected" @click="previewSelected = false">{{ labels.conversationTab ?? labels.sessions }}</button>
        <button type="button" :aria-pressed="previewSelected" @click="previewSelected = true">{{ labels.fileTab }}</button>
      </nav>
      <header v-if="splitNavigation && sessionId && !display.page.value" v-show="conversationBackLabel || !inlinePreview" class="conversation-heading">
        <button v-if="conversationBackLabel" type="button" class="conversation-back" @click="emit('conversationBack')">
          <ArrowLeft :size="16" aria-hidden="true" />
          {{ conversationBackLabel }}
        </button>
        <h1>{{ nav.currentSession.value?.title || currentAgent?.name || labels.newConversation }}</h1>
      </header>
      <button
        v-if="closedPage && !display.target.value"
        type="button"
        class="reopen-page"
        :title="labels.open"
        :aria-label="labels.open"
        @click="display.reopen(closedPage)"
      >
        <PanelRightOpen :size="16" />
      </button>
      <div v-if="display.page.value && !pairedPage && !editorTitle" class="feature-page">
        <slot name="feature" :feature-id="display.page.value.featureId" view="full" />
      </div>
      <div v-if="slots['conversation-empty'] && unstarted" class="conversation-empty">
        <slot name="conversation-empty" />
      </div>
      <div v-show="!inlinePreview && !(display.page.value && !pairedPage && !editorTitle) && !(slots['conversation-empty'] && unstarted)"
        class="shell-registered-conversation">
        <slot name="conversation" />
      </div>
      <ArtifactPreviewCore
        v-if="inlineArtifacts"
        :trail="artifactTrail"
        :visible="inlinePreview"
        inline
        @close="display.closeArtifact($event)"
        @loaded="showArtifactLoad"
      />
    </main>

    <ElDrawer v-if="display.page.value && editorTitle" :model-value="true" class="shell-editor-drawer"
      :title="editorTitle" size="min(1000px, 100%)" :before-close="closeEditor">
      <div class="shell-editor-body">
        <slot name="feature" :feature-id="display.page.value.featureId" view="full" />
      </div>
    </ElDrawer>

    <ShellPagePane
      v-else-if="display.page.value && pairedPage"
      :draft-scope="`${agentId ?? ''}:${sessionId ?? ''}`"
      v-model:draft="draft"
      :feature="currentFeature"
      :view="display.view.value"
      :busy="conversationBusy ?? false"
      :sending="sending"
      :entry="entry"
      :disabled="!conversationReady"
      @send="sendFromPage"
      @stop="emit('stop')"
      @expand="display.setView('full')"
      @collapse="display.setView('side')"
      @close="display.close()"
    >
      <template #questions-dock>
        <div :ref="setQuestionDock" style="display: contents" />
      </template>
      <template v-if="slots['page-header']" #header>
        <slot name="page-header" :feature-id="display.page.value.featureId" :view="display.view.value" />
      </template>
      <template v-if="slots['composer-context']" #composer-context>
        <slot name="composer-context" :page-open="true" :inline="true" :unstarted="unstarted" />
      </template>
      <slot name="feature" :feature-id="display.page.value.featureId" :view="display.view.value" />
    </ShellPagePane>

    <ArtifactPreviewCore
      v-if="!inlineArtifacts"
      :trail="artifactTrail"
      @close="display.closeArtifact($event)"
      @loaded="showArtifactLoad"
    />
  </div>
</template>

<style scoped>
.shell-registered-conversation { display: flex; flex: 1; min-width: 0; min-height: 0; }

.agent-shell :deep(.shell-editor-drawer > .el-drawer__body) { display: flex; padding: 0; overflow: hidden; }
.shell-editor-body { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; }
.agent-shell.split-navigation { container-type: inline-size; }
.conversation-heading {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  flex: none;
  padding: var(--spacing-md) var(--spacing-lg);
  border-block-end: 1px solid var(--el-border-color);
}
.conversation-back {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--spacing-xs);
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 0;
  border-radius: var(--radius-sm);
  font: inherit;
  font-size: var(--text-sm);
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
}
.conversation-back:hover {
  background: var(--el-fill-color);
  color: var(--el-text-color-primary);
}
.conversation-back:focus-visible { outline: 2px solid var(--el-color-primary); }
.conversation-heading h1 {
  margin: 0;
  font-size: var(--text-base);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mobile-history-toggle { display: none; }
.conversation-empty { display: grid; flex: 1; place-items: center; text-align: center; padding: 16px; }
.artifact-switcher {
  display: flex;
  flex: none;
  gap: 16px;
  padding-inline: 16px;
  border-bottom: 1px solid var(--el-border-color);
}
.artifact-switcher button {
  padding: 9px 2px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--el-text-color-secondary);
  font: inherit;
  cursor: pointer;
}
.artifact-switcher button[aria-pressed="true"] {
  color: var(--el-color-primary);
  border-bottom-color: currentColor;
}
.shell-main:has(> :is(.conversation-heading, .artifact-switcher)) > :deep(.conversation) { flex: 1; height: auto; }
@container (min-width: 960px) {
  .split-navigation > :deep(.shell-column) {
    flex: 0 0 min(48%, 654px);
    width: min(48%, 654px);
    padding: 14px 7px 14px 14px;
    border: 0;
    background: transparent;
  }
  .split-navigation > .shell-main {
    --shell-conversation-ground: var(--el-bg-color);
    margin: 14px 14px 14px 7px;
    border-radius: 24px;
    background: var(--el-bg-color);
  }
  .split-navigation > :deep(.side-panel),
  .split-navigation > :deep(.page-pane.side) {
    min-inline-size: 0;
    max-inline-size: 38%;
    block-size: auto;
    margin: 14px 14px 14px 0;
    border-radius: 24px;
  }
  .split-navigation > :deep(.side-panel) { animation: none; }
  .split-navigation > :deep(.page-pane.full) {
    block-size: auto;
    margin: 14px 14px 14px 7px;
    border-radius: 24px;
    background: var(--el-bg-color);
  }
  .split-navigation:has(> .side-panel) > :deep(.shell-column),
  .split-navigation:has(> .page-pane) > :deep(.shell-column) {
    flex-basis: min(35%, 540px);
    width: min(35%, 540px);
  }
}
/*
 * The conversation application, filling the surface the platform gives it: its own column, then the conversation on one
 * flat area, no gutter, no border and no shadow of its own (DESIGN.md "Applications and shells"). Its composer is raised.
 */
.agent-shell {
  position: relative;
  --shell-composer-shadow: var(--elevation-composer);
  display: flex;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-family: var(--font-sans, inherit);
  font-size: var(--text-base);
  line-height: var(--leading-base);
}
/* The conversation's ground is the application's own area, the page tone; what fades into it fades into that. */
.shell-main {
  --shell-conversation-ground: var(--el-bg-color-page);
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
/* In the corner the page's close button left, over the conversation. */
.reopen-page {
  position: absolute;
  z-index: 2;
  top: var(--spacing-md);
  right: var(--spacing-md);
  display: grid;
  place-items: center;
  width: var(--control-height);
  height: var(--control-height);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
}
.reopen-page:hover {
  background: var(--el-fill-color);
  color: var(--el-text-color-primary);
}
.reopen-page:focus-visible {
  outline: 2px solid var(--el-color-primary);
}
.feature-page {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.compact-nav, .compact-nav-heading, .compact-nav-scrim { display: none; }
@media (max-width: 760px) {
  .agent-shell { flex-direction: column; }
  .compact-nav {
    display: flex;
    flex: none;
    padding: var(--spacing-xs) var(--spacing-sm);
    border-bottom: 1px solid var(--el-border-color);
    background: var(--shell-panel-bg);
  }
  .compact-nav-toggle {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    max-width: 100%;
    min-height: var(--control-height);
    padding: 0 var(--spacing-sm);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .compact-nav-toggle:hover { background: var(--shell-panel-hover); }
  .compact-nav-toggle > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .compact-nav-toggle > svg { flex: none; }
  .compact-nav-scrim { display: block; position: absolute; inset: 0; z-index: 19; background: var(--el-overlay-color-lighter); }
  .agent-shell > :deep(.shell-column) {
    display: none;
    position: absolute;
    z-index: 20;
    inset-block: 0;
    inset-inline-start: 0;
    width: min(280px, calc(100% - 24px));
    overflow: auto;
    border-inline-end: 1px solid var(--el-border-color);
    box-shadow: var(--elevation-overlay);
  }
  .agent-shell > :deep(.shell-column.compact-nav-open) { display: flex; animation: compact-nav-in var(--transition-base) both; }
  .compact-nav-heading { display: flex; align-items: center; justify-content: space-between; gap: var(--spacing-sm); flex: none; margin-bottom: var(--spacing-sm); font-weight: var(--font-semibold); }
  .compact-nav-close { display: grid; place-items: center; flex: none; width: var(--control-height); height: var(--control-height); padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--el-text-color-secondary); cursor: pointer; }
  .compact-nav-close:hover { background: var(--shell-panel-hover); }
  .shell-main { min-height: 0; }
}
@keyframes compact-nav-in {
  from { opacity: 0; translate: -8px 0; }
  to { opacity: 1; translate: 0 0; }
}
@media (prefers-reduced-motion: reduce) {
  .agent-shell > :deep(.shell-column.compact-nav-open) { animation: none; }
}
</style>
