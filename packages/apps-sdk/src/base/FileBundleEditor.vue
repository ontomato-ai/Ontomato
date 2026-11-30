<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch, type Component } from "vue";
import { useI18n } from "vue-i18n";

export interface CodeBundleFile {
  path: string;
  content: string;
}

const RESERVED_PATHS = new Set([
  "query_runtime.py",
  "parameters.json",
  "identity.json",
  "query-status.json",
]);
const RESERVED_PREFIXES = ["_uploads"] as const;

/**
 * Multi-file code bundle editor backed by `@ontomato/foundation-ui/code`'s `CodeEditor`.
 *
 * Displays files as a tab bar with the entry file (`main.py` by default) pinned first, marked as entry, and protected
 * from deletion or renaming. Automatically switches syntax highlighting by file extension (`.py` -> `python`,
 * `.json` -> `json`, otherwise `text`). Supports adding, renaming, and deleting non-entry files with relative-path and
 * duplicate-path validation when editable, and renders a clean, restrained read-only viewer when `disabled` or
 * `readOnly`.
 */
const props = withDefaults(
  defineProps<{
    /** Ordered array of `{ path, content }` source files; bind with `v-model`. */
    modelValue?: readonly CodeBundleFile[] | null;
    /** Disables all editing and file management actions. */
    disabled?: boolean;
    /** Renders the bundle in read-only mode (code can still be selected, copied, and searched). */
    readOnly?: boolean;
    /** Entry file path pinned first and protected from deletion or renaming (defaults to `"main.py"`). */
    entryPath?: string;
    /** Minimum height of the embedded code editor in pixels. */
    minHeight?: number;
  }>(),
  {
    modelValue: () => [],
    disabled: false,
    readOnly: false,
    entryPath: "main.py",
    minHeight: 260,
  },
);

const emit = defineEmits<{
  /** Emitted with the updated file list after any file content or structure change. */
  "update:modelValue": [files: CodeBundleFile[]];
}>();

const Editor = shallowRef<Component | null>(null);
const unavailable = ref(false);
void import("@ontomato/foundation-ui/code")
  .then((module) => {
    Editor.value = module.CodeEditor;
  })
  .catch(() => {
    unavailable.value = true;
  });

const { t } = useI18n();

const isReadOnly = computed(() => props.disabled || props.readOnly);

const normalizedFiles = computed<readonly CodeBundleFile[]>(() => {
  const raw = Array.isArray(props.modelValue) ? props.modelValue : [];
  const items: CodeBundleFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const path = typeof item.path === "string" ? item.path : "";
    const content = typeof item.content === "string" ? item.content : "";
    if (!path) continue;
    items.push({ path, content });
  }
  return items;
});

/** Display order: entry file pinned first, followed by remaining files in their existing order. */
const orderedFiles = computed<readonly CodeBundleFile[]>(() => {
  const entry = normalizedFiles.value.find((file) => file.path === props.entryPath);
  const rest = normalizedFiles.value.filter((file) => file.path !== props.entryPath);
  return entry ? [entry, ...rest] : rest;
});

const activePath = ref<string>("");

watch(
  orderedFiles,
  (files) => {
    if (files.length === 0) {
      activePath.value = "";
      return;
    }
    if (!files.some((file) => file.path === activePath.value)) {
      activePath.value = files[0]!.path;
    }
  },
  { immediate: true },
);

const activeFile = computed<CodeBundleFile | null>(
  () => orderedFiles.value.find((file) => file.path === activePath.value) ?? orderedFiles.value[0] ?? null,
);

function detectLanguage(path: string | undefined): "python" | "json" | "javascript" | "markdown" | "html" | "text" {
  if (!path) return "text";
  const lower = path.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "javascript";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  return "text";
}

const activeLanguage = computed<"python" | "json" | "javascript" | "markdown" | "html" | "text">(
  () => detectLanguage(activeFile.value?.path),
);

function cloneFiles(): CodeBundleFile[] {
  return normalizedFiles.value.map((file) => ({ path: file.path, content: file.content }));
}

function updateActiveContent(nextContent: string) {
  if (isReadOnly.value || !activeFile.value) return;
  const targetPath = activeFile.value.path;
  if (activeFile.value.content === nextContent) return;
  const next = cloneFiles().map((file) => (file.path === targetPath ? { ...file, content: nextContent } : file));
  emit("update:modelValue", next);
}

// Inline path editor state for Add / Rename flows.
const pathMode = ref<"add" | "rename" | null>(null);
const renameSourcePath = ref<string>("");
const pathDraft = ref<string>("");
const pathError = ref<string>("");
const pathInputRef = ref<HTMLInputElement | null>(null);

function canRenameFile(file: CodeBundleFile): boolean {
  if (isReadOnly.value) return false;
  if (file.path !== props.entryPath) return true;
  // Allow renaming an empty sole entry file (for example switching a blank main.py to query.json in pure-DSL creation).
  return file.content.trim().length === 0 && normalizedFiles.value.length === 1;
}

function canDeleteFile(file: CodeBundleFile): boolean {
  if (isReadOnly.value || normalizedFiles.value.length <= 1) return false;
  if (file.path !== props.entryPath) return true;
  // Allow removing an empty main.py only when doing so leaves a single lowercase .json file (matching Java pure-DSL acceptance).
  if (file.content.trim().length > 0) return false;
  const remaining = normalizedFiles.value.filter((item) => item.path !== props.entryPath);
  return remaining.length === 1 && remaining[0]!.path.endsWith(".json");
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateFilePath(candidate: string, ignorePath?: string): string | null {
  if (!candidate.trim()) return t("platform.fileBundlePathRequired");
  if (
    candidate.startsWith("/")
    || candidate.endsWith("/")
    || candidate.includes("\\")
    || candidate.includes(":")
    || hasControlChar(candidate)
  ) {
    return t("platform.fileBundlePathInvalid");
  }
  const segments = candidate.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return t("platform.fileBundlePathInvalid");
  }
  if (
    RESERVED_PATHS.has(candidate)
    || RESERVED_PREFIXES.some((prefix) => candidate === prefix || candidate.startsWith(`${prefix}/`))
  ) {
    return t("platform.fileBundlePathReserved", { path: candidate });
  }
  if (normalizedFiles.value.some((file) => file.path === candidate && file.path !== ignorePath)) {
    return t("platform.fileBundlePathDuplicate", { path: candidate });
  }
  return null;
}

async function openAddFile() {
  if (isReadOnly.value) return;
  pathMode.value = "add";
  renameSourcePath.value = "";
  pathDraft.value = "";
  pathError.value = "";
  await nextTick();
  pathInputRef.value?.focus();
}

async function openRenameFile(file: CodeBundleFile) {
  if (!canRenameFile(file)) return;
  pathMode.value = "rename";
  renameSourcePath.value = file.path;
  pathDraft.value = file.path;
  pathError.value = "";
  await nextTick();
  pathInputRef.value?.focus();
  pathInputRef.value?.select();
}

function cancelPathEditor() {
  pathMode.value = null;
  renameSourcePath.value = "";
  pathDraft.value = "";
  pathError.value = "";
}

function confirmPathEditor() {
  if (isReadOnly.value || !pathMode.value) return;
  const candidate = pathDraft.value;
  const ignore = pathMode.value === "rename" ? renameSourcePath.value : undefined;
  const error = validateFilePath(candidate, ignore);
  if (error) {
    pathError.value = error;
    return;
  }
  const next = cloneFiles();
  if (pathMode.value === "add") {
    const initialContent = candidate.endsWith(".json") ? "{\n}\n" : "";
    next.push({ path: candidate, content: initialContent });
    activePath.value = candidate;
    emit("update:modelValue", next);
  } else {
    const source = renameSourcePath.value;
    if (candidate !== source) {
      const updated = next.map((file) => (file.path === source ? { ...file, path: candidate } : file));
      if (activePath.value === source) activePath.value = candidate;
      emit("update:modelValue", updated);
    }
  }
  cancelPathEditor();
}

function removeFile(file: CodeBundleFile) {
  if (!canDeleteFile(file)) return;
  const path = file.path;
  const next = cloneFiles().filter((item) => item.path !== path);
  if (activePath.value === path) {
    const entry = next.find((item) => item.path === props.entryPath);
    activePath.value = entry?.path ?? next[0]?.path ?? "";
  }
  if (pathMode.value === "rename" && renameSourcePath.value === path) {
    cancelPathEditor();
  }
  emit("update:modelValue", next);
}

watch(isReadOnly, (readonly) => {
  if (readonly) cancelPathEditor();
});
</script>

<template>
  <div class="sdk-file-bundle" :class="{ 'is-readonly': isReadOnly }">
    <div class="sdk-file-bundle-bar" role="tablist" :aria-label="t('platform.fileBundleTabs')">
      <div class="sdk-file-bundle-tabs">
        <div
          v-for="file in orderedFiles"
          :key="file.path"
          class="sdk-file-bundle-tab-wrap"
          :class="{ 'is-active': activeFile?.path === file.path }"
          :data-file-path="file.path"
        >
          <button
            type="button"
            role="tab"
            class="sdk-file-bundle-tab"
            :aria-selected="activeFile?.path === file.path"
            @click="activePath = file.path"
          >
            <span class="sdk-file-bundle-tab-path">{{ file.path }}</span>
            <span v-if="file.path === entryPath" class="sdk-file-bundle-entry-badge">
              {{ t("platform.fileBundleEntry") }}
            </span>
          </button>
          <span
            v-if="canRenameFile(file) || canDeleteFile(file)"
            class="sdk-file-bundle-tab-actions"
          >
            <button
              v-if="canRenameFile(file)"
              type="button"
              class="sdk-file-bundle-tab-action"
              :aria-label="t('platform.fileBundleRenameFile', { path: file.path })"
              :title="t('platform.fileBundleRename')"
              data-file-action="rename"
              @click.stop="openRenameFile(file)"
            >
              {{ t("platform.fileBundleRename") }}
            </button>
            <button
              v-if="canDeleteFile(file)"
              type="button"
              class="sdk-file-bundle-tab-action is-danger"
              :aria-label="t('platform.fileBundleDeleteFile', { path: file.path })"
              :title="t('platform.fileBundleDelete')"
              data-file-action="delete"
              @click.stop="removeFile(file)"
            >
              ×
            </button>
          </span>
        </div>
      </div>

      <button
        v-if="!isReadOnly"
        type="button"
        class="sdk-file-bundle-add"
        data-file-action="add"
        @click="openAddFile"
      >
        + {{ t("platform.fileBundleAddFile") }}
      </button>
    </div>

    <div v-if="pathMode && !isReadOnly" class="sdk-file-bundle-path-editor">
      <div class="sdk-file-bundle-path-row">
        <input
          ref="pathInputRef"
          v-model="pathDraft"
          type="text"
          class="sdk-file-bundle-path-input"
          :placeholder="t('platform.fileBundlePathPlaceholder')"
          :aria-label="pathMode === 'add' ? t('platform.fileBundleAddFile') : t('platform.fileBundleRename')"
          data-file-path-input
          @input="pathError = ''"
          @keydown.enter.prevent="confirmPathEditor"
          @keydown.escape.prevent="cancelPathEditor"
        />
        <button
          type="button"
          class="sdk-file-bundle-path-btn is-primary"
          data-file-path-confirm
          @click="confirmPathEditor"
        >
          {{ t("platform.fileBundleConfirm") }}
        </button>
        <button
          type="button"
          class="sdk-file-bundle-path-btn"
          data-file-path-cancel
          @click="cancelPathEditor"
        >
          {{ t("platform.fileBundleCancel") }}
        </button>
      </div>
      <p v-if="pathError" class="sdk-file-bundle-path-error" role="alert">{{ pathError }}</p>
    </div>

    <div v-if="activeFile" class="sdk-file-bundle-editor">
      <component
        :is="Editor"
        v-if="Editor"
        :key="activeFile.path"
        class="sdk-form-code"
        :model-value="activeFile.content"
        :language="activeLanguage"
        :readonly="isReadOnly"
        :min-height="minHeight"
        @update:model-value="updateActiveContent"
      ></component>
      <template v-else>
        <pre
          class="sdk-file-bundle-fallback"
          :style="{ minHeight: `${minHeight}px` }"
          :data-language="activeLanguage"
          data-code-source
        >{{ activeFile.content }}</pre>
        <p v-if="unavailable" role="alert" class="sdk-file-bundle-unavailable">
          {{ t("platform.formControlUnavailable") }}
        </p>
      </template>
    </div>
    <p v-else class="sdk-file-bundle-empty">{{ t("platform.fileBundleEmpty") }}</p>
  </div>
</template>

<style scoped>
.sdk-file-bundle {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  border: 1px solid var(--el-border-color, var(--ui-border));
  border-radius: var(--radius-md, 8px);
  background: var(--sdk-bg-color, var(--el-bg-color));
  overflow: hidden;
}

.sdk-file-bundle.is-readonly {
  border-color: var(--el-border-color-lighter, var(--ui-divider));
}

.sdk-file-bundle-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-xs, 6px);
  padding: 4px 8px;
  border-bottom: 1px solid var(--el-border-color-lighter, var(--ui-divider));
  background: var(--el-fill-color-lighter, var(--ui-fill-tertiary));
  min-width: 0;
}

.sdk-file-bundle-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.sdk-file-bundle-tab-wrap {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  border: 1px solid transparent;
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.sdk-file-bundle-tab-wrap.is-active {
  border-color: var(--el-border-color, var(--ui-border));
  background: var(--sdk-bg-color, var(--el-bg-color));
}

.sdk-file-bundle-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: none;
  background: none;
  color: var(--el-text-color-regular, var(--sdk-text-color-regular));
  font-family: var(--font-mono);
  font-size: var(--text-xs, 12px);
  line-height: 1.4;
  cursor: pointer;
}

.sdk-file-bundle-tab-wrap.is-active .sdk-file-bundle-tab {
  color: var(--el-text-color-primary, var(--sdk-text-color-primary));
  font-weight: var(--font-medium, 500);
}

.sdk-file-bundle-entry-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border-radius: var(--radius-xs, 4px);
  background: var(--el-color-primary-light-9, var(--ui-fill-secondary));
  color: var(--el-color-primary, var(--sdk-color-primary));
  font-family: var(--font-sans, inherit);
  font-size: 11px;
  font-weight: var(--font-medium, 500);
  line-height: 1.5;
}

.sdk-file-bundle-tab-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding-inline-end: 4px;
}

.sdk-file-bundle-tab-action {
  padding: 1px 4px;
  border: none;
  border-radius: var(--radius-xs, 4px);
  background: none;
  color: var(--el-text-color-secondary, var(--sdk-text-color-secondary));
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
}

.sdk-file-bundle-tab-action:hover,
.sdk-file-bundle-tab-action:focus-visible {
  background: var(--el-fill-color-light, var(--ui-fill-secondary));
  color: var(--el-text-color-primary, var(--sdk-text-color-primary));
}

.sdk-file-bundle-tab-action.is-danger:hover,
.sdk-file-bundle-tab-action.is-danger:focus-visible {
  color: var(--el-color-danger, var(--sdk-color-danger));
}

.sdk-file-bundle-add {
  flex: none;
  padding: 4px 8px;
  border: 1px dashed var(--el-border-color, var(--ui-border));
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  color: var(--el-color-primary, var(--sdk-color-primary));
  font-size: var(--text-xs, 12px);
  line-height: 1.4;
  cursor: pointer;
  white-space: nowrap;
}

.sdk-file-bundle-add:hover,
.sdk-file-bundle-add:focus-visible {
  border-color: var(--el-color-primary, var(--sdk-color-primary));
  background: var(--el-color-primary-light-9, var(--ui-fill-secondary));
}

.sdk-file-bundle-path-editor {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--el-border-color-lighter, var(--ui-divider));
  background: var(--sdk-bg-color, var(--el-bg-color));
}

.sdk-file-bundle-path-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sdk-file-bundle-path-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--el-border-color, var(--ui-border));
  border-radius: var(--radius-xs, 4px);
  background: var(--el-fill-color-blank, var(--sdk-bg-color));
  color: var(--el-text-color-primary, var(--sdk-text-color-primary));
  font-family: var(--font-mono);
  font-size: var(--text-xs, 12px);
}

.sdk-file-bundle-path-input:focus {
  outline: none;
  border-color: var(--el-color-primary, var(--sdk-color-primary));
}

.sdk-file-bundle-path-btn {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--el-border-color, var(--ui-border));
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  color: var(--el-text-color-regular, var(--sdk-text-color-regular));
  font-size: var(--text-xs, 12px);
  cursor: pointer;
}

.sdk-file-bundle-path-btn.is-primary {
  border-color: var(--el-color-primary, var(--sdk-color-primary));
  background: var(--el-color-primary, var(--sdk-color-primary));
  color: #fff;
}

.sdk-file-bundle-path-error {
  margin: 0;
  color: var(--el-color-danger, var(--sdk-color-danger-text));
  font-size: var(--text-xs, 12px);
}

.sdk-file-bundle-editor {
  width: 100%;
  min-width: 0;
}

.sdk-file-bundle-editor :deep(.code-editor) {
  border: none;
  border-radius: 0;
}

.sdk-file-bundle-fallback {
  box-sizing: border-box;
  max-height: 360px;
  margin: 0;
  overflow: auto;
  padding: 8px;
  background: var(--el-fill-color-lighter, var(--ui-fill-tertiary));
  color: var(--el-text-color-primary, var(--sdk-text-color-primary));
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.65;
  white-space: pre;
}

.sdk-file-bundle-unavailable {
  margin: 0;
  padding: 6px 8px;
  color: var(--el-color-danger-text, var(--sdk-color-danger-text));
  font-size: var(--text-xs, 12px);
}

.sdk-file-bundle-empty {
  margin: 0;
  padding: 16px 12px;
  color: var(--el-text-color-secondary, var(--sdk-text-color-secondary));
  font-size: var(--text-xs, 12px);
}
</style>
