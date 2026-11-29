<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { ArtifactRendererProps } from "../types";
import ArtifactPreviewNote from "./ArtifactPreviewNote.vue";
import { artifactFallbackProps } from "./artifact-fallback";
import { ARTIFACT_PREVIEW_TOO_LARGE } from "./preview-note";
import FileRenderer from "./FileRenderer.vue";
import { OFFICE_RENDER_TIMEOUT_MS, PDF_INPUT_LIMIT_BYTES } from "./office-preview-limits";
import {
  configurePdfWorker,
  loadPdfjsModule,
  pdfDocumentOptions,
  renderPdfPage,
  type PdfDocument,
  type PdfjsModule,
  type PdfTextLayerInstance,
} from "./pdf-preview";

type PdfState = "loading" | "ready" | "oversized" | "fallback";

const props = defineProps<ArtifactRendererProps>();
const state = ref<PdfState>("loading");
const pageNumber = ref(1);
const pageCount = ref(0);
const scale = ref(0);
const rendering = ref(false);
const canvas = ref<HTMLCanvasElement | null>(null);
const textContainer = ref<HTMLElement | null>(null);
const scrollArea = ref<HTMLElement | null>(null);
const fallbackProps = computed<ArtifactRendererProps>(() => artifactFallbackProps(props));

let request = 0;
let renderRequest = 0;
let documentLoadingTask: { destroy(): Promise<void> } | null = null;
let pdfDocument: PdfDocument | null = null;
let pdfjs: PdfjsModule | null = null;
let activeRenderTask: { cancel(): void } | null = null;
let activeTextLayer: PdfTextLayerInstance | null = null;
let watchdog: ReturnType<typeof setTimeout> | undefined;

function clearWatchdog() {
  if (watchdog) clearTimeout(watchdog);
  watchdog = undefined;
}

function disposeDocument() {
  renderRequest += 1;
  rendering.value = false;
  activeRenderTask?.cancel();
  activeTextLayer?.cancel();
  activeRenderTask = null;
  activeTextLayer = null;
  pdfDocument = null;
  pdfjs = null;
  const task = documentLoadingTask;
  documentLoadingTask = null;
  if (task) void task.destroy().catch(() => undefined);
}

function fail(current: number, oversizedFile = false) {
  if (current !== request) return;
  request += 1;
  clearWatchdog();
  disposeDocument();
  state.value = oversizedFile ? "oversized" : "fallback";
}

function armWatchdog(loadGeneration: number, operationGeneration: number) {
  clearWatchdog();
  watchdog = setTimeout(() => {
    if (loadGeneration === request && operationGeneration === renderRequest) fail(loadGeneration);
  }, OFFICE_RENDER_TIMEOUT_MS);
}

async function drawPage() {
  const document = pdfDocument;
  const library = pdfjs;
  if (!document || !library || !canvas.value || !textContainer.value) return;
  const currentRender = ++renderRequest;
  const currentRequest = request;
  rendering.value = true;
  activeRenderTask?.cancel();
  activeTextLayer?.cancel();
  armWatchdog(currentRequest, currentRender);
  try {
    const page = await document.getPage(pageNumber.value);
    if (currentRender !== renderRequest || currentRequest !== request || !canvas.value || !textContainer.value) return;
    if (scale.value === 0) {
      const base = page.getViewport({ scale: 1 });
      const available = scrollArea.value?.clientWidth ?? 0;
      scale.value = available > 0 ? Math.max(0.35, (available - 18) / base.width) : 1;
    }
    const drawn = renderPdfPage({
      pdfjs: library,
      page,
      canvas: canvas.value,
      textContainer: textContainer.value,
      scale: scale.value,
      pixelRatio: window.devicePixelRatio || 1,
    });
    activeRenderTask = drawn.renderTask;
    activeTextLayer = drawn.textLayer;
    await drawn.finished;
    if (currentRender !== renderRequest || currentRequest !== request) return;
    activeRenderTask = null;
    activeTextLayer = null;
    rendering.value = false;
    clearWatchdog();
    state.value = "ready";
  } catch {
    if (currentRender !== renderRequest || currentRequest !== request) return;
    rendering.value = false;
    fail(currentRequest);
  }
}

async function load() {
  const current = ++request;
  clearWatchdog();
  disposeDocument();
  state.value = "loading";
  pageNumber.value = 1;
  pageCount.value = 0;
  scale.value = 0;
  try {
    if (props.artifact.size > PDF_INPUT_LIMIT_BYTES) return fail(current, true);
    const blob = await props.read();
    if (current !== request) return;
    if (blob.size > PDF_INPUT_LIMIT_BYTES) return fail(current, true);
    const bytes = await blob.arrayBuffer();
    if (current !== request) return;
    armWatchdog(current, renderRequest);
    const library = await loadPdfjsModule();
    if (current !== request) return;
    configurePdfWorker(library);
    pdfjs = library;
    const task = library.getDocument(pdfDocumentOptions(new Uint8Array(bytes)));
    documentLoadingTask = task;
    const document = await task.promise;
    if (current !== request) return;
    pdfDocument = document;
    pageCount.value = document.numPages;
    await nextTick();
    if (current !== request) return;
    await drawPage();
  } catch {
    fail(current);
  }
}

function changePage(delta: number) {
  const next = pageNumber.value + delta;
  if (next < 1 || next > pageCount.value) return;
  pageNumber.value = next;
  void drawPage();
}

function zoom(delta: number) {
  scale.value = Math.max(0.35, (scale.value || 1) + delta);
  void drawPage();
}

watch(() => props.artifact.id, load, { immediate: true });
onBeforeUnmount(() => {
  request += 1;
  clearWatchdog();
  disposeDocument();
});
</script>

<template>
  <div class="pdf-artifact" :class="presentation">
    <template v-if="state === 'oversized'">
      <p class="pdf-limit">{{ ARTIFACT_PREVIEW_TOO_LARGE }}</p>
      <FileRenderer v-bind="fallbackProps" />
    </template>
    <FileRenderer v-else-if="state === 'fallback'" v-bind="fallbackProps" />
    <template v-else>
      <ArtifactPreviewNote />
      <div v-if="pageCount" class="pdf-controls">
        <button type="button" :disabled="rendering || pageNumber <= 1" aria-label="上一页" @click="changePage(-1)">‹</button>
        <span>{{ pageNumber }} / {{ pageCount }}</span>
        <button type="button" :disabled="rendering || pageNumber >= pageCount" aria-label="下一页" @click="changePage(1)">›</button>
        <button type="button" :disabled="rendering" aria-label="缩小" @click="zoom(-0.2)">−</button>
        <span>{{ Math.round((scale || 1) * 100) }}%</span>
        <button type="button" :disabled="rendering" aria-label="放大" @click="zoom(0.2)">+</button>
      </div>
      <div ref="scrollArea" class="pdf-scroll" :aria-busy="state === 'loading' || rendering">
        <div class="pdf-page">
          <canvas ref="canvas" />
          <div ref="textContainer" class="text-layer" />
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pdf-artifact { min-width: 0; }
.pdf-controls {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-bottom: 8px;
  color: var(--el-text-color-regular);
  font-size: var(--text-sm, 13px);
}
.pdf-controls button {
  min-width: 28px;
  height: 28px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-sm);
  background: var(--el-bg-color);
  color: var(--el-text-color-regular);
  cursor: pointer;
}
.pdf-controls button:disabled { opacity: .45; cursor: default; }
.pdf-scroll {
  height: 430px;
  overflow: auto;
  padding: 8px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-md);
  background: #e5e9ef;
}
.panel .pdf-scroll {
  height: calc(100vh - 230px);
  min-height: 440px;
}
.pdf-page {
  position: relative;
  width: max-content;
  margin: 0 auto;
  background: #fff;
  box-shadow: 0 1px 4px rgba(0,0,0,.18);
}
canvas { display: block; }
.text-layer {
  position: absolute;
  inset: 0;
  overflow: hidden;
  line-height: 1;
  text-align: initial;
  text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  caret-color: CanvasText;
  z-index: 0;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
}
.text-layer[data-main-rotation="90"] { transform: rotate(90deg) translateY(-100%); }
.text-layer[data-main-rotation="180"] { transform: rotate(180deg) translate(-100%, -100%); }
.text-layer[data-main-rotation="270"] { transform: rotate(270deg) translateX(-100%); }
.text-layer :deep(span:not(.markedContent)),
.text-layer :deep(br) {
  position: absolute;
  white-space: pre;
  color: transparent;
  cursor: text;
  transform-origin: 0 0;
  user-select: text;
}
.text-layer :deep(span:not(.markedContent)) {
  z-index: 1;
  --font-height: 0;
  font-size: calc(var(--text-scale-factor) * var(--font-height));
  --scale-x: 1;
  --rotate: 0deg;
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}
.text-layer :deep(.markedContent) {
  display: contents;
}
.text-layer :deep(span[role="img"]) {
  user-select: none;
  cursor: default;
}
.text-layer :deep(::selection) {
  background: rgba(64, 118, 220, .35);
}
.pdf-limit {
  margin: 0 0 8px;
  color: var(--el-text-color-secondary);
  font-size: var(--text-sm, 13px);
}
</style>
