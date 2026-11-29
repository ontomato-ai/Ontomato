import { z } from "zod";
import { agentHostCreateSessionResponseSchema, agentHostCreateSessionSchema, agentHostErrorSchema } from "@ontomato/contracts/agent-host";
import { assistantAgentDefinitionSchema } from "@ontomato/contracts/assistant-chat";
import { formFieldErrorSchema } from "@ontomato/contracts/form-fields";
import { AGENT_DEFINITION, DELETE_AGENT } from "@ontomato/contracts/panel-client-requests";
import { panelFormSaveInputSchema } from "@ontomato/contracts/panel-projection";
import { panelFormTargetSchema } from "@ontomato/contracts/panel-manifest";
import { AGENT_SESSION, CREATE_AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import { RETRIEVAL_AGENT_ID } from "@ontomato/contracts/product-governance";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";
import { replaceAgentLevel, setAgentDomainUse } from "../product-governance/authorization";
import { requireAgent } from "../assistant/authorization";
import { assistantName } from "../assistant/labels";
import { assistantStore, type AgentRow } from "../assistant/store";
import {
  agentDefinitionDeletionRestriction, createAgentDefinitionSnapshot, projectAgentDefinitionSkills, saveAgentDefinitionSnapshot,
} from "../assistant/definitions";
import type { AssistantSkillView } from "../assistant/skills";
import type {
  PanelImpactInspector, PanelOperationAvailability, PanelOperationHost, PanelOperationTarget, PanelRecordTarget, PanelServerOperation,
  SinglePanelOperationOutcome,
} from "./server-operations";
import { readyPayload } from "./registered-data-read";
import { panelOperationStore } from "./operation-store";
import { AgentDefinitionFieldError, agentDefinitionSave, parseAgentDefinitionForm, parseAgentDefinitionUpdateForm } from "../assistant/definition-form-schema";
import { modelSelectionWrite } from "../assistant/model-panel-form";
import { systemFormValues } from "../assistant/model-panel-form";
import { agentPolicyDefinition, createSystemAgentOwners } from "./agent-definition-directory";

const resultSchema = z.union([assistantAgentDefinitionSchema, modelSelectionWrite]);
const targetSchema = panelFormTargetSchema.options[0].extend({
  objectType: z.literal(AGENT_DEFINITION),
  primaryKey: z.string().uuid(),
}).strict();
const inputSchema = panelFormSaveInputSchema.omit({ revision: true }).strict();
const emptyResultSchema = z.object({}).strict();
const affectedDefinition = (id: string) => ({
  objects: [{ objectType: AGENT_DEFINITION, primaryKey: id }],
  objectTypes: [AGENT_DEFINITION],
});

function draftInput(input: Record<string, unknown>, target: PanelOperationTarget) {
  const { values, submittedFields } = inputSchema.parse(input);
  if (target.kind === "draft") return parseAgentDefinitionForm(values);
  const system = systemFormValues.safeParse(values);
  if (system.success) return { modelSelection: system.data.modelSelection };
  if (submittedFields === undefined) return parseAgentDefinitionUpdateForm(values);
  if (submittedFields.some(field => field === "/skills" || field.startsWith("/skills/"))) return values;
  const { skills: _skills, ...otherValues } = values;
  return otherValues;
}

function parseSystemModelSelection(values: unknown) {
  const parsed = systemFormValues.safeParse(values);
  if (!parsed.success) throw new HttpError(400, "Invalid system agent model selection", "INVALID_REQUEST");
  return parsed.data.modelSelection;
}

async function unsuccessfulWrite(response: Response): Promise<SinglePanelOperationOutcome> {
  const { error, errors } = agentHostErrorSchema.extend({
    errors: z.array(formFieldErrorSchema).optional(),
  }).parse(await response.json());
  if (response.status >= 500) return { kind: "failure", ...error };
  return { kind: "refusal", ...error, ...(errors && { errors }) };
}

async function definitionLabel(host: PanelOperationHost, target: PanelRecordTarget) {
  const { owner, credentials } = host.initiator;
  const source = await createSystemAgentOwners(owner, credentials).forTarget(target.primaryKey);
  if (source) {
    if (target.primaryKey !== RETRIEVAL_AGENT_ID)
      await requireAgent(await assistantStore.agent(target.primaryKey, owner), "VIEW", credentials);
    return (await source.read()).name;
  }
  const response = await host.requestWorkbench(agentDefinitionSave(target).path, { method: "GET" });
  if (!response.ok) {
    const { error } = agentHostErrorSchema.parse(await response.json());
    throw new HttpError(response.status, error.message, error.code);
  }
  return assistantAgentDefinitionSchema.parse(await response.json()).name;
}

const deleteImpact: PanelImpactInspector = {
  handlerRef: `${DELETE_AGENT}.inspect-impact`,
  async inspect(host, calls) {
    const target = calls[0]!.target as PanelRecordTarget;
    const { objectType, primaryKey } = target;
    return {
      summary: tForLocale(host.locale, "panels.confirmation.deleteAgentImpact"),
      objects: [{ target: { objectType, primaryKey }, label: await definitionLabel(host, target) }],
      total: 1,
    };
  },
};

type AgentDeletionActor = Pick<PanelOperationHost, "initiator" | "locale">;

async function systemDeletionRestriction(host: AgentDeletionActor, target: PanelRecordTarget) {
  const { owner, credentials } = host.initiator;
  if (await createSystemAgentOwners(owner, credentials).forTarget(target.primaryKey))
    return { reason: tForLocale(host.locale, "panels.agentDefinition.systemCannotDelete") };
}

type AgentDeletionFacts = { system: true } | { system: false; editable: boolean; restriction?: { reason: string } };

/**
 * A system agent is never deleted; another needs the reader's edit right on the stored agent, judged on its stored
 * owner, and no remaining use.
 */
const deleteAvailability: PanelOperationAvailability<undefined, AgentDeletionFacts> = {
  async read(targets, { owner, credentials, locale }) {
    const systems = createSystemAgentOwners(owner, credentials);
    const agents = await Promise.all(targets.map(async target =>
      await systems.forTarget(target!.primaryKey) ? undefined : assistantStore.agent(target!.primaryKey, owner)));
    const stored = agents.filter((agent): agent is AgentRow => agent !== undefined);
    return {
      reads: stored.map(agent => ({
        call: { type: AGENT_DEFINITION, name: "deleteAvailability", parameters: { primaryKey: agent.id, ownerId: agent.owner_id } },
      })),
      facts: results => Promise.all(agents.map(async (agent): Promise<AgentDeletionFacts> => {
        if (!agent) return { system: true };
        const editable = z.boolean().parse(readyPayload(results[stored.indexOf(agent)]!).payload);
        return { system: false, editable, ...(editable && { restriction: await agentDefinitionDeletionRestriction(agent.id, owner, locale) }) };
      })),
    };
  },
  refuse: ({ facts, locale }) => {
    if (facts.system) return { reason: tForLocale(locale, "panels.agentDefinition.systemCannotDelete") };
    if (!facts.editable) return { reason: tForLocale(locale, "panels.agentForm.editReadOnly") };
    return facts.restriction;
  },
};

const policyInput = z.object({ policyId: z.string().trim().min(1) }).strict();
const grantInput = policyInput.extend({ verb: z.enum(["use", "view", "edit"]) });
const verbs = { use: "USE", view: "VIEW", edit: "EDIT" } as const;

function grantOperation<Input extends Record<string, unknown>>(
  name: "grant" | "revoke" | "share",
  schema: z.ZodType<Input>,
  mutate: (definition: Awaited<ReturnType<typeof agentPolicyDefinition>>, credentials: PanelOperationHost["executor"]["credentials"], input: Input) => Promise<unknown>,
) {
  const handlerRef = `agents.${name}`;
  return {
    handlerRef,
    binding: { kind: "PlatformOperation", id: handlerRef },
    labelKey: `panels.agentDefinition.${name}`,
    kind: "action",
    effect: "write",
    batch: false,
    targetType: AGENT_DEFINITION,
    targetSchema,
    targetInput: "agent",
    targetLabel: definitionLabel,
    inputSchema: schema,
    resultSchema: emptyResultSchema,
    async execute({ executor }, target, input) {
      const { primaryKey } = targetSchema.parse(target);
      const values = schema.parse(input);
      const { owner, credentials } = executor;
      try {
        await mutate(await agentPolicyDefinition(owner, credentials, primaryKey), credentials, values);
        return { kind: "success", data: {}, affected: affectedDefinition(primaryKey) };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
        return { kind: "refusal", code: error.code ?? "PRODUCT_WRITE_REFUSED", message: error.message };
      }
    },
  } satisfies PanelServerOperation;
}

export const agentDefinitionOperations = [
  {
    handlerRef: `${AGENT_DEFINITION}.save`,
    labelKey: "panels.agentDefinition.save",
    kind: "form.save",
    binding: { kind: "PlatformObjectType", id: AGENT_DEFINITION },
    effect: "write",
    batch: false,
    targetType: AGENT_DEFINITION,
    targetSchema: z.discriminatedUnion("kind", [targetSchema, panelFormTargetSchema.options[1]]),
    inputSchema,
    resultSchema,
    draftInput,

    projectResult(data: unknown, view: AssistantSkillView) {
      const saved = resultSchema.parse(data);
      return "id" in saved ? projectAgentDefinitionSkills(saved, view) : saved;
    },
    create: true,
    async execute(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>, intentId: string): Promise<SinglePanelOperationOutcome> {
      const { owner, credentials } = host.executor;
      const { values, submittedFields } = inputSchema.parse(input);
      try {
        if (target.kind === "object") {
          const caller = host.initiator;
          const source = await createSystemAgentOwners(caller.owner, caller.credentials).forTarget(target.primaryKey);
          if (source) {
            if (target.primaryKey !== RETRIEVAL_AGENT_ID)
              await requireAgent(await assistantStore.agent(target.primaryKey, caller.owner), "EDIT", caller.credentials);
            if (submittedFields?.some(path => path !== "/modelSelection" && path !== "/modelSelection/modelId"))
              throw new HttpError(400, "Only the model selection can be changed", "INVALID_REQUEST");
            const data = submittedFields?.length === 0
              ? { modelSelection: (await source.read()).modelSelection }
              : await source.save(target.primaryKey, parseSystemModelSelection(values));
            return { kind: "success", data, affected: affectedDefinition(target.primaryKey) };
          }
        }
        const selection = { credentials: host.initiator.credentials, view: host.skillView! };
        const saved = target.kind === "draft"
          ? await createAgentDefinitionSnapshot(intentId, parseAgentDefinitionForm(values), owner, credentials, selection)
          : await saveAgentDefinitionSnapshot(target.primaryKey,
            submittedFields === undefined ? parseAgentDefinitionUpdateForm(values) : { values, submittedFields },
            owner, credentials, selection);
        return {
          kind: "success", data: saved.definition,
          ...(target.kind === "draft" && { created: { objectType: AGENT_DEFINITION, primaryKey: saved.definition.id } }),
          affected: affectedDefinition(saved.definition.id),
        };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500) throw error;
        return { kind: "refusal", code: error.code ?? "INVALID_REQUEST", message: error.message,
          ...(error instanceof AgentDefinitionFieldError && { errors: error.errors }) };
      }
    },
  },
  {
    handlerRef: DELETE_AGENT,
    labelKey: "panels.agentDefinition.delete",
    kind: "action",
    binding: { kind: "PlatformOperation", id: DELETE_AGENT },
    effect: "write",
    batch: false,
    targetType: AGENT_DEFINITION,
    targetSchema,
    inputSchema: z.object({}).strict(),
    resultSchema: emptyResultSchema,
    targetInput: "agent",
    targetLabel: definitionLabel,
    done: (host, name) => tForLocale(host.locale, "panels.agentDefinition.deleted", { name }),
    inspectImpact: deleteImpact,
    availability: deleteAvailability,
    async execute(host: PanelOperationHost, target: PanelRecordTarget): Promise<SinglePanelOperationOutcome> {
      const restriction = await systemDeletionRestriction(host, target);
      if (restriction) return { kind: "refusal", code: "SYSTEM_AGENT_READ_ONLY", message: restriction.reason };
      const response = await host.requestWorkbench(agentDefinitionSave(target).path, { method: "DELETE" });
      return response.ok
        ? { kind: "success", data: {}, affected: { ...affectedDefinition(target.primaryKey), removed: affectedDefinition(target.primaryKey).objects } }
        : unsuccessfulWrite(response);
    },
  },
  grantOperation("grant", grantInput, (definition, credentials, { policyId, verb }) =>
    replaceAgentLevel(definition, policyId, verbs[verb], credentials)),
  grantOperation("revoke", policyInput, (definition, credentials, { policyId }) =>
    replaceAgentLevel(definition, policyId, null, credentials)),
  grantOperation("share", z.object({ shared: z.boolean() }).strict(), (definition, credentials, { shared }) =>
    setAgentDomainUse(definition, shared, credentials)),
  {
    handlerRef: CREATE_AGENT_SESSION,
    candidatePreview: true,
    labelKey: "panels.agentDefinition.createSession",
    kind: "action",
    binding: { kind: "PlatformOperation", id: CREATE_AGENT_SESSION },
    effect: "write",
    batch: false,
    targetType: AGENT_DEFINITION,
    targetInput: "agent",
    targetSchema,
    inputSchema: agentHostCreateSessionSchema.omit({ agentId: true }),
    resultSchema: z.object({ sessionId: agentHostCreateSessionResponseSchema.shape.session.shape.id }).strict(),
    async targetLabel({ initiator }: PanelOperationHost, { primaryKey }: PanelRecordTarget) {
      const { assistantService } = await import("../assistant/service");
      const { agent } = await assistantService.admitAgent(primaryKey, initiator.owner, initiator.credentials);
      return assistantName(agent, initiator.credentials.locale);
    },
    async execute(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>, intentId: string): Promise<SinglePanelOperationOutcome> {
      const { primaryKey: agentId } = targetSchema.parse(target);
      const record = await panelOperationStore.get(host.initiator.owner, intentId);
      if (record.kind === "current" && record.intent.source.kind === "agent-page" && record.intent.source.autoMode) {
        return { kind: "refusal", code: "FORBIDDEN", message: tForLocale(host.locale, "panels.agentDefinition.humanCreateSessionRequired") };
      }
      const response = await host.requestWorkbench("/assistant/sessions", {
        method: "POST", headers: { "Idempotency-Key": intentId }, body: JSON.stringify({ ...input, agentId }),
      });
      if (!response.ok) return unsuccessfulWrite(response);
      const { session } = agentHostCreateSessionResponseSchema.parse(await response.json());
      return {
        kind: "success",
        data: { sessionId: session.id },
        created: { objectType: AGENT_SESSION, primaryKey: session.id },
      };
    },
  },
] as const satisfies readonly PanelServerOperation[];
