import { assistantAgentListSchema } from "@ontomato/contracts/assistant-chat";
import type { AssistantAgentsQuery, PageEntrance } from "@ontomato/contracts/page-context";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { isAppBuilderKind } from "../app-builder/definition";
import { isOpsDiagnosisKind } from "../ops-diagnosis/definition";
import type { DefinitionVisibilityRange } from "../product-panels/access";
import type { RegisteredDataReadContext } from "../product-panels/registered-data-read";
import { agentInVisibilityRange, allowedAgents } from "./authorization";
import { assistantStore, type AgentRow, type AssistantOwner } from "./store";
import { isPresetAgentKind } from "./preset-definitions";
import { assistantDescription, assistantName } from "./labels";
import { effectiveAssistantSkills } from "./skills";
import { isPageOperatorSkill } from "./page-operator";
import { requirePanelEntry } from "../product-panels/application-use";
import { HttpError } from "../../utils/errors";

const AGENTS_APPLICATION = "agents";

type EntryApplication = RegisteredDataReadContext["entryApplication"];
type CandidateContext = {
  entryApplication?: EntryApplication;
  legacyApplicationId?: string;
  page?: PageEntrance;
};

export function listAssistantAgents(owner: AssistantOwner, credentials: AssistantCredentials, query: AssistantAgentsQuery = {}) {
  // The existing chat host sends only an application ID until it binds the registered candidate read.
  const context = "pageKey" in query ? { page: query }
    : "applicationId" in query ? { legacyApplicationId: query.applicationId } : {};
  return readAssistantAgents(owner, credentials, context, agents => allowedAgents(agents, "USE", credentials));
}

export function listAssistantAgentsInRange(
  owner: AssistantOwner, credentials: AssistantCredentials, range: DefinitionVisibilityRange, entryApplication?: EntryApplication,
) {
  return readAssistantAgents(owner, credentials, { entryApplication }, agents =>
    agents.filter(agent => agent.enabled && agentInVisibilityRange(agent, range, owner.domainId)),
  );
}

async function readAssistantAgents(
  owner: AssistantOwner, credentials: AssistantCredentials, { entryApplication, legacyApplicationId, page }: CandidateContext,
  admit: (agents: AgentRow[]) => AgentRow[] | Promise<AgentRow[]>,
) {
  const admitted = await admit(await assistantStore.channelAgents(owner.domainId));
  // Page composers and reads without an application use the agents platform.
  const applicationId = entryApplication?.applicationId ?? legacyApplicationId ?? AGENTS_APPLICATION;
  const includePlatformAgents = entryApplication?.includePlatformAgentsInChat !== false;
  const definitions = admitted.filter(agent => agent.application_id === applicationId ||
    (includePlatformAgents && agent.application_id === AGENTS_APPLICATION));
  const builder = definitions.find(agent => isAppBuilderKind(agent.kind));
  const summary = (agent: AgentRow) => ({
    id: agent.id, name: assistantName(agent, credentials.locale), description: assistantDescription(agent, credentials.locale),
    icon: agent.icon, enabled: agent.enabled, applicationId: agent.application_id,
    ...(isPresetAgentKind(agent.kind) || isOpsDiagnosisKind(agent.kind) || isAppBuilderKind(agent.kind) ? { kind: agent.kind } : {}),
    ...(isAppBuilderKind(agent.kind) && { workspaceBound: true }),
  });
  if (!page) return assistantAgentListSchema.parse({
    agents: definitions.map(summary),
    ...(builder?.enabled && { presetAgentIds: { "app-builder": builder.id } }),
  });

  // The entry lookup itself is the admission check. Its defaultAgent registration selects the default candidate;
  // an entry without a registration naturally falls back to regular.
  const entry = await requirePanelEntry(credentials, { applicationId: page.applicationId, useId: page.entryKey }, owner);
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
