import { z } from "zod";
import { RETRIEVAL_AGENT_ID } from "@ontomato/contracts/product-governance";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-types";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { PanelFormDescription, PanelFormRequest } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { isAppBuilderKind } from "../app-builder/definition";
import { isOpsDiagnosisKind } from "../ops-diagnosis/definition";
import {
  createSystemAgentOwners, retrievalDefinition, retrieverFactsSchema, type SystemAgent,
} from "../product-panels/agent-definition-directory";
import { formParams, ownerReadRegistration } from "../product-panels/registered-data-read";
import { agentFormExecutionFactsSchema, prepareAgentDefinitionFormFromFacts } from "./definition-form";
import { validateAgentDefinitionId } from "./definition-target";
import { agentDefinitionFromRow } from "./definitions";
import { formJsonSchema, modelChoicesSchema, modelSelectionField, systemFormValues, type ModelChoices } from "./model-panel-form";
import { assistantStore, type AssistantOwner } from "./store";

const localEditFormFactsSchema = agentFormExecutionFactsSchema.extend({ editable: z.boolean() });
const systemEditFormFactsSchema = z.object({ editable: z.boolean(), modelChoices: modelChoicesSchema });
const retrievalFormFactsSchema = z.object({ retriever: retrieverFactsSchema, modelChoices: modelChoicesSchema });

function systemAgentForm(
  agent: SystemAgent, inputs: Pick<PanelFormRequest, "values">, canEdit: boolean, modelChoices: ModelChoices, locale?: string,
): PanelFormDescription {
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
        ...modelSelectionField(modelChoices, locale), section: "model",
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

type FormRead = { call: { type: string; name: string; parameters: Record<string, RuntimeJsonValue> }; present(payload: unknown): unknown };

/**
 * One agent definition form: the owner facts it needs (who may edit, the model choices for the selection it shows, a
 * draft's checks) and how it is presented from them.
 */
async function agentDefinitionFormRead(
  owner: AssistantOwner, credentials: AssistantCredentials, request: PanelFormRequest,
): Promise<FormRead> {
  const { target, ...inputs } = request;
  if (target.kind === "draft") {
    const { parameters, present } = prepareAgentDefinitionFormFromFacts(request, undefined, owner, credentials);
    return {
      call: { type: AGENT_DEFINITION, name: "createForm", parameters: parameters as Record<string, RuntimeJsonValue> },
      present: payload => present({ ...agentFormExecutionFactsSchema.parse(payload), editable: true }),
    };
  }
  const { primaryKey } = target;
  validateAgentDefinitionId(primaryKey);
  const shown = inputs.values?.modelSelection === undefined ? {} : { modelSelection: inputs.values.modelSelection };
  if (primaryKey === RETRIEVAL_AGENT_ID) return {
    call: { type: AGENT_DEFINITION, name: "form", parameters: { primaryKey, ...shown } as Record<string, RuntimeJsonValue> },
    present(payload) {
      const { retriever, modelChoices } = retrievalFormFactsSchema.parse(payload);
      return systemAgentForm(retrievalDefinition(retriever, credentials.locale), inputs, retriever.editable, modelChoices, credentials.locale);
    },
  };

  const agent = await assistantStore.agent(primaryKey, owner);
  const ownerFacts = { primaryKey, ownerId: agent.owner_id };
  const systems = createSystemAgentOwners(owner, credentials);
  const system = isAppBuilderKind(agent.kind) ? systems.builder : isOpsDiagnosisKind(agent.kind) ? systems.diagnosis : undefined;
  if (system) {
    const definition = await system.read();
    return {
      call: {
        type: AGENT_DEFINITION, name: "form",
        parameters: { ...ownerFacts, modelSelection: definition.modelSelection, ...shown } as Record<string, RuntimeJsonValue>,
      },
      present(payload) {
        const { editable, modelChoices } = systemEditFormFactsSchema.parse(payload);
        return systemAgentForm(definition, inputs, editable, modelChoices, credentials.locale);
      },
    };
  }

  const { parameters, present } = prepareAgentDefinitionFormFromFacts(
    { target: { kind: "object", objectType: AGENT_DEFINITION, primaryKey: agent.id }, ...inputs },
    agentDefinitionFromRow(agent, credentials.locale), owner, credentials,
  );
  return {
    call: { type: AGENT_DEFINITION, name: "form", parameters: { ...ownerFacts, ...parameters } as Record<string, RuntimeJsonValue> },
    present: payload => present(localEditFormFactsSchema.parse(payload)),
  };
}

export const agentDefinitionFormReadRegistrations = [
  ownerReadRegistration(AGENT_DEFINITION, "createForm", ({ owner, credentials, params }) =>
    agentDefinitionFormRead(owner, credentials, { target: { kind: "draft" }, ...formParams(params) })),
  ownerReadRegistration(AGENT_DEFINITION, "form", ({ owner, credentials, selection, params }) =>
    agentDefinitionFormRead(owner, credentials, {
      target: { kind: "object", objectType: AGENT_DEFINITION, primaryKey: selection.primaryKey! }, ...formParams(params),
    })),
];
