import type { AgentDefinitionCategory } from "@ontomato/contracts/platform-object-types";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";

export function agentDefinitionRecord(
  { id, name, description, enabled, icon, applicationId }: { id: string; name: string; description: string; enabled: boolean; icon?: string | null; applicationId: string | null },
  category: AgentDefinitionCategory,
  locale: string | undefined,
  canEdit: boolean,
  domainShared?: boolean,
  applicationName?: string,
  delegationProviderId?: string,
): PanelRecord {
  return {
    primaryKey: id,
    label: name,
    fields: {
      name, description,
      icon: icon ?? "",
      agentTitle: [name, icon ?? ""],
      enabled: tForLocale(locale, enabled ? "panels.agentForm.enabledOn" : "panels.agentForm.enabledOff"),
      enabledValue: enabled,
      ...(delegationProviderId !== undefined && { delegationProviderId, delegationAgentId: id }),
      category: tForLocale(locale, `panels.agentDefinition.category.${category}`),
      ...(applicationName !== undefined && { applicationName }),
      ...(domainShared !== undefined && { domainShared }),
    },
    fieldLabels: {
      name: tForLocale(locale, "panels.agentForm.name"),
      description: tForLocale(locale, "panels.agentForm.description"),
      enabled: tForLocale(locale, "panels.agentForm.enabled"),
      category: tForLocale(locale, "panels.agentDefinition.category"),
      ...(applicationName !== undefined && { applicationName: tForLocale(locale, "panels.agentDefinition.application") }),
    },
    outputs: { category, canEdit, canGrant: canEdit, applicationId, ...(domainShared !== undefined && { domainShared }) },
    tones: { enabled: enabled ? "success" : "default" },
  };
}
