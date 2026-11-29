<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { AgentSessionTaskProcessSnapshot } from "@ontomato/contracts/agent-session-read-values";
import { shellContextKey } from "../../context";
import { useTaskProcess } from "../../useTaskProcess";
import { registeredTaskResponse } from "../../view";
import ProcessDetail from "../ProcessDetail.vue";
import ProcessInput from "../ProcessInput.vue";
import ShellProcess from "../ShellProcess.vue";
import TaskMarkdown from "./TaskMarkdown.vue";

/** A delegated task's own thinking, notes and steps, live while it runs; its answer is its last note here. */
const props = defineProps<{ sessionId: string; taskId: string; open: boolean; nativeRunId?: string }>();
const shell = inject(shellContextKey)!;
const observe = shell.observeTaskProcess;
const native = !observe && shell.tasks && props.nativeRunId
  ? useTaskProcess(shell.tasks, props.sessionId, props.taskId, props.nativeRunId)
  : null;
const snapshot = shallowRef<AgentSessionTaskProcessSnapshot | null>(null);
const error = ref<string | null>(null);
const response = computed(() => snapshot.value ? registeredTaskResponse(snapshot.value) : native?.response.value ?? null);

if (observe) {
  let release: (() => void) | undefined;
  watch(() => props.open, (open) => {
    if (!open || (release && !error.value && snapshot.value?.run.status !== "stopped")) return;
    release?.();
    error.value = null;
    release = observe({ sessionId: props.sessionId, taskId: props.taskId }, (value) => {
      snapshot.value = value;
    }, (message) => {
      snapshot.value = null;
      error.value = message;
    });
  }, { immediate: true });
  onBeforeUnmount(() => release?.());
}
</script>

<template>
  <p v-if="error" class="task-process-error" role="alert">{{ error }}</p>
  <div v-else-if="response" class="task-process">
    <template v-for="block in response.process" :key="block.key">
      <ShellProcess v-if="block.kind === 'steps'" :steps="block.steps" :active="block.active" />
      <ProcessInput v-else-if="block.kind === 'input'" :text="block.text" :answer="block.replyTo !== undefined" :question="block.question" />
      <ProcessDetail v-else-if="block.kind === 'detail'" :detail="block.detail" :running="response.running" />
      <div v-else-if="block.kind === 'note'" class="task-note">
        <TaskMarkdown :content="block.text" :final="block.final" />
      </div>
    </template>
    <div v-if="response.answerText" class="task-note">
      <TaskMarkdown :content="response.answerText" final />
    </div>
  </div>
</template>

<style scoped>
.task-process {
  display: flex;
  flex-direction: column;
  gap: var(--conversation-process-gap);
  min-width: 0;
}
.task-note {
  color: var(--el-text-color-secondary);
  font-size: var(--text-sm, 13px);
  line-height: var(--leading-sm);
}
.task-process-error {
  margin: 0;
  color: var(--el-color-danger);
}
</style>
