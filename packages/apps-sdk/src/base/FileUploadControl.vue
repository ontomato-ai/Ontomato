<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { PanelHumanOperationDispatchResponse } from "@ontomato/contracts/panel-agent";
import type { PanelOperationCall } from "@ontomato/contracts/panel-manifest";
import type { PanelOwnerOperationDescriptor } from "@ontomato/contracts/panel-operations";
import { panelUploadExtensions, panelUploadSize, writePanelUploadInput, type PanelUploadDeclaration, type PanelUploadReceipt } from "@ontomato/contracts/panel-upload";
import { usePanelContext, useProjectionSlot } from "../panel/context";
import { useMember, useMemberOperations } from "../panel/member";
import { stageOperationUploads } from "../panel/operation-uploads";
import { formatOperationOutcome, isOperationReady, resolveBoundOperationParams, resolveOperationTarget } from "./operation-dispatch";
import { isActionValuesEnvelope, wrapActionOperationInput } from "./operation-input-schema";
import UnavailableTooltip from "./UnavailableTooltip.vue";

/**
 * The control of one operation that takes a file (its owner declares `uploads`), run as the reader the way an
 * `OperationButton` runs a write. It may first show the format rules, then opens the file picker limited to the declared
 * kinds, checks the picked file against the declared kinds and size, stages it via the shared upload helper, and writes
 * once with the staged file as the declared input. The host confirms where the owner asks, naming the file. The owner's
 * receipt is shown beneath, and a refusal emits `refused` with the staged file receipt so the hosting panel can decide
 * any domain-specific follow-up. When the owner marks the operation unavailable, the trigger stays disabled and shows
 * the owner's reason in a hover/focus tooltip.
 */
const props = withDefaults(
  defineProps<{
    /** The operation it runs: the projection's local name for it, under `operations`; its owner declares `uploads`. */
    operation: string;
    /** JSON Pointer of the upload input when the operation declares more than one upload slot (e.g. `"/values/doc"`). */
    input?: string;
    /** Further operation input sent beside the file. */
    params?: Readonly<Record<string, unknown>>;
    /** Trigger button label (panel message key via `panel.t` or literal; defaults to the operation label). */
    label?: string;
    /** Button emphasis: `"primary"` or `"default"`. */
    type?: "primary" | "default";
    /** Optional title for the format-rules dialog (defaults to the trigger button label). */
    dialogTitle?: string;
    /** Optional introductory text shown in the pre-upload dialog (resolved via `panel.t`). */
    intro?: string;
    /** Optional list of format rules shown in the pre-upload dialog (each resolved via `panel.t`). */
    rules?: readonly string[];
    /** Optional label for the choose-file button inside the dialog. */
    chooseLabel?: string;
    /** Disables the upload trigger. */
    disabled?: boolean;
  }>(),
  {
    input: undefined,
    params: undefined,
    label: undefined,
    type: "primary",
    dialogTitle: undefined,
    intro: undefined,
    rules: undefined,
    chooseLabel: undefined,
    disabled: false,
  },
);

const emit = defineEmits<{
  /** Emitted with the host's receipt after the owner accepted the file. */
  uploaded: [response: PanelHumanOperationDispatchResponse, meta: { readonly file: PanelUploadReceipt }];
  /** Emitted when the owner refuses the dispatched write, carrying the staged file receipt for optional panel follow-up. */
  refused: [response: PanelHumanOperationDispatchResponse, meta: { readonly file: PanelUploadReceipt }];
  /** Emitted when the file is refused before it is sent, or staging or the write fails. */
  error: [error: Error];
}>();

const { t, locale } = useI18n();
const slot = useProjectionSlot();
const panel = usePanelContext();
const member = useMember();

const fileInput = ref<HTMLInputElement | null>(null);
const rulesOpen = ref(false);
const uploading = ref(false);
const failure = shallowRef<Error | null>(null);
/** What the owner said of the last file, with that file. */
const receipt = shallowRef<{ message: string; ok: boolean; file: PanelUploadReceipt } | null>(null);

/** The member's operations, as their owners admit them now. */
const operations = useMemberOperations();
if (!Object.hasOwn(slot.projection.operations ?? {}, props.operation))
  throw new Error(`The projection in member '${slot.slot}' names no operation '${props.operation}'`);
/** The owner's description of the upload; nothing is sent until the owner admits it. */
const published = computed<PanelOwnerOperationDescriptor | null>(() =>
  operations.value.status === "ready" ? operations.value.value[props.operation] ?? null : null);
const declared = computed<PanelUploadDeclaration | null>(() => {
  const descriptor = published.value;
  if (!descriptor) return null;
  const uploads = descriptor.uploads;
  if (!uploads?.length) throw new Error(`Operation '${props.operation}' takes no file`);
  if (props.input) {
    const matched = uploads.find(upload => upload.input === props.input);
    if (!matched) throw new Error(`Operation '${props.operation}' declares no upload input '${props.input}'`);
    return matched;
  }
  if (uploads.length > 1) {
    throw new Error(`Operation '${props.operation}' declares multiple uploads; specify the 'input' pointer prop`);
  }
  return uploads[0]!;
});
const operationId = computed(() => panel.instance.operationIdOf(slot.slot, props.operation));

const triggerLabel = computed(() => (props.label ? panel.t(props.label) : published.value?.label ?? ""));
const hasRulesDialog = computed(() => Boolean(props.intro || props.rules?.length));
const extensions = computed(() => declared.value ? panelUploadExtensions(declared.value).join(",") || undefined : undefined);
const targetInfo = computed(() =>
  resolveOperationTarget(panel, slot, member, published.value, panel.instance.state.values.value));
const isDisabled = computed(() => props.disabled || declared.value === null || targetInfo.value.batch ||
  !isOperationReady(published.value, targetInfo.value, uploading.value));
const unavailableReason = computed(() => published.value?.unavailable?.reason || undefined);

function openPicker() {
  if (fileInput.value) {
    fileInput.value.value = "";
    fileInput.value.click();
  }
}

function onTriggerClick() {
  if (isDisabled.value) return;
  failure.value = null;
  if (hasRulesDialog.value) rulesOpen.value = true;
  else openPicker();
}

function fail(reason: unknown) {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  failure.value = error;
  emit("error", error);
}

/** Writes once with the staged file. */
async function write(
  input: Record<string, RuntimeJsonValue>,
  file: PanelUploadReceipt,
  target: PanelOperationCall["target"],
): Promise<void> {
  const answer = await panel.instance.writeOperation(operationId.value, { call: { target, input } });
  if (answer.decision === "cancel") return;
  const response = answer.response;
  if (response.kind === "not-dispatched") {
    receipt.value = { message: response.message, ok: false, file };
    return;
  }
  const outcome = response.outcome;
  if (outcome?.kind === "success") {
    receipt.value = { message: outcome.message ?? t("platform.operationDone"), ok: true, file };
    emit("uploaded", response, { file });
    return;
  }
  const message = outcome === null || outcome.kind === "batch" ? t("platform.operationUnknown", { message: "" })
    : formatOperationOutcome(outcome, t);
  receipt.value = { message, ok: false, file };
  if (outcome?.kind === "refusal") {
    emit("refused", response, { file });
  }
}

async function onFileChange(event: Event) {
  const inputEl = event.target as HTMLInputElement;
  const file = inputEl.files?.[0];
  inputEl.value = "";
  rulesOpen.value = false;
  const descriptor = published.value;
  const upload = declared.value;
  if (!file || !descriptor || !upload || isDisabled.value) return;
  const { target } = targetInfo.value;
  failure.value = null;
  receipt.value = null;
  uploading.value = true;
  try {
    const boundInput = resolveBoundOperationParams(slot, member, props.operation);
    const rawProvided = { ...(props.params ?? {}) };
    let rawInput: Record<string, unknown> = isActionValuesEnvelope(descriptor.inputSchema)
      ? wrapActionOperationInput(descriptor.inputSchema, boundInput, rawProvided)
      : { ...rawProvided, ...boundInput };
    rawInput = writePanelUploadInput(rawInput, upload.input, file);
    const { input, receipts } = await stageOperationUploads({
      stager: panel.instance,
      operationId: operationId.value,
      descriptor: { uploads: [upload] },
      input: rawInput,
      target,
      locale: locale.value,
      t,
    });
    await write(input, receipts[0]!, target);
  } catch (reason) {
    fail(reason);
  } finally {
    uploading.value = false;
  }
}
</script>

<template>
  <div class="sdk-file-upload">
    <UnavailableTooltip :reason="unavailableReason" :label="triggerLabel">
      <button
        type="button"
        class="sdk-file-upload-btn sdk-file-upload-trigger"
        :class="{ primary: type === 'primary' }"
        :disabled="isDisabled"
        @click="onTriggerClick"
      >
        {{ uploading ? t("platform.uploadUploading") : triggerLabel }}
      </button>
    </UnavailableTooltip>
    <input
      ref="fileInput"
      type="file"
      class="sdk-file-upload-input"
      :accept="extensions"
      @change="onFileChange"
    />
    <p v-if="failure" role="alert" class="sdk-file-upload-error">{{ failure.message }}</p>
    <p v-if="receipt" :role="receipt.ok ? 'status' : 'alert'" :class="receipt.ok ? 'sdk-file-upload-done' : 'sdk-file-upload-error'">
      {{ receipt.message }}
      <span class="sdk-file-upload-file">{{ t("platform.uploadFile", { name: receipt.file.name, size: panelUploadSize(receipt.file.size, locale) }) }}</span>
    </p>

    <div v-if="rulesOpen" class="sdk-file-upload-backdrop" @click.self="rulesOpen = false">
      <div role="dialog" aria-modal="true" class="sdk-file-upload-modal">
        <h3 class="sdk-file-upload-modal-title">{{ dialogTitle ? panel.t(dialogTitle) : triggerLabel }}</h3>
        <p v-if="intro" class="sdk-file-upload-intro">{{ panel.t(intro) }}</p>
        <ul v-if="rules?.length" class="sdk-file-upload-rules">
          <li v-for="(rule, index) in rules" :key="index">{{ panel.t(rule) }}</li>
        </ul>
        <div class="sdk-file-upload-modal-actions">
          <button type="button" class="sdk-file-upload-btn" @click="rulesOpen = false">
            {{ t("platform.uploadCancel") }}
          </button>
          <button type="button" class="sdk-file-upload-btn primary sdk-file-upload-choose" @click="openPicker">
            {{ chooseLabel ? panel.t(chooseLabel) : t("platform.uploadChooseFile") }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sdk-file-upload {
  align-self: flex-start;
  display: inline-flex;
  flex-direction: column;
  gap: 6px;
}
.sdk-file-upload-input {
  display: none;
}
.sdk-file-upload-btn {
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color);
  border-radius: 4px;
  color: var(--el-text-color-primary);
  cursor: pointer;
  font-size: var(--el-font-size-small, 12px);
  min-height: 30px;
  padding: 4px 12px;
}
.sdk-file-upload-btn.primary {
  background: var(--el-color-primary);
  border-color: var(--el-color-primary);
  color: var(--el-color-white, #fff);
}
.sdk-file-upload-btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.sdk-file-upload-done {
  color: var(--el-text-color-regular);
  font-size: var(--el-font-size-small, 12px);
  margin: 0;
}
.sdk-file-upload-file {
  color: var(--el-text-color-secondary);
  margin-inline-start: 6px;
}
.sdk-file-upload-error {
  color: var(--el-color-danger);
  font-size: var(--el-font-size-small, 12px);
  margin: 0;
}
.sdk-file-upload-backdrop {
  align-items: center;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  inset: 0;
  justify-content: center;
  padding: 16px;
  position: fixed;
  z-index: 1000;
}
.sdk-file-upload-modal {
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-md, 8px);
  max-width: var(--dialog-min-width, 560px);
  padding: 16px 20px;
  width: 100%;
}
.sdk-file-upload-modal-title {
  font-size: var(--text-base, 15px);
  margin: 0 0 8px;
}
.sdk-file-upload-intro {
  color: var(--el-text-color-primary);
  font-size: var(--text-sm, 13px);
  margin: 0 0 8px;
}
.sdk-file-upload-rules {
  color: var(--el-text-color-regular);
  display: grid;
  font-size: var(--text-sm, 13px);
  gap: 4px;
  margin: 0 0 14px;
  padding-left: 1.2em;
}
.sdk-file-upload-modal-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
</style>
