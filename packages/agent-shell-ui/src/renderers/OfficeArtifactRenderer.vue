<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { ArtifactRendererProps } from "../types";
import ArtifactPreviewNote from "./ArtifactPreviewNote.vue";
import { artifactFallbackProps } from "./artifact-fallback";
import { ARTIFACT_PREVIEW_TOO_LARGE } from "./preview-note";
import FileRenderer from "./FileRenderer.vue";
import { officePreviewAssetUrl } from "./office-preview-assets";
import {
  buildOfficePreviewSrcdoc,
  OFFICE_IFRAME_SANDBOX,
  officePreviewScriptPaths,
  randomOfficePreviewNonce,
  type OfficePreviewFormat,
} from "./office-preview-document";
import { DOCX_INPUT_LIMIT_BYTES, OFFICE_RENDER_TIMEOUT_MS, OFFICE_ZIP_LIMITS, PPTX_INPUT_LIMIT_BYTES } from "./office-preview-limits";

type OfficeState = "loading" | "ready" | "oversized" | "fallback";

const props = defineProps<ArtifactRendererProps & { format: OfficePreviewFormat }>();
const state = ref<OfficeState>("loading");
const srcdoc = ref<string | null>(null);
const frame = ref<HTMLIFrameElement | null>(null);
const inputLimit = computed(() => (props.format === "pptx" ? PPTX_INPUT_LIMIT_BYTES : DOCX_INPUT_LIMIT_BYTES));
const fallbackProps = computed<ArtifactRendererProps>(() => artifactFallbackProps(props));

let request = 0;
let watchdog: ReturnType<typeof setTimeout> | undefined;
let transferBytes: ArrayBuffer | null = null;
let activeFrameNonce: string | null = null;

function clearWatchdog() {
  if (watchdog) clearTimeout(watchdog);
  watchdog = undefined;
}

function fail(current: number, oversizedFile = false) {
  if (current !== request) return;
  request += 1;
  activeFrameNonce = null;
  clearWatchdog();
  transferBytes = null;
  srcdoc.value = null;
  state.value = oversizedFile ? "oversized" : "fallback";
}

function armWatchdog(current: number) {
  clearWatchdog();
  watchdog = setTimeout(() => fail(current), OFFICE_RENDER_TIMEOUT_MS);
}

async function load() {
  const current = ++request;
  activeFrameNonce = null;
  clearWatchdog();
  transferBytes = null;
  srcdoc.value = null;
  state.value = "loading";
  try {
    if (props.artifact.size > inputLimit.value) return fail(current, true);
    const blob = await props.read();
    if (blob.size > inputLimit.value) return fail(current, true);
    const bytes = await blob.arrayBuffer();
    const scripts = await Promise.all(officePreviewScriptPaths(props.format).map(async (path) => {
      const response = await fetch(officePreviewAssetUrl(path));
      if (!response.ok) throw new Error(`Office preview asset failed: ${response.status}`);
      return response.text();
    }));
    if (current !== request) return;
    transferBytes = bytes;
    const frameNonce = randomOfficePreviewNonce();
    activeFrameNonce = frameNonce;
    srcdoc.value = buildOfficePreviewSrcdoc(props.format, frameNonce, scripts);
    armWatchdog(current);
  } catch {
    fail(current);
  }
}

function messageData(event: MessageEvent): { kind?: unknown; nonce?: unknown } | null {
  return event.data && typeof event.data === "object" ? event.data as { kind?: unknown; nonce?: unknown } : null;
}

function onMessage(event: MessageEvent) {
  const currentFrame = frame.value;
  if (!currentFrame || event.source !== currentFrame.contentWindow || event.origin !== "null") return;
  const data = messageData(event);
  if (!activeFrameNonce || data?.nonce !== activeFrameNonce) return;
  const current = request;
  if (data?.kind === "ready") {
    if (!transferBytes || !currentFrame.contentWindow) return;
    const bytes = transferBytes;
    transferBytes = null;
    currentFrame.contentWindow.postMessage(
      { type: "document", format: props.format, bytes, zipLimits: OFFICE_ZIP_LIMITS },
      "*",
      [bytes],
    );
    armWatchdog(current);
    return;
  }
  if (data?.kind === "rendered") {
    clearWatchdog();
    state.value = "ready";
    return;
  }
  if (data?.kind === "error") fail(current);
}

window.addEventListener("message", onMessage);
watch(() => [props.artifact.id, props.format], load, { immediate: true });
onBeforeUnmount(() => {
  request += 1;
  activeFrameNonce = null;
  clearWatchdog();
  window.removeEventListener("message", onMessage);
});
</script>

<template>
  <div class="office-artifact" :class="presentation">
    <template v-if="state === 'oversized'">
      <p class="office-limit">{{ ARTIFACT_PREVIEW_TOO_LARGE }}</p>
      <FileRenderer v-bind="fallbackProps" />
    </template>
    <FileRenderer v-else-if="state === 'fallback'" v-bind="fallbackProps" />
    <template v-else>
      <ArtifactPreviewNote />
      <div class="office-stage" :aria-busy="state === 'loading'">
        <iframe
          v-if="srcdoc"
          ref="frame"
          class="office-frame"
          :sandbox="OFFICE_IFRAME_SANDBOX"
          referrerpolicy="no-referrer"
          :srcdoc="srcdoc"
          :title="title"
        />
        <div v-else class="office-loading"><span class="shimmer" /></div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.office-artifact {
  min-width: 0;
}
.office-stage {
  min-height: 240px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-md);
  overflow: hidden;
  background: #e5e9ef;
}
.office-frame {
  display: block;
  width: 100%;
  height: 430px;
  border: 0;
  background: #e5e9ef;
}
.panel .office-frame {
  height: calc(100vh - 190px);
  min-height: 480px;
}
.office-loading {
  height: 240px;
  background: var(--el-fill-color-light);
}
.shimmer {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, transparent 0%, var(--el-fill-color) 50%, transparent 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s ease-in-out infinite;
}
.office-limit {
  margin: 0 0 8px;
  color: var(--el-text-color-secondary);
  font-size: var(--text-sm, 13px);
}
@keyframes shimmer {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}
@media (prefers-reduced-motion: reduce) {
  .shimmer { animation: none; }
}
</style>
