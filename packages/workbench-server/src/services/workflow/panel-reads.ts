import { z } from "zod";
import { WORKFLOW } from "@ontomato/contracts/platform-object-types";
import { panelReadParameterSchemas, type PanelRecord, type PanelRecordQuery } from "@ontomato/contracts/panel-projection";
import { HttpError } from "../../utils/errors";
import { defaultReadRegistration, ownerReadRegistration, type ContextualReadyPayloadOptions, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import {
  canActivateWorkflow, canDeactivateWorkflow, scopeKinds, stepInvocation,
  workflowSchema, workflowText, type Workflow, type WorkflowStep,
} from "./definition";

const subjectSchema = z.object({
  id: z.string(),
  displayName: z.string().nullish(),
  loginCode: z.string().nullish(),
});
const actionSchema = z.object({
  id: z.string().nullish(),
  name: z.string(),
  status: z.string().nullish(),
});
const grantSchema = z.object({
  workflowId: z.string().nullish(),
  roleCode: z.string().nullish(),
  roleId: z.string().nullish(),
  capabilityId: z.string().nullish(),
  stepNo: z.number().nullish(),
  scope: z.object({ kind: z.enum(scopeKinds), field: z.string().nullish() }),
  inForce: z.boolean(),
  activatedByWorkflowVersion: z.string().nullish(),
});
const querySchema = z.object({
  search: panelReadParameterSchemas.keyword.optional(),
  cursor: panelReadParameterSchemas.cursor.optional(),
  size: panelReadParameterSchemas.size.optional(),
}).strict();

type Subject = z.infer<typeof subjectSchema>;
type Grant = z.infer<typeof grantSchema>;
type ActionCatalogue = z.infer<typeof actionSchema>[];
type WorkflowText = ReturnType<typeof workflowText>;

const subjectLabel = (subject: Subject) => subject.displayName || subject.loginCode || subject.id;
const grantRole = (grant: Grant) => grant.roleCode || grant.roleId || "-";
const caseScopedSteps = (workflow: Workflow) => (workflow.steps ?? []).filter(step => step.caseScoped === true);

const actionName = (catalogue: ActionCatalogue, id?: string | null) =>
  catalogue.find(action => action.id === (id ?? ""))?.name || id || "-";

function workflowFieldLabels(t: WorkflowText, names: readonly string[]) {
  return Object.fromEntries(names.map(name => [name, t(`fields.${name}`)]));
}

const actionCatalogueSchema = z.array(actionSchema);
const grantListSchema = z.array(grantSchema);
const workflowFormFactsSchema = z.object({ subjects: z.array(subjectSchema), actions: actionCatalogueSchema });
const workflowRecordFactsSchema = workflowFormFactsSchema.extend({ grants: grantListSchema.nullable() });
const workflowCatalogueFactsSchema = workflowRecordFactsSchema.extend({ workflows: z.array(workflowSchema) });
const workflowDetailFactsSchema = workflowRecordFactsSchema.extend({ workflow: workflowSchema });
type WorkflowRecordFacts = z.infer<typeof workflowRecordFactsSchema>;
type WorkflowPaging = z.infer<typeof querySchema>;

function parseWorkflowPaging(params: Record<string, unknown>): WorkflowPaging {
  const paging = querySchema.parse(params);
  if (paging.cursor !== undefined && !/^\d+$/.test(paging.cursor))
    throw new HttpError(400, "The cursor does not name a position in the list", "INVALID_CURSOR");
  return paging;
}

function pageWorkflowRows(rows: PanelRecord[], { search, cursor, size }: WorkflowPaging): PanelRecordQuery {
  const offset = Number(cursor ?? 0);
  const term = search?.trim().toLowerCase();
  const kept = term ? rows.filter(row => [
    row.label, row.subtitle, row.fields.stepsSummary, row.fields.createdBy, row.fields.reviewedBy,
    row.fields.status, row.fields.hasDraftLabel,
  ].join(" ").toLowerCase().includes(term)) : rows;
  return {
    rows: kept.slice(offset, size === undefined ? undefined : offset + size),
    ...(size !== undefined && offset + size < kept.length && { nextCursor: String(offset + size) }),
    total: kept.length,
  };
}

function workflowRecordContext({ subjects, grants, actions }: WorkflowRecordFacts) {
  return {
    directory: subjects,
    subjectNames: new Map(subjects.map(subject => [subject.id, subjectLabel(subject)])),
    grants,
    catalogue: actions,
  };
}

function workflowReadMappers(t: WorkflowText) {
  function policyPrincipal(step: WorkflowStep, directory: Subject[]) {
    const configured = step.actorPolicy?.executionPrincipalId?.trim();
    if (!configured) return t("systemPrincipal");
    const subject = directory.find(candidate => candidate.id === configured || candidate.loginCode === configured);
    return subject ? `${subjectLabel(subject)} (${subject.loginCode || subject.id})` : configured;
  }

  function stepSummary(steps: WorkflowStep[], directory: Subject[], catalogue: ActionCatalogue) {
    if (!steps.length) return t("noSteps");
    return steps.map(step => {
      const actor = step.actorPolicy?.mode ?? "none";
      const invocation = t(`invocation.${stepInvocation(step)}`);
      const policy = actor === "none" ? "" : ` · ${t(`policy.${actor}`)} · ${policyPrincipal(step, directory)}`;
      const scoped = step.caseScoped ? ` · ${t("fields.caseScoped")}` : "";
      return `${step.name || actionName(catalogue, step.actionId)} [${invocation}${policy}${scoped}]`;
    }).join(" → ");
  }

  function recordRow(row: Workflow, context: ReturnType<typeof workflowRecordContext>): PanelRecord {
    const active = canDeactivateWorkflow(row);
    const inactive = row.status === "INACTIVE";
    const statusCode = active ? "ACTIVE" : inactive ? "INACTIVE" : "DRAFT";
    const statusLabel = t(`status.${statusCode}`);
    const statusTone = active ? "success" : inactive ? "info" : "warning";
    const hasDraft = Boolean(row.hasDraft);
    const draftLabel = hasDraft && statusCode !== "DRAFT" ? t("status.DRAFT") : undefined;
    const statusBadges = draftLabel ? [statusLabel, draftLabel] : [statusLabel];
    const inForce = context.grants?.filter(grant => grant.workflowId === row.id && grant.inForce) ?? [];
    const activeGrantRev = inForce[0]?.activatedByWorkflowVersion ?? (inForce.length > 0 ? row.version : null);
    const steps = caseScopedSteps(row).length;
    const noGrants = context.grants !== null && inForce.length === 0 && steps === 0;
    const grantSummary = [
      inForce.length > 0 && t("grantsSummary", { capabilities: inForce.length, roles: new Set(inForce.map(grantRole)).size }),
      steps > 0 && t("caseScopedSummary", { steps }),
    ].filter(Boolean).join(" · ");
    const fields = {
      status: statusLabel,
      statusBadges,
      statusCode,
      hasDraft,
      ...(draftLabel && { hasDraftLabel: draftLabel }),
      version: `v${row.version ?? 0}`,
      ...(activeGrantRev != null && { activeGrantVersion: `v${activeGrantRev}` }),
      stepsSummary: stepSummary(row.steps ?? [], context.directory, context.catalogue),
      grantsSummary: context.grants === null ? t("grantsUnavailable") : noGrants ? t("noGrants") : grantSummary,
      createdBy: context.subjectNames.get(row.createdBy ?? "") ?? t("unspecified"),
      reviewedBy: context.subjectNames.get(row.reviewedBy ?? "") ?? t("unspecified"),
      canActivate: canActivateWorkflow(row),
      canDeactivate: active,
    };
    return {
      primaryKey: row.id,
      label: row.name,
      ...(row.description && { subtitle: row.description }),
      fields,
      fieldLabels: workflowFieldLabels(t, Object.keys(fields)),
      tones: { status: statusTone, statusBadges: statusTone, ...(noGrants && { grantsSummary: "warning" }) },
    };
  }

  return {
    list(rows: Workflow[], facts: WorkflowRecordFacts) {
      const context = workflowRecordContext(facts);
      return rows.map(row => recordRow(row, context));
    },
    record(row: Workflow, facts: WorkflowRecordFacts) {
      return recordRow(row, workflowRecordContext(facts));
    },
  };
}

export function prepareWorkflowPanelRead(
  { typeId, method, primaryKey }: { typeId: string; method: string; primaryKey?: string },
  params: Record<string, unknown>,
  locale?: string,
) {
  if (typeId !== WORKFLOW) return;
  const present = workflowReadMappers(workflowText(locale));
  const parameters: Record<string, string> = primaryKey === undefined ? {} : { primaryKey };
  const call = { type: WORKFLOW, name: method, parameters };
  const list = (payload: unknown) => {
    const facts = workflowCatalogueFactsSchema.parse(payload);
    return present.list(facts.workflows, facts);
  };
  switch (method) {
    case "list":
      return { call, present: list };
    case "query": {
      const paging = parseWorkflowPaging(params);
      return { call, present: (payload: unknown) => pageWorkflowRows(list(payload), paging) };
    }
    case "record":
      return {
        call,
        present(payload: unknown) {
          const facts = workflowDetailFactsSchema.parse(payload);
          return present.record(facts.workflow, facts);
        },
      };
  }
}

const workflowReadyOptions: ContextualReadyPayloadOptions = ({ credentials }) => ({
  errorMessage: result => result.code === "WORKFLOW_NOT_FOUND" ? workflowText(credentials.locale)("notFound") : undefined,
});

export const workflowDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ...(["list", "query", "record"] as const).map(method =>
    ownerReadRegistration(WORKFLOW, method, ({ selection, params, credentials }) =>
      prepareWorkflowPanelRead(selection, params, credentials.locale), workflowReadyOptions)),
  ...(["count", "form", "createForm", "grantCaseScopedSteps", "grantInForce", "grantSuperseded", "grantDirect"] as const)
    .map(method => defaultReadRegistration(WORKFLOW, method, workflowReadyOptions)),
];
