<script setup lang="ts">
import { computed, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute } from "vue-router";
import { usePageCounter, type ConversationDisplay, type PanelChatHost } from "@ontomato/agent-shell-ui";
import { isApplicationPanelUse } from "@ontomato/contracts/product-panels";
import { PanelHost, type PanelHostLabels, type PanelInstanceView } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { routeOpenedEntry } from "../panel-entries";
import { platformPanelHost, type PanelObjectChange } from "../panel-host";
import type { PanelSessionFeed } from "../panel-session-runs";

const props = defineProps<{
  display: ConversationDisplay;
  feed: PanelSessionFeed;
  chat: Pick<PanelChatHost, "feedback" | "panelOperations" | "native">;
}>();
const route = useRoute();
const pageCounter = usePageCounter();
const { t, locale, fallbackLocale } = useI18n();
const host = shallowRef<Pick<PanelInstanceView, "refresh"> | null>(null);

function changed(change: PanelObjectChange) {
  host.value?.refresh(change.target, change.affected, change.operation);
  props.display.refreshObjects(change);
}

// The route guard already admitted this exact entry for this navigation, including the bundled content.
const placement = shallowRef<{ panelId: string; port: ReturnType<typeof platformPanelHost> } | null>(null);
watch(() => routeOpenedEntry(route, platformRoutes.chat.path), opened => {
  if (!opened || opened.applicationId !== "agents" || opened.use.id !== "agents" || !isApplicationPanelUse(opened.use)) {
    placement.value = null;
    return;
  }
  placement.value = {
    panelId: opened.use.panelId,
    port: platformPanelHost(opened.applicationId, opened.use, changed, undefined, undefined, pageCounter,
      undefined, undefined, () => props.display, props.feed, opened.content, props.chat),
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
</script>

<template>
  <PanelHost
    v-if="placement"
    :key="placement.panelId"
    ref="host"
    class="native-conversation-panel"
    :port="placement.port"
    :address="platformRoutes.chat.path"
    :labels="labels"
    :language="language"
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
