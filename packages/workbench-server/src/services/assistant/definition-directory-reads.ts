import { z } from "zod";
import type { AgentHostAgent } from "@ontomato/contracts/agent-host";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-types";
import { readFavorites } from "../platform-home/service";
import { localReadRegistration } from "../product-panels/registered-data-read";
import { listAssistantAgentsInRange } from "./agents";
import { assistantStore, type AssistantOwner } from "./store";

const retrieverCountSchema = z.union([z.literal(0), z.literal(1)]);

export function conversationAgentRow(agent: AgentHostAgent): PanelRecord {
  const description = agent.description?.trim();
  return {
    primaryKey: agent.id,
    className: AGENT_DEFINITION,
    label: agent.name,
    ...(description && { subtitle: description }),
    fields: { icon: agent.icon ?? "" },
    outputs: { applicationId: agent.applicationId },
  };
}

export async function availableAgentDefinitions(
  owner: AssistantOwner,
  agents: readonly AgentHostAgent[],
  params: { search?: string; favoritesOnly?: boolean },
): Promise<PanelRecord[]> {
  const favorites = await readFavorites(owner);
  const enabled = agents.filter(agent => agent.enabled);
  const favoriteIds = favorites.filter(item => item.kind === "agent").map(item => item.id);
  const favoriteSet = new Set(favoriteIds);
  const ordered = params.favoritesOnly
    ? favoriteIds.flatMap(id => enabled.find(agent => agent.id === id) ?? [])
    : enabled;
  const queryText = params.search?.trim().toLocaleLowerCase() ?? "";
  return ordered.flatMap((agent): PanelRecord[] => {
    const row = conversationAgentRow(agent);
    if (queryText && !`${row.label}\n${row.subtitle ?? ""}`.toLocaleLowerCase().includes(queryText)) {
      return [];
    }
    return [{
      ...row,
      fields: {
        category: "agents",
        ...row.fields,
        favorite: favoriteSet.has(agent.id),
      },
      outputs: {
        ...row.outputs,
        openPath: `/agents/chat?agentId=${encodeURIComponent(agent.id)}`,
      },
    }];
  });
}

export const agentDefinitionDirectoryReadRegistrations = [
  localReadRegistration(AGENT_DEFINITION, "available", {
    visibility: [{ kind: "AGENT", verbs: ["USE"] }],
    async read(owner, ranges, _facts, credentials, _key, params) {
      const { agents } = await listAssistantAgentsInRange(owner, credentials, ranges!.AGENT.USE);
      return availableAgentDefinitions(owner, agents, params);
    },
  }),
  localReadRegistration(AGENT_DEFINITION, "count", {
    visibility: [{ kind: "AGENT", verbs: ["VIEW"] }],
    readJavaFacts: true,
    async read(owner, ranges, facts) {
      const retrievers = retrieverCountSchema.parse(facts);
      const local = await assistantStore.countVisibleAgentDefinitions(owner.domainId, ranges!.AGENT.VIEW, { includeSystem: true });
      return { rows: [], total: local + retrievers };
    },
  }),
];
