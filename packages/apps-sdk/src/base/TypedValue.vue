<script setup lang="ts">
import { computed, inject } from "vue";
import { useI18n } from "vue-i18n";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { DashboardMetricOutput } from "@ontomato/contracts/dashboard";
import type { PanelFieldTone, PanelRecordFieldArrayItem, PanelRecordFieldValue, PanelRecordTagFieldValue } from "@ontomato/contracts/panel-projection";
import { appIcon } from "@ontomato/platform-shell";
import { panelContextKey, projectionKey } from "../panel/context";
import { panelMemberKey } from "../panel/member";
import type { PlatformChildFieldReference, PlatformFieldReference, PlatformObjectRecord } from "../panel/platform-objects";
import {
  asTone,
  extractMetricCell,
  formatTypedNumber,
  formatTypedTime,
  inferValueKind,
  resolveValueMapEntry,
  unwrapJsonField,
  useMemberDatumWhenNotGiven,
  type DisplayDataStateKind,
  type TypedNumberFormat,
  type TypedValueKind,
  type TypedValueMap,
} from "./display-value";
import { resolveLocalizedText } from "./localized-text";
import {
  childReferenceDisplayLabel,
  displayFieldText,
  isRecordChildReference,
  isRecordReference,
  isRecordTag,
  rawRecordField,
  recordFieldDisplayValue,
  recordFieldArrayItems,
  referenceDisplayLabel,
  scalarFieldText,
  toChildFieldReference,
  toFieldReference,
} from "./record-field";

/**
 * Displays a single typed field value according to its owner-declared type — text, tabular number, localized date/time,
 * localized boolean, status/enum tag, tag list, clickable object reference, multi-language name, list, or code/JSON —
 * without computing business logic. Reads from its projection's `record` (`panelRecord`) or `result` (`platform:MetricView/Output`,
 * scalar/first-row cell) datum, or renders a direct `value` prop standalone or inside a slot.
 *
 * One display reads once: a `value` handed by a parent is drawn alone and no datum is read, so its tone is the parent's
 * `tone` or the value's own tag; the record's `tones` apply only to the read this component makes itself.
 */
const props = withDefaults(
  defineProps<{
    /** Direct value to display when used standalone or inside a slot (takes precedence when no datum is bound). */
    value?: PanelRecordFieldValue | RuntimeJsonValue | null;
    /** Field key on the bound `record` (`"label"`, `"subtitle"`, `fields[key]`, or `tags[key]`) or column key on `result`. */
    field?: string;
    /** Zero-based row index when reading from a bound metric `result` (`platform:MetricView/Output`) table. Defaults to `0`. */
    rowIndex?: number;
    /** Display kind: `"auto"` infers from runtime value shape, record tones/tags, or metric column type. */
    kind?: TypedValueKind;
    /** Optional semantic tone for `"tag"` or badge display; falls back to the value's tag tone or `record.tones[field]`. */
    tone?: PanelFieldTone;
    /**
     * Optional exact raw-value to display presentation mapping (`{ [rawValue]: { label?, labelKey?, labels?, icon? } }`).
     * Pure presentation only: exact key match for label/icon without tone overrides or range/threshold expressions; unmatched values fall back as-is.
     */
    valueMap?: TypedValueMap;
    /** Optional unit suffix rendered beside numeric or scalar values (for example `"%"`, `"ms"`). */
    unit?: string;
    /** Optional `Intl.NumberFormat` options applied when formatting `"number"` values. */
    numberFormat?: TypedNumberFormat;
    /** Separator between inline list elements when `listStyle` is `"inline"`. Defaults to `", "`. */
    separator?: string;
    /** How array values are rendered: `"inline"` (default) joins items inline; `"tags"` renders chips. */
    listStyle?: "inline" | "tags";
    /** Fallback text shown when the value is missing, empty, or the metric returned no rows. Defaults to `"—"`. */
    emptyText?: string;
    /** Optional panel message key or platform i18n key overriding `emptyText`. */
    emptyKey?: string;
    /** Clamp single-line text with an ellipsis and expose the full text on `title`. */
    truncate?: boolean;
  }>(),
  {
    value: undefined,
    field: undefined,
    rowIndex: 0,
    kind: "auto",
    tone: undefined,
    valueMap: undefined,
    unit: undefined,
    numberFormat: undefined,
    separator: ", ",
    listStyle: "inline",
    emptyText: "—",
    emptyKey: undefined,
    truncate: false,
  },
);

const emit = defineEmits<{
  /** Emitted when a reader clicks an object reference value (or a reference item inside a list). */
  navigate: [reference: PlatformFieldReference, fieldName?: string];
  /** Emitted when a reader clicks a parent-scoped child reference value (or an inline child reference item inside a list). */
  "navigate-child": [payload: PlatformChildFieldReference & { readonly fieldName?: string }];
}>();

const i18n = (() => {
  try {
    return useI18n();
  } catch {
    return null;
  }
})();
const locale = computed(() => i18n?.locale.value ?? "en");
const translate = (key: string) => (i18n ? i18n.t(key) : key);
const hasTranslation = (key: string) => (i18n ? i18n.te(key) : false);

const panel = inject(panelContextKey, null);
const slot = inject(projectionKey, null);
const memberGetter = inject(panelMemberKey, null);
const member = memberGetter?.() ?? null;
// A value handed by a parent is drawn alone: the parent read the datum, so this component starts no read of its own and
// its tone comes from the parent or from the value's own tag, not from a second snapshot of the same datum.
const boundDatum = useMemberDatumWhenNotGiven(member, ["record", "result"] as const, props.value !== undefined);

interface ResolvedSource {
  readonly state: DisplayDataStateKind;
  readonly raw: unknown;
  readonly record: PlatformObjectRecord | null;
  readonly fieldKey?: string;
  readonly columnType?: string | null;
  readonly notice?: string;
}

const resolved = computed<ResolvedSource>(() => {
  if (!boundDatum || props.value !== undefined) {
    return {
      state: "standalone",
      raw: props.value,
      record: null,
      fieldKey: props.field,
    };
  }
  const current = boundDatum.state.value;
  if (current.status === "loading") return { state: "loading", raw: undefined, record: null, fieldKey: props.field };
  if (current.status === "empty") return { state: "empty", raw: undefined, record: null, fieldKey: props.field };
  if (current.status === "forbidden") {
    return {
      state: "forbidden",
      raw: undefined,
      record: null,
      fieldKey: props.field,
      notice: translate("platform.dataForbidden"),
    };
  }
  if (current.status === "awaiting") {
    return {
      state: "awaiting",
      raw: undefined,
      record: null,
      fieldKey: props.field,
      notice: translate("platform.dataAwaiting"),
    };
  }
  if (current.status === "error") {
    return {
      state: "error",
      raw: undefined,
      record: null,
      fieldKey: props.field,
      notice: current.message || translate("platform.dataUnreachable"),
    };
  }

  if (boundDatum.name === "result") {
    const output = current.value as unknown as DashboardMetricOutput;
    const cell = extractMetricCell(output, props.field, props.rowIndex);
    if (cell.rowCount === 0) {
      return {
        state: "empty",
        raw: undefined,
        record: null,
        fieldKey: cell.column?.key ?? props.field,
        columnType: cell.column?.type ?? null,
      };
    }
    return {
      state: "ready",
      raw: cell.value,
      record: null,
      fieldKey: cell.column?.key ?? props.field,
      columnType: cell.column?.type ?? null,
    };
  }

  const record = current.value as unknown as PlatformObjectRecord;
  const fieldKey = props.field ?? "label";
  const raw = recordFieldDisplayValue(record, fieldKey);
  const tagFallback = raw === undefined && record.tags?.[fieldKey] ? record.tags[fieldKey] : undefined;
  return {
    state: "ready",
    raw: raw ?? tagFallback,
    record,
    fieldKey,
  };
});

const mappedEntry = computed(() =>
  resolveValueMapEntry(resolved.value.raw, props.valueMap, {
    locale: locale.value,
    panelText: panel?.t,
    t: translate,
    te: hasTranslation,
  }),
);

const tagValue = computed<PanelRecordTagFieldValue | null>(() => {
  const raw = resolved.value.raw;
  return isRecordTag(raw as PanelRecordFieldValue | undefined) ? (raw as PanelRecordTagFieldValue) : null;
});

const effectiveTone = computed<PanelFieldTone | undefined>(() => {
  if (props.tone) return props.tone;
  if (tagValue.value) return tagValue.value.tone ?? "info";
  if (Array.isArray(resolved.value.raw) || props.kind === "tags") return undefined;
  const rec = resolved.value.record;
  const key = resolved.value.fieldKey;
  if (rec && key && rec.tones?.[key]) return asTone(rec.tones[key]);
  return undefined;
});

const mappedIcon = computed<string | undefined>(() => mappedEntry.value?.icon ?? tagValue.value?.icon);

const isTagsField = computed(() => {
  const rec = resolved.value.record;
  const key = resolved.value.fieldKey;
  return Boolean(rec && key && Array.isArray(rec.tags?.[key]) && rawRecordField(rec, key) === undefined);
});

const effectiveKind = computed(() =>
  inferValueKind(resolved.value.raw, {
    explicitKind: props.kind,
    hasTone: effectiveTone.value !== undefined,
    isTagsField: isTagsField.value,
    columnType: resolved.value.columnType,
  }),
);

const resolvedEmptyText = computed(() => {
  if (!props.emptyKey && props.emptyText === "") return "";
  return resolveLocalizedText({
    key: props.emptyKey,
    fallback: props.emptyText,
    locale: locale.value,
    panelText: panel?.t,
    t: translate,
    te: hasTranslation,
  }) || "—";
});

const isEmptyValue = computed(() => {
  const raw = resolved.value.raw;
  if (raw === undefined || raw === null || raw === "") return true;
  if (Array.isArray(raw) && raw.length === 0) return true;
  return false;
});

const childReferenceValue = computed<PlatformChildFieldReference | null>(() => {
  const raw = resolved.value.raw;
  if (isRecordChildReference(raw as PanelRecordFieldValue | undefined)) {
    return toChildFieldReference(raw as Extract<PanelRecordFieldValue, { kind: "child-reference" }>);
  }
  return null;
});

const referenceValue = computed<PlatformFieldReference | null>(() => {
  const raw = resolved.value.raw;
  if (isRecordReference(raw as PanelRecordFieldValue | undefined)) {
    return toFieldReference(raw as Extract<PanelRecordFieldValue, { kind: "reference" }>);
  }
  if (
    raw
    && typeof raw === "object"
    && !Array.isArray(raw)
    && typeof (raw as { className?: unknown }).className === "string"
    && typeof (raw as { primaryKey?: unknown }).primaryKey === "string"
  ) {
    const obj = raw as { className: string; primaryKey: string; label?: string };
    return {
      className: obj.className,
      primaryKey: obj.primaryKey,
      label: typeof obj.label === "string" ? obj.label : obj.primaryKey,
    };
  }
  return null;
});

interface NormalizedListItem {
  readonly text: string;
  readonly reference: PlatformFieldReference | null;
  readonly childReference: PlatformChildFieldReference | null;
  readonly tone?: PanelFieldTone;
  readonly icon?: string;
}

const listItems = computed<readonly NormalizedListItem[]>(() => {
  const rec = resolved.value.record;
  const key = resolved.value.fieldKey;
  let source: readonly unknown[];
  if (rec && key) {
    source = recordFieldArrayItems(rec, key);
  } else {
    const unwrapped = unwrapJsonField(resolved.value.raw);
    source = Array.isArray(unwrapped) ? unwrapped : unwrapped === undefined || unwrapped === null ? [] : [unwrapped];
  }
  return source
    .map((item): NormalizedListItem | null => {
      if (item === undefined || item === null) return null;
      if (isRecordChildReference(item as PanelRecordFieldArrayItem)) {
        const refObj = item as Extract<PanelRecordFieldArrayItem, { kind: "child-reference" }>;
        return {
          text: childReferenceDisplayLabel(refObj),
          reference: null,
          childReference: toChildFieldReference(refObj),
        };
      }
      if (isRecordReference(item as PanelRecordFieldArrayItem)) {
        const refObj = item as Extract<PanelRecordFieldArrayItem, { kind: "reference" }>;
        return {
          text: referenceDisplayLabel(refObj),
          reference: toFieldReference(refObj),
          childReference: null,
        };
      }
      if (isRecordTag(item as PanelRecordFieldArrayItem)) {
        const tagObj = item as PanelRecordTagFieldValue;
        return {
          text: tagObj.label,
          reference: null,
          childReference: null,
          tone: tagObj.tone ?? "info",
          icon: tagObj.icon,
        };
      }
      if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        const mapped = resolveValueMapEntry(item, props.valueMap, {
          locale: locale.value,
          panelText: panel?.t,
          t: translate,
          te: hasTranslation,
        });
        return {
          text: mapped?.label ?? scalarFieldText(item, translate),
          reference: null,
          childReference: null,
          icon: mapped?.icon,
        };
      }
      return {
        text: displayFieldText(item as PanelRecordFieldValue, locale.value, translate, props.separator),
        reference: null,
        childReference: null,
      };
    })
    .filter((entry): entry is NormalizedListItem => entry !== null && entry.text.length > 0);
});

const formattedTime = computed(() => {
  const kind = effectiveKind.value;
  if (kind !== "date" && kind !== "datetime" && kind !== "relative-time") return null;
  const unwrapped = unwrapJsonField(resolved.value.raw);
  return formatTypedTime(unwrapped, kind, locale.value);
});

const displayText = computed<string>(() => {
  const raw = resolved.value.raw;
  if (isEmptyValue.value) return "";
  if (mappedEntry.value?.label) return mappedEntry.value.label;
  const kind = effectiveKind.value;
  if (kind === "number") {
    return formatTypedNumber(unwrapJsonField(raw), locale.value, props.numberFormat);
  }
  if (kind === "date" || kind === "datetime" || kind === "relative-time") {
    return formattedTime.value?.text ?? "";
  }
  if (kind === "boolean") {
    const unwrapped = unwrapJsonField(raw);
    const boolVal = typeof unwrapped === "boolean"
      ? unwrapped
      : unwrapped === "true" || unwrapped === 1
        ? true
        : unwrapped === "false" || unwrapped === 0
          ? false
          : null;
    if (boolVal !== null) return scalarFieldText(boolVal, translate);
    return String(unwrapped);
  }
  if (kind === "json" || kind === "code") {
    const unwrapped = unwrapJsonField(raw);
    if (typeof unwrapped === "string") return unwrapped;
    try {
      return JSON.stringify(unwrapped);
    } catch {
      return String(unwrapped);
    }
  }
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
    return scalarFieldText(raw, translate);
  }
  return displayFieldText(raw as PanelRecordFieldValue, locale.value, translate, props.separator);
});

const tooltipTitle = computed<string | undefined>(() => {
  if (resolved.value.notice) return resolved.value.notice;
  if (formattedTime.value?.title) return formattedTime.value.title;
  if (props.truncate && displayText.value) return props.unit ? `${displayText.value} ${props.unit}` : displayText.value;
  return undefined;
});

function navigateTo(reference: PlatformFieldReference) {
  const fieldName = resolved.value.fieldKey;
  if (panel && slot) {
    const output = fieldName && panel.manifest.members[slot.slot]?.outputs?.[fieldName] ? fieldName : "navigate";
    if (panel.manifest.members[slot.slot]?.outputs?.[output]) {
      void panel.instance.output(slot.slot, output, {
        className: reference.className,
        primaryKey: reference.primaryKey,
      });
    }
  }
  emit("navigate", reference, fieldName);
}

function navigateToChild(reference: PlatformChildFieldReference) {
  const fieldName = resolved.value.fieldKey;
  emit("navigate-child", {
    parent: reference.parent,
    collection: reference.collection,
    primaryKey: reference.primaryKey,
    label: reference.label,
    ...(fieldName !== undefined ? { fieldName } : {}),
  });
}
</script>

<template>
  <span
    class="sdk-typed-value"
    :class="{ 'is-truncate': truncate, 'is-numeric': effectiveKind === 'number' }"
    :data-kind="effectiveKind"
    :data-state="resolved.state"
    :title="tooltipTitle"
    :aria-busy="resolved.state === 'loading' ? 'true' : undefined"
  >
    <span v-if="resolved.state === 'loading'" class="sdk-typed-value-muted">…</span>
    <span
      v-else-if="resolved.state === 'forbidden' || resolved.state === 'error' || resolved.state === 'awaiting'"
      class="sdk-typed-value-muted"
    >—</span>
    <span v-else-if="resolved.state === 'empty' || isEmptyValue" class="sdk-typed-value-empty">{{ resolvedEmptyText }}</span>

    <button
      v-else-if="effectiveKind === 'reference' && childReferenceValue"
      type="button"
      class="sdk-typed-value-link is-child-ref"
      @click.stop="navigateToChild(childReferenceValue)"
    >{{ childReferenceValue.label || childReferenceValue.primaryKey }}</button>

    <button
      v-else-if="effectiveKind === 'reference' && referenceValue"
      type="button"
      class="sdk-typed-value-link"
      @click.stop="navigateTo(referenceValue)"
    >{{ referenceValue.label || referenceValue.primaryKey }}</button>

    <span
      v-else-if="effectiveKind === 'tag'"
      class="sdk-typed-value-tag"
      :data-tone="effectiveTone ?? 'default'"
    >
      <component
        :is="appIcon(mappedIcon)"
        v-if="mappedIcon"
        :size="13"
        :stroke-width="2"
        class="sdk-typed-value-icon"
        :data-icon="mappedIcon"
        aria-hidden="true"
      />
      <span>{{ displayText }}</span>
    </span>

    <span v-else-if="effectiveKind === 'tags' || (effectiveKind === 'list' && listStyle === 'tags')" class="sdk-typed-value-tags">
      <template v-for="(item, idx) in listItems" :key="idx">
        <button
          v-if="item.childReference"
          type="button"
          class="sdk-typed-value-tag is-link is-child-ref"
          :data-tone="effectiveTone ?? 'info'"
          @click.stop="navigateToChild(item.childReference)"
        >{{ item.text }}</button>
        <button
          v-else-if="item.reference"
          type="button"
          class="sdk-typed-value-tag is-link"
          :data-tone="effectiveTone ?? 'info'"
          @click.stop="navigateTo(item.reference)"
        >{{ item.text }}</button>
        <span v-else class="sdk-typed-value-tag" :data-tone="item.tone ?? effectiveTone ?? 'default'">
          <component
            :is="appIcon(item.icon)"
            v-if="item.icon"
            :size="13"
            :stroke-width="2"
            class="sdk-typed-value-icon"
            :data-icon="item.icon"
            aria-hidden="true"
          />
          <span>{{ item.text }}</span>
        </span>
      </template>
    </span>

    <span
      v-else-if="effectiveKind === 'list'"
      class="sdk-typed-value-list"
      :class="{ 'is-inline-sentence': separator === '' }"
    >
      <template v-for="(item, idx) in listItems" :key="idx">
        <span v-if="idx > 0 && separator !== ''" class="sdk-typed-value-sep">{{ separator }}</span>
        <button
          v-if="item.childReference"
          type="button"
          class="sdk-typed-value-link is-child-ref"
          @click.stop="navigateToChild(item.childReference)"
        >{{ item.text }}</button>
        <button
          v-else-if="item.reference"
          type="button"
          class="sdk-typed-value-link"
          @click.stop="navigateTo(item.reference)"
        >{{ item.text }}</button>
        <span v-else class="sdk-typed-value-fragment">{{ item.text }}</span>
      </template>
    </span>

    <code v-else-if="effectiveKind === 'code' || effectiveKind === 'json'" class="sdk-typed-value-code">{{ displayText }}</code>

    <span v-else class="sdk-typed-value-text" :data-tone="effectiveTone">
      <component
        :is="appIcon(mappedIcon)"
        v-if="mappedIcon"
        :size="14"
        :stroke-width="1.85"
        class="sdk-typed-value-icon"
        :data-icon="mappedIcon"
        aria-hidden="true"
      />
      <span>{{ displayText }}</span><template v-if="unit">{{ " " }}<span class="sdk-typed-value-unit">{{ unit }}</span></template>
    </span>
  </span>
</template>

<style scoped>
.sdk-typed-value {
  display: inline-flex;
  align-items: baseline;
  max-width: 100%;
  min-width: 0;
  color: var(--el-text-color-primary);
  font-size: inherit;
  line-height: inherit;
}

.sdk-typed-value.is-numeric {
  font-variant-numeric: tabular-nums;
}

.sdk-typed-value.is-truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sdk-typed-value-text {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.sdk-typed-value-text[data-tone="info"] {
  color: var(--el-color-info-text);
}

.sdk-typed-value-text[data-tone="success"] {
  color: var(--el-color-success-text);
}

.sdk-typed-value-text[data-tone="warning"] {
  color: var(--el-color-warning-text);
}

.sdk-typed-value-text[data-tone="danger"] {
  color: var(--el-color-danger-text);
}

.sdk-typed-value-icon {
  flex: none;
}

.sdk-typed-value.is-truncate .sdk-typed-value-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sdk-typed-value-unit {
  margin-inline-start: var(--spacing-xs);
  color: var(--el-text-color-secondary);
  font-size: 0.9em;
  white-space: nowrap;
}

.sdk-typed-value-muted,
.sdk-typed-value-empty {
  color: var(--el-text-color-secondary);
}

.sdk-typed-value-link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--brand-link, var(--el-color-primary));
  font: inherit;
  text-align: start;
  text-decoration: none;
  cursor: pointer;
}

.sdk-typed-value-link:hover {
  text-decoration: underline;
}

.sdk-typed-value-link:focus-visible {
  outline: none;
  border-radius: var(--radius-xs);
  box-shadow: var(--focus-ring);
}

.sdk-typed-value-link.is-child-ref {
  display: inline;
  padding: 0 3px;
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  color: var(--brand-link, var(--el-color-primary));
  font-family: var(--font-mono);
  font-size: 0.92em;
  line-height: inherit;
  vertical-align: baseline;
}

.sdk-typed-value-link.is-child-ref:hover {
  background: var(--el-color-primary-light-9);
  text-decoration: underline;
}

.sdk-typed-value-tags {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--spacing-xs);
  min-width: 0;
}

.sdk-typed-value-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 var(--spacing-xs);
  border: 0;
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  color: var(--el-text-color-regular);
  font-family: inherit;
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
  white-space: nowrap;
}

.sdk-typed-value-tag.is-link {
  cursor: pointer;
}

.sdk-typed-value-tag.is-link:hover {
  text-decoration: underline;
}

.sdk-typed-value-tag.is-link:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.sdk-typed-value-tag[data-tone="info"] {
  background: var(--el-color-info-light-9);
  color: var(--el-color-info-text);
}

.sdk-typed-value-tag[data-tone="success"] {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-text);
}

.sdk-typed-value-tag[data-tone="warning"] {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-text);
}

.sdk-typed-value-tag[data-tone="danger"] {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger-text);
}

.sdk-typed-value-list {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  min-width: 0;
}

.sdk-typed-value-list.is-inline-sentence {
  display: inline;
}

.sdk-typed-value-list.is-inline-sentence .sdk-typed-value-fragment {
  white-space: pre-wrap;
}

.sdk-typed-value-sep {
  white-space: pre;
  color: var(--el-text-color-secondary);
}

.sdk-typed-value-code {
  padding: 1px var(--spacing-xs);
  border-radius: var(--radius-xs);
  background: var(--ui-fill-tertiary);
  color: var(--el-text-color-primary);
  font-family: var(--font-mono);
  font-size: var(--text-mono);
  line-height: var(--leading-mono);
  overflow-wrap: anywhere;
}
</style>
