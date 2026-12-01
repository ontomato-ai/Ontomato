<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch, type PropType } from "vue";
import { useI18n } from "vue-i18n";
import { ElPopover } from "element-plus/es/components/popover/index";
import { curatedIcon } from "@ontomato/platform-shell/icons";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { findPanelFormOption, type PanelFormOption } from "@ontomato/contracts/form-fields";

/*
 * A single select drawn in two columns. The first lists the option groups (an option's one `groupPath` entry) and the
 * ungrouped options, in the owner's order; pointing at a group shows its options in the second. Choosing a group keeps
 * the list open and moves to its options, except when it holds a single one, which it chooses. The value is the chosen
 * option's own value; a held value is shown as it is, even when its option is unavailable.
 */
type Entry =
  | { kind: "group"; name: string; options: PanelFormOption[] }
  | { kind: "option"; option: PanelFormOption };

const props = defineProps({
  options: { type: Array as PropType<readonly PanelFormOption[]>, required: true },
  value: { type: null as unknown as PropType<RuntimeJsonValue | undefined>, default: undefined },
  label: { type: String, required: true },
  placeholder: { type: String, default: undefined },
  disabled: { type: Boolean, required: true },
});
const emit = defineEmits<{ change: [value: RuntimeJsonValue] }>();
const { t } = useI18n();
const chevronDown = curatedIcon("chevron-down");
const chevronRight = curatedIcon("chevron-right");
const checkIcon = curatedIcon("check");

const entries = computed(() => {
  const list: Entry[] = [];
  const groups = new Map<string, Extract<Entry, { kind: "group" }>>();
  for (const option of props.options) {
    const name = option.groupPath?.[0];
    if (name === undefined) {
      list.push({ kind: "option", option });
      continue;
    }
    let group = groups.get(name);
    if (!group) {
      group = { kind: "group", name, options: [] };
      groups.set(name, group);
      list.push(group);
    }
    group.options.push(option);
  }
  return list;
});
const current = computed(() => findPanelFormOption(props.options, props.value ?? undefined));
const currentGroup = computed(() => current.value?.groupPath?.[0]);
const shown = computed(() => {
  if (current.value) return [...(current.value.groupPath ?? []), current.value.label].join(" · ");
  return props.value == null ? "" : t("platform.formOptionNoLonger");
});
const note = (option: PanelFormOption) => [option.description, option.disabledReason].filter(Boolean).join(" · ");

const open = ref(false);
const active = ref<string>();
const activeOptions = computed(() => {
  const group = entries.value.find(entry => entry.kind === "group" && entry.name === active.value);
  return group?.kind === "group" ? group.options : [];
});
const groupAvailable = (group: Extract<Entry, { kind: "group" }>) => group.options.some(option => !option.disabled);

const menu = useTemplateRef<HTMLElement>("menu");
const firstColumn = useTemplateRef<HTMLElement>("firstColumn");
const secondColumn = useTemplateRef<HTMLElement>("secondColumn");
const trigger = useTemplateRef<HTMLButtonElement>("trigger");

// Opening starts on the held choice's group, with focus on its entry, unless the reader has already moved on.
watch(open, opened => {
  if (!opened) {
    active.value = undefined;
    return;
  }
  active.value ??= currentGroup.value;
  void nextTick(() => {
    if (menu.value?.contains(document.activeElement)) return;
    const selected = firstColumn.value?.querySelector<HTMLElement>("[aria-selected='true']");
    (selected ?? firstColumn.value?.querySelector<HTMLElement>("button:not([disabled])"))?.focus();
  });
});

function choose(option: PanelFormOption) {
  if (option.disabled) return;
  emit("change", option.value);
  open.value = false;
  trigger.value?.focus();
}

function enterGroup(group: Extract<Entry, { kind: "group" }>) {
  active.value = group.name;
  const available = group.options.filter(option => !option.disabled);
  if (group.options.length === 1 && available.length === 1) {
    choose(available[0]!);
    return;
  }
  void nextTick(() => {
    const buttons = [...(secondColumn.value?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
    (buttons.find(button => button.getAttribute("aria-selected") === "true") ?? buttons[0])?.focus();
  });
}

function moveWithin(column: HTMLElement | null, step: 1 | -1) {
  const buttons = [...(column?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
  const index = buttons.indexOf(document.activeElement as HTMLElement);
  buttons[(index + step + buttons.length) % buttons.length]?.focus();
}

function onFirstKey(event: KeyboardEvent, entry: Entry) {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveWithin(firstColumn.value, event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "ArrowRight" && entry.kind === "group") {
    event.preventDefault();
    enterGroup(entry);
  }
}

function onSecondKey(event: KeyboardEvent) {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveWithin(secondColumn.value, event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    firstColumn.value?.querySelector<HTMLElement>(`[data-group="${CSS.escape(active.value ?? "")}"]`)?.focus();
  }
}

function close() {
  open.value = false;
  trigger.value?.focus();
}
</script>

<template>
  <el-popover
    v-model:visible="open"
    trigger="click"
    placement="bottom-start"
    width="auto"
    :disabled="disabled"
    :show-arrow="false"
    :teleported="true"
    :persistent="false"
    popper-class="sdk-form-cascade-popper"
  >
    <template #reference>
      <button
        ref="trigger"
        type="button"
        class="sdk-form-cascade-trigger"
        :class="{ 'is-disabled': disabled, 'is-open': open }"
        :disabled="disabled"
        :aria-label="label"
        aria-haspopup="listbox"
        :aria-expanded="open"
        :title="current ? note(current) || undefined : undefined"
      >
        <span v-if="shown" class="sdk-form-cascade-value" :class="{ 'is-unavailable': current?.disabled || !current }">{{ shown }}</span>
        <span v-else class="sdk-form-cascade-placeholder">{{ placeholder }}</span>
        <component :is="chevronDown" :size="14" class="sdk-form-cascade-arrow" aria-hidden="true" />
      </button>
    </template>
    <div ref="menu" class="sdk-form-cascade-menu" @keydown.esc.stop.prevent="close">
      <div ref="firstColumn" class="sdk-form-cascade-column" role="listbox" :aria-label="label">
        <template v-for="(entry, index) in entries" :key="index">
          <button
            v-if="entry.kind === 'group'"
            type="button"
            role="option"
            class="sdk-form-cascade-item"
            :class="{ 'is-active': active === entry.name, 'is-unavailable': !groupAvailable(entry) }"
            :data-group="entry.name"
            :aria-selected="currentGroup === entry.name"
            :title="groupAvailable(entry) ? undefined : note(entry.options[0]!) || undefined"
            @mouseenter="active = entry.name"
            @focus="active = entry.name"
            @click="enterGroup(entry)"
            @keydown="onFirstKey($event, entry)"
          >
            <span class="sdk-form-cascade-label">{{ entry.name }}</span>
            <component :is="chevronRight" :size="14" class="sdk-form-cascade-next" aria-hidden="true" />
          </button>
          <button
            v-else
            type="button"
            role="option"
            class="sdk-form-cascade-item"
            :disabled="entry.option.disabled"
            :aria-selected="current === entry.option"
            :title="note(entry.option) || undefined"
            @mouseenter="active = undefined"
            @focus="active = undefined"
            @click="choose(entry.option)"
            @keydown="onFirstKey($event, entry)"
          >
            <span class="sdk-form-cascade-text">
              <span class="sdk-form-cascade-label">{{ entry.option.label }}</span>
              <span v-if="note(entry.option)" class="sdk-form-cascade-note">{{ note(entry.option) }}</span>
            </span>
            <component :is="checkIcon" v-if="current === entry.option" :size="14" class="sdk-form-cascade-check" aria-hidden="true" />
          </button>
        </template>
      </div>
      <div
        v-if="activeOptions.length"
        ref="secondColumn"
        class="sdk-form-cascade-column is-second"
        role="listbox"
        :aria-label="active"
      >
        <button
          v-for="(option, index) in activeOptions"
          :key="index"
          type="button"
          role="option"
          class="sdk-form-cascade-item"
          :disabled="option.disabled"
          :aria-selected="current === option"
          :title="note(option) || undefined"
          @click="choose(option)"
          @keydown="onSecondKey"
        >
          <span class="sdk-form-cascade-text">
            <span class="sdk-form-cascade-label">{{ option.label }}</span>
            <span v-if="note(option)" class="sdk-form-cascade-note">{{ note(option) }}</span>
          </span>
          <component :is="checkIcon" v-if="current === option" :size="14" class="sdk-form-cascade-check" aria-hidden="true" />
        </button>
      </div>
    </div>
  </el-popover>
</template>

<style scoped>
.sdk-form-cascade-trigger {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  width: 100%;
  min-height: var(--control-height);
  padding: 0 11px;
  border: none;
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-blank);
  box-shadow: 0 0 0 1px var(--el-border-color) inset;
  color: var(--el-text-color-regular);
  font: inherit;
  font-size: var(--el-font-size-base);
  text-align: start;
  cursor: pointer;
  transition: box-shadow var(--el-transition-duration);
}
.sdk-form-cascade-trigger:hover:not(.is-disabled) {
  box-shadow: 0 0 0 1px var(--el-border-color-hover) inset;
}
.sdk-form-cascade-trigger.is-open,
.sdk-form-cascade-trigger:focus-visible {
  outline: none;
  box-shadow: 0 0 0 1px var(--el-color-primary) inset;
}
.sdk-form-cascade-trigger.is-disabled {
  background: var(--el-disabled-bg-color);
  color: var(--el-disabled-text-color);
  cursor: not-allowed;
}
.sdk-form-cascade-value,
.sdk-form-cascade-placeholder {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sdk-form-cascade-placeholder,
.sdk-form-cascade-value.is-unavailable {
  color: var(--el-text-color-placeholder);
}
.sdk-form-cascade-arrow {
  flex: 0 0 auto;
  color: var(--el-text-color-placeholder);
  transition: transform var(--el-transition-duration);
}
.is-open .sdk-form-cascade-arrow {
  transform: rotate(180deg);
}
</style>

<style>
/* The list is a menu, not a tooltip: it is as wide as its two columns, past the shell's tooltip width cap. */
.el-popover.el-popper.sdk-form-cascade-popper {
  padding: 4px;
  min-width: 0;
  max-width: none !important;
}
.sdk-form-cascade-menu {
  display: flex;
  align-items: stretch;
}
.sdk-form-cascade-column {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: none;
  width: max-content;
  min-width: 200px;
  max-width: 400px;
  max-height: 320px;
  overflow-y: auto;
}
.sdk-form-cascade-column.is-second {
  margin-inline-start: 4px;
  padding-inline-start: 4px;
  border-inline-start: 1px solid var(--el-border-color-lighter);
}
.sdk-form-cascade-item {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  min-height: var(--control-height);
  padding: 4px 10px;
  border: none;
  border-radius: var(--el-border-radius-small);
  background: transparent;
  color: var(--el-text-color-regular);
  font: inherit;
  font-size: var(--el-font-size-base);
  text-align: start;
  cursor: pointer;
}
.sdk-form-cascade-item:hover:not([disabled]),
.sdk-form-cascade-item.is-active,
.sdk-form-cascade-item:focus {
  outline: none;
  background: var(--el-fill-color-light);
}
.sdk-form-cascade-item[aria-selected="true"] {
  color: var(--el-color-primary);
  font-weight: 500;
}
.sdk-form-cascade-item[disabled],
.sdk-form-cascade-item.is-unavailable {
  color: var(--el-text-color-placeholder);
}
.sdk-form-cascade-item[disabled] {
  cursor: not-allowed;
}
.sdk-form-cascade-text {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  line-height: var(--leading-sm);
}
.sdk-form-cascade-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sdk-form-cascade-note {
  overflow: hidden;
  color: var(--el-text-color-secondary);
  font-size: var(--text-xs);
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sdk-form-cascade-next,
.sdk-form-cascade-check {
  flex: 0 0 auto;
}
.sdk-form-cascade-next {
  color: var(--el-text-color-placeholder);
}
</style>
