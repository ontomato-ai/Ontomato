import { z } from "zod";
import { RETRIEVAL_AGENT_ID } from "@ontomato/contracts/product-governance";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-types";
import type { PanelFormDescription, PanelFormRequest } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import { isAppBuilderKind } from "../app-builder/definition";
import { isOpsDiagnosisKind } from "../ops-diagnosis/definition";
import {
  createSystemAgentOwners, retrievalDefinition, retrieverFactsSchema, type SystemAgent,
} from "../product-panels/agent-definition-directory";
import { formParams, ownerReadRegistration } from "../product-panels/registered-data-read";
import { agentFormExecutionFactsSchema, prepareAgentDefinitionFormFromFacts } from "./definition-form";
import { validateAgentDefinitionId } from "./definition-target";
import { agentDefinitionFromRow } from "./definitions";
import { formJsonSchema, modelPanelField, systemFormValues } from "./model-panel-form";
import { assistantStore } from "./store";

const localEditFormFactsSchema = agentFormExecutionFactsSchema.extend({ editable: z.boolean() });
const systemEditFormFactsSchema = z.object({ editable: z.boolean() });
const retrievalFormFactsSchema = z.object({ retriever: retrieverFactsSchema });

function systemAgentForm(agent: SystemAgent, inputs: Pick<PanelFormRequest, "values">, canEdit: boolean, locale?: string): PanelFormDescription {
  const { name, description, modelSelection } = agent;
  const text = (key: string) => tForLocale(locale, `panels.agentForm.${key}`);
  const readOnlyField = (key: "name" | "description") => ({
    path: `/${key}`, label: text(key), section: "basics",
    valueSchema: formJsonSchema(z.string()), readOnly: true, required: false,
    control: { kind: "text" as const, ...(key === "description" ? { multiline: true } : {}) },
  });
  return {
    sections: [
      { key: "basics", title: text("sections.basics") },
      { key: "model", title: text("sections.model"), hint: text("sections.modelHint") },
    ],
    fields: [
      readOnlyField("name"),
      readOnlyField("description"),
      {
        ...modelPanelField(locale), section: "model",
        ...(!canEdit && { readOnly: true, readOnlyReason: text("editReadOnly") }),
      },
    ],
    values: { name, description, modelSelection: inputs.values?.modelSelection ?? modelSelection },
    errors: [],
    save: {
      method: "PUT",
      path: `/assistant/agent-definitions/${agent.id}`,
      bodySchema: formJsonSchema(systemFormValues),
    },
  };
}

export const agentDefinitionFormReadRegistrations = [
  ownerReadRegistration(AGENT_DEFINITION, "createForm", ({ owner, credentials, params }) => {
    const { validation, present } = prepareAgentDefinitionFormFromFacts(
      { target: { kind: "draft" }, ...formParams(params) }, undefined, owner, credentials,
    );
    return {
      call: { type: AGENT_DEFINITION, name: "createForm", parameters: validation ? { validation } : {} },
      present: payload => present({ ...agentFormExecutionFactsSchema.parse(payload), editable: true }),
    };
  }),
  ownerReadRegistration(AGENT_DEFINITION, "form", async ({ owner, credentials, selection, params }) => {
    const primaryKey = selection.primaryKey!;
    validateAgentDefinitionId(primaryKey);
    const inputs = formParams(params);
    if (primaryKey === RETRIEVAL_AGENT_ID) return {
      call: { type: AGENT_DEFINITION, name: "form", parameters: { primaryKey } },
      present(payload) {
        const { retriever } = retrievalFormFactsSchema.parse(payload);
        return systemAgentForm(retrievalDefinition(retriever, credentials.locale), inputs, retriever.editable, credentials.locale);
      },
    };

    const agent = await assistantStore.agent(primaryKey, owner);
    const target = { primaryKey, ownerId: agent.owner_id };
    const systems = createSystemAgentOwners(owner, credentials);
    const system = isAppBuilderKind(agent.kind) ? systems.builder : isOpsDiagnosisKind(agent.kind) ? systems.diagnosis : undefined;
    if (system) return {
      call: { type: AGENT_DEFINITION, name: "form", parameters: target },
      async present(payload) {
        const { editable } = systemEditFormFactsSchema.parse(payload);
        return systemAgentForm(await system.read(), inputs, editable, credentials.locale);
      },
    };

    const { validation, present } = prepareAgentDefinitionFormFromFacts(
      { target: { kind: "object", objectType: AGENT_DEFINITION, primaryKey: agent.id }, ...inputs },
      agentDefinitionFromRow(agent, credentials.locale), owner, credentials,
    );
    return {
      call: { type: AGENT_DEFINITION, name: "form", parameters: { ...target, ...(validation && { validation }) } },
      present: payload => present(localEditFormFactsSchema.parse(payload)),
    };
  }),
];
