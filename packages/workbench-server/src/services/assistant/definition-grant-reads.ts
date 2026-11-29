import { agentObjectAccessSchema } from "@ontomato/contracts/object-policy-access";
import { panelRecordListSchema } from "@ontomato/contracts/panel-projection";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-types";
import { RETRIEVAL_AGENT_ID } from "@ontomato/contracts/product-governance";
import { ownerReadRegistration, type RegisteredDataReadContext } from "../product-panels/registered-data-read";
import { validateAgentDefinitionId } from "./definition-target";
import { assistantStore } from "./store";

async function agentGrantTarget({ owner, selection }: RegisteredDataReadContext) {
  const primaryKey = selection.primaryKey!;
  validateAgentDefinitionId(primaryKey);
  if (primaryKey === RETRIEVAL_AGENT_ID) return { primaryKey };
  const agent = await assistantStore.agent(primaryKey, owner);
  return { primaryKey, ownerId: agent.owner_id };
}

export const agentDefinitionGrantReadRegistrations = [
  ownerReadRegistration(AGENT_DEFINITION, "grants", async context => ({
    call: { type: AGENT_DEFINITION, name: "grants", parameters: await agentGrantTarget(context) },
    present: payload => agentObjectAccessSchema.parse(payload),
  })),
  ownerReadRegistration(AGENT_DEFINITION, "grantRows", async context => ({
    call: { type: AGENT_DEFINITION, name: "grantRows", parameters: await agentGrantTarget(context) },
    present: payload => panelRecordListSchema.parse(payload),
  })),
];
