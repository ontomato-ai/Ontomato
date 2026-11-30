<script setup lang="ts">
import { computed, inject, reactive, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElButton } from "element-plus/es/components/button/index";
import { ElDialog } from "element-plus/es/components/dialog/index";
import { ElForm, ElFormItem } from "element-plus/es/components/form/index";
import { ElInput } from "element-plus/es/components/input/index";
import { ElOption, ElSelect } from "element-plus/es/components/select/index";
import { ElSwitch } from "element-plus/es/components/switch/index";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { panelUploadExtensions, panelUploadSize } from "@ontomato/contracts/panel-upload";
import { panelContextKey } from "../panel/context";
import { isBrowserFile, validatePickedFile } from "../panel/operation-uploads";
import {
  buildOperationInput,
  initialOperationInputDraft,
  type OperationInputField,
} from "./operation-input-schema";

/**
 * Built-in parameter dialog opened by `OperationButton` when the owner's operation descriptor declares
 * editable `inputSchema.properties`. Validates required and numeric/integer fields before emitting the
 * assembled `input` object to the caller.
 */
const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    title?: string;
    fields: readonly OperationInputField[];
    /** Optional initial field values keyed by parameter name, overriding schema defaults when opened. */
    initialValues?: Readonly<Record<string, unknown>>;
    busy?: boolean;
  }>(),
  {
    title: "",
    initialValues: undefined,
    busy: false,
  },
);

const emit = defineEmits<{
  "update:modelValue": [open: boolean];
  confirm: [input: Record<string, unknown>];
}>();

const { t, locale } = useI18n();
const panel = inject(panelContextKey, null);
const draft = reactive<Record<string, unknown>>({});
const fieldErrors = reactive<Record<string, string>>({});
const fileValidationErrors = reactive<Record<string, string>>({});
const fileInputElements = new Map<string, HTMLInputElement>();

const dialogTitle = computed(() => props.title.trim() || t("platform.operationInputTitle"));

function setFileInputRef(name: string, el: unknown) {
  if (el instanceof HTMLInputElement) {
    fileInputElements.set(name, el);
  } else {
    fileInputElements.delete(name);
  }
}

function openFilePicker(name: string) {
  const inputEl = fileInputElements.get(name);
  if (!inputEl) return;
  inputEl.value = "";
  inputEl.click();
}

function selectedFile(name: string): File | null {
  const raw = draft[name];
  return isBrowserFile(raw) ? raw : null;
}

function fileAccept(field: OperationInputField): string | undefined {
  return field.upload ? panelUploadExtensions(field.upload).join(",") || undefined : undefined;
}

function fileConstraintHint(field: OperationInputField): string {
  if (!field.upload) return "";
  const extensions = panelUploadExtensions(field.upload);
  const maxText = `<= ${panelUploadSize(field.upload.maxBytes, locale.value)}`;
  return extensions.length > 0 ? `${extensions.join(", ")} · ${maxText}` : maxText;
}

function onFileChange(field: OperationInputField, event: Event) {
  const inputEl = event.target as HTMLInputElement;
  const file = inputEl.files?.[0];
  inputEl.value = "";
  if (!file) return;
  if (field.upload) {
    const problem = validatePickedFile(field.upload, file, locale.value, t);
    if (problem) {
      draft[field.name] = null;
      fileValidationErrors[field.name] = problem;
      fieldErrors[field.name] = problem;
      return;
    }
  }
  draft[field.name] = file;
  delete fileValidationErrors[field.name];
  clearError(field.name);
}

function clearPickedFile(field: OperationInputField) {
  draft[field.name] = null;
  delete fileValidationErrors[field.name];
  clearError(field.name);
}

function resetForm() {
  for (const key of Object.keys(draft)) delete draft[key];
  for (const key of Object.keys(fieldErrors)) delete fieldErrors[key];
  for (const key of Object.keys(fileValidationErrors)) delete fileValidationErrors[key];
  Object.assign(draft, initialOperationInputDraft(props.fields, props.initialValues));
}

watch(
  () => props.modelValue,
  () => {
    resetForm();
  },
  { immediate: true },
);

function clearError(name: string) {
  if (Object.hasOwn(fieldErrors, name)) delete fieldErrors[name];
}

function close() {
  if (props.busy) return;
  emit("update:modelValue", false);
}

function submit() {
  for (const key of Object.keys(fieldErrors)) delete fieldErrors[key];
  const activeFileErrors = Object.entries(fileValidationErrors);
  if (activeFileErrors.length > 0) {
    for (const [name, message] of activeFileErrors) fieldErrors[name] = message;
    return;
  }
  const built = buildOperationInput(props.fields, draft);
  if (!built.ok) {
    for (const issue of built.issues) {
      fieldErrors[issue.field.name] = issue.kind === "required"
        ? t("platform.operationInputRequired", { field: issue.field.label })
        : issue.kind === "integer"
          ? t("platform.operationInputInteger", { field: issue.field.label })
          : t("platform.operationInputNumber", { field: issue.field.label });
    }
    return;
  }
  emit("update:modelValue", false);
  emit("confirm", built.value);
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="dialogTitle"
    width="480px"
    :append-to="panel?.overlayRoot ?? 'body'"
    :append-to-body="!panel?.overlayRoot"
    :close-on-press-escape="panel?.overlayShown?.value ?? true"
    destroy-on-close
    class="sdk-operation-input-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <el-form label-position="top" @submit.prevent="submit">
      <el-form-item
        v-for="field in fields"
        :key="field.name"
        :label="field.label"
        :required="field.required"
        :error="fieldErrors[field.name]"
        :data-input-field="field.name"
      >
        <div v-if="field.kind === 'file'" class="sdk-operation-input-file">
          <input
            :ref="(el) => setFileInputRef(field.name, el)"
            type="file"
            class="sdk-operation-input-file-native"
            :data-file-input="field.name"
            :accept="fileAccept(field)"
            @change="onFileChange(field, $event)"
          />
          <div class="sdk-operation-input-file-row">
            <el-button size="small" :disabled="busy" @click="openFilePicker(field.name)">
              {{ t("platform.uploadChooseFile") }}
            </el-button>
            <template v-if="selectedFile(field.name)">
              <span class="sdk-operation-input-file-selected">
                {{ t("platform.uploadFile", {
                  name: selectedFile(field.name)!.name,
                  size: panelUploadSize(selectedFile(field.name)!.size, locale),
                }) }}
              </span>
              <el-button
                link
                size="small"
                :disabled="busy"
                class="sdk-operation-input-file-clear"
                @click="clearPickedFile(field)"
              >
                {{ t("platform.uploadCancel") }}
              </el-button>
            </template>
            <span v-else-if="fileConstraintHint(field)" class="sdk-operation-input-file-hint">
              {{ fileConstraintHint(field) }}
            </span>
          </div>
        </div>
        <el-select
          v-else-if="field.kind === 'select'"
          :model-value="(draft[field.name] as RuntimeJsonValue | undefined)"
          :clearable="!field.required"
          class="sdk-operation-input-full"
          @update:model-value="(value) => { draft[field.name] = value; clearError(field.name); }"
        >
          <el-option
            v-for="option in field.options"
            :key="JSON.stringify(option.value)"
            :label="option.label"
            :value="(option.value as NonNullable<RuntimeJsonValue>)"
          />
        </el-select>
        <el-switch
          v-else-if="field.kind === 'boolean'"
          :model-value="Boolean(draft[field.name])"
          @update:model-value="(value) => { draft[field.name] = Boolean(value); clearError(field.name); }"
        ></el-switch>
        <el-input
          v-else-if="field.kind === 'number' || field.kind === 'integer'"
          type="number"
          :step="field.kind === 'integer' ? '1' : 'any'"
          :min="field.min"
          :max="field.max"
          :model-value="String(draft[field.name] ?? '')"
          @update:model-value="(value) => { draft[field.name] = value; clearError(field.name); }"
        ></el-input>
        <el-input
          v-else-if="field.kind === 'textarea'"
          type="textarea"
          :rows="3"
          :model-value="String(draft[field.name] ?? '')"
          @update:model-value="(value) => { draft[field.name] = value; clearError(field.name); }"
        ></el-input>
        <el-input
          v-else
          :type="field.kind === 'password' ? 'password' : 'text'"
          :show-password="field.kind === 'password'"
          :model-value="String(draft[field.name] ?? '')"
          @update:model-value="(value) => { draft[field.name] = value; clearError(field.name); }"
        ></el-input>
        <p v-if="field.description" class="sdk-operation-input-help">{{ field.description }}</p>
      </el-form-item>
    </el-form>
    <template #footer>
      <div class="sdk-operation-input-footer">
        <el-button :disabled="busy" @click="close">{{ t("platform.cancel") }}</el-button>
        <el-button type="primary" :loading="busy" @click="submit">{{ t("platform.confirm") }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.sdk-operation-input-full {
  width: 100%;
}
.sdk-operation-input-file {
  width: 100%;
}
.sdk-operation-input-file-native {
  display: none;
}
.sdk-operation-input-file-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-sm, 8px);
}
.sdk-operation-input-file-selected {
  color: var(--el-text-color-regular);
  font-size: var(--text-xs, 12px);
  word-break: break-all;
}
.sdk-operation-input-file-hint {
  color: var(--el-text-color-secondary);
  font-size: var(--text-xs, 12px);
}
.sdk-operation-input-help {
  margin: var(--spacing-xs) 0 0;
  color: var(--el-text-color-secondary);
  font-size: var(--text-xs);
  line-height: 1.4;
}
.sdk-operation-input-footer {
  display: flex;
  justify-content: flex-end;
  gap: var(--spacing-sm);
}
</style>
