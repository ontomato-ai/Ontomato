<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch, computed } from "vue";
import { platformRoutes as routes } from "@ontomato/platform-shell/routes";
import { ElMessage } from "element-plus";
import { useI18n } from "vue-i18n";
import { isNavigationFailure, NavigationFailureType, useRoute, useRouter, type RouteLocationRaw } from "vue-router";
import {
  AgentShell, useAgentNav, useConversationDisplay, useSessionRunFeed,
  type DisplayHistory, type DisplayPage, type DisplayPageController, type DisplayView, type PageContext, type PageSelection,
  type ShellBottomEntry, type ShellFeatureDeclaration, type ShellWorkbenchDeclaration,
} from "@ontomato/agent-shell-ui";
import { useLeaveConfirmation, usePageAccess, usePageAdmission, usePilotPage, useUnsavedChanges } from "@ontomato/platform-shell";
import "@ontomato/agent-shell-ui/style.css";
import type { DisplayPageAddressInput } from "@ontomato/contracts/agent-presentation";
import type { WorkbenchAppearance } from "@ontomato/contracts/workbench-appearance";
import { getWorkbenchAppearance } from "../api";
import { createAssistantClient, createAssistantFeedback, createPanelOperationSettings } from "../assistant-host";
import { readRememberedAgent, readRememberedSession, rememberAgent, rememberSession } from "../remembered-agent";
import { useShellLabels } from "../../../composables/useShellLabels";
import TurnDiagnoseButton from "../../diagnosis/components/TurnDiagnoseButton.vue";
import DatasetActions from "./DatasetActions.vue";
import ChartFileActions from "./ChartFileActions.vue";
import WorkbenchAppearanceDialog from "./WorkbenchAppearanceDialog.vue";
import {
  PANEL_APPLICATION_PAGE_ID,
  panelApplicationPageFeature,
  workbenchFeatures,
} from "../features";
import ClarificationRenderer from "./ClarificationRenderer.vue";

defineOptions({ inheritAttrs: false });
const artifactRenderers = [
  { path: /\.clarification\.json$/i, component: ClarificationRenderer },
];

/**
 * The agent platform's conversation and the pages it opens beside a conversation. Both editions mount it; each
 * edition may supply entries and render their pages through the `feature` slot.
 */
const props = withDefaults(
  defineProps<{
    /** Edition-specific entries of this application's column. */
    features?: ShellFeatureDeclaration[];
    defaultLogo: string;
    defaultBrandName: string;
  }>(),
  { features: () => [] },
);

const emit = defineEmits<{ featureAction: [id: string] }>();
const WORKBENCH_ID = "business";

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const client = createAssistantClient(undefined, {
  applicationId: "agents",
});
const feedback = createAssistantFeedback();
const panelOperations = createPanelOperationSettings();
const appearance = ref<WorkbenchAppearance | null>(null);
const editingBrand = ref(false);
/**
 * `?agentId=` or `?agentKind=` names the agent a link from elsewhere asks for: alone it opens a new conversation with
 * it, with `&prompt=` that conversation starts with the text, with `&prefill=` the text is placed in the composer for
 * human review without auto-sending, and with `&sessionId=` it reopens that conversation.
 */
const queryText = (value: unknown) => (typeof value === "string" ? value : null);
const requestedAgent = () => queryText(route.query.agentId);
const requestedAgentKind = () => queryText(route.query.agentKind);
const agentId = ref<string | null>(readRememberedAgent());

/**
 * What sits beside the conversation is this application's display (`useConversationDisplay`): the one controller its
 * pages are mounted from. The platform assembly resolves each page address, and the page's own navigation is handed
 * back to the display rather than to the browser's address.
 */
const resolvePilot = usePilotPage()((address) => {
  void display.navigate(address, { history: "push" });
});
const pilot = (address: string) => resolvePilot(address);

/** An in-app address that names a page this assembly mounts beside a conversation; a host elsewhere is never one. */
function resolvePage(href: string): DisplayPage | null {
  const address = href.replace(/^#/, "");
  if (!address.startsWith("/") || address.startsWith("//")) return null;
  const page = pilot(address);
  return page ? { featureId: page.id, address, instance: page.instance ?? address } : null;
}

let displayNavigation: string | null = null;

/**
 * Enlarging a page opens its own address. A page beside the conversation rides as `?page=`; a move within the same
 * route replaces the address unless it follows a link.
 */
async function serialize(page: DisplayPage | null, view: DisplayView, history: DisplayHistory): Promise<boolean> {
  const { page: _page, ...rest } = route.query;
  const to: RouteLocationRaw =
    page && view === "full" && display.view.value === "side"
      ? page.address
      : { query: page ? { ...rest, page: page.address } : rest, hash: route.hash };
  const destination = router.resolve(to);
  const target = destination.fullPath;
  displayNavigation = target;
  try {
    const failure = await (history === "push" || destination.path !== route.path ? router.push(to) : router.replace(to));
    return !failure || isNavigationFailure(failure, NavigationFailureType.duplicated);
  } finally {
    if (displayNavigation === target) displayNavigation = null;
  }
}

/** Leaving a native page's draft asks first, by the platform's own question; a panel answers for itself. */
const leave = useLeaveConfirmation();
const admitPage = usePageAdmission();
const display = useConversationDisplay({
  features: () => workbench.value.features,
  resolve: resolvePage,
  ...(admitPage ? { admit: (address: string) => admitPage(address) } : {}),
  serialize,
  context: (page, reported) => ({
    url: page.address,
    label: pageLabel(page.featureId, reported),
    selection: selectionIn(page, reported),
    ...(reported?.highlights?.length ? { highlights: reported.highlights } : {}),
    ...(reported?.state && Object.keys(reported.state).length ? { state: reported.state } : {}),
    ...(reported?.forms?.length ? { forms: reported.forms } : {}),
  }),
  leave: { leaves: (address) => leave.leaves(address?.split("?")[0] ?? ""), confirm: () => leave.confirm() },
});
let activePageController: DisplayPageController | null = null;
function registerActivePageController(instance: string, controller: DisplayPageController) {
  activePageController = controller;
  const unregister = display.registerPageController(instance, controller);
  return () => {
    if (activePageController === controller) activePageController = null;
    unregister();
  };
}
// Keep the platform unsaved-changes guard (route leaves, same-path side-pane history Back, and beforeunload) informed.
useUnsavedChanges({
  dirty: () => display.isDirty.value,
  paths: () => [route.path],
  guardSamePath: (fullPath) => {
    if (fullPath === displayNavigation) return Promise.resolve(true);
    const nextPage = queryText(router.resolve(fullPath).query.page);
    const currentPage = queryText(route.query.page);
    if (nextPage === currentPage) return Promise.resolve(true);
    const nextBase = nextPage?.split("?", 1)[0] ?? null;
    const currentBase = currentPage?.split("?", 1)[0] ?? null;
    if (nextBase !== currentBase) return leave.confirm();
    return activePageController?.guardNavigation?.({ address: nextPage! }) ?? Promise.resolve(true);
  },
});
// A native entry becomes resolvable beside the conversation when the reader's application catalog arrives.
watch(
  () => {
    const address = queryText(route.query.page);
    return address && pilot(address) ? address : null;
  },
  (address) => display.follow(address),
  { immediate: true },
);
/** The page the display shows, mounted from its address by the assembly's registry. */
const pilotPage = computed(() => (display.page.value ? pilot(display.page.value.address) : null));
const pageAddress = computed(() => display.page.value?.address ?? null);
const inAgentSettings = computed(() => {
  const path = pageAddress.value?.split("?")[0];
  return path === routes.agents.path || path === `${routes.agents.path}/detail`;
});
const inPanelApplication = computed(() => display.page.value?.featureId === PANEL_APPLICATION_PAGE_ID);

/** The open conversation. The address carries it while a page beside it is shown. */
const conversationId = ref<string | null>(null);
let linkedSessionAdmission = 0;

/** The session ownership fact, read before the address is allowed to open the conversation here. */
async function linkedSession(sessionId: string) {
  return (await client.readHistory(sessionId)).session;
}

/**
 * A session-only address is admitted before anything is shown: a conversation owned by another application's agent
 * never reaches the shell, so it cannot blank, redirect, or load half way.
 */
async function admitLinkedSession(id: string) {
  const admission = ++linkedSessionAdmission;
  if (!(await agentsKnown())) return;
  const linked = await linkedSession(id);
  if (unmounted.value || admission !== linkedSessionAdmission) return;
  if (linked.applicationId !== "agents") {
    if (unmounted.value || admission !== linkedSessionAdmission) return;
    ElMessage.error(t("assistant.sessionOtherApplication"));
    return;
  }
  nav.adoptAgent(linked.agentId);
  conversationId.value = id;
}

function openLinkedSession(id: string) {
  void admitLinkedSession(id).catch((error) => {
    if (!unmounted.value) ElMessage.error(error instanceof Error ? error.message : String(error));
  });
}

watch(
  () => route.query.sessionId,
  (id) => {
    if (requestedAgent() || requestedAgentKind()) return;
    if (typeof id === "string" && id !== conversationId.value) openLinkedSession(id);
  },
);
const shell = ref<InstanceType<typeof AgentShell> | null>(null);

/**
 * An answer may link a page of the platform; the shell asks here rather than importing another application's routes.
 * Any other page of the platform that the router can resolve opens at its real address. A host outside the platform is
 * never one of these.
 */
function pageLinks(href: string): (() => void) | null {
  const address = href.replace(/^#/, "");
  if (!address.startsWith("/") || address.startsWith("//")) return null;
  const resolved = router.resolve(address);
  const leaf = resolved.matched.at(-1);
  if (!leaf || leaf.redirect) return null;
  return () => void router.push({ path: resolved.path, query: resolved.query, hash: resolved.hash });
}

watch(agentId, (id) => {
  if (id) rememberAgent(id);
});
// The conversation this tab holds is what a page's own composer goes on in: same tab, same agent.
watch(conversationId, (id) => {
  if (id && agentId.value) rememberSession(agentId.value, id);
});

/** What the reader calls a page this application opens beside the conversation. */
function pageLabel(_id: string, reported: PageContext | null): string {
  return reported?.label ?? "";
}

/** What the reader has selected in the page. A panel reports its own selection once it has one. */
function selectionIn(page: DisplayPage, reported: PageContext | null): readonly PageSelection[] {
  if (page.featureId === PANEL_APPLICATION_PAGE_ID) return reported?.selection ?? [];
  return [];
}

const labels = useShellLabels();
const workbench = computed<ShellWorkbenchDeclaration>(() => ({
  id: WORKBENCH_ID,
  label: appearance.value?.brand?.name || props.defaultBrandName,
  features: workbenchFeatures(
    props.features,
    inPanelApplication.value
      ? panelApplicationPageFeature(display.pageContext.value?.label || pageAddress.value!, pageAddress.value!, true)
      : null,
  ),
}));

/**
 * The one navigation state: the platform column lists the agents and conversations from it, and this conversation
 * sends and promotes into it, so the two cannot disagree.
 */
const nav = useAgentNav({
  client: () => client,
  agentId: () => agentId.value,
  setAgentId: (id) => (agentId.value = id),
  sessionId: () => conversationId.value,
  setSessionId: (id) => (conversationId.value = id),
  onLeaveConversation: () => {
    if (placingFrom === null || display.page.value?.address.split("?")[0] !== placingFrom) void display.close();
  },
});
watch(locale, () => {
  void nav.loadAgents().catch((error) => ElMessage.error(error instanceof Error ? error.message : String(error)));
});

/** The settings the account may open: the agents' settings, or model usage when that is all the account may open. */
const canOpen = usePageAccess();
const editsAgents = computed(() => canOpen(routes.agents.path));
const opensModels = computed(() => canOpen(routes.usage.path));

function openSettings() {
  if (!editsAgents.value) return void router.push(routes.usage.path);
  void router.push(routes.agents.path);
}

// Both sidebar views follow their runs through the same page-level stream.
useSessionRunFeed({
  port: client.sessionRuns,
  sessions: () => nav.sessions.value,
  presentation: true,
  onError: (error) => ElMessage.error(error instanceof Error ? error.message : String(error)),
});

/** The column's own entry at the foot. */
const bottomEntry = computed<ShellBottomEntry | null>(() =>
  editsAgents.value
    ? { label: t("assistant.featureAgents"), icon: "agents", page: inAgentSettings.value ? PANEL_APPLICATION_PAGE_ID : undefined }
    : opensModels.value
      ? { label: t("assistant.featureAgents"), icon: "agents" }
      : null,
);

/** The link's own parameters, consumed once. */
let consumedLink: string | null = null;
let pendingLink: string | null = null;
let linkRequest = 0;
const unmounted = ref(false);
onBeforeUnmount(() => {
  unmounted.value = true;
});
/** The page a link's message comes from while the link chooses its conversation; that page stays open. */
let placingFrom: string | null = null;

function giveBack(prompt: string | null) {
  pendingLink = null;
  if (prompt) void nextTick(() => shell.value?.fill(prompt));
}
const knowsPage = () =>
  display.load.value.status !== "loading" && nav.agentsState.value === "ready"
  && (display.pageSkill.value === null || nav.pageAgents.value !== null);

async function pageKnown(): Promise<boolean> {
  const settled = () => unmounted.value || knowsPage() || nav.agentsState.value === "error";
  if (!settled()) {
    await new Promise<void>((resolve) => {
      const stop = watch(settled, (now) => {
        if (!now) return;
        stop();
        resolve();
      });
    });
  }
  return !unmounted.value && nav.agentsState.value !== "error";
}

async function agentsKnown(): Promise<boolean> {
  if (nav.agentsState.value === "error") {
    await nav.loadAgents().catch((error) => {
      if (!unmounted.value) ElMessage.error(error instanceof Error ? error.message : String(error));
    });
  }
  const settled = () => unmounted.value || nav.agentsState.value !== "loading";
  if (!settled()) {
    await new Promise<void>((resolve) => {
      const stop = watch(settled, (now) => {
        if (!now) return;
        stop();
        resolve();
      });
    });
  }
  return !unmounted.value && nav.agentsState.value === "ready";
}
const linkAddress = () =>
  JSON.stringify([
    requestedAgent(),
    requestedAgentKind(),
    queryText(route.query.sessionId),
    queryText(route.query.prompt),
    queryText(route.query.prefill),
    queryText(route.query.page),
  ]);

/**
 * Applies `?agentId=` or `?agentKind=` once the agents are known. A disabled or missing agent is reported and the page
 * keeps the agent its own rule chose. An enabled one is selected, and then the named conversation opens, or a new one
 * starts and, with `&prompt=`, sends it as its first message, or with `&prefill=`, fills the composer without sending.
 */
async function openRequestedAgent() {
  const id = requestedAgent();
  const kind = requestedAgentKind();
  if (!id && !kind) return;
  const address = linkAddress();
  if (pendingLink === address || consumedLink === address) return;
  pendingLink = address;
  const request = ++linkRequest;
  const stale = () => unmounted.value || request !== linkRequest;
  const session = queryText(route.query.sessionId);
  const prompt = queryText(route.query.prompt);
  const prefill = queryText(route.query.prefill);
  const draft = prompt ?? prefill;
  const page = queryText(route.query.page);
  const {
    agentId: _agent,
    agentKind: _agentKind,
    sessionId: _session,
    prompt: _prompt,
    prefill: _prefill,
    ...query
  } = route.query;
  await router.replace({ query: page ? { ...query, page } : query });
  if (stale()) return;
  const ready = page ? await pageKnown() : await agentsKnown();
  if (stale()) return;
  if (!ready) return giveBack(draft);
  if (session) {
    let linked: Awaited<ReturnType<typeof linkedSession>>;
    try {
      linked = await linkedSession(session);
    } catch (error) {
      ElMessage.error(error instanceof Error ? error.message : String(error));
      return giveBack(draft);
    }
    if (stale()) return;
    if (linked.applicationId !== "agents") {
      ElMessage.error(t("assistant.sessionOtherApplication"));
      return giveBack(draft);
    }
  }
  const matched = id
    ? nav.agents.value.find((agent) => agent.id === id && agent.enabled)
    : nav.agents.value.find((agent) => agent.kind === kind && agent.enabled);
  if (!matched) {
    ElMessage.error(t("assistant.agentUnavailable"));
    return giveBack(draft);
  }
  const targetId = matched.id;
  agentId.value = targetId;
  await nextTick();
  if (stale()) return;
  placingFrom = page?.split("?")[0] ?? null;
  if (session) {
    nav.selectSession(session);
  } else if (prefill && !page) {
    nav.startNew();
  } else {
    const held = readRememberedSession(targetId);
    if (held && !nav.sessions.value.some((row) => row.id === held)) await nav.loadSessions();
    if (stale()) {
      placingFrom = null;
      return;
    }
    const continuing = held !== null && nav.sessions.value.some((row) => row.id === held);
    if (continuing) nav.selectSession(held);
    else nav.startNew();
  }
  placingFrom = null;
  if (page) {
    await display.navigate(page, { view: "side", history: "replace" });
    if (stale()) return;
    await nextTick();
    if (stale()) return;
    if (!(await pageKnown())) {
      if (stale()) return;
      return giveBack(draft);
    }
    if (stale()) return;
  }
  if (prompt) {
    await nextTick();
    if (stale()) return;
    await shell.value!.send(prompt);
  } else if (prefill) {
    await nextTick();
    if (stale()) return;
    shell.value!.fill(prefill);
  }
  if (stale()) return;
  pendingLink = null;
  consumedLink = address;
}
watch(
  () => [route.query.agentId, route.query.agentKind] as const,
  ([id, kind]) => {
    if (!id && !kind) consumedLink = null;
    void openRequestedAgent();
  },
);

/** Open a board from the workbench's dashboard actions. */
function openDashboardPage(dashboardId: string) {
  void router.push({ path: routes.dashboards.path, query: { dashboardId } });
}

function reportPanelContext(context: PageContext) {
  display.context(context);
}

function reportPanelAddress(input: DisplayPageAddressInput) {
  display.address(input);
}

onMounted(async () => {
  try {
    appearance.value = await getWorkbenchAppearance();
  } catch {
    ElMessage.error(t("appearance.loadFailed"));
  }
  await nav.loadAgents().then(openRequestedAgent, (error) => ElMessage.error(error instanceof Error ? error.message : String(error)));
  const linkedSession = queryText(route.query.sessionId);
  if (!requestedAgent() && !requestedAgentKind() && linkedSession && linkedSession !== conversationId.value) openLinkedSession(linkedSession);
  await nav.loadSessions();
});

function appearanceSaved(value: WorkbenchAppearance) {
  appearance.value = value;
  editingBrand.value = false;
}
</script>

<template>
  <AgentShell
    ref="shell"
    v-bind="$attrs"
    class="business-conversation-shell"
    v-model:agent-id="agentId"
    v-model:session-id="conversationId"
    :display="display"
    :page-links="pageLinks"
    :workbench="workbench"
    :title="workbench.label"
    agent-picker
    :bottom="bottomEntry"
    :client="client"
    :labels="labels"
    :nav="nav"
    :feedback="feedback"
    :panel-operations="panelOperations"
    :artifact-renderers="artifactRenderers"
    @error="ElMessage.error($event)"
    @feature-action="emit('featureAction', $event)"
    @open-bottom="openSettings"
  >
    <template #feature="{ featureId: page }">
      <component
        :is="pilotPage.component"
        v-if="pilotPage"
        :key="display.page.value!.instance"
        v-bind="pilotPage.props"
        :take-opened-entry="display.page.value?.takeOpenedEntry"
        :object-refresh="display.objectRefresh.value"
        :live-state="display.liveState.value"
        :register-page-controller="(controller: DisplayPageController) => registerActivePageController(display.page.value!.instance, controller)"
        @context="reportPanelContext"
        @display-address="reportPanelAddress"
        @display-loaded="display.loaded"
        @display-dirty="display.dirty"
        @display-skill="display.skill"
        @objects-changed="inAgentSettings ? nav.loadAgents() : undefined"
      />
      <slot v-else name="feature" :feature-id="page" />
    </template>
    <template #artifact-actions="{ artifact, title, caption }">
      <DatasetActions :artifact="artifact" :title="title" @open-dashboard="openDashboardPage" />
      <ChartFileActions :artifact="artifact" :title="title" :caption="caption" @open-dashboard="openDashboardPage" />
    </template>
    <template #message-actions="{ sessionId, runId }">
      <TurnDiagnoseButton v-if="sessionId && runId" :session-id="sessionId" :run-id="runId" />
    </template>
  </AgentShell>
  <WorkbenchAppearanceDialog
    v-if="editingBrand"
    :default-logo="defaultLogo"
    :default-brand-name="defaultBrandName"
    @close="editingBrand = false"
    @saved="appearanceSaved"
  />
</template>

<style scoped>
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  border-radius: var(--radius-sm);
}
</style>
