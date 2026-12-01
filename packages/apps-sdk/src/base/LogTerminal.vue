<script setup lang="ts">
import { computed, defineComponent, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElButton } from "element-plus/es/components/button/index";
import type { PanelLogEntry } from "@ontomato/contracts/panel-projection";
import { usePanelContext } from "../panel/context";
import { observeMemberData, useMember } from "../panel/member";
import { useProjectionConfig } from "./display-value";
import { readConfigString, resolveLocalizedText } from "./localized-text";
import { DEFAULT_MAX_LOG_LINES, logLevelClass, useAppendLogBuffer } from "./use-append-log-buffer";

type RenderedLogLine = PanelLogEntry & { readonly timeText: string };

const props = withDefaults(defineProps<{
  /** Fallback header title text. */
  title?: string;
  /** Panel message key (resolved via `panel.t`) or platform i18n key for the header title. */
  titleKey?: string;
  /** Fallback heading shown when no log lines have arrived yet. */
  emptyTitle?: string;
  /** Panel or platform i18n key for the empty-state heading. */
  emptyTitleKey?: string;
  /** Optional supporting hint shown under the empty-state heading. */
  emptyHint?: string;
  /** Panel or platform i18n key for the empty-state hint. */
  emptyHintKey?: string;
  /** Whether the observed stream is currently active (controls pulsing status dot and trailing cursor). */
  active?: boolean;
  /** Maximum lines retained in the visible window before trimming to 80%. Defaults to 5000. */
  maxLines?: number;
}>(), {
  title: undefined,
  titleKey: undefined,
  emptyTitle: undefined,
  emptyTitleKey: undefined,
  emptyHint: undefined,
  emptyHintKey: undefined,
  active: false,
  maxLines: DEFAULT_MAX_LOG_LINES,
});

const i18n = (() => {
  try {
    return useI18n();
  } catch {
    return null;
  }
})();
const locale = computed(() => i18n?.locale.value ?? "en");
const translate = (key: string, params?: Record<string, unknown>) =>
  (i18n ? (params ? i18n.t(key, params) : i18n.t(key)) : key);
const hasTranslation = (key: string) => (i18n ? i18n.te(key) : false);

const panel = usePanelContext();
const member = useMember();
const rawConfig = useProjectionConfig(member);

function labelOrFallback(key: string, fallback: string, params?: Record<string, unknown>): string {
  return hasTranslation(key) ? translate(key, params) : fallback;
}

const resolvedTitle = computed(() =>
  resolveLocalizedText({
    key: props.titleKey ?? readConfigString(rawConfig.value, "titleKey", "title-key"),
    fallback: props.title ?? readConfigString(rawConfig.value, "title"),
    locale: locale.value,
    panelText: panel.t,
    t: translate,
    te: hasTranslation,
  }) || labelOrFallback("platform.logTerminalTitle", "Terminal"),
);

const resolvedEmptyTitle = computed(() =>
  resolveLocalizedText({
    key: props.emptyTitleKey ?? readConfigString(rawConfig.value, "emptyTitleKey", "empty-title-key"),
    fallback: props.emptyTitle ?? readConfigString(rawConfig.value, "emptyTitle", "empty-title"),
    locale: locale.value,
    panelText: panel.t,
    t: translate,
    te: hasTranslation,
  }) || labelOrFallback("platform.logTerminalWaiting", "Waiting for Logs"),
);

const resolvedEmptyHint = computed(() =>
  resolveLocalizedText({
    key: props.emptyHintKey ?? readConfigString(rawConfig.value, "emptyHintKey", "empty-hint-key"),
    fallback: props.emptyHint ?? readConfigString(rawConfig.value, "emptyHint", "empty-hint"),
    locale: locale.value,
    panelText: panel.t,
    t: translate,
    te: hasTranslation,
  }),
);

const clearLabel = computed(() => labelOrFallback("common.clear", "Clear"));
const scrollToBottomLabel = computed(() => labelOrFallback("platform.logTerminalScrollToBottom", "Scroll to Bottom"));
const lineCountLabel = computed(() =>
  hasTranslation("platform.logTerminalCount")
    ? translate("platform.logTerminalCount", { count: lines.length })
    : `${lines.length} lines`,
);

function formatTimestamp(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

const container = ref<HTMLElement | null>(null);
const { lines, enqueue, flush, clear, scrollToBottom } = useAppendLogBuffer<RenderedLogLine>({
  container,
  maxLines: () => {
    if (typeof props.maxLines === "number") return props.maxLines;
    const raw = rawConfig.value?.maxLines;
    return typeof raw === "number" ? raw : DEFAULT_MAX_LOG_LINES;
  },
});

const observing = ref(false);
const endMessage = ref("");

const hasTarget = computed(() => {
  const inputNames = Object.keys(member.projection.inputs);
  if (inputNames.length === 0) return true;
  const inputs = member.inputs.value;
  return inputNames.every((name) => inputs[name] !== null && inputs[name] !== undefined);
});

const targetSignature = computed(() => JSON.stringify(member.inputs.value));

watch(
  [hasTarget, targetSignature],
  ([ready, sig], prev) => {
    const prevSig = prev?.[1];
    if (!ready) {
      observing.value = false;
      if (prev && prev[0]) {
        clear();
        endMessage.value = "";
      }
      return;
    }
    if (prevSig !== undefined && prevSig !== sig) {
      clear();
      endMessage.value = "";
    }
    observing.value = true;
  },
  { immediate: true },
);

const LogObservation = defineComponent({
  name: "LogTerminalObservation",
  setup() {
    observeMemberData("lines", (items) => {
      let sawTerminal = false;
      for (const item of items) {
        const entry = item as unknown as PanelLogEntry;
        if (entry.terminal === true) sawTerminal = true;
        enqueue({
          ...entry,
          timeText: formatTimestamp(entry.timestamp),
        });
      }
      if (sawTerminal) {
        flush();
        queueMicrotask(() => {
          observing.value = false;
        });
      }
    }, {
      onEnd: (state) => {
        observing.value = false;
        if (state.status === "forbidden") {
          clear();
          endMessage.value = state.reason ?? labelOrFallback("platform.graphStatusRefused", "No permission");
        } else if (state.status === "error") {
          endMessage.value = state.message;
        } else {
          endMessage.value = state.status;
        }
      },
    });
    return () => null;
  },
});

function handleClear() {
  clear();
  endMessage.value = "";
}

defineExpose({ clear: handleClear, scrollToBottom });
</script>

<template>
  <section class="sdk-log-terminal">
    <LogObservation v-if="observing" />
    <header class="sdk-log-terminal-bar">
      <div class="sdk-log-terminal-bar-left">
        <span class="sdk-log-terminal-dot" :class="{ 'is-active': active }" aria-hidden="true" />
        <span class="sdk-log-terminal-title">{{ resolvedTitle }}</span>
        <span v-if="lines.length > 0" class="sdk-log-terminal-count">{{ lineCountLabel }}</span>
      </div>
      <div class="sdk-log-terminal-bar-actions">
        <el-button text size="small" @click="handleClear">{{ clearLabel }}</el-button>
        <el-button text size="small" @click="scrollToBottom">{{ scrollToBottomLabel }}</el-button>
      </div>
    </header>

    <div v-if="endMessage" class="sdk-log-terminal-end" role="alert">{{ endMessage }}</div>

    <div v-if="lines.length === 0 && !endMessage" class="sdk-log-terminal-empty">
      <span class="sdk-log-terminal-empty-icon" aria-hidden="true">&#9654;</span>
      <span class="sdk-log-terminal-empty-title">{{ resolvedEmptyTitle }}</span>
      <span v-if="resolvedEmptyHint" class="sdk-log-terminal-empty-hint">{{ resolvedEmptyHint }}</span>
    </div>

    <pre v-else ref="container" class="sdk-log-terminal-pre shell-dock-room"><span
      v-for="line in lines"
      :key="line.key"
      class="sdk-log-terminal-line"
      :class="logLevelClass(line.level)"
    ><span v-if="line.timeText" class="sdk-log-terminal-time">{{ line.timeText }}</span>{{ line.message }}
</span><span v-if="active" class="sdk-log-terminal-cursor" aria-hidden="true">&#9608;</span></pre>
  </section>
</template>

<style scoped>
.sdk-log-terminal {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-md, 8px);
  background: var(--el-bg-color);
  overflow: hidden;
  box-sizing: border-box;
}

.sdk-log-terminal-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  background: var(--el-fill-color-lighter);
  flex-shrink: 0;
}

.sdk-log-terminal-bar-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sdk-log-terminal-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--el-text-color-disabled);
  transition: background 0.3s;
}

.sdk-log-terminal-dot.is-active {
  background: var(--el-color-success);
  animation: sdk-log-terminal-pulse 1.5s ease-in-out infinite;
}

@keyframes sdk-log-terminal-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

.sdk-log-terminal-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--el-text-color-primary);
  white-space: nowrap;
}

.sdk-log-terminal-count {
  font-size: 11px;
  font-weight: 400;
  color: var(--el-text-color-placeholder);
  background: var(--el-fill-color);
  padding: 1px 6px;
  border-radius: 9px;
  white-space: nowrap;
}

.sdk-log-terminal-bar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.sdk-log-terminal-end {
  flex: none;
  padding: 6px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  color: var(--el-color-danger);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.sdk-log-terminal-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px 16px;
  text-align: center;
  color: var(--el-text-color-placeholder);
}

.sdk-log-terminal-empty-icon {
  font-size: 20px;
  opacity: 0.25;
  margin-bottom: 4px;
}

.sdk-log-terminal-empty-title {
  font-size: 14px;
  font-weight: 500;
  color: var(--el-text-color-regular);
}

.sdk-log-terminal-empty-hint {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.sdk-log-terminal-pre {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: auto;
  padding: 12px 14px;
  box-sizing: border-box;
  font-family: var(--font-mono, monospace);
  font-size: 12px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--el-text-color-primary);
}

.sdk-log-terminal-line {
  display: block;
}

.sdk-log-terminal-line.log-info {
  color: var(--el-text-color-primary);
}

.sdk-log-terminal-line.log-warn {
  color: var(--el-color-warning);
}

.sdk-log-terminal-line.log-error {
  color: var(--el-color-danger);
}

.sdk-log-terminal-line.log-debug {
  color: var(--el-text-color-placeholder);
}

.sdk-log-terminal-time {
  color: var(--el-text-color-placeholder);
  margin-inline-end: 8px;
  user-select: none;
  font-variant-numeric: tabular-nums;
}

.sdk-log-terminal-cursor {
  display: inline-block;
  color: var(--el-color-primary);
  animation: sdk-log-terminal-blink 1s step-end infinite;
}

@keyframes sdk-log-terminal-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0; }
}
</style>
