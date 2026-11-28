import { assistantAgentListSchema } from "@ontomato/contracts/assistant-chat";
import type { AssistantAgentsQuery } from "@ontomato/contracts/page-context";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { isAppBuilderKind } from "../app-builder/definition";
import { isOpsDiagnosisKind } from "../ops-diagnosis/definition";
import { definitionVisibleInRange, type DefinitionVisibilityRange } from "../product-panels/access";
import { allowedAgents } from "./authorization";
import { assistantStore, type AgentRow, type AssistantOwner } from "./store";
import { isPresetAgentKind } from "./preset-definitions";
import { assistantDescription, assistantName } from "./labels";
import { effectiveAssistantSkills } from "./skills";
import { isPageOperatorSkill } from "./page-operator";
import { requirePanelEntry } from "../product-panels/application-use";
import { HttpError } from "../../utils/errors";

const AGENTS_APPLICATION = "agents";

export function listAssistantAgents(owner: AssistantOwner, credentials: AssistantCredentials, query: AssistantAgentsQuery = {}) {
  return readAssistantAgents(owner, credentials, query, agents => allowedAgents(agents, "USE", credentials));
}

export function listAssistantAgentsInRange(owner: AssistantOwner, credentials: AssistantCredentials, range: DefinitionVisibilityRange) {
  return readAssistantAgents(owner, credentials, { applicationId: AGENTS_APPLICATION }, agents =>
    agents.filter(agent => definitionVisibleInRange({
      id: agent.id, domainId: agent.domain_id, ownerId: agent.owner_id,
    }, range, owner.domainId)),
  );
}

async function readAssistantAgents(
  owner: AssistantOwner, credentials: AssistantCredentials, query: AssistantAgentsQuery,
  admit: (agents: AgentRow[]) => AgentRow[] | Promise<AgentRow[]>,
) {
  const admitted = await admit(await assistantStore.channelAgents(owner.domainId));
  // A page composer always belongs to the agents platform; an application host names its own application explicitly.
  // An application's conversation components offer the agents of two owners: the application itself and the agents
  // platform; agents of other applications and system-level agents never become conversation candidates here.
  const applicationId = "pageKey" in query ? AGENTS_APPLICATION : "applicationId" in query ? query.applicationId : AGENTS_APPLICATION;
  const definitions = admitted.filter(agent => agent.application_id === applicationId || agent.application_id === AGENTS_APPLICATION);
  const builder = definitions.find(agent => isAppBuilderKind(agent.kind));
  const summary = (agent: AgentRow) => ({
    id: agent.id, name: assistantName(agent, credentials.locale), description: assistantDescription(agent, credentials.locale),
    icon: agent.icon, enabled: agent.enabled, applicationId: agent.application_id,
    ...(isPresetAgentKind(agent.kind) || isOpsDiagnosisKind(agent.kind) || isAppBuilderKind(agent.kind) ? { kind: agent.kind } : {}),
    ...(isAppBuilderKind(agent.kind) && { workspaceBound: true }),
  });
  if (!("pageKey" in query)) return assistantAgentListSchema.parse({
    agents: definitions.map(summary),
    ...(builder?.enabled && { presetAgentIds: { "app-builder": builder.id } }),
  });

  // The entry lookup itself is the admission check. Its defaultAgent registration selects the default candidate;
  // an entry without a registration naturally falls back to regular.
  const entry = await requirePanelEntry(credentials, { applicationId: query.applicationId, useId: query.entryKey }, owner);
  const candidates = definitions.filter(agent => agent.enabled && effectiveAssistantSkills(agent).some(isPageOperatorSkill));
  const registration = "defaultAgent" in entry.use ? entry.use.defaultAgent : undefined;
  const defaultAgent = registration ?? { kind: "preset" as const, agentKind: "regular" };
  const registered = defaultAgent.kind === "id"
    ? admitted.find(agent => agent.id === defaultAgent.id)
    : admitted.find(agent => agent.kind === defaultAgent.agentKind);
  if (registered && registered.application_id !== AGENTS_APPLICATION) {
    throw new HttpError(500, `The entry's default agent belongs to application ${registered.application_id}, not ${AGENTS_APPLICATION}`, "INVALID_DEFAULT_AGENT");
  }
  const selected = defaultAgent.kind === "id"
    ? candidates.find(agent => agent.id === defaultAgent.id)
    : candidates.find(agent => agent.kind === defaultAgent.agentKind);

  const presetAgentIds = Object.fromEntries(candidates
    .filter(agent => isPresetAgentKind(agent.kind))
    .map(agent => [agent.kind, agent.id]));
  return assistantAgentListSchema.parse({
    agents: candidates.map(summary),
    presetAgentIds,
    ...(selected ? { defaultAgentId: selected.id } : {}),
  });
}
