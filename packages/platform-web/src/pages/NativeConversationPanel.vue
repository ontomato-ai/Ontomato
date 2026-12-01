<script setup lang="ts">
import { cloneVNode, computed, inject, onBeforeUnmount, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute } from "vue-router";
import { usePageCounter, type ConversationDisplay, type PanelChatHost, type ServePageComposer } from "@ontomato/agent-shell-ui";
import type { DirectPanelMount } from "@ontomato/apps-sdk/direct";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import {
  PLATFORM_CONVERSATION_PANEL_ID,
  isApplicationPanelUse,
  type ApplicationPanelUse,
  type FrameConversationEntry,
} from "@ontomato/contracts/product-panels";
import { PanelHost, type PanelHostLabels, type PanelInstanceView } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { applicationFrameHostKey } from "../application-frame-context";
import { servePageComposer } from "../app-host";
import { panelEntryInputs, routeOpenedEntry } from "../panel-entries";
import { platformPanelHost, type PanelObjectChange } from "../panel-host";
import type { PanelSessionFeed } from "../panel-session-runs";

const props = defineProps<{
  display: ConversationDisplay;
  feed: PanelSessionFeed;
  chat: Pick<PanelChatHost, "feedback" | "panelOperations" | "pageLinks" | "artifactRenderers" | "artifactActions">;
  /** The application whose frame conversation this panel serves; absent, the agent platform's registered entry. */
  applicationId?: string;
  conversationEntry?: FrameConversationEntry;
}>();
const emit = defineEmits<{
  state: [values: Readonly<Record<string, RuntimeJsonValue>>];
  ready: [mounted: boolean];
}>();
const route = useRoute();
const frame = inject(applicationFrameHostKey, null);
const pageCounter = usePageCounter();
const { t, locale, fallbackLocale } = useI18n();
type PublicPanel = Pick<PanelInstanceView, "refresh" | "applyState" | "invoke"> & {
  direct: PanelInstanceView["direct"]["value"];
  mountId: PanelInstanceView["mountId"]["value"];
  operations: readonly { id: string }[];
};
const host = shallowRef<PublicPanel | null>(null);

watch(() => Boolean(host.value?.direct), mounted => emit("ready", mounted), { immediate: true });
onBeforeUnmount(() => { if (host.value?.direct) emit("ready", false); });

function mountedPanel() {
  if (!host.value?.direct) throw new Error("The conversation panel is not mounted");
  return host.value;
}

defineExpose({
  applyState: (patch: Readonly<Record<string, RuntimeJsonValue>>) => mountedPanel().applyState(patch),
  invoke: (id: string, input?: Readonly<Record<string, unknown>>) => mountedPanel().invoke(id, input),
  operations: computed(() => host.value?.operations ?? []),
  renderAgentPicker() {
    const panel = host.value;
    if (!panel?.direct) return null;
    const { mount } = panel.direct;
    if (!("member" in mount) || typeof mount.member !== "function") return null;
    // Draw this instance's declared nested member in the native column using the SDK's usual member renderer.
    const picker = (mount as Pick<DirectPanelMount, "member">).member("agentPicker");
    return cloneVNode(picker, { key: `${panel.mountId}:${String(picker.key)}` });
  },
});

function changed(change: PanelObjectChange) {
  host.value?.refresh(change.target, change.affected, change.operation);
  props.display.refreshObjects(change);
}

// The shell resolves entry targets while the adjacent page supplies its own candidate directory.
const serveNativeComposer: ServePageComposer = expand => watch(
  () => Boolean(props.display.pageSkill.value ?? props.display.feature.value?.pageSkill),
  (pageOwnsEntry, _previous, onCleanup) => {
    if (!pageOwnsEntry) onCleanup(servePageComposer(expand));
  },
  { immediate: true, flush: "sync" },
);

// The route guard already admitted the agent platform's exact entry, including the bundled content. An application's
// frame-conversation entry instead uses the platform's one standard conversation panel for that entry.
const placement = shallowRef<{ use: ApplicationPanelUse; port: ReturnType<typeof platformPanelHost> } | null>(null);
if (props.conversationEntry && props.applicationId) {
  const entry = props.conversationEntry;
  const use: ApplicationPanelUse = {
    id: entry.id,
    pageKey: entry.pageKey,
    panelId: PLATFORM_CONVERSATION_PANEL_ID,
    path: entry.path,
    names: entry.names,
    inputs: { sessionApplicationId: { literal: props.applicationId } },
    defaultAgent: entry.defaultAgent,
    pageComposer: "none",
  };
  placement.value = {
    use,
    port: platformPanelHost(props.applicationId, use, changed, undefined, undefined, pageCounter,
      undefined, undefined, () => props.display, props.feed, null, props.chat, serveNativeComposer),
  };
}
watch(() => props.conversationEntry ? null : routeOpenedEntry(route, platformRoutes.chat.path), () => {
  if (props.conversationEntry) return;
  const opened = routeOpenedEntry(route, platformRoutes.chat.path);
  if (!opened || opened.applicationId !== "agents" || opened.use.id !== "agents" || !isApplicationPanelUse(opened.use)) {
    placement.value = null;
    return;
  }
  const use: ApplicationPanelUse = {
    ...opened.use,
    inputs: { ...opened.use.inputs, sessionApplicationId: { literal: "agents" } },
  };
  placement.value = {
    use,
    port: platformPanelHost(opened.applicationId, use, changed, undefined, undefined, pageCounter,
      undefined, undefined, () => props.display, props.feed, opened.content, props.chat, serveNativeComposer),
  };
}, { immediate: true });
const labels = computed<PanelHostLabels>(() => ({
  notStarted: t("platform.panelNotStarted"),
  failures: {
    fileUnavailable: t("platform.panelFileUnavailable", { file: "{file}" }),
    scriptThrew: t("platform.panelScriptThrew"),
    scriptRejected: t("platform.panelScriptRejected"),
  },
  content: { styleOutside: t("platform.panelStyleOutside") },
  refresh: t("common.refresh"),
}));
const language = computed(() => ({ locale: locale.value, fallback: String(fallbackLocale.value) }));
const entryInputs = computed(() => {
  if (!placement.value) return {};
  const base = panelEntryInputs(placement.value.use, frame?.frameState.value ?? {});
  const descriptions = props.conversationEntry?.descriptions;
  if (!descriptions) return base;
  const description = descriptions[locale.value] ?? descriptions[String(fallbackLocale.value)] ?? descriptions.en;
  return description ? { ...base, conversationDescription: description } : base;
});
</script>

<template>
  <PanelHost
    v-if="placement"
    :key="placement.use.panelId"
    :entry-inputs="entryInputs"
    ref="host"
    class="native-conversation-panel"
    :port="placement.port"
    :address="placement.use.path"
    :labels="labels"
    :language="language"
    @context="emit('state', $event.state ?? {})"
    @withdrawn="placement = null"
  />
  <p v-else role="alert">{{ t("assistant.loadFailed") }}</p>
</template>

<style scoped>
.native-conversation-panel {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
</style>
