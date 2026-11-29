<script setup lang="ts">
import { ARTIFACT_PREVIEW_NOTE } from "./preview-note";
</script>

<template>
  <p class="artifact-preview-note">{{ ARTIFACT_PREVIEW_NOTE }}</p>
</template>

<style scoped>
.artifact-preview-note {
  margin: 0 0 8px;
  color: var(--el-text-color-secondary);
  font-size: var(--text-xs, 11px);
  line-height: 1.4;
}
</style>
