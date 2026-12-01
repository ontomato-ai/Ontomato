<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { appIcon } from "@ontomato/platform-shell";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { MessageActionContext } from "@ontomato/agent-shell-ui";
import OperationButton from "../base/OperationButton.vue";
import type { OperationOutcome } from "../base/operation-dispatch";
import { usePanelContext } from "../panel/context";
import { replyResultFiles, replyResultPaths } from "./result-actions";

const props = defineProps<{
  scope: MessageActionContext;
  artifacts: readonly RuntimeArtifact[];
  busy: boolean;
  pdfOperation: boolean;
  dashboardOperation: boolean;
  loadArtifacts?: (runId: string, text: string, sessionId: string) => Promise<RuntimeArtifact[]>;
  request: (message: string) => Promise<void>;
}>();
const { t } = useI18n();
const panel = usePanelContext();
const loaded = shallowRef<RuntimeArtifact[]>([]);
watch([() => props.scope.sessionId, () => props.scope.runId, () => props.scope.text, () => props.loadArtifacts], async (_, __, cleanup) => {
  loaded.value = [];
  let current = true;
  cleanup(() => { current = false; });
  if (!props.loadArtifacts || !props.scope.sessionId || !replyResultPaths(props.scope.text).length) return;
  try {
    const rows = await props.loadArtifacts(props.scope.runId, props.scope.text, props.scope.sessionId);
    if (current) loaded.value = rows;
  } catch {
    // Artifact admission failures leave delivery actions unavailable; the file card retains its own read state.
  }
}, { immediate: true });
const files = computed(() => replyResultFiles(props.scope, props.artifacts, loaded.value));
const pending = ref(false);
const failure = ref("");
const dashboardId = ref<string | null>(null);
const skippedCharts = ref(0);
const dashboardSources = computed(() => files.value.report ? [files.value.report, ...files.value.data] : files.value.data);
const dashboardParameters = computed(() => ({
  artifactId: dashboardSources.value[0]?.id,
  ...(dashboardSources.value.length > 1 ? { relatedArtifactIds: dashboardSources.value.slice(1).map(file => file.id) } : {}),
  name: t("conversationResults.dashboardName"),
}));
watch([() => props.scope.sessionId, () => props.scope.runId, () => props.scope.messageId], () => {
  dashboardId.value = null;
  skippedCharts.value = 0;
  failure.value = "";
});
const visible = computed(() => Boolean(props.scope.sessionId && props.scope.text.trim()));
const disabled = computed(() => props.busy || pending.value);

async function requestResult(kind: "ppt" | "pdf") {
  if (disabled.value) return;
  pending.value = true;
  failure.value = "";
  try {
    await props.request(t(`conversationResults.${kind}Request`, {
      source: files.value.report?.path ?? props.scope.text,
    }));
  } catch {
    failure.value = t("conversationResults.requestFailed");
  } finally {
    pending.value = false;
  }
}
function dashboardCreated(outcome: OperationOutcome) {
  if (outcome.kind === "success" && outcome.data && typeof outcome.data === "object"
      && "id" in outcome.data && typeof outcome.data.id === "string") {
    dashboardId.value = outcome.data.id;
    skippedCharts.value = "skippedCharts" in outcome.data && typeof outcome.data.skippedCharts === "number"
      ? outcome.data.skippedCharts : 0;
  }
}
async function openDashboard() {
  if (!dashboardId.value) return;
  const entry = panel.entryMenu?.value?.panelUses.find(entry => "panelId" in entry && entry.panelId === "builtin-product-dashboards");
  const path = entry?.path ?? "/dashboards";
  const [base, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("dashboardId", dashboardId.value);
  try {
    await panel.navigate(`${base}?${params}`);
  } catch {
    failure.value = t("conversationResults.openDashboardFailed");
  }
}
</script>

<template>
  <div v-if="visible" class="sdk-result-actions">
    <div class="sdk-result-action-buttons" role="group" :aria-label="t('conversationResults.actions')">
      <button v-if="dashboardId" type="button" @click="openDashboard">
        <component :is="appIcon('dashboards')" :size="14" />{{ t('conversationResults.openDashboard') }}
      </button>
      <OperationButton v-else-if="dashboardSources.length && dashboardOperation" :key="`dashboard-${dashboardSources[0]!.id}`"
        operation="createReportDashboard" :label="t('conversationResults.dashboard')" icon="dashboards" size="small"
        :disabled="disabled" :parameters="dashboardParameters"
        :notify-success="false" @done="dashboardCreated" />
      <button v-else type="button" disabled :title="t('conversationResults.dashboardNeedsData')">
        <component :is="appIcon('dashboards')" :size="14" />{{ t('conversationResults.dashboard') }}
      </button>
      <button type="button" :disabled="disabled" @click="requestResult('ppt')">
        <component :is="appIcon('presentation')" :size="14" />{{ t('conversationResults.ppt') }}
      </button>
      <OperationButton v-if="files.report && pdfOperation" :key="`pdf-${files.report.id}`" operation="downloadReportPdf"
        :label="t('conversationResults.pdf')" icon="download" size="small" :disabled="disabled"
        :parameters="{ artifactId: files.report.id }" :notify-success="false" />
      <button v-else type="button" :disabled="disabled" @click="requestResult('pdf')">
        <component :is="appIcon('download')" :size="14" />{{ t('conversationResults.generatePdf') }}
      </button>
    </div>
    <span v-if="dashboardId" role="status" aria-live="polite">
      {{ t(skippedCharts ? 'conversationResults.dashboardSavedWithoutSomeCharts' : 'conversationResults.dashboardSaved') }}
    </span>
    <span v-if="pending" role="status" aria-live="polite">{{ t('conversationResults.submitting') }}</span>
    <span v-if="failure" class="failure" role="alert">{{ failure }}</span>
  </div>
</template>

<style scoped>
.sdk-result-actions { display: flex; flex-direction: column; gap: 8px; width: 100%; min-width: 0; margin-top: 4px; }
.sdk-result-action-buttons { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; }
.sdk-result-action-buttons :deep(.sdk-operation-button) { display: contents; }
.sdk-result-action-buttons :deep(.sdk-operation-button > p) { flex-basis: 100%; order: 1; margin: 0; font-size: 12px; color: var(--el-text-color-secondary); }
.sdk-result-action-buttons > button, .sdk-result-action-buttons :deep(.el-button) {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 32px; width: auto; height: auto; padding: 6px 12px; margin: 0;
  border: 1px solid transparent; border-radius: var(--radius-sm, 6px);
  background: var(--el-fill-color-light); color: var(--el-text-color-regular); font-size: 12px; font-weight: 400; line-height: 18px; cursor: pointer;
  transition: background-color .15s, color .15s, border-color .15s;
}
.sdk-result-action-buttons > button:hover:not(:disabled), .sdk-result-action-buttons :deep(.el-button:hover:not(:disabled)) { background: var(--el-color-primary-light-9); border-color: var(--el-color-primary-light-7); color: var(--el-color-primary); }
.sdk-result-action-buttons > button:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
.sdk-result-action-buttons > button:disabled { opacity: .5; cursor: not-allowed; }
.sdk-result-actions > span { font-size: 12px; color: var(--el-text-color-secondary); }
.sdk-result-actions > .failure { color: var(--el-color-danger); }
</style>
