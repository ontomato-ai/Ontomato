<script setup lang="ts">
import { computed, inject, ref } from "vue";
import { Brain, ChevronRight, CircleHelp, LoaderCircle, Wrench } from "lucide-vue-next";
import { shellContextKey } from "../context";
import { activitySummary, describeTool, resolveToolRenderer } from "../tools";
import type { DisplayProcessStep } from "../types";
import ToolStep from "./ToolStep.vue";

/**
 * Consecutive thinking and tool steps as one line, folded whether they run or not: the reader opens it to see them, and
 * it stays as they left it. Tool steps use host overrides or ToolStep.
 */
const props = defineProps<{ steps: DisplayProcessStep[]; active: boolean }>();
const shell = inject(shellContextKey)!;
const open = ref(false);

const current = computed(() => props.steps.at(-1));
const toolCount = computed(() => props.steps.filter((step) => step.kind === "tool").length);
const unknownCount = computed(() => props.steps.filter((step) => step.kind === "tool" && step.status === "unknown").length);
/** While active: what is happening now; afterwards: which actions were taken and how many steps. */
const summary = computed(() => {
  const labels = shell.labels.value;
  const step = current.value;
  if (props.active && step) {
    if (step.kind === "thinking") return { label: labels.thinking, subject: "", detail: "" };
    if (!step.toolName) return { label: labels.preparing, subject: "", detail: "" };
    const title = describeTool(step, labels);
    return { label: title.verb, subject: title.subject, detail: title.detail };
  }
  if (!toolCount.value) return { label: labels.thinking, subject: "", detail: "" };
  const actions = activitySummary(props.steps, labels);
  return actions
    ? { label: actions, subject: "", detail: labels.steps(toolCount.value) }
    : { label: labels.steps(toolCount.value), subject: "", detail: "" };
});

function stepComponent(step: DisplayProcessStep) {
  return step.args === undefined ? null : resolveToolRenderer(step, shell.toolRenderers.value);
}
</script>

<template>
  <div class="process" :class="{ open, active }">
    <button type="button" class="process-summary" :aria-expanded="open" @click="open = !open">
      <LoaderCircle v-if="active" :size="14" class="spin" />
      <Wrench v-else-if="toolCount" :size="14" />
      <Brain v-else :size="14" />
      <span class="summary-label">{{ summary.label }}</span>
      <span v-if="summary.subject" class="summary-subject">{{ summary.subject }}</span>
      <span v-if="summary.detail" class="summary-detail">{{ summary.detail }}</span>
      <span v-if="!active && unknownCount" class="summary-unknown">
        <CircleHelp :size="12" />
        <span>{{ shell.labels.value.toolOutcomeUnknown ?? "Outcome unknown" }}</span>
      </span>
      <ChevronRight :size="14" class="chevron" />
    </button>
    <ol v-if="open" class="steps">
      <li v-for="step in steps" :key="step.key">
        <template v-if="step.kind === 'thinking'">
          <p class="thinking-text">{{ step.text }}</p>
        </template>
        <component
          :is="stepComponent(step) ?? ToolStep"
          v-else
          :step="step"
          :fallback="stepComponent(step) ? ToolStep : null"
        />
      </li>
    </ol>
  </div>
</template>

<style scoped>
.process {
  margin: 0 0 0 -8px;
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
}
.process-summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 10px 4px 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--el-text-color-secondary);
  font: inherit;
  font-size: var(--text-sm, 13px);
  cursor: pointer;
  transition: background-color var(--transition-fast, 150ms);
}
.process-summary:hover {
  background: var(--el-fill-color);
  color: var(--el-text-color-regular);
}
.process-summary:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 1px;
}
.summary-label {
  flex-shrink: 0;
}
.summary-subject {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--el-fill-color);
  color: var(--el-text-color-regular);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-xs, 12px);
}
.summary-detail {
  min-width: 0;
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-xs, 12px);
  color: var(--el-text-color-tertiary);
}
.summary-unknown {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 1px 6px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 35%, transparent);
  border-radius: var(--radius-xs);
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning);
  font-size: var(--text-xs, 12px);
  font-weight: 500;
  line-height: 1.4;
}
.chevron {
  flex-shrink: 0;
  transition: transform var(--transition-fast, 150ms);
}
.process-summary[aria-expanded="true"] > .chevron {
  transform: rotate(90deg);
}
.steps {
  list-style: none;
  margin: var(--conversation-process-gap) 0 0 14px;
  padding: 0 0 0 14px;
  border-left: 1px solid var(--el-border-color);
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
}
.thinking-text {
  margin: var(--spacing-xs) var(--spacing-sm);
  color: var(--el-text-color-secondary);
  font-size: var(--text-sm, 13px);
  line-height: var(--leading-sm);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.spin {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .spin {
    animation: none;
  }
}
</style>
