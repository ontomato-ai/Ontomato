<script setup lang="ts">
import { computed, inject } from "vue";
import { useI18n } from "vue-i18n";
import { AgentPicker as ShellAgentPicker } from "@ontomato/agent-shell-ui";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-identifiers";
import type { AgentHostAgent } from "@ontomato/contracts/agent-host";
import { panelRecordListSchema } from "@ontomato/contracts/panel-read-values";
import { panelMemberKey, useMemberData, useMemberParam } from "../panel/member";
import { stateObject, type PanelFieldValue, type PanelObjectRef } from "../panel/state";

type Choice = Pick<AgentHostAgent, "id" | "name" | "description" | "icon" | "kind">;
const props = defineProps<{
  agents?: readonly Choice[];
  agentId?: string | null;
  currentAgent?: Choice | null;
  label?: string;
  variant?: "head" | "pill" | "home";
}>();
const emit = defineEmits<{
  select: [id: string];
  "update:selected": [value: PanelObjectRef];
}>();
defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const member = inject(panelMemberKey, null)?.();
const rows = member?.projection.data.rows ? useMemberData("rows") : null;
const selected = rows ? useMemberParam("selected") : null;
const agentId = computed(() => selected
  ? stateObject(selected.value.value as PanelFieldValue)?.primaryKey ?? null
  : props.agentId ?? null);
const agents = computed<readonly Choice[]>(() => {
  if (!rows) return props.agents ?? [];
  if (rows.value.status !== "ready") return [];
  return panelRecordListSchema.parse(rows.value.value).map(row => ({
    id: row.primaryKey, name: row.label, description: row.subtitle ?? "",
    icon: typeof row.fields.icon === "string" ? row.fields.icon : null,
    ...(typeof row.outputs?.kind === "string" && { kind: row.outputs.kind }),
  }));
});
const readError = computed(() => {
  const result = rows?.value;
  if (result?.status === "forbidden") return result.reason || t("platform.dataForbidden");
  if (result?.status === "error") return result.message || t("platform.dataUnreachable");
  return "";
});

async function choose(id: string) {
  if (selected) {
    const target = { className: AGENT_DEFINITION, primaryKey: id };
    if (!await selected.set(target)) return;
    emit("update:selected", target);
  }
  emit("select", id);
}
</script>

<template>
  <ShellAgentPicker
    v-bind="$attrs"
    :agents="agents"
    :agent-id="agentId"
    :current-agent="rows ? null : currentAgent"
    :label="label ?? t('assistant.agent')"
    :variant="variant"
    @select="choose"
  />
  <span v-if="readError" role="alert">{{ readError }}</span>
</template>
