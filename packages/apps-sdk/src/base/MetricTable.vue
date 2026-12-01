<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type { ChartDisplay } from "@ontomato/contracts/chart-data";
import { chartValueText } from "@ontomato/contracts/chart-presentation";
import type { DashboardMetricOutput } from "@ontomato/contracts/dashboard";
import { DataState, type DataStateResult } from "@ontomato/foundation-ui/data-state";
import { TablePreview, type TableArrangeLabels, type TableData } from "@ontomato/foundation-ui/preview";
import { panelContextKey } from "../panel/context";
import { useMemberData, useMemberRefresh } from "../panel/member";
import { SdkDialog } from "../ui/SdkDialog";
import { useDataStateLabels } from "./data-state-labels";

/**
 * Renders one MetricView's tabular output (`result`) directly in the platform's shared `TablePreview`, matching the
 * conversation dataset card's table look and interaction (paging, column sorting and filtering, row cap at
 * `tableMaxRows`, truncation warning, fullscreen zoom modal, and footer actions). Pure presentation: reads only the
 * bound `platform:DashboardCard` / `platform:MetricView` output and never introduces a separate paging or query API.
 */
const props = withDefaults(
  defineProps<{
    /** Optional title shown in the fullscreen zoom modal header. */
    title?: string;
    /** Optional direct metric output override for standalone rendering outside a projection member. */
    metricOverride?: DashboardMetricOutput | null;
    /** Optional per-column display formats (`ChartDisplay["formats"]`). */
    formats?: ChartDisplay["formats"];
    /** Optional saved display sort specification (`ChartDisplay["sort"]`). */
    sort?: ChartDisplay["sort"];
    /** Enable interactive column sorting and value filtering controls in the table header (default `true`). */
    allowArrange?: boolean;
    /** Allow opening the table in a centered fullscreen zoom modal via the internal toolbar. */
    allowZoom?: boolean;
    /** Optional controlled open state for the fullscreen zoom modal. */
    zoomed?: boolean;
    /** Maximum number of rows rendered in the table (default `500`, aligned with chart data view). */
    tableMaxRows?: number;
    /** Rows per page inside the card (default `20`). */
    pageSize?: number;
    /** How truncation notices appear: `"inline"`, `"icon"` (14px warning triangle), or `"none"` (delegated via `@truncation-change`). */
    truncationDisplay?: "inline" | "icon" | "none";
    /** Optional minimum height of the table container (CSS length, default `"260px"`). */
    minHeight?: string;
  }>(),
  {
    title: "",
    metricOverride: undefined,
    formats: undefined,
    sort: undefined,
    allowArrange: true,
    allowZoom: false,
    zoomed: undefined,
    tableMaxRows: 500,
    pageSize: 20,
    truncationDisplay: "inline",
    minHeight: "260px",
  },
);

const emit = defineEmits<{
  /** Emitted when the fullscreen zoom modal opens or closes. */
  "update:zoomed": [open: boolean];
  /** Emitted whenever the bound metric output's truncation notice changes (or clears to `null`). */
  "truncation-change": [hint: string | null];
}>();

const slots = defineSlots<{
  /** Optional actions rendered on the right side of the table footer bar (for example a "View metric" button). */
  "table-footer-actions"?(scope: { rowCount: number; displayedRowCount: number; truncationHint: string | null }): unknown;
}>();

const i18n = (() => {
  try {
    return useI18n();
  } catch {
    return null;
  }
})();
const panel = inject(panelContextKey, null);
const locale = computed(() => i18n?.locale.value ?? "en");
const isZh = computed(() => locale.value.toLowerCase().startsWith("zh"));
function translate(key: string, fallback: string): string {
  if (i18n && i18n.te(key)) return i18n.t(key);
  return fallback;
}

const output = (() => {
  try {
    return useMemberData("result");
  } catch {
    return null;
  }
})();
const memberRefresh = (() => {
  try {
    return useMemberRefresh();
  } catch {
    return () => {};
  }
})();

const result = computed<DataStateResult<DashboardMetricOutput>>(() => {
  if (props.metricOverride) {
    return { status: "ready", value: props.metricOverride };
  }
  const out = output?.value;
  if (!out) return { status: "empty" };
  if (out.status !== "ready") return out as DataStateResult<DashboardMetricOutput>;
  return { status: "ready", value: out.value as unknown as DashboardMetricOutput };
});

const isRefreshing = computed(() => Boolean(output?.value.status === "ready" && output.value.refreshing));

const currentMetric = computed<DashboardMetricOutput | null>(() =>
  result.value.status === "ready" ? result.value.value : null,
);

const truncationHint = computed<string | null>(() =>
  currentMetric.value?.truncation?.truncationHint ?? null,
);
watch(
  truncationHint,
  (hint) => {
    emit("truncation-change", hint);
  },
  { immediate: true },
);

const internalZoomed = ref<boolean>(props.zoomed ?? false);
watch(
  () => props.zoomed,
  (next) => {
    if (typeof next === "boolean") internalZoomed.value = next;
  },
);
const isZoomed = computed(() => (props.zoomed !== undefined ? props.zoomed : internalZoomed.value));
function setZoomed(open: boolean) {
  internalZoomed.value = open;
  emit("update:zoomed", open);
}
function openZoom() {
  setZoomed(true);
}
function closeZoom() {
  setZoomed(false);
}

function formatIsoDate(text: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(text);
  if (!match || !Number.isFinite(Date.parse(text))) return null;
  const [, date, time, fraction = ""] = match;
  const precision = fraction.replace(/0+$/, "").replace(/\.$/, "");
  return time === "00:00:00" && !precision ? date! : `${date} ${time}${precision}`;
}

function compareCells(a: unknown, b: unknown): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function formatCell(value: unknown, format: NonNullable<ChartDisplay["formats"]>[string] | undefined): string {
  if (format) return chartValueText(value, format);
  if (typeof value === "string") {
    return formatIsoDate(value) ?? value;
  }
  return chartValueText(value, undefined);
}

const arrangeLabels = computed<TableArrangeLabels>(() => ({
  filter: (column: string) => (isZh.value ? `筛选 ${column}` : `Filter ${column}`),
  search: isZh.value ? "搜索选项" : "Search values",
  all: isZh.value ? "全选" : "All",
  empty: isZh.value ? "空" : "(empty)",
}));
const inlineArrange = computed<TableArrangeLabels | undefined>(() =>
  props.allowArrange ? arrangeLabels.value : undefined,
);

const tableSummary = computed<{
  table: TableData;
  totalRows: number;
  displayedRows: number;
  capped: boolean;
}>(() => {
  const metric = currentMetric.value;
  if (!metric) {
    return { table: { columns: [], rows: [] }, totalRows: 0, displayedRows: 0, capped: false };
  }
  let sourceRows = metric.rows;
  if (props.sort && props.sort.length > 0) {
    const specs = props.sort;
    sourceRows = [...sourceRows].sort((left, right) => {
      for (const spec of specs) {
        const a = left[spec.field];
        const b = right[spec.field];
        const aNull = a === null || a === undefined;
        const bNull = b === null || b === undefined;
        if (aNull && bNull) continue;
        if (aNull) return 1;
        if (bNull) return -1;
        const delta = compareCells(a, b);
        if (delta !== 0) return spec.order === "desc" ? -delta : delta;
      }
      return 0;
    });
  }
  const limit = Math.max(1, Math.floor(props.tableMaxRows || 500));
  const sliced = sourceRows.slice(0, limit);
  return {
    table: {
      columns: metric.columns.map((column) => column.label ?? column.key),
      rows: sliced.map((row) =>
        metric.columns.map((column) => formatCell(row[column.key], props.formats?.[column.key])),
      ),
    },
    totalRows: sourceRows.length,
    displayedRows: sliced.length,
    capped: sourceRows.length > sliced.length,
  };
});

const tableFooterText = computed(() => {
  const { displayedRows, totalRows, capped } = tableSummary.value;
  const countText = capped
    ? (isZh.value ? `展示前 ${displayedRows} 行（共 ${totalRows} 行）` : `Showing first ${displayedRows} of ${totalRows} rows`)
    : (isZh.value ? `共 ${displayedRows} 行` : `${displayedRows} rows`);
  return truncationHint.value ? `${countText} · ${truncationHint.value}` : countText;
});

const hasTablePager = computed(() =>
  Boolean(props.pageSize && tableSummary.value.displayedRows > props.pageSize),
);
const showCountInFooter = computed(() =>
  !hasTablePager.value || tableSummary.value.capped || Boolean(truncationHint.value),
);
const showFooter = computed(() =>
  showCountInFooter.value || Boolean(slots["table-footer-actions"]),
);
const hasZoomPager = computed(() => tableSummary.value.displayedRows > 50);
const showCountInZoomFooter = computed(() =>
  !hasZoomPager.value || tableSummary.value.capped || Boolean(truncationHint.value),
);
const showZoomFooter = computed(() =>
  showCountInZoomFooter.value || Boolean(slots["table-footer-actions"]),
);

const showInternalToolbar = computed(() =>
  Boolean(props.allowZoom || (props.truncationDisplay === "icon" && truncationHint.value)),
);

const labels = useDataStateLabels(() => translate("dashboard.noDataToDisplay", isZh.value ? "暂无数据" : "No data"));

defineExpose({
  refresh: memberRefresh,
  zoomed: isZoomed,
  truncationHint,
  openZoom,
  closeZoom,
});
</script>

<template>
  <div
    class="sdk-metric-table"
    :class="{ 'is-refreshing': isRefreshing }"
    :style="{ minHeight }"
    :aria-busy="result.status === 'loading' || isRefreshing ? 'true' : undefined"
  >
    <div v-if="showInternalToolbar" class="sdk-metric-table-toolbar">
      <span
        v-if="truncationDisplay === 'icon' && truncationHint"
        class="sdk-metric-table-truncation-icon"
        role="note"
        :title="truncationHint"
        :aria-label="truncationHint"
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
        </svg>
      </span>
      <button
        v-if="allowZoom"
        type="button"
        class="sdk-metric-table-tool-btn"
        data-testid="metric-table-zoom"
        :title="isZh ? '放大查看' : 'Expand'"
        :aria-label="isZh ? '放大查看' : 'Expand'"
        @click.stop="openZoom"
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m15 15 6 6" />
          <path d="m15 9 6-6" />
          <path d="M21 16v5h-5" />
          <path d="M21 8V3h-5" />
          <path d="M3 16v5h5" />
          <path d="m3 21 6-6" />
          <path d="M3 8V3h5" />
          <path d="M9 9 3 3" />
        </svg>
      </button>
    </div>

    <DataState :result="result" :labels="labels" fill>
      <template #default>
        <div class="sdk-metric-table-view" data-testid="metric-table-view">
          <p v-if="truncationDisplay === 'inline' && truncationHint" class="sdk-metric-table-truncation-bar" role="note">
            {{ truncationHint }}
          </p>
          <div class="sdk-metric-table-body">
            <TablePreview
              :table="tableSummary.table"
              :page-size="pageSize"
              :arrange="inlineArrange"
              :empty-text="isZh ? '暂无数据' : 'No data'"
            />
          </div>
          <footer v-if="showFooter" class="sdk-metric-table-footer" :class="{ 'is-actions-only': !showCountInFooter }">
            <span v-if="showCountInFooter" class="sdk-metric-table-count">{{ tableFooterText }}</span>
            <div v-if="$slots['table-footer-actions']" class="sdk-metric-table-actions">
              <slot
                name="table-footer-actions"
                :row-count="tableSummary.totalRows"
                :displayed-row-count="tableSummary.displayedRows"
                :truncation-hint="truncationHint"
              />
            </div>
          </footer>
        </div>
      </template>
    </DataState>

    <div v-if="isRefreshing" class="sdk-metric-table-refresh-veil" role="status" :aria-label="isZh ? '刷新中' : 'Refreshing'">
      <span class="sdk-metric-table-spinner" aria-hidden="true" />
    </div>

    <SdkDialog
      :model-value="isZoomed"
      :title="title || (isZh ? '数据表详情' : 'Table detail')"
      width="min(1100px, 92vw)"
      align-center
      :show-close="false"
      destroy-on-close
      append-to-body
      :append-to="panel?.windowOverlayRoot ?? 'body'"
      class="sdk-metric-table-zoom-dialog"
      @update:model-value="setZoomed"
    >
      <template #header>
        <div class="sdk-metric-table-zoom-header">
          <div class="sdk-metric-table-zoom-title-wrap">
            <h3 class="sdk-metric-table-zoom-title">{{ title || (isZh ? '数据表详情' : 'Table detail') }}</h3>
            <span
              v-if="truncationHint"
              class="sdk-metric-table-truncation-icon"
              role="note"
              :title="truncationHint"
              :aria-label="truncationHint"
            >
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
                <path d="M12 9v4" />
                <path d="M12 17h.01" />
              </svg>
            </span>
          </div>
          <div class="sdk-metric-table-zoom-actions">
            <button
              type="button"
              class="sdk-metric-table-zoom-close"
              :aria-label="isZh ? '关闭' : 'Close'"
              @click="closeZoom"
            >
              ×
            </button>
          </div>
        </div>
      </template>
      <div class="sdk-metric-table-zoom-body">
        <div class="sdk-metric-table-body">
          <TablePreview
            :table="tableSummary.table"
            :page-size="50"
            :arrange="arrangeLabels"
            :empty-text="isZh ? '暂无数据' : 'No data'"
            wrap
          />
        </div>
        <footer v-if="showZoomFooter" class="sdk-metric-table-footer" :class="{ 'is-actions-only': !showCountInZoomFooter }">
          <span v-if="showCountInZoomFooter" class="sdk-metric-table-count">{{ tableFooterText }}</span>
          <div v-if="$slots['table-footer-actions']" class="sdk-metric-table-actions">
            <slot
              name="table-footer-actions"
              :row-count="tableSummary.totalRows"
              :displayed-row-count="tableSummary.displayedRows"
              :truncation-hint="truncationHint"
            />
          </div>
        </footer>
      </div>
    </SdkDialog>
  </div>
</template>

<style scoped>
.sdk-metric-table {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.sdk-metric-table-toolbar {
  position: absolute;
  top: 6px;
  right: 8px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px;
  border-radius: var(--radius-sm, 6px);
  background: color-mix(in srgb, var(--el-bg-color) 88%, transparent);
  backdrop-filter: blur(4px);
}

.sdk-metric-table-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm, 4px);
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
}

.sdk-metric-table-tool-btn:hover {
  background: var(--el-fill-color-light);
  color: var(--el-text-color-primary);
}

.sdk-metric-table-truncation-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--el-color-warning);
  flex: none;
  line-height: 1;
}

.sdk-metric-table-truncation-bar {
  margin: 0;
  padding: 6px var(--spacing-sm, 12px);
  border-bottom: 1px solid var(--ui-divider, var(--el-border-color-lighter));
  color: var(--el-color-warning-dark-2, var(--el-color-warning));
  font-size: var(--text-xs, 12px);
  line-height: 1.4;
}

.sdk-metric-table-view {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--el-bg-color);
}

.sdk-metric-table-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  container-type: inline-size;
  padding: var(--spacing-xs, 8px) var(--spacing-sm, 12px) 0;
}

/* Keep columns visible inside narrow cards (personal workspace / half-width dashboard slots)
   without forcing horizontal scroll when one column holds long text. */
.sdk-metric-table-body :deep(.table-preview-table:not(.is-single):not(.is-wrap) .table-preview-cell) {
  max-width: clamp(110px, 38cqw, 320px);
}

.sdk-metric-table-body :deep(.table-preview-table.is-two:not(.is-wrap) .table-preview-cell) {
  max-width: clamp(100px, 46cqw, 480px);
}

.sdk-metric-table-body :deep(.table-preview-table:not(.is-single):not(.is-wrap) .table-preview-heading),
.sdk-metric-table-body :deep(.table-preview-table:not(.is-single):not(.is-wrap) .table-preview-heading-button) {
  max-width: clamp(90px, 38cqw, 280px);
}

.sdk-metric-table-body :deep(.table-preview-table.is-two:not(.is-wrap) .table-preview-heading),
.sdk-metric-table-body :deep(.table-preview-table.is-two:not(.is-wrap) .table-preview-heading-button) {
  max-width: clamp(90px, 46cqw, 280px);
}

.sdk-metric-table-footer {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-sm, 12px);
  padding: 6px var(--spacing-sm, 12px);
  border-top: 1px solid var(--ui-divider, var(--el-border-color-lighter));
  background: var(--el-fill-color-blank, var(--el-bg-color));
  font-size: var(--text-xs, 12px);
  color: var(--el-text-color-secondary);
}

.sdk-metric-table-footer.is-actions-only {
  justify-content: flex-end;
}

.sdk-metric-table-count {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sdk-metric-table-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs, 8px);
  flex: none;
}

.sdk-metric-table-refresh-veil {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--el-bg-color) 55%, transparent);
  pointer-events: none;
}

.sdk-metric-table-spinner {
  width: 20px;
  height: 20px;
  border: 2px solid var(--el-border-color);
  border-top-color: var(--el-color-primary);
  border-radius: 50%;
  animation: sdk-metric-table-spin 700ms linear infinite;
}

@keyframes sdk-metric-table-spin {
  to {
    transform: rotate(360deg);
  }
}

.sdk-metric-table-zoom-header {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}

.sdk-metric-table-zoom-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.sdk-metric-table-zoom-title {
  margin: 0;
  font-size: var(--text-base, 15px);
  font-weight: var(--font-semibold, 600);
  color: var(--el-text-color-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sdk-metric-table-zoom-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.sdk-metric-table-zoom-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--el-text-color-secondary);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.sdk-metric-table-zoom-close:hover {
  background: var(--el-fill-color-light);
  color: var(--el-text-color-primary);
}

.sdk-metric-table-zoom-body {
  display: flex;
  flex-direction: column;
  height: min(620px, 76vh);
  min-width: 0;
  min-height: 0;
}
</style>
