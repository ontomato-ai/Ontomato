import { z } from "zod";
import { runtimeJsonObjectSchema } from "@ontomato/contracts/agent-runtime-values";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";

export const scopeKinds = ["all", "self_organization", "self_subtree", "self_descendants", "initiated_by_self", "assigned_to_self"] as const;
const policyModes = ["none", "rule", "agent"] as const;
const invocationChoices = ["manual", "automatic", "fixed"] as const;
const contractFields = [
  "className", "idField", "stepField", "statusField", "orgField", "initiatorField", "assigneeField", "workflowRefField",
] as const;
const policyObjectFields = ["parameters", "parameterBindings", "valueMap"] as const;

const text = z.string();
const optionalText = text.nullish();
const scope = z.enum(scopeKinds);
const invocationChoice = z.enum(invocationChoices);
const policyMode = z.enum(policyModes);
const statusOpen = z.array(text);
const actorPolicySchema = z.object({
  mode: policyMode.nullish(),
  metricViewId: optionalText,
  metricRevision: optionalText,
  principalField: optionalText,
  executionPrincipalId: optionalText,
  agentId: optionalText,
  instruction: optionalText,
}).passthrough();

const storedStepSchema = z.object({
  stepNo: z.number().int().positive().nullish(),
  name: optionalText,
  roleCode: optionalText,
  actionId: optionalText,
  scope: scope.nullish(),
  caseScoped: z.boolean().nullish(),
  actionType: optionalText,
  invocationMode: z.enum(["manual", "automatic"]).nullish(),
  actorPolicy: actorPolicySchema.nullish(),
}).passthrough();

const formStepSchema = storedStepSchema.omit({ actionType: true, invocationMode: true }).extend({
  invocationChoice: invocationChoice.default("manual"),
});

const contractSchema = z.object({
  ...Object.fromEntries(contractFields.map(name => [name, optionalText])),
  className: optionalText,
  statusOpen: statusOpen.nullish(),
}).passthrough();

const definitionSchema = z.object({
  name: text,
  description: optionalText,
  runClassName: optionalText,
  runContract: contractSchema.nullish(),
  temporary: z.boolean().nullish(),
  caseFormSchema: runtimeJsonObjectSchema.nullish(),
});

export const workflowSchema = definitionSchema.extend({
  id: text.min(1),
  status: optionalText,
  version: z.number().nullish(),
  hasDraft: z.boolean().nullish(),
  createdBy: optionalText,
  reviewedBy: optionalText,
  steps: z.array(storedStepSchema).nullish(),
});

export const workflowValuesSchema = definitionSchema.extend({
  id: text.min(1).optional(),
  name: text.trim().min(1),
  steps: z.array(formStepSchema).default([]),
});

export type Workflow = z.infer<typeof workflowSchema>;
export type WorkflowStep = z.infer<typeof storedStepSchema>;
type FormStep = z.infer<typeof formStepSchema>;
type Translate = (key: string, params?: Record<string, string | number>) => string;

export function workflowText(locale?: string): Translate {
  return (key, params) => tForLocale(locale, `panels.workflow.${key}`, params);
}

export function requireWorkflow(workflow: Workflow | null | undefined, locale?: string): Workflow {
  if (!workflow) throw new HttpError(404, workflowText(locale)("notFound"), "WORKFLOW_NOT_FOUND");
  return workflow;
}

export const canDeactivateWorkflow = (workflow: Pick<Workflow, "status">) => workflow.status === "ACTIVE";
export const canActivateWorkflow = (workflow: Pick<Workflow, "status" | "hasDraft">) => !canDeactivateWorkflow(workflow) || Boolean(workflow.hasDraft);

export function stepInvocation(step: WorkflowStep) {
  return step.actionType === "execute" ? "fixed" : step.invocationMode ?? "manual";
}

function savedPolicy(policy: FormStep["actorPolicy"]) {
  switch (policy?.mode) {
    case "rule":
      return {
        mode: policy.mode,
        metricViewId: policy.metricViewId?.trim(),
        metricRevision: policy.metricRevision?.trim(),
        principalField: policy.principalField?.trim() || "principal",
        executionPrincipalId: policy.executionPrincipalId?.trim() || undefined,
        ...Object.fromEntries(policyObjectFields.map(name => [name, runtimeJsonObjectSchema.parse(policy[name] ?? {})])),
      };
    case "agent":
      return {
        mode: policy.mode,
        executionPrincipalId: policy.executionPrincipalId?.trim() || undefined,
        agentId: policy.agentId?.trim(),
        instruction: policy.instruction?.trim(),
      };
    default:
      return { mode: "none" };
  }
}

export function workflowSaveValues(input: Record<string, unknown>) {
  const { steps, runContract, runClassName, ...definition } = workflowValuesSchema.parse(input);
  return {
    ...definition,
    runContract,
    runClassName: runContract?.className ?? runClassName,
    steps: steps
      .filter(step => step.roleCode?.trim() || step.actionId?.trim())
      .map(({ invocationChoice, actorPolicy, ...step }, index) => ({
        ...step,
        stepNo: step.stepNo ?? index + 1,
        actionType: invocationChoice === "fixed" ? "execute" : "approve",
        invocationMode: invocationChoice === "fixed" ? "manual" : invocationChoice,
        caseScoped: Boolean(step.caseScoped),
        actorPolicy: savedPolicy(actorPolicy),
      })),
  };
}
