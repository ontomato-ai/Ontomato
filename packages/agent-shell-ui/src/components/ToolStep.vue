<script setup lang="ts">
import { computed, inject, ref } from "vue";
import { Check, CircleAlert, CircleHelp, FilePen, FileText, LoaderCircle, Puzzle, Terminal, Wrench } from "lucide-vue-next";
import { shellContextKey } from "../context";
import { describeTool } from "../tools";
import type { DisplayProcessStep, ToolStepProps } from "../types";

/** Default view of one tool call: read, write, edit, bash (skill scripts by skill name), others generic. */
const props = defineProps<Omit<ToolStepProps, "step"> & { step: DisplayProcessStep }>();
const shell = inject(shellContextKey)!;
const open = ref(false);
const title = computed(() => describeTool(props.step, shell.labels.value));
const icon = computed(() => {
  if (props.step.skill) return Puzzle;
  switch (props.step.toolName) {
    case "read":
      return FileText;
    case "write":
    case "edit":
      return FilePen;
    case "bash":
      return Terminal;
    default:
      return Wrench;
  }
});
const running = computed(() => props.step.status === "running" || props.step.status === "streaming");
const unknownLabel = computed(() => shell.labels.value.toolOutcomeUnknown ?? "Outcome unknown");
const unknownHint = computed(() => shell.labels.value.toolOutcomeUnknownHint ?? "");
const inputText = computed(() => {
  const step = props.step;
  return step.args === undefined ? step.input : JSON.stringify(step.args, null, 2);
});
</script>

<template>
  <button
    type="button"
    class="step-row"
    :class="{ unknown: step.status === 'unknown' }"
    :data-tool-status="step.status"
    :aria-expanded="open"
    @click="open = !open"
  >
    <component :is="icon" :size="13" class="step-icon" />
    <span class="step-verb">{{ step.toolName ? title.verb : shell.labels.value.preparing }}</span>
    <span v-if="title.subject" class="step-subject">{{ title.subject }}</span>
    <span class="step-detail">{{ title.detail }}</span>
    <LoaderCircle v-if="running" :size="13" class="spin status" />
    <CircleAlert v-else-if="step.status === 'failed'" :size="13" class="status failed" />
    <span v-else-if="step.status === 'unknown'" class="status-badge unknown" :title="unknownLabel">
      <CircleHelp :size="12" />
      <span>{{ unknownLabel }}</span>
    </span>
    <Check v-else :size="13" class="status done" />
  </button>
  <div v-if="open" class="step-body">
    <div v-if="step.status === 'unknown' && unknownHint" class="unknown-note">
      <CircleHelp :size="13" />
      <span>{{ unknownHint }}</span>
    </div>
    <template v-if="inputText !== undefined">
      <div class="body-label">{{ shell.labels.value.toolInput }}</div>
      <pre>{{ inputText }}</pre>
    </template>
    <template v-if="step.output">
      <div class="body-label">{{ shell.labels.value.toolOutput }}</div>
      <pre>{{ step.output }}</pre>
    </template>
  </div>
</template>

<style scoped>
.step-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--el-text-color-regular);
  font: inherit;
  font-size: var(--text-sm, 13px);
  line-height: var(--leading-sm);
  text-align: left;
  cursor: pointer;
}
.step-row:hover {
  background: var(--el-fill-color-light);
}
.step-row:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 1px;
}
.step-icon {
  color: var(--el-text-color-tertiary);
  flex-shrink: 0;
}
.step-verb {
  flex-shrink: 0;
  font-weight: 500;
}
.step-subject {
  flex-shrink: 0;
  max-width: 45%;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--el-fill-color);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-xs, 12px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.step-detail {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-xs, 12px);
  color: var(--el-text-color-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.status {
  flex-shrink: 0;
  color: var(--el-text-color-tertiary);
}
.status.done {
  color: var(--el-color-success);
}
.status.failed {
  color: var(--el-color-danger);
}
.status-badge.unknown {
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
.unknown-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: var(--spacing-sm);
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning);
  font-size: var(--text-xs, 12px);
  line-height: 1.4;
}
.unknown-note svg {
  flex-shrink: 0;
}
.step-body {
  margin: var(--spacing-xs) var(--spacing-sm) var(--spacing-sm) 29px;
}
.body-label {
  margin: var(--spacing-sm) 0 var(--spacing-xs);
  font-size: var(--text-xs, 11px);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--el-text-color-tertiary);
}
pre {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-sm);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: var(--text-sm);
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
