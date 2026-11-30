<script setup lang="ts">
import { useI18n } from "vue-i18n";
import type { PanelRecordFile } from "@ontomato/contracts/panel-projection";
import { recordFileDisplayName, recordFileDownloadName, recordFileDownloadUrl } from "./record-field";

/** Owner-declared files in a record field, shown as compact entries with open/download affordances. */
defineProps<{
  files: readonly PanelRecordFile[];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="sdk-record-files">
    <div v-for="(file, fileIndex) in files" :key="fileIndex" class="sdk-record-file">
      <div class="sdk-record-file-head">
        <a
          class="sdk-record-file-name"
          :href="file.url"
          target="_blank"
          rel="noopener noreferrer"
          :title="recordFileDisplayName(file, fileIndex, t)"
        >{{ recordFileDisplayName(file, fileIndex, t) }}</a>
        <a
          class="sdk-record-file-action"
          :href="file.url"
          target="_blank"
          rel="noopener noreferrer"
        >{{ t("common.view") }}</a>
        <a
          class="sdk-record-file-action"
          :href="recordFileDownloadUrl(file)"
          :download="recordFileDownloadName(file, fileIndex, t)"
        >{{ t("common.download") }}</a>
      </div>
      <div v-if="file.excerpt" class="sdk-record-file-excerpt">{{ file.excerpt }}</div>
    </div>
  </div>
</template>

<style scoped>
.sdk-record-files {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  min-width: 0;
}
.sdk-record-file {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-sm);
  min-width: 0;
  padding: var(--spacing-sm);
}
.sdk-record-file-head {
  align-items: center;
  display: flex;
  gap: var(--spacing-sm);
  min-width: 0;
}
.sdk-record-file-name {
  color: var(--el-text-color-primary);
  flex: 1 1 auto;
  font-weight: var(--font-medium);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sdk-record-file-name:hover,
.sdk-record-file-action:hover {
  color: var(--brand-link);
}
.sdk-record-file-action {
  color: var(--brand-link);
  flex: 0 0 auto;
  font-size: var(--text-xs);
  white-space: nowrap;
}
.sdk-record-file-excerpt {
  color: var(--el-text-color-secondary);
  display: -webkit-box;
  font-size: var(--text-xs);
  line-height: 1.5;
  margin-top: var(--spacing-xs);
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
</style>
