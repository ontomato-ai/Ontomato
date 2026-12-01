<script setup lang="ts">
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Component, type FunctionalComponent, type PropType, type VNode } from "vue";
import { platformRoutes as routes } from "@ontomato/platform-shell/routes";
import { ElMessage } from "element-plus";
import { useI18n } from "vue-i18n";
import { isNavigationFailure, NavigationFailureType, useRoute, useRouter, type RouteLocationRaw } from "vue-router";
import {
  AgentShell, useAgentNav, useConversationDisplay, useSessionRunFeed,
  type DisplayHistory, type DisplayPage, type DisplayPageController, type DisplayView, type PageContext, type PageSelection,
  type PanelChatHost, type ShellBottomEntry, type ShellFeatureDeclaration, type ShellWorkbenchDeclaration,
} from "@ontomato/agent-shell-ui";
import { useLeaveConfirmation, usePageAccess, usePageAdmission, usePilotPage, useUnsavedChanges, type PanelInstanceView } from "@ontomato/platform-shell";
import "@ontomato/agent-shell-ui/style.css";
import type { DisplayPageAddressInput } from "@ontomato/contracts/agent-presentation";
import type { WorkbenchAppearance } from "@ontomato/contracts/workbench-appearance";
import { getWorkbenchAppearance } from "../api";
import { createAssistantClient, createAssistantFeedback, createPanelOperationSettings } from "../assistant-host";
import { readRememberedAgent, readRememberedSession, rememberAgent, rememberSession } from "../remembered-agent";
import { useShellLabels } from "../../../composables/useShellLabels";
import { agentArtifactTargetSchema, type AgentArtifactTarget, type AgentHostSession } from "@ontomato/contracts/agent-host";
import { panelOperationConfirmationResultSchema } from "@ontomato/contracts/panel-agent";
import type { DefaultAgent } from "@ontomato/contracts/default-agent";
import { AGENT_DEFINITION, AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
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

/** The workbench host's artifact business actions, shared by the native shell and panel-mounted conversations. */
const WorkbenchArtifactActions = defineComponent({
  name: "WorkbenchArtifactActions",
  props: {
    artifact: { type: Object as PropType<RuntimeArtifact>, required: true },
    title: { type: String, required: true },
    caption: { type: String, default: undefined },
  },
  setup(props) {
    return () => [
      h(DatasetActions, { artifact: props.artifact, title: props.title, onOpenDashboard: openDashboardPage }),
      h(ChartFileActions, { artifact: props.artifact, title: props.title, caption: props.caption, onOpenDashboard: openDashboardPage }),
    ];
  },
});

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
    conversationPanel?: Component;
    /** Additional static placement props of the conversation panel implementation. */
    conversationPanelProps?: Record<string, unknown>;
    /** The application whose agents this conversation host serves; the agent platform is the default. */
    applicationId?: string;
    /** Stable shell identifier; the agent platform keeps the existing "business" value. */
    workbenchId?: string;
    /**
     * The path of this application's pure conversation entry. When set, feature-page paths stay inside this host:
     * a full feature serializes to its own path, and a side conversation serializes to this path with `?page=`.
     */
    conversationPath?: string;
    /** The application conversation entry's registered default agent. */
    defaultAgent?: DefaultAgent;
    /** Whether to read and apply the agent platform's editable appearance; application conversation hosts do not. */
    usePlatformAppearance?: boolean;
    /** Whether the column foot offers the agent platform's settings entry. */
    showAgentSettings?: boolean;
    /** Explicitly override whether the column heads with an agent picker; null keeps the host's usual rule. */
    agentPicker?: boolean | null;
    /**
     * What a composer of this host asks about, when the host's conversation entry says it in its own descriptions;
     * the agent platform keeps the generic line.
     */
    composerPlaceholder?: string;
  }>(),
  {
    features: () => [],
    applicationId: "agents",
    workbenchId: "business",
    usePlatformAppearance: true,
    showAgentSettings: true,
    agentPicker: null,
  },
);

const emit = defineEmits<{ featureAction: [id: string] }>();

const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const client = createAssistantClient(undefined, {
  applicationId: props.applicationId,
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
const agentId = ref<string | null>(props.applicationId === "agents" ? readRememberedAgent() : null);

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
function featureForAddress(address: string): ShellFeatureDeclaration | null {
  const path = address.split("?", 1)[0];
  return props.features.find((feature) => feature.address && feature.address.split("?", 1)[0] === path) ?? null;
}

function resolvePage(href: string): DisplayPage | null {
  const address = href.replace(/^#/, "");
  if (!address.startsWith("/") || address.startsWith("//")) return null;
  const page = pilot(address);
  if (!page) return null;
  const feature = featureForAddress(address);
  return { featureId: feature?.id ?? page.id, address, instance: page.instance ?? address };
}

let displayNavigation: string | null = null;

/**
 * Enlarging a page opens its own address. A page beside the conversation rides as `?page=`; a move within the same
 * route replaces the address unless it follows a link.
 */
async function serialize(page: DisplayPage | null, view: DisplayView, history: DisplayHistory): Promise<boolean> {
  const { page: _page, ...rest } = route.query;
  const to: RouteLocationRaw = props.conversationPath
    ? page && view === "full"
      ? page.address
      : { path: props.conversationPath, query: page ? { page: page.address } : {}, hash: route.hash }
    : page && view === "full" && display.view.value === "side"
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
  feature: (id) => {
    const feature = workbench.value.features.find((entry) => entry.id === id && entry.address);
    return feature?.address ? resolvePage(feature.address) : null;
  },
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
    const embedded = queryText(route.query.page);
    if (embedded && pilot(embedded)) {
      return props.conversationPath
        ? { address: embedded, view: "side" as const }
        : { address: embedded, view: undefined };
    }
    if (props.conversationPath && route.path !== props.conversationPath) {
      const address = route.fullPath;
      if (pilot(address)) return { address, view: "full" as const };
    }
    return null;
  },
  (target) => display.follow(target?.address ?? null, target?.view),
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
const conversationPanelHost = shallowRef<(Pick<PanelInstanceView, "applyState" | "invoke"> & {
  renderAgentPicker?(): VNode | null;
  operations?: readonly { id: string }[];
}) | null>(null);
const ConversationAgentPicker: FunctionalComponent = () => conversationPanelHost.value?.renderAgentPicker?.() ?? null;
const conversationPanelState = shallowRef<Readonly<Record<string, RuntimeJsonValue>>>({});
const conversationPanelMounted = ref(false);
const panelChoosesAgents = computed(() => Boolean(props.conversationPanel));
const conversationAgentPickerShown = computed(() => panelChoosesAgents.value && props.agentPicker !== false);
let pendingPrefill: string | null = null;
function writeConversationDraft(value: string) {
  if (!conversationPanelMounted.value || !conversationPanelHost.value) {
    pendingPrefill = value;
  } else if (value !== conversationPanelState.value.draft) {
    conversationPanelHost.value.applyState({ draft: value });
  }
}
const conversationDraft = computed({
  get: () => queryText(conversationPanelState.value.draft) ?? "",
  set: writeConversationDraft,
});
const conversationReady = computed(() => conversationPanelMounted.value && conversationPanelState.value.status === "ready");
const sendingFromPane = ref(false);
const selectedPageAgent = computed(() => {
  if (!conversationPanelMounted.value || !conversationId.value || !display.pageSkill.value) return null;
  const { agentTarget, sessionId, selectedAgentDisplay, status } = conversationPanelState.value;
  if (status !== "ready" || sessionId !== conversationId.value) return null;
  if (!agentTarget || typeof agentTarget !== "object" || !("primaryKey" in agentTarget)) return null;
  if (!selectedAgentDisplay || typeof selectedAgentDisplay !== "object" || Array.isArray(selectedAgentDisplay)) return null;
  const { id, name, icon } = selectedAgentDisplay;
  if (typeof id !== "string" || id !== agentId.value || id !== agentTarget.primaryKey
      || typeof name !== "string" || (icon !== null && typeof icon !== "string")) return null;
  return { id, name, icon };
});
const cancelRunId = computed(() => {
  const { sessionTarget, cancelRunId } = conversationPanelState.value;
  return sessionTarget && typeof sessionTarget === "object" && "primaryKey" in sessionTarget
    && sessionTarget.primaryKey === conversationId.value ? queryText(cancelRunId) : null;
});
const shell = ref<InstanceType<typeof AgentShell> | null>(null);
const conversationServices: Pick<PanelChatHost, "feedback" | "panelOperations" | "pageLinks" | "artifactRenderers" | "artifactActions"> = {
  feedback, panelOperations, pageLinks, artifactRenderers, artifactActions: WorkbenchArtifactActions,
};

function objectTarget(className: string, primaryKey: string | null) {
  return primaryKey ? { className, primaryKey } : null;
}

function reportConversationState(state: Readonly<Record<string, RuntimeJsonValue>>) {
  conversationPanelState.value = state;
  const id = queryText(state.sessionId);
  if (id && conversationId.value === null && state.sessionTarget && typeof state.sessionTarget === "object"
    && "primaryKey" in state.sessionTarget && state.sessionTarget.primaryKey === id) {
    conversationId.value = id;
    void nav.loadSessions();
  }
  const agent = queryText(state.agentId);
  const target = state.agentTarget;
  const selectedAgent = target && typeof target === "object" && "primaryKey" in target ? queryText(target.primaryKey) : null;
  if (agent && selectedAgent === agent && id === conversationId.value && agent !== agentId.value) nav.adoptAgent(agent);
  else if (panelChoosesAgents.value && selectedAgent && selectedAgent !== agentId.value) {
    if (state.requestedSessionId === id && id !== null) nav.adoptAgent(selectedAgent);
    else agentId.value = selectedAgent;
  }
}

watch([agentId, conversationId, conversationPanelMounted], ([agent, session, ready], old) => {
  if (!ready) return;
  const patch = {
    ...(old[0] !== agent || !old[2] ? { agentTarget: objectTarget(AGENT_DEFINITION, agent) } : {}),
    ...(old[1] !== session || !old[2] ? { sessionTarget: objectTarget(AGENT_SESSION, session) } : {}),
    ...(pendingPrefill !== null ? { draft: pendingPrefill } : {}),
  };
  pendingPrefill = null;
  conversationPanelHost.value!.applyState(patch);
}, { flush: "sync" });

async function invokeChatOperation(operation: "createSession" | "send" | "cancel", input?: Record<string, unknown>) {
  const port = conversationPanelHost.value;
  if (!port || !conversationPanelMounted.value) throw new Error(t("assistant.loadFailed"));
  const value = await port.invoke(`chat.${operation}`, input);
  if (!value || typeof value !== "object" || !("decision" in value)) throw new Error(t("assistant.loadFailed"));
  const receipt = panelOperationConfirmationResultSchema.parse({
    decision: value.decision,
    ...("response" in value ? { response: value.response } : {}),
  });
  if (receipt.decision === "cancel") return null;
  if (receipt.response.kind === "not-dispatched") throw new Error(receipt.response.message);
  const outcome = receipt.response.outcome;
  if (outcome?.kind === "success") return outcome.data;
  throw new Error(outcome && "message" in outcome ? outcome.message : t("assistant.loadFailed"));
}

let paneSubmission = 0;
function resetPaneSubmission() {
  paneSubmission++;
  sendingFromPane.value = false;
}

async function sendInConversation(text: string, continuation = false) {
  const agent = agentId.value;
  if (!agent || !conversationReady.value || sendingFromPane.value) return false;
  const request = ++paneSubmission;
  let session = conversationId.value;
  if (continuation && !session) return false;
  sendingFromPane.value = true;
  try {
    const context = display.pageContext.value;
    const suffix = conversationPanelState.value.contextSuffix;
    const line = suffix && typeof suffix === "object" && "sessionId" in suffix && suffix.sessionId === session
      && "suffix" in suffix && typeof suffix.suffix === "string" ? suffix.suffix : "";
    const binding = feed.stream?.binding;
    const pageSkillContext = display.pageSkill.value;
    const initialPage = context ? display.pageSnapshot(context) : undefined;
    if (!session) {
      const created = await invokeChatOperation("createSession");
      if (!created || request !== paneSubmission || agentId.value !== agent || conversationId.value || unmounted.value) return false;
      const id = queryText(created.sessionId);
      if (!id) throw new Error(t("assistant.loadFailed"));
      conversationId.value = id;
      session = id;
      void nav.loadSessions();
    }
    await nextTick();
    if (request !== paneSubmission || unmounted.value || agentId.value !== agent || conversationId.value !== session) return false;
    const receipt = await invokeChatOperation("send", {
      message: line ? `${text}\n\n${line}` : text,
      ...(pageSkillContext ? { pageSkillContext } : {}),
      ...(binding ? { presentationBinding: { ...binding, ...(initialPage ? { initialPage } : {}) } } : {}),
    });
    if (receipt !== null && conversationId.value === session && display.view.value === "full") {
      await display.setView("side");
    }
    return receipt !== null;
  } catch (error) {
    if (continuation) throw error;
    if (!unmounted.value && request === paneSubmission) ElMessage.error(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    if (request === paneSubmission) sendingFromPane.value = false;
  }
}

async function continueInConversation(text: string) {
  if (!await sendInConversation(text, true)) throw new Error(labels.value.working);
}

async function cancelInConversation() {
  const runId = cancelRunId.value;
  if (!runId) return;
  await invokeChatOperation("cancel", { runId }).catch(error =>
    ElMessage.error(error instanceof Error ? error.message : String(error)));
}

let linkedSessionAdmission = 0;

async function waitForConversationPanel() {
  if (!props.conversationPanel) return false;
  if (!conversationPanelMounted.value && !unmounted.value) {
    await new Promise<void>(resolve => {
      const stop = watch([conversationPanelMounted, unmounted], ([mounted, disposed]) => {
        if (mounted || disposed) { stop(); resolve(); }
      });
    });
  }
  return !unmounted.value && conversationPanelMounted.value;
}

async function admitLinkedSession(id: string) {
  const admission = ++linkedSessionAdmission;
  if (conversationId.value === id) return true;
  if (!await waitForConversationPanel() || admission !== linkedSessionAdmission || !conversationPanelHost.value) return false;
  const host = conversationPanelHost.value;
  host.applyState({ requestedSessionId: id });
  // Give the member the new request before interpreting its current report. Intermediate reports may be coalesced.
  await nextTick();
  const outcome = () => {
    if (admission !== linkedSessionAdmission || unmounted.value || !conversationPanelMounted.value) return false;
    const state = conversationPanelState.value;
    if (state.requestedSessionId !== id) return null;
    if (state.status === "ready" && state.sessionId === id) return true;
    if (state.status === "forbidden" || state.status === "error" || state.status === "other-application") return false;
    return null;
  };
  const ready = outcome() ?? await new Promise<boolean>(resolve => {
    const stop = watch(outcome, result => {
      if (result !== null) { stop(); resolve(result); }
    }, { flush: "sync" });
  });
  if (admission !== linkedSessionAdmission || unmounted.value) return false;
  host.applyState({ requestedSessionId: null });
  return ready;
}

function openLinkedSession(id: string) {
  void admitLinkedSession(id).then(admitted => {
    if (admitted) conversationId.value = id;
  });
}

watch(
  () => route.query.sessionId,
  (id, previous) => {
    if (requestedAgent() || requestedAgentKind()) return;
    if (typeof id === "string" && id !== conversationId.value) openLinkedSession(id);
    else if (id == null && typeof previous === "string") {
      linkedSessionAdmission++;
      if (conversationPanelMounted.value) conversationPanelHost.value?.applyState({ requestedSessionId: null });
      conversationId.value = null;
    }
  },
);

const displayedConversationArtifact = computed<AgentArtifactTarget | null>(() => {
  const target = display.target.value;
  if (target?.kind !== "artifact" || target.open.artifact.sessionId !== conversationId.value) return null;
  const { artifact: { sessionId, runId, path }, title } = target.open;
  return { sessionId, runId, path, ...(title && { title }) };
});

function sameArtifact(left: AgentArtifactTarget | null, right: AgentArtifactTarget | null) {
  return left?.sessionId === right?.sessionId && left?.runId === right?.runId && left?.path === right?.path;
}

function reportDisplayedArtifact() {
  if (!conversationPanelMounted.value) return;
  const reported = agentArtifactTargetSchema.safeParse(conversationPanelState.value.artifact).data ?? null;
  const displayed = displayedConversationArtifact.value;
  if (!sameArtifact(reported, displayed) || reported?.title !== displayed?.title) {
    conversationPanelHost.value?.applyState({ artifact: displayed });
  }
}

watch(display.target, (target, previous) => {
  if (target?.kind === "artifact" || previous?.kind === "artifact") reportDisplayedArtifact();
});

watch(() => conversationPanelState.value.artifact, async (value, _old, onCleanup) => {
  const displayed = displayedConversationArtifact.value;
  if (value === null && displayed) {
    await display.close();
    return;
  }
  const parsed = agentArtifactTargetSchema.safeParse(value);
  if (!parsed.success || parsed.data.sessionId !== conversationId.value) return;
  const target = parsed.data;
  if (sameArtifact(target, displayed)) {
    const shown = display.target.value;
    if (shown?.kind === "artifact" && target.title) display.nameArtifact(shown.open.key, target.title);
    return;
  }
  let watching = true;
  onCleanup(() => { watching = false; });
  try {
    const artifact = await client.resolveArtifact(target.sessionId, target.runId, target.path);
    if (!watching || conversationId.value !== target.sessionId) return;
    if (!artifact || !await display.openArtifact({ artifact, key: `${artifact.runId}:${artifact.path}`, title: target.title ?? artifact.path.split("/").at(-1)! })) {
      if (watching) reportDisplayedArtifact();
    }
  } catch (error) {
    if (watching) {
      reportDisplayedArtifact();
      ElMessage.error(error instanceof Error ? error.message : String(error));
    }
  }
});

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
/** The shell's labels, with the host conversation entry's own line for its composers when the host names one. */
const shellLabels = computed(() => props.composerPlaceholder
  ? { ...labels.value, placeholder: props.composerPlaceholder }
  : labels.value);
const workbench = computed<ShellWorkbenchDeclaration>(() => ({
  id: props.workbenchId,
  label: appearance.value?.brand?.name || props.defaultBrandName,
  features: workbenchFeatures(
    props.features,
    inPanelApplication.value
      ? panelApplicationPageFeature(display.pageContext.value?.label || pageAddress.value!, pageAddress.value!, true)
      : null,
  ),
}));


/** The platform column shares the selection with the mounted conversation and reads summaries from the directory. */
const nav = useAgentNav({
  client: () => client,
  chooseInitialAgent: (agents) => {
    const registered = props.defaultAgent;
    if (!registered) return null;
    const match = registered.kind === "id"
      ? agents.find((agent) => agent.id === registered.id)
      : agents.find((agent) => agent.kind === registered.agentKind);
    return match?.id ?? null;
  },
  agentId: () => agentId.value,
  setAgentId: (id) => (agentId.value = id),
  sessionId: () => conversationId.value,
  setSessionId: (id) => (conversationId.value = id),
  panelChoosesAgents: () => panelChoosesAgents.value,
  // Choosing a conversation closes the page open beside the one left, except the page a link is placing a message from:
  // that page is the message's, and drawing it again would only read it again.
  onLeaveConversation: () => {
    if (placingFrom === null || display.page.value?.address.split("?")[0] !== placingFrom) void display.close();
  },
});
function refreshSessionSummaries(ids: readonly string[]) {
  void nav.refreshSessionSummaries(ids).catch(error => ElMessage.error(error instanceof Error ? error.message : String(error)));
}
watch(display.objectRefresh, change => {
  const ids = change?.affected?.objects?.flatMap(object => object.objectType === AGENT_SESSION ? [object.primaryKey] : []);
  if (ids?.length) refreshSessionSummaries(ids);
}, { flush: "sync" });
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
const feed = useSessionRunFeed({
  port: client.sessionRuns,
  sessions: () => nav.sessions.value,
  presentation: true,
  onNotice(frame) {
    if (frame.type === "run_started" && (frame.sessionId === conversationId.value || nav.sessions.value.some(row => row.id === frame.sessionId))) {
      refreshSessionSummaries([frame.sessionId]);
    }
  },
  onError: (error) => ElMessage.error(error instanceof Error ? error.message : String(error)),
});

/** The column's own entry at the foot. */
const bottomEntry = computed<ShellBottomEntry | null>(() =>
  !props.showAgentSettings ? null
    : editsAgents.value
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
  if (prompt) writeConversationDraft(prompt);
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

function clearAgentLinkAddress() {
  const { agentId: _agent, agentKind: _kind, sessionId: _session, prompt: _prompt, prefill: _prefill, ...query } = route.query;
  return router.replace({ query, hash: route.hash });
}

async function admitPanelAgent(id: string | null, kind: string | null, stale: () => boolean) {
  if (!await waitForConversationPanel() || stale() || !conversationPanelHost.value) return false;
  const host = conversationPanelHost.value;
  const requested = { requestedAgentId: id, requestedAgentKind: id ? null : kind };
  host.applyState(requested);
  await nextTick();
  const outcome = () => {
    if (stale() || !conversationPanelMounted.value) return false;
    const state = conversationPanelState.value;
    if (queryText(state.requestedAgentId) !== requested.requestedAgentId
      || queryText(state.requestedAgentKind) !== requested.requestedAgentKind) return null;
    if (state.status === "forbidden" || state.status === "error") return false;
    const target = state.agentTarget;
    const chosen = target && typeof target === "object" && "primaryKey" in target ? queryText(target.primaryKey) : null;
    return state.status === "ready" && chosen && (!id || chosen === id) ? chosen : null;
  };
  const accepted = outcome() ?? await new Promise<string | false>(resolve => {
    const stop = watch(outcome, result => {
      if (result !== null) { stop(); resolve(result); }
    });
  });
  if (stale()) return false;
  host.applyState({ requestedAgentId: null, requestedAgentKind: null });
  return accepted;
}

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
  if (pendingLink === address || consumedLink === address) {
    await clearAgentLinkAddress();
    return;
  }
  pendingLink = address;
  const request = ++linkRequest;
  const stale = () => unmounted.value || request !== linkRequest;
  const session = queryText(route.query.sessionId);
  const prompt = queryText(route.query.prompt);
  const prefill = queryText(route.query.prefill);
  const draft = prompt ?? prefill;
  const page = queryText(route.query.page);
  // The link's own parameters go before anything is awaited; the page it was written on stays, carried by the address.
  await clearAgentLinkAddress();
  if (stale()) return;
  const ready = page ? await pageKnown() : await agentsKnown();
  if (stale()) return;
  if (!ready) return giveBack(draft);
  const usePanelTarget = panelChoosesAgents.value && !display.pageSkill.value;
  const targetId = usePanelTarget
    ? await admitPanelAgent(id, kind, stale)
    : nav.agents.value.find(agent => agent.enabled && (id ? agent.id === id : agent.kind === kind))?.id;
  if (stale()) return;
  if (!targetId) {
    if (!usePanelTarget) ElMessage.error(t("assistant.agentUnavailable"));
    return giveBack(draft);
  }
  agentId.value = targetId;
  await nextTick();
  if (stale()) return;
  placingFrom = page?.split("?")[0] ?? null;
  if (session) {
    if (!await admitLinkedSession(session) || stale()) return giveBack(draft);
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
    if (linkAddress() === address) await clearAgentLinkAddress();
    await nextTick();
    const operationsReady = () => ["chat.createSession", "chat.send"]
      .every(id => conversationPanelHost.value?.operations?.some(operation => operation.id === id));
    if (usePanelTarget && await waitForConversationPanel()
        && (conversationPanelState.value.status == null || conversationPanelState.value.status === "loading" || !operationsReady())) {
      await new Promise<void>(resolve => {
        const stop = watch(() => [conversationPanelState.value, operationsReady(), unmounted.value] as const, ([state, ready, disposed]) => {
          if (disposed || stale() || ready && (state.status === "ready" || state.status === "forbidden" || state.status === "error")) {
            stop(); resolve();
          }
        });
      });
    }
    if (stale()) return;
    writeConversationDraft(prompt);
    if (!await sendInConversation(prompt)) {
      pendingLink = null;
      return;
    }
  } else if (prefill) {
    await nextTick();
    if (stale()) return;
    writeConversationDraft(prefill);
  }
  if (stale()) return;
  if (linkAddress() === address) await clearAgentLinkAddress();
  if (stale()) return;
  // Placed: the address is spent, and the same one arriving again is the reader's next message.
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
  if (props.usePlatformAppearance) {
    try {
      appearance.value = await getWorkbenchAppearance();
    } catch {
      ElMessage.error(t("appearance.loadFailed"));
    }
  }
  // The column shows the list, so the agent platform loads it; the conversation only reads the state.
  const initialAgent = agentId.value;
  await nav.loadAgents().then(openRequestedAgent, (error) => ElMessage.error(error instanceof Error ? error.message : String(error)));
  const linkedSession = queryText(route.query.sessionId);
  if (!requestedAgent() && !requestedAgentKind() && linkedSession && linkedSession !== conversationId.value) openLinkedSession(linkedSession);
  if (agentId.value === initialAgent) await nav.loadSessions();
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
    v-model:draft="conversationDraft"
    :display="display"
    :page-links="pageLinks"
    :workbench="workbench"
    :title="workbench.label"
    :agent-picker="props.agentPicker ?? (!panelChoosesAgents || display.pageSkill.value !== null)"
    :current-agent-display="panelChoosesAgents ? selectedPageAgent : undefined"
    :bottom="bottomEntry"
    :client="client"
    :conversation-ready="conversationReady"
    :conversation-sending="sendingFromPane"
    :conversation-busy="cancelRunId !== null"
    :continue-conversation="continueInConversation"
    :labels="shellLabels"
    :nav="nav"
    :panel-operations="panelOperations"
    :artifact-renderers="artifactRenderers"
    @error="ElMessage.error($event)"
    @send="sendInConversation"
    @new-conversation="resetPaneSubmission"
    @stop="cancelInConversation"
    @feature-action="emit('featureAction', $event)"
    @open-bottom="openSettings"
  >
    <template v-if="conversationAgentPickerShown" #agent-picker>
      <div v-show="!display.pageSkill.value" data-agent-picker-placement><ConversationAgentPicker /></div>
    </template>
    <template v-if="conversationPanel" #conversation>
      <component :is="conversationPanel" ref="conversationPanelHost" :display="display" :feed="feed" :chat="conversationServices"
        v-bind="props.conversationPanelProps" @ready="conversationPanelMounted = $event" @state="reportConversationState" />
    </template>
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
    <template #artifact-actions="scope">
      <WorkbenchArtifactActions v-bind="scope" />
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
