<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import type {
  AnnotatedCode,
  AnnotatedCodeColumnSourceUse,
  AnnotatedCodeFile,
  AnnotatedCodeLineRange,
  AnnotatedCodeOutputColumn,
  AnnotatedCodeSegment,
  AnnotatedCodeSummarySection,
  AnnotatedCodeTone,
} from "@ontomato/contracts/annotated-code";
import { DataState, type DataStateResult } from "@ontomato/foundation-ui/data-state";
import { usePanelContext } from "../panel/context";
import { useMember, useMemberData, useMemberOutput, useMemberParam } from "../panel/member";
import { useDataStateLabels } from "./data-state-labels";
import {
  highlightCodeLines,
  normalizeCodeLanguage,
  type CodeToken,
} from "./annotated-code-highlight";

interface CodeLine {
  readonly number: number;
  readonly text: string;
  readonly tokens: readonly CodeToken[] | null;
}

interface FlattenedSegment {
  readonly segment: AnnotatedCodeSegment;
  readonly depth: number;
}

interface LegendItem {
  readonly kind: string;
  readonly label: string;
  readonly tone: AnnotatedCodeTone;
}

/**
 * Displays line-numbered source code alongside hierarchical line-range annotation segments, with bidirectional
 * highlighting and scrolling, a deduplicated kind legend, expandable structured detail rows with clickable reference
 * tokens (`refKey`), an optional outdated-code notice when `currentCode` differs from the annotated `code`, and
 * optional summary blocks. Pure presentation: all labels, segments, reference keys, and summaries come from the bound
 * owner's `platform:Action/AnnotatedCode` datum.
 */
const props = withDefaults(
  defineProps<{
    /** Optional panel message key or fallback text shown when no annotation segments exist or when both code and segments are empty. */
    emptyText?: string;
    /** Optional panel message key or fallback label for the stale-code warning badge. */
    staleLabel?: string;
    /** Optional panel message key or fallback hint shown when `currentCode` differs from the annotated `code`. */
    staleHint?: string;
    /** Optional panel message key or fallback heading shown above the annotated code view; pass `""` to omit. */
    segmentsTitle?: string;
    /** Optional panel message key or fallback heading shown above the summary blocks; pass `""` to omit. */
    summaryTitle?: string;
    /** Optional panel message key or fallback text shown when `summary` is absent or empty; omitted hides the empty summary area. */
    emptySummaryText?: string;
    /** Optional panel message key or fallback tooltip/title for clickable reference buttons inside segment details. */
    refActionLabel?: string;
    /** Optional panel message key or fallback label preceding the segment-kind legend. */
    legendLabel?: string;
    /** Optional code language identifier (for example `"python"`, `"json"`, `"sql"`, `"typescript"`); syntax highlighting is always applied when a supported language is given. */
    language?: string;
  }>(),
  {
    emptyText: undefined,
    staleLabel: undefined,
    staleHint: undefined,
    segmentsTitle: undefined,
    summaryTitle: undefined,
    emptySummaryText: undefined,
    refActionLabel: undefined,
    legendLabel: undefined,
    language: undefined,
  },
);

const emit = defineEmits<{
  /** Emitted when the reader clicks a clickable reference token (`refKey`) inside a segment's details. */
  "select-ref": [refKey: string];
  /** Emitted when the active highlighted segment changes (`null` when cleared). */
  "select-segment": [segmentId: string | null];
}>();

const TONE_PALETTE: readonly AnnotatedCodeTone[] = [
  "info",
  "success",
  "accent",
  "warning",
  "danger",
  "neutral",
];

const { t, te } = useI18n();
const panel = usePanelContext();
const member = useMember();
const contentData = useMemberData("content");

const currentCodeParam = useMemberParam("currentCode");
const currentFilesParam = useMemberParam("currentFiles");
const activeSegmentParam = useMemberParam("activeSegmentId");
const languageParam = useMemberParam("language");

function resolveCopy(keyOrText: string | undefined, fallbackPlatformKey?: string): string {
  if (keyOrText !== undefined) {
    const trimmed = keyOrText.trim();
    if (!trimmed) return "";
    const fromPanel = panel.t(trimmed);
    if (fromPanel !== trimmed) return fromPanel;
    if (te(trimmed)) return t(trimmed);
    return trimmed;
  }
  return fallbackPlatformKey ? t(fallbackPlatformKey) : "";
}

const resolvedEmptyText = computed(() => resolveCopy(props.emptyText, "platform.annotatedCodeEmpty"));
const resolvedStaleLabel = computed(() => resolveCopy(props.staleLabel, "platform.annotatedCodeStaleLabel"));
const resolvedStaleHint = computed(() => resolveCopy(props.staleHint, "platform.annotatedCodeStaleHint"));
const resolvedSegmentsTitle = computed(() => resolveCopy(props.segmentsTitle, "platform.annotatedCodeSegments"));
const resolvedSummaryTitle = computed(() => resolveCopy(props.summaryTitle, "platform.annotatedCodeSummary"));
const resolvedEmptySummaryText = computed(() => resolveCopy(props.emptySummaryText));
const resolvedRefActionLabel = computed(() => resolveCopy(props.refActionLabel, "platform.annotatedCodeRefLocate"));
const resolvedLegendLabel = computed(() => resolveCopy(props.legendLabel, "platform.annotatedCodeKinds"));

const dataStateLabels = useDataStateLabels(() => resolvedEmptyText.value);

const annotated = computed<AnnotatedCode | null>(() =>
  contentData.value.status === "ready" ? (contentData.value.value as unknown as AnnotatedCode | null) : null,
);

const ENTRY_FILE_PATH = "main.py";

function inferLanguageFromPath(path: string | undefined): string | null {
  if (!path) return null;
  const lower = path.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".sql")) return "sql";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "javascript";
  return null;
}

function normalizeComparableFiles(raw: unknown): readonly { path: string; content: string }[] | null {
  if (!Array.isArray(raw)) return null;
  const items: { path: string; content: string }[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const path = (entry as Record<string, unknown>).path;
    const content = (entry as Record<string, unknown>).content;
    if (typeof path !== "string" || typeof content !== "string") return null;
    items.push({ path, content });
  }
  return items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const resolvedFiles = computed<readonly AnnotatedCodeFile[]>(() => {
  const value = annotated.value;
  if (!value) return [];
  if (Array.isArray(value.files) && value.files.length > 0) {
    const entry = value.files.find((file) => file.path === ENTRY_FILE_PATH);
    const rest = value.files.filter((file) => file.path !== ENTRY_FILE_PATH);
    return entry ? [entry, ...rest] : value.files;
  }
  if (typeof value.code === "string" && value.code.length > 0) {
    return [{ path: ENTRY_FILE_PATH, content: value.code }];
  }
  return [];
});

const isMultiFile = computed(() => resolvedFiles.value.length > 1);
const defaultFilePath = computed(() => resolvedFiles.value[0]?.path ?? ENTRY_FILE_PATH);
const selectedFilePath = ref<string>("");

watch(
  resolvedFiles,
  (files) => {
    if (files.length === 0) {
      selectedFilePath.value = "";
      return;
    }
    if (!files.some((file) => file.path === selectedFilePath.value)) {
      selectedFilePath.value = files[0]!.path;
    }
  },
  { immediate: true },
);

const activeFile = computed<AnnotatedCodeFile | null>(
  () => resolvedFiles.value.find((file) => file.path === selectedFilePath.value) ?? resolvedFiles.value[0] ?? null,
);

const outputColumns = computed<readonly AnnotatedCodeOutputColumn[]>(() => annotated.value?.outputColumns ?? []);

const hasContent = computed(() => {
  const value = annotated.value;
  if (!value) return false;
  const hasCode = resolvedFiles.value.some((file) => file.content.length > 0);
  const hasSegments = Array.isArray(value.segments) && value.segments.length > 0;
  const hasOutputColumns = outputColumns.value.length > 0;
  return hasCode || hasSegments || hasOutputColumns;
});

const displayState = computed<DataStateResult<AnnotatedCode>>(() => {
  const current = contentData.value;
  if (current.status === "ready" && !hasContent.value) {
    return { status: "empty" };
  }
  return current as DataStateResult<AnnotatedCode>;
});

const resolvedCurrentCode = computed<string | null>(() => {
  const fromInput = member.inputs.value.currentCode;
  if (typeof fromInput === "string") return fromInput;
  const fromParam = currentCodeParam.value.value;
  if (typeof fromParam === "string") return fromParam;
  return null;
});

const resolvedCurrentFiles = computed<readonly { path: string; content: string }[] | null>(() => {
  const fromInput = normalizeComparableFiles(member.inputs.value.currentFiles);
  if (fromInput) return fromInput;
  return normalizeComparableFiles(currentFilesParam.value.value);
});

const isStale = computed(() => {
  const currentFiles = resolvedCurrentFiles.value;
  if (currentFiles && resolvedFiles.value.length > 0) {
    const savedFiles = normalizeComparableFiles(resolvedFiles.value);
    if (!savedFiles || currentFiles.length !== savedFiles.length) return true;
    for (let index = 0; index < currentFiles.length; index++) {
      if (
        currentFiles[index]!.path !== savedFiles[index]!.path
        || currentFiles[index]!.content !== savedFiles[index]!.content
      ) {
        return true;
      }
    }
    return false;
  }
  const currentCode = resolvedCurrentCode.value;
  const savedCode = annotated.value?.code ?? (resolvedFiles.value.length === 1 ? resolvedFiles.value[0]!.content : undefined);
  return typeof currentCode === "string" && typeof savedCode === "string" && currentCode !== savedCode;
});

const resolvedLanguage = computed<string | null>(() => {
  if (typeof props.language === "string" && props.language.trim().length > 0) {
    return props.language.trim();
  }
  const fromInput = member.inputs.value.language;
  if (typeof fromInput === "string" && fromInput.trim().length > 0) {
    return fromInput.trim();
  }
  const fromParam = languageParam.value.value;
  if (typeof fromParam === "string" && fromParam.trim().length > 0) {
    return fromParam.trim();
  }
  const fromDatum = (annotated.value as (AnnotatedCode & { language?: unknown }) | null)?.language;
  if (typeof fromDatum === "string" && fromDatum.trim().length > 0) {
    return fromDatum.trim();
  }
  return null;
});

const hasExplicitFiles = computed(() => Array.isArray(annotated.value?.files) && annotated.value!.files!.length > 0);

const activeFileLanguage = computed<string | null>(() => {
  const file = activeFile.value;
  if (isMultiFile.value && file) {
    return file.language ?? inferLanguageFromPath(file.path) ?? resolvedLanguage.value;
  }
  return resolvedLanguage.value ?? file?.language ?? (hasExplicitFiles.value ? inferLanguageFromPath(file?.path) : null);
});

const normalizedLanguage = computed(() => normalizeCodeLanguage(activeFileLanguage.value));

const codeLines = computed<readonly CodeLine[]>(() => {
  const raw = activeFile.value?.content;
  if (typeof raw !== "string" || raw.length === 0) return [];
  const rawLines = raw.split(/\r?\n/u);
  const highlighted = highlightCodeLines(rawLines, normalizedLanguage.value);
  return rawLines.map((text, index) => ({
    number: index + 1,
    text,
    tokens: highlighted ? highlighted[index] ?? [] : null,
  }));
});

function flattenSegments(
  list: readonly AnnotatedCodeSegment[] | undefined,
  depth = 0,
  out: FlattenedSegment[] = [],
): FlattenedSegment[] {
  for (const segment of list ?? []) {
    out.push({ segment, depth });
    if (segment.children?.length) {
      flattenSegments(segment.children, depth + 1, out);
    }
  }
  return out;
}

const flatSegments = computed<readonly FlattenedSegment[]>(() => flattenSegments(annotated.value?.segments));
const showEmptySegments = computed(
  () => codeLines.value.length > 0 && flatSegments.value.length === 0 && resolvedEmptyText.value.length > 0,
);

function segmentFileOf(segment: AnnotatedCodeSegment): string {
  return segment.file && segment.file.length > 0 ? segment.file : defaultFilePath.value;
}

const segmentCountsByFile = computed<ReadonlyMap<string, number>>(() => {
  const counts = new Map<string, number>();
  for (const { segment } of flatSegments.value) {
    const file = segmentFileOf(segment);
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
});

function switchToSegmentFile(segment: AnnotatedCodeSegment) {
  if (!isMultiFile.value) return;
  const targetFile = segmentFileOf(segment);
  if (targetFile && selectedFilePath.value !== targetFile && resolvedFiles.value.some((file) => file.path === targetFile)) {
    selectedFilePath.value = targetFile;
  }
}

function sourceUseLabel(use: AnnotatedCodeColumnSourceUse): string {
  switch (use) {
    case "group":
      return t("platform.annotatedCodeUseGroup");
    case "aggregate":
      return t("platform.annotatedCodeUseAggregate");
    default:
      return t("platform.annotatedCodeUseDetail");
  }
}

function toneForSegment(segment: AnnotatedCodeSegment): AnnotatedCodeTone {
  if (segment.tone) return segment.tone;
  let hash = 2166136261;
  for (let index = 0; index < segment.kind.length; index++) {
    hash ^= segment.kind.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return TONE_PALETTE[(hash >>> 0) % TONE_PALETTE.length]!;
}

const legendItems = computed<readonly LegendItem[]>(() => {
  const seen = new Set<string>();
  const items: LegendItem[] = [];
  for (const { segment } of flatSegments.value) {
    if (seen.has(segment.kind)) continue;
    seen.add(segment.kind);
    items.push({
      kind: segment.kind,
      label: segment.kindLabel,
      tone: toneForSegment(segment),
    });
  }
  return items;
});

const summarySections = computed<readonly AnnotatedCodeSummarySection[]>(() => annotated.value?.summary ?? []);
const showSummaryArea = computed(() => summarySections.value.length > 0 || resolvedEmptySummaryText.value.length > 0);

const activeSegmentId = computed<string | null>(() => {
  const fromParam = activeSegmentParam.value.value;
  return typeof fromParam === "string" && fromParam.length > 0 ? fromParam : null;
});

const activeSegment = computed<AnnotatedCodeSegment | null>(() => {
  const id = activeSegmentId.value;
  if (!id) return null;
  return flatSegments.value.find((entry) => entry.segment.id === id)?.segment ?? null;
});

const activeRange = computed<AnnotatedCodeLineRange | null>(() => activeSegment.value?.lineRange ?? null);

const expandedIds = ref<ReadonlySet<string>>(new Set());
const selectedRef = ref<string | null>(null);
const codeBox = ref<HTMLElement | null>(null);
const segmentsBox = ref<HTMLElement | null>(null);

type ScrollTargets = "both" | "code" | "segments";
let pendingLocalScroll: { readonly id: string; readonly targets: "code" | "segments" } | null = null;

function setActiveSegment(id: string | null): boolean {
  try {
    activeSegmentParam.set(id);
  } catch {
    // Fixed literal input cannot be overwritten; do not invent a stale local fallback.
    return false;
  }
  emit("select-segment", id);
  return true;
}

function scrollSegmentIntoView(segment: AnnotatedCodeSegment, targets: ScrollTargets) {
  void nextTick(() => {
    if (activeSegment.value?.id !== segment.id) return;
    if (targets === "both" || targets === "code") {
      const lineTarget = codeBox.value?.querySelector(`[data-line="${segment.lineRange.start}"]`) ?? null;
      scrollContainerToElement(codeBox.value, lineTarget);
    }
    if (targets === "both" || targets === "segments") {
      const segTarget = segmentsBox.value?.querySelector(`[data-segment-id="${escapeAttrValue(segment.id)}"]`) ?? null;
      scrollContainerToElement(segmentsBox.value, segTarget);
    }
  });
}

watch(annotated, (next, prev) => {
  if (next === prev) return;
  expandedIds.value = new Set();
  selectedRef.value = null;
  const currentId = activeSegmentId.value;
  if (currentId && next && !flatSegments.value.some((entry) => entry.segment.id === currentId)) {
    setActiveSegment(null);
  }
});

watch(
  activeSegment,
  (segment) => {
    const local = pendingLocalScroll;
    pendingLocalScroll = null;
    if (!segment) return;
    switchToSegmentFile(segment);
    const targets: ScrollTargets = local && local.id === segment.id ? local.targets : "both";
    scrollSegmentIntoView(segment, targets);
  },
  { immediate: true, flush: "post" },
);

useMemberOutput("status", () => contentData.value.status);
useMemberOutput("activeSegmentId", () => activeSegmentId.value);
useMemberOutput("selectedRef", () => selectedRef.value);

function isLineHit(lineNumber: number): boolean {
  const segment = activeSegment.value;
  if (!segment) return false;
  if (isMultiFile.value && segmentFileOf(segment) !== activeFile.value?.path) return false;
  const range = segment.lineRange;
  return lineNumber >= range.start && lineNumber <= range.end;
}

function isSegmentOpen(segmentId: string): boolean {
  return expandedIds.value.has(segmentId);
}

function toggleSegment(segmentId: string) {
  const next = new Set(expandedIds.value);
  if (next.has(segmentId)) next.delete(segmentId);
  else next.add(segmentId);
  expandedIds.value = next;
}

function formatLineRange(range: AnnotatedCodeLineRange): string {
  return range.start === range.end
    ? t("platform.annotatedCodeLineSingle", { line: range.start })
    : t("platform.annotatedCodeLineRange", { start: range.start, end: range.end });
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
}

function scrollContainerToElement(container: HTMLElement | null, target: Element | null) {
  if (!container || !target) return;
  const boxRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (boxRect.height > 0) {
    container.scrollTop += targetRect.top - boxRect.top - container.clientHeight / 3;
  } else if (typeof (target as HTMLElement).scrollIntoView === "function") {
    (target as HTMLElement).scrollIntoView({ block: "nearest" });
  }
}

function pickLine(lineNumber: number) {
  let best: FlattenedSegment | null = null;
  const currentFilePath = activeFile.value?.path;
  for (const entry of flatSegments.value) {
    if (isMultiFile.value && currentFilePath && segmentFileOf(entry.segment) !== currentFilePath) continue;
    const { start, end } = entry.segment.lineRange;
    if (lineNumber < start || lineNumber > end) continue;
    if (!best) {
      best = entry;
      continue;
    }
    const span = end - start;
    const bestSpan = best.segment.lineRange.end - best.segment.lineRange.start;
    if (span < bestSpan || (span === bestSpan && entry.depth > best.depth)) {
      best = entry;
    }
  }
  const prevSegment = activeSegment.value;
  const nextId = best?.segment.id ?? null;
  if (!setActiveSegment(nextId)) return;
  const nextSegment = activeSegment.value;
  if (!nextSegment) return;
  if (nextSegment !== prevSegment) {
    pendingLocalScroll = { id: nextSegment.id, targets: "segments" };
  } else {
    scrollSegmentIntoView(nextSegment, "segments");
  }
}

function pickSegment(segment: AnnotatedCodeSegment) {
  const prevSegment = activeSegment.value;
  switchToSegmentFile(segment);
  if (!setActiveSegment(segment.id)) return;
  const nextSegment = activeSegment.value;
  if (!nextSegment) return;
  if (nextSegment !== prevSegment) {
    pendingLocalScroll = { id: nextSegment.id, targets: "code" };
  } else {
    scrollSegmentIntoView(nextSegment, "code");
  }
}

function selectRef(refKey: string) {
  selectedRef.value = refKey;
  emit("select-ref", refKey);
}
</script>

<template>
  <section class="sdk-annotated-code" :data-status="displayState.status">
    <header v-if="resolvedSegmentsTitle || isStale" class="sdk-annotated-code-header">
      <div class="sdk-annotated-code-header-row">
        <span v-if="resolvedSegmentsTitle" class="sdk-annotated-code-heading">{{ resolvedSegmentsTitle }}</span>
        <span v-if="isStale" class="sdk-annotated-code-stale-badge" role="status">{{ resolvedStaleLabel }}</span>
      </div>
      <p v-if="isStale && resolvedStaleHint" class="sdk-annotated-code-stale-hint">{{ resolvedStaleHint }}</p>
    </header>

    <data-state :result="displayState" :labels="dataStateLabels">
      <div class="sdk-annotated-code-content">
        <div
          v-if="resolvedFiles.length > 0 || flatSegments.length > 0 || showEmptySegments"
          class="sdk-annotated-code-body"
          :class="{ 'is-single-pane': resolvedFiles.length === 0 || (flatSegments.length === 0 && !showEmptySegments) }"
        >
          <div v-if="resolvedFiles.length > 0 && !isMultiFile" ref="codeBox" class="sdk-annotated-code-lines">
            <div
              v-for="line in codeLines"
              :key="line.number"
              class="sdk-annotated-code-line"
              :data-line="line.number"
              :data-hit="isLineHit(line.number)"
              @click="pickLine(line.number)"
            >
              <span class="sdk-annotated-code-line-no" aria-hidden="true">{{ line.number }}</span>
              <span class="sdk-annotated-code-line-text" :data-language="normalizedLanguage ?? undefined">
                <template v-if="line.tokens">
                  <template v-for="(token, tokenIndex) in line.tokens" :key="tokenIndex">
                    <span v-if="token.kind" class="sdk-code-tok" :data-tok="token.kind">{{ token.text }}</span>
                    <template v-else>{{ token.text }}</template>
                  </template>
                </template>
                <template v-else>{{ line.text }}</template>
              </span>
            </div>
          </div>

          <div v-else-if="isMultiFile" class="sdk-annotated-code-code-pane">
            <div
              class="sdk-annotated-code-file-tabs"
              role="tablist"
              :aria-label="t('platform.annotatedCodeFiles')"
            >
              <button
                v-for="file in resolvedFiles"
                :key="file.path"
                type="button"
                role="tab"
                class="sdk-annotated-code-file-tab"
                :data-file-tab="file.path"
                :aria-selected="activeFile?.path === file.path"
                @click="selectedFilePath = file.path"
              >
                <span class="sdk-annotated-code-file-tab-path">{{ file.path }}</span>
                <span
                  v-if="(segmentCountsByFile.get(file.path) ?? 0) > 0"
                  class="sdk-annotated-code-file-tab-count"
                >
                  {{ segmentCountsByFile.get(file.path) }}
                </span>
              </button>
            </div>
            <div ref="codeBox" class="sdk-annotated-code-lines">
              <div
                v-for="line in codeLines"
                :key="line.number"
                class="sdk-annotated-code-line"
                :data-line="line.number"
                :data-hit="isLineHit(line.number)"
                @click="pickLine(line.number)"
              >
                <span class="sdk-annotated-code-line-no" aria-hidden="true">{{ line.number }}</span>
                <span class="sdk-annotated-code-line-text" :data-language="normalizedLanguage ?? undefined">
                  <template v-if="line.tokens">
                    <template v-for="(token, tokenIndex) in line.tokens" :key="tokenIndex">
                      <span v-if="token.kind" class="sdk-code-tok" :data-tok="token.kind">{{ token.text }}</span>
                      <template v-else>{{ token.text }}</template>
                    </template>
                  </template>
                  <template v-else>{{ line.text }}</template>
                </span>
              </div>
            </div>
          </div>

          <div v-if="flatSegments.length > 0 || showEmptySegments" class="sdk-annotated-code-seg-pane">
            <p v-if="showEmptySegments" class="sdk-annotated-code-seg-empty" role="status">{{ resolvedEmptyText }}</p>
            <template v-else>
              <div v-if="legendItems.length > 0" class="sdk-annotated-code-legend">
                <span v-if="resolvedLegendLabel" class="sdk-annotated-code-legend-title">{{ resolvedLegendLabel }}</span>
                <span
                  v-for="item in legendItems"
                  :key="item.kind"
                  class="sdk-annotated-code-legend-item"
                  :data-kind="item.kind"
                  :data-tone="item.tone"
                >
                  <span class="sdk-annotated-code-legend-dot" aria-hidden="true"></span>
                  <span>{{ item.label }}</span>
                </span>
              </div>

              <div ref="segmentsBox" class="sdk-annotated-code-segments">
                <div
                  v-for="entry in flatSegments"
                  :key="entry.segment.id"
                  class="sdk-annotated-code-seg"
                  role="button"
                  tabindex="0"
                  :data-segment-id="entry.segment.id"
                  :data-kind="entry.segment.kind"
                  :data-depth="entry.depth"
                  :data-tone="toneForSegment(entry.segment)"
                  :data-open="isSegmentOpen(entry.segment.id)"
                  :aria-current="activeSegmentId === entry.segment.id ? 'true' : undefined"
                  :style="{ '--ac-depth': Math.min(entry.depth, 5) }"
                  @click="pickSegment(entry.segment)"
                  @keydown.enter.prevent="pickSegment(entry.segment)"
                  @keydown.space.prevent="pickSegment(entry.segment)"
                >
                  <div class="sdk-annotated-code-seg-head">
                    <span class="sdk-annotated-code-seg-kind">{{ entry.segment.kindLabel }}</span>
                    <span class="sdk-annotated-code-seg-title">{{ entry.segment.title }}</span>
                    <span v-if="isMultiFile" class="sdk-annotated-code-seg-file">{{ segmentFileOf(entry.segment) }}</span>
                    <span class="sdk-annotated-code-seg-range">{{ formatLineRange(entry.segment.lineRange) }}</span>
                    <button
                      v-if="entry.segment.details && entry.segment.details.length > 0"
                      type="button"
                      class="sdk-annotated-code-seg-toggle"
                      :aria-expanded="isSegmentOpen(entry.segment.id)"
                      @click.stop="toggleSegment(entry.segment.id)"
                      @keydown.enter.stop
                      @keydown.space.stop
                    >
                      {{ isSegmentOpen(entry.segment.id) ? t("platform.annotatedCodeCollapse") : t("platform.annotatedCodeExpand") }}
                    </button>
                  </div>

                  <p v-if="entry.segment.note" class="sdk-annotated-code-seg-note">{{ entry.segment.note }}</p>

                  <dl
                    v-if="entry.segment.details && entry.segment.details.length > 0 && isSegmentOpen(entry.segment.id)"
                    class="sdk-annotated-code-seg-details"
                    @click.stop
                  >
                    <template v-for="(detail, detailIndex) in entry.segment.details" :key="`${entry.segment.id}-detail-${detailIndex}`">
                      <dt>{{ detail.label }}</dt>
                      <dd class="sdk-annotated-code-mono">
                        <template v-for="(part, partIndex) in detail.parts" :key="`${entry.segment.id}-part-${detailIndex}-${partIndex}`">
                          <button
                            v-if="part.refKey"
                            type="button"
                            class="sdk-annotated-code-ref"
                            :data-ref-key="part.refKey"
                            :title="resolvedRefActionLabel"
                            @click.stop="selectRef(part.refKey)"
                            @keydown.enter.stop
                            @keydown.space.stop
                          >
                            {{ part.text }}
                          </button>
                          <span v-else>{{ part.text }}</span>
                        </template>
                      </dd>
                    </template>
                  </dl>
                </div>
              </div>
            </template>
          </div>
        </div>

        <div v-if="outputColumns.length > 0" class="sdk-annotated-code-columns" data-output-columns>
          <h3 class="sdk-annotated-code-columns-heading">{{ t("platform.annotatedCodeOutputColumns") }}</h3>
          <div class="sdk-annotated-code-columns-table-wrap">
            <table class="sdk-annotated-code-columns-table">
              <thead>
                <tr>
                  <th scope="col">{{ t("platform.annotatedCodeColumnName") }}</th>
                  <th scope="col">{{ t("platform.annotatedCodeColumnSources") }}</th>
                  <th scope="col">{{ t("platform.annotatedCodeColumnTransform") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="col in outputColumns" :key="col.key" :data-output-column="col.key">
                  <td class="sdk-annotated-code-col-name">
                    <span class="sdk-annotated-code-col-label">{{ col.label || col.key }}</span>
                    <span v-if="col.label && col.label !== col.key" class="sdk-annotated-code-col-key">{{ col.key }}</span>
                  </td>
                  <td class="sdk-annotated-code-col-sources">
                    <div v-if="col.sources.length > 0" class="sdk-annotated-code-source-list">
                      <span
                        v-for="(src, srcIndex) in col.sources"
                        :key="`${col.key}-${src.className}-${src.attrName}-${src.use}-${srcIndex}`"
                        class="sdk-annotated-code-source-chip"
                        :data-use="src.use"
                      >
                        <span class="sdk-annotated-code-source-field">{{ src.className }}.{{ src.attrName }}</span>
                        <span class="sdk-annotated-code-source-use">{{ sourceUseLabel(src.use) }}</span>
                      </span>
                    </div>
                    <span v-else class="sdk-annotated-code-col-empty">—</span>
                  </td>
                  <td class="sdk-annotated-code-col-transform">
                    <span v-if="col.transform" class="sdk-annotated-code-mono">{{ col.transform }}</span>
                    <span v-else class="sdk-annotated-code-col-empty">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div v-if="showSummaryArea" class="sdk-annotated-code-summary">
          <h3 v-if="resolvedSummaryTitle" class="sdk-annotated-code-summary-heading">{{ resolvedSummaryTitle }}</h3>
          <p v-if="summarySections.length === 0" class="sdk-annotated-code-summary-empty">{{ resolvedEmptySummaryText }}</p>
          <div v-else class="sdk-annotated-code-summary-blocks">
            <div
              v-for="(section, index) in summarySections"
              :key="`summary-${index}`"
              class="sdk-annotated-code-summary-block"
              :data-tone="section.tone ?? 'default'"
            >
              <div class="sdk-annotated-code-summary-title">{{ section.title }}</div>
              <ul v-if="section.kind === 'list' && section.items && section.items.length > 0" class="sdk-annotated-code-summary-list">
                <li v-for="(item, itemIndex) in section.items" :key="`summary-${index}-item-${itemIndex}`">{{ item }}</li>
              </ul>
              <p v-else-if="section.text" class="sdk-annotated-code-summary-text">{{ section.text }}</p>
            </div>
          </div>
        </div>
      </div>
    </data-state>
  </section>
</template>

<style scoped>
.sdk-annotated-code {
  container: sdk-annotated-code / inline-size;
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.sdk-annotated-code-header {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-annotated-code-header-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-xs);
}

.sdk-annotated-code-heading {
  color: var(--sdk-text-color-secondary);
  font-size: var(--text-xs);
  font-weight: var(--font-medium);
  line-height: var(--leading-xs);
}

.sdk-annotated-code-stale-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--spacing-xs);
  border: 1px solid var(--sdk-color-warning-light-7, var(--ui-border));
  border-radius: var(--radius-xs);
  background: var(--sdk-color-warning-light-9, var(--ui-fill-tertiary));
  color: var(--sdk-color-warning-text, var(--sdk-color-warning));
  font-size: var(--text-xs);
  font-weight: var(--font-medium);
  line-height: var(--leading-xs);
}

.sdk-annotated-code-stale-hint {
  margin: 0;
  color: var(--sdk-color-warning-text, var(--sdk-text-color-secondary));
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
}

.sdk-annotated-code-content {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
  min-width: 0;
}

.sdk-annotated-code-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--spacing-sm);
  min-width: 0;
}

.sdk-annotated-code-body.is-single-pane {
  grid-template-columns: minmax(0, 1fr);
}

@container sdk-annotated-code (max-width: 680px) {
  .sdk-annotated-code-body {
    grid-template-columns: minmax(0, 1fr);
  }
}

.sdk-annotated-code-code-pane {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
  min-height: 0;
}

.sdk-annotated-code-code-pane .sdk-annotated-code-lines {
  flex: 1 1 auto;
  min-height: 0;
}

.sdk-annotated-code-file-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-annotated-code-file-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px var(--spacing-sm);
  border: 1px solid var(--ui-divider);
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  color: var(--sdk-text-color-regular);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
  cursor: pointer;
}

.sdk-annotated-code-file-tab[aria-selected="true"] {
  border-color: var(--sdk-color-primary);
  background: var(--sdk-color-primary-light-9, var(--ui-fill-secondary));
  color: var(--sdk-color-primary);
  font-weight: var(--font-medium);
}

.sdk-annotated-code-file-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  padding: 0 4px;
  border-radius: var(--radius-full);
  background: var(--sdk-bg-color);
  color: var(--sdk-text-color-secondary);
  font-family: var(--font-sans, inherit);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.sdk-annotated-code-lines {
  max-height: 30rem;
  overflow: auto;
  border: 1px solid var(--ui-divider);
  border-radius: var(--radius-xs);
  background: var(--sdk-fill-color-blank, var(--sdk-bg-color));
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  min-width: 0;
}

.sdk-annotated-code-line {
  display: flex;
  gap: var(--spacing-sm);
  padding: 0 var(--spacing-xs);
  line-height: var(--leading-sm);
  cursor: pointer;
  white-space: pre;
}

.sdk-annotated-code-line:hover {
  background: var(--ui-fill-tertiary);
}

.sdk-annotated-code-line[data-hit="true"] {
  background: var(--sdk-color-primary-light-9, var(--ui-fill-secondary));
}

.sdk-annotated-code-line-no {
  flex: none;
  width: 2.5rem;
  color: var(--sdk-text-color-placeholder);
  text-align: right;
  font-variant-numeric: tabular-nums;
  user-select: none;
}

.sdk-annotated-code-line-text {
  flex: 1 1 auto;
  color: var(--sdk-text-color-regular);
}

.sdk-code-tok[data-tok="keyword"] {
  color: var(--sdk-code-tok-keyword, #7c3aed);
  font-weight: var(--font-medium);
}

.sdk-code-tok[data-tok="string"] {
  color: var(--sdk-code-tok-string, #15803d);
}

.sdk-code-tok[data-tok="comment"] {
  color: var(--sdk-code-tok-comment, var(--sdk-text-color-placeholder, #6b7280));
  font-style: italic;
}

.sdk-code-tok[data-tok="number"] {
  color: var(--sdk-code-tok-number, #b45309);
}

.sdk-code-tok[data-tok="function"] {
  color: var(--sdk-code-tok-function, #1d4ed8);
}

.sdk-code-tok[data-tok="operator"] {
  color: var(--sdk-code-tok-operator, #0f766e);
}

.sdk-code-tok[data-tok="type"] {
  color: var(--sdk-code-tok-type, #0369a1);
}

.sdk-code-tok[data-tok="builtin"] {
  color: var(--sdk-code-tok-builtin, #be123c);
}

.sdk-code-tok[data-tok="property"] {
  color: var(--sdk-code-tok-property, #0e7490);
}

.sdk-code-tok[data-tok="punctuation"] {
  color: var(--sdk-code-tok-punctuation, var(--sdk-text-color-secondary, #64748b));
}

:global(html.dark) .sdk-code-tok[data-tok="keyword"] {
  color: var(--sdk-code-tok-keyword, #c4b5fd);
}

:global(html.dark) .sdk-code-tok[data-tok="string"] {
  color: var(--sdk-code-tok-string, #86efac);
}

:global(html.dark) .sdk-code-tok[data-tok="comment"] {
  color: var(--sdk-code-tok-comment, var(--sdk-text-color-placeholder, #9ca3af));
}

:global(html.dark) .sdk-code-tok[data-tok="number"] {
  color: var(--sdk-code-tok-number, #fcd34d);
}

:global(html.dark) .sdk-code-tok[data-tok="function"] {
  color: var(--sdk-code-tok-function, #93c5fd);
}

:global(html.dark) .sdk-code-tok[data-tok="operator"] {
  color: var(--sdk-code-tok-operator, #5eead4);
}

:global(html.dark) .sdk-code-tok[data-tok="type"] {
  color: var(--sdk-code-tok-type, #7dd3fc);
}

:global(html.dark) .sdk-code-tok[data-tok="builtin"] {
  color: var(--sdk-code-tok-builtin, #fda4af);
}

:global(html.dark) .sdk-code-tok[data-tok="property"] {
  color: var(--sdk-code-tok-property, #67e8f9);
}

:global(html.dark) .sdk-code-tok[data-tok="punctuation"] {
  color: var(--sdk-code-tok-punctuation, var(--sdk-text-color-secondary, #94a3b8));
}

.sdk-annotated-code-seg-pane {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-annotated-code-seg-empty {
  margin: 0;
  padding: var(--spacing-md);
  border: 1px dashed var(--ui-divider);
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  color: var(--sdk-text-color-secondary);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
}

.sdk-annotated-code-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-xs) var(--spacing-sm);
  font-size: var(--text-xs);
  line-height: var(--leading-xs);
}

.sdk-annotated-code-legend-title {
  color: var(--sdk-text-color-secondary);
}

.sdk-annotated-code-legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs);
  color: var(--sdk-text-color-secondary);
}

.sdk-annotated-code-legend-dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: var(--radius-full);
  background: var(--ac-tone-color, var(--sdk-color-primary));
  flex: none;
}

.sdk-annotated-code-segments {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  max-height: 30rem;
  overflow: auto;
  min-width: 0;
}

.sdk-annotated-code-seg {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  margin-inline-start: calc(var(--ac-depth, 0) * var(--spacing-md));
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--ui-divider);
  border-inline-start: 3px solid var(--ac-tone-color, var(--sdk-color-primary));
  border-radius: var(--radius-xs);
  background: var(--sdk-bg-color);
  text-align: left;
  cursor: pointer;
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
  transition: background-color var(--transition-fast, 120ms ease), border-color var(--transition-fast, 120ms ease);
}

.sdk-annotated-code-seg:hover {
  background: var(--ui-fill-tertiary);
}

.sdk-annotated-code-seg:focus-visible {
  outline: 2px solid var(--sdk-color-primary);
  outline-offset: -2px;
}

.sdk-annotated-code-seg[aria-current="true"] {
  border-color: var(--sdk-color-primary);
  border-inline-start-color: var(--ac-tone-color, var(--sdk-color-primary));
  background: var(--sdk-color-primary-light-9, var(--ui-fill-secondary));
}

.sdk-annotated-code-legend-item[data-tone="info"],
.sdk-annotated-code-seg[data-tone="info"] {
  --ac-tone-color: var(--sdk-color-primary);
  --ac-tone-text: var(--sdk-color-primary-text, var(--brand-link, var(--sdk-color-primary)));
}

.sdk-annotated-code-legend-item[data-tone="success"],
.sdk-annotated-code-seg[data-tone="success"] {
  --ac-tone-color: var(--sdk-color-success);
  --ac-tone-text: var(--sdk-color-success-text, var(--sdk-color-success));
}

.sdk-annotated-code-legend-item[data-tone="warning"],
.sdk-annotated-code-seg[data-tone="warning"] {
  --ac-tone-color: var(--sdk-color-warning);
  --ac-tone-text: var(--sdk-color-warning-text, var(--sdk-color-warning));
}

.sdk-annotated-code-legend-item[data-tone="danger"],
.sdk-annotated-code-seg[data-tone="danger"] {
  --ac-tone-color: var(--sdk-color-danger);
  --ac-tone-text: var(--sdk-color-danger-text, var(--sdk-color-danger));
}

.sdk-annotated-code-legend-item[data-tone="neutral"],
.sdk-annotated-code-seg[data-tone="neutral"] {
  --ac-tone-color: var(--sdk-color-info, var(--sdk-text-color-secondary));
  --ac-tone-text: var(--sdk-text-color-secondary);
}

.sdk-annotated-code-legend-item[data-tone="accent"],
.sdk-annotated-code-seg[data-tone="accent"] {
  --ac-tone-color: var(--brand-accent, var(--sdk-color-primary));
  --ac-tone-text: var(--brand-accent-ink, var(--brand-accent, var(--sdk-color-primary)));
}

.sdk-annotated-code-seg-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-annotated-code-seg-kind {
  color: var(--ac-tone-text, var(--brand-link));
  font-weight: var(--font-medium);
}

.sdk-annotated-code-seg-title {
  color: var(--sdk-text-color-primary);
  font-weight: var(--font-medium);
  overflow-wrap: anywhere;
}

.sdk-annotated-code-seg-file {
  padding: 0 5px;
  border: 1px solid var(--ui-divider);
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  color: var(--sdk-text-color-secondary);
  font-family: var(--font-mono);
  font-size: 11px;
}

.sdk-annotated-code-seg-range {
  color: var(--sdk-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.sdk-annotated-code-seg-toggle {
  margin-inline-start: auto;
  padding: 0 var(--spacing-xs);
  border: none;
  background: none;
  color: var(--brand-link, var(--sdk-color-primary));
  cursor: pointer;
  font: inherit;
  font-size: var(--text-xs);
}

.sdk-annotated-code-seg-toggle:hover,
.sdk-annotated-code-seg-toggle:focus-visible {
  text-decoration: underline;
}

.sdk-annotated-code-seg-note {
  margin: 0;
  color: var(--sdk-text-color-secondary);
  overflow-wrap: anywhere;
}

.sdk-annotated-code-seg-details {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--spacing-xs) var(--spacing-sm);
  margin: 0;
  padding-top: var(--spacing-xs);
  border-top: 1px solid var(--ui-divider);
}

.sdk-annotated-code-seg-details dt {
  color: var(--sdk-text-color-secondary);
}

.sdk-annotated-code-seg-details dd {
  margin: 0;
  color: var(--sdk-text-color-regular);
  overflow-wrap: anywhere;
}

.sdk-annotated-code-mono {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.sdk-annotated-code-ref {
  padding: 0 2px;
  border: none;
  border-radius: var(--radius-xs);
  background: none;
  color: var(--brand-link, var(--sdk-color-primary));
  cursor: pointer;
  font: inherit;
}

.sdk-annotated-code-ref:hover,
.sdk-annotated-code-ref:focus-visible {
  background: var(--sdk-color-primary-light-9, var(--ui-fill-secondary));
  text-decoration: underline;
}

.sdk-annotated-code-columns {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-annotated-code-columns-heading {
  margin: 0;
  color: var(--sdk-text-color-primary);
  font-size: var(--text-sm);
  font-weight: var(--font-semibold);
  line-height: var(--leading-sm);
}

.sdk-annotated-code-columns-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--ui-divider);
  border-radius: var(--radius-xs);
  background: var(--sdk-bg-color);
}

.sdk-annotated-code-columns-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
}

.sdk-annotated-code-columns-table th,
.sdk-annotated-code-columns-table td {
  padding: var(--spacing-xs) var(--spacing-sm);
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--ui-divider);
}

.sdk-annotated-code-columns-table thead th {
  background: var(--ui-fill-tertiary);
  color: var(--sdk-text-color-secondary);
  font-weight: var(--font-medium);
  white-space: nowrap;
}

.sdk-annotated-code-columns-table tbody tr:last-child td {
  border-bottom: none;
}

.sdk-annotated-code-col-name {
  display: flex;
  flex-direction: column;
  gap: 2px;
  white-space: nowrap;
}

.sdk-annotated-code-col-label {
  color: var(--sdk-text-color-primary);
  font-weight: var(--font-medium);
}

.sdk-annotated-code-col-key {
  color: var(--sdk-text-color-secondary);
  font-family: var(--font-mono);
  font-size: 11px;
}

.sdk-annotated-code-source-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.sdk-annotated-code-source-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border: 1px solid var(--ui-divider);
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  white-space: nowrap;
}

.sdk-annotated-code-source-field {
  color: var(--sdk-text-color-primary);
  font-family: var(--font-mono);
  white-space: nowrap;
}

.sdk-annotated-code-source-use {
  padding: 0 4px;
  border-radius: var(--radius-xs);
  font-size: 11px;
  font-weight: var(--font-medium);
  color: var(--sdk-text-color-secondary);
  background: var(--sdk-bg-color);
  white-space: nowrap;
  flex-shrink: 0;
}

.sdk-annotated-code-source-chip[data-use="group"] .sdk-annotated-code-source-use {
  color: var(--sdk-color-primary);
  background: var(--sdk-color-primary-light-9, var(--ui-fill-secondary));
}

.sdk-annotated-code-source-chip[data-use="aggregate"] .sdk-annotated-code-source-use {
  color: var(--sdk-color-success-text, var(--sdk-color-success));
  background: var(--sdk-color-success-light-9, var(--ui-fill-secondary));
}

.sdk-annotated-code-col-empty {
  color: var(--sdk-text-color-placeholder);
}

.sdk-annotated-code-summary {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  min-width: 0;
}

.sdk-annotated-code-summary-heading {
  margin: 0;
  color: var(--sdk-text-color-primary);
  font-size: var(--text-sm);
  font-weight: var(--font-semibold);
  line-height: var(--leading-sm);
}

.sdk-annotated-code-summary-empty {
  margin: 0;
  color: var(--sdk-text-color-secondary);
  font-size: var(--text-sm);
  line-height: var(--leading-sm);
}

.sdk-annotated-code-summary-blocks {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  min-width: 0;
}

.sdk-annotated-code-summary-block {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-annotated-code-summary-block[data-tone="warning"] {
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--sdk-color-warning-light-7, var(--ui-border));
  border-inline-start: 3px solid var(--sdk-color-warning);
  border-radius: var(--radius-xs);
  background: var(--sdk-color-warning-light-9, var(--ui-fill-tertiary));
}

.sdk-annotated-code-summary-title {
  color: var(--sdk-text-color-secondary);
  font-size: var(--text-xs);
  font-weight: var(--font-medium);
  line-height: var(--leading-xs);
}

.sdk-annotated-code-summary-block[data-tone="warning"] .sdk-annotated-code-summary-title {
  color: var(--sdk-color-warning-text, var(--sdk-color-warning));
}

.sdk-annotated-code-summary-list {
  margin: 0;
  padding-inline-start: var(--spacing-lg);
  color: var(--sdk-text-color-regular);
  font-size: var(--text-sm);
  line-height: var(--leading-base);
}

.sdk-annotated-code-summary-text {
  margin: 0;
  color: var(--sdk-text-color-regular);
  font-size: var(--text-sm);
  line-height: var(--leading-base);
  overflow-wrap: anywhere;
}
</style>
