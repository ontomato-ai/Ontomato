<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { Maximize2, Table2 } from "lucide-vue-next";
import { artifactPath } from "@ontomato/contracts/agent-artifact-markdown";
import { fileName } from "../artifacts";
import { messageContextKey, shellContextKey } from "../context";
import ArtifactView from "./ArtifactView.vue";
import SlotOutlet from "./SlotOutlet.vue";

/** markstream image node: outputs/ files render inline through the host renderer. */
const props = defineProps<{
  node: { src: string; alt: string; title: string | null; loading?: boolean };
}>();
const shell = inject(shellContextKey)!;
const message = inject(messageContextKey)!;
const path = computed(() => (props.node.loading ? null : artifactPath(props.node.src)));
const caption = computed(() => props.node.alt.trim() || undefined);
const title = computed(() => caption.value ?? (path.value ? fileName(path.value) : ""));
const isDataset = computed(() => /\.(?:csv|dataset\.json)$/i.test(path.value ?? ""));

const artifact = ref<RuntimeArtifact | null>(null);
const resolvedPath = ref<string | null>(null);
/** Re-resolves on every registration revision: a rewritten file is a new version at the same path. */
async function resolve() {
  if (!path.value || (artifact.value && resolvedPath.value === path.value)) return;
  resolvedPath.value = path.value;
  artifact.value = await shell.resolveArtifact(message.value.runId, path.value).catch(() => null);
}
watch([path, shell.artifactRevision], resolve, { immediate: true });

function expand() {
  if (path.value && artifact.value)
    shell.openArtifact({ key: `${message.value.runId}:${path.value}`, artifact: artifact.value, title: title.value, caption: caption.value });
}
</script>

<template>
  <span v-if="node.loading" class="inline-artifact pending" aria-busy="true" />
  <figure v-else-if="path" class="inline-artifact">
    <figcaption class="inline-caption">
      <Table2 v-if="isDataset" :size="14" class="inline-kind" aria-hidden="true" />
      <span class="inline-title" :title="title">{{ title }}</span>
      <div class="inline-actions">
      <SlotOutlet v-if="artifact" :content="shell.slots.artifactActions" :scope="{ artifact, title, caption }" />
      <button
        type="button"
        class="inline-expand"
        :title="shell.labels.value.open"
        :aria-label="shell.labels.value.open"
        :disabled="!artifact"
        @click="expand"
      >
        <Maximize2 :size="13" />
      </button>
      </div>
    </figcaption>
    <ArtifactView
      :key="`${message.runId}:${path}`"
      :run-id="message.runId"
      :path="path"
      :title="title"
      :caption="caption"
      presentation="inline"
    />
  </figure>
  <img v-else class="external-image" :src="node.src" :alt="node.alt" loading="lazy" />
</template>

<style scoped>
.inline-artifact {
  display: block;
  white-space: normal;
  line-height: 1.5;
  margin: 0;
  padding: 0;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-xl, 14px);
  background: var(--el-bg-color);
  overflow: hidden;
}
.inline-artifact.pending {
  height: 240px;
  background: var(--el-fill-color-light);
}
.inline-caption {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 10px 6px 16px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.inline-title {
  flex: 1;
  min-width: 0;
  font-size: var(--text-xs, 12px);
  font-weight: var(--font-medium, 500);
  color: var(--el-text-color-secondary);
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.inline-kind { flex-shrink: 0; color: var(--el-text-color-placeholder); }
.inline-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 2px; flex-shrink: 0; max-width: 50%; }
.inline-expand {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
}
.inline-expand:hover {
  background: var(--el-fill-color);
  color: var(--el-text-color-primary);
}
.inline-expand:focus-visible {
  outline: 2px solid var(--el-color-primary);
}
.inline-expand:disabled { opacity: .4; cursor: default; }
@media (max-width: 480px) {
  .inline-caption { flex-wrap: wrap; gap: 6px; }
  .inline-title { flex-basis: calc(100% - 26px); }
  .inline-actions { max-width: 100%; margin-left: auto; }
}
.inline-artifact :deep(.artifact-pending),
.inline-artifact :deep(.artifact-missing) {
  margin: 12px;
}
.external-image {
  max-width: 100%;
  border-radius: var(--radius-lg, 12px);
}
</style>
