<script setup lang="ts">
import { ElSkeleton } from "element-plus";

/**
 * Shared full-area skeleton bar placeholder shown while a platform page, frame, or shell entry is loading.
 */
defineProps<{
  label?: string;
}>();
</script>

<template>
  <div
    class="page-loading-placeholder"
    role="status"
    aria-busy="true"
    :aria-label="label || undefined"
    data-panel-loading-placeholder
  >
    <div class="page-loading-placeholder-inner">
      <ElSkeleton :rows="4" animated />
    </div>
  </div>
</template>

<style scoped>
.page-loading-placeholder {
  display: flex;
  flex: 1;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  padding: var(--page-content-gap, 16px) var(--page-gutter, 20px);
  background: var(--el-bg-color);
  box-sizing: border-box;
}
.page-loading-placeholder-inner {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md, 12px);
  width: 100%;
  max-width: 960px;
}
@media (prefers-reduced-motion: reduce) {
  .page-loading-placeholder :deep(.el-skeleton__item) {
    animation: none;
  }
}
</style>
