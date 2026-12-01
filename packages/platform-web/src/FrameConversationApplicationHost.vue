<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { localizedApplicationText } from "@ontomato/contracts/application-metadata";
import type { ApplicationEntryMenu, FrameConversationEntry } from "@ontomato/contracts/product-panels";
import type { ShellFeatureDeclaration } from "@ontomato/agent-shell-ui";
import { BusinessWorkbench } from "@ontomato/workbench-ui/features/workbench";
import NativeConversationPanel from "./pages/NativeConversationPanel.vue";

/**
 * The standard host of an application's own conversation entry. The shell owns the column, the conversation, the paired
 * page, its composer and its side/full display; this component only translates the application's registered entry table
 * into the shell's feature declarations.
 */
const props = defineProps<{
  applicationId: string;
  menu: ApplicationEntryMenu;
  conversationEntry: FrameConversationEntry;
}>();

const i18n = (() => {
  try {
    return useI18n();
  } catch {
    return null;
  }
})();
const locale = computed(() => i18n?.locale.value ?? "en");

const title = computed(() =>
  localizedApplicationText(props.menu.names, locale.value) ?? props.applicationId,
);

/** What the entry's composers ask about is the entry's own description; an entry without one keeps the generic line. */
const composerPlaceholder = computed(() =>
  localizedApplicationText(props.conversationEntry.descriptions, locale.value),
);

const groupLabels = computed(() => new Map(
  (props.menu.groups ?? []).map(group => [group.key, localizedApplicationText(group.names, locale.value) ?? group.key]),
));

/** The application's pages are feature entries of the one shell; the conversation entry itself is the shell's home. */
const features = computed<ShellFeatureDeclaration[]>(() =>
  props.menu.panelUses
    .filter(entry => entry.id !== props.conversationEntry.id)
    .map(entry => ({
      id: entry.id,
      label: localizedApplicationText(entry.names, locale.value) ?? entry.id,
      icon: entry.icon ?? "diagnosis",
      availability: "page",
      listed: entry.inMenu !== false,
      withConversation: true,
      scrollsItself: true,
      address: entry.path,
      ...(entry.groupKey ? { group: groupLabels.value.get(entry.groupKey) ?? entry.groupKey } : {}),
    })),
);
</script>

<template>
  <div class="frame-conversation-application-host">
    <BusinessWorkbench
      default-logo=""
      :default-brand-name="title"
      :conversation-panel="NativeConversationPanel"
      :conversation-panel-props="{ applicationId, conversationEntry }"
      :features="features"
      :application-id="applicationId"
      :workbench-id="applicationId"
      :conversation-path="conversationEntry.path"
      :default-agent="conversationEntry.defaultAgent"
      :composer-placeholder="composerPlaceholder"
      :use-platform-appearance="false"
      :show-agent-settings="false"
      :agent-picker="false"
    />
  </div>
</template>

<style scoped>
.frame-conversation-application-host {
  display: flex;
  flex: 1;
  min-width: 0;
  height: 100%;
  min-height: 0;
}

.frame-conversation-application-host > :deep(.business-conversation-shell) {
  flex: 1;
  min-width: 0;
}
</style>
