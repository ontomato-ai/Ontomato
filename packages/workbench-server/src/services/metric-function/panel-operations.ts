import { z } from "zod";
import { objectPublicationAccessSchema } from "@ontomato/contracts/object-publication";
import type { PanelOperationOutcome } from "@ontomato/contracts/panel-agent";
import { runtimeJsonObjectSchema, runtimeJsonValueSchema } from "@ontomato/contracts/agent-runtime-values";
import {
  DELETE_FUNCTION, DELETE_METRIC_VIEW, EXPLAIN_FUNCTION_DRAFT, FUNCTION, METRIC_VIEW, RE_EXPLAIN_FUNCTION,
  SET_METRIC_VIEW_STATUS, TEST_EXECUTE_METRIC_VIEW, TEST_METRIC_VIEW,
} from "@ontomato/contracts/panel-client-requests";
import { panelReadOperationCallSchema, panelReadOperationInputSchema, panelReadOperationJsonResultSchema } from "@ontomato/contracts/panel-operations";
import { panelFormTargetSchema } from "@ontomato/contracts/panel-manifest";
import { panelFormSaveInputSchema } from "@ontomato/contracts/panel-projection";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";
import type {
  PanelBatchCalls, PanelImpactInspector, PanelOperationTarget, PanelRecordTarget, PanelServerOperation,
  SinglePanelOperationOutcome,
} from "../product-panels/server-operations";
import {
  affected, ownerEnvelopeSchema, ownerGet, ownerPost, ownerRecord, ownerWriteFailure, refusalRead, remove, save, savedIdSchema, targetLabel,
  valuesForTarget, type DataQueryOperationHost as Host,
} from "../product-panels/data-query-operations";

/*
 * The metric and function owners as panel server operations: the form saves the coordinator dispatches for a person's
 * or an agent's call, the two delete actions with the impact their confirming human reads, and the batch change of a
 * metric's publication status. The owners answer through the data-query service with their usual envelope; a
 * `success:false` answer is the owner's refusal, while an HTTP failure is an uncertain transport result. A successful
 * write names what changed: saving a metric may also change the function its definition embeds.
 */

const deletedSchema = z.object({}).strict();
/** The delete impact reads the name a confirming human recognizes and the bindings the delete takes with it. */
const metricImpactSchema = z.object({ name: z.string(), bindings: z.array(z.unknown()) }).passthrough();
const statusInputSchema = z.object({
  status: z.enum(["PENDING_REVIEW", "PUBLISHED", "UNUSED"]),
  publicationAccess: objectPublicationAccessSchema.optional(),
}).strict();
/**
 * The owner answers one status change per requested id: the saved metric, its refusal under the owner's code, or a
 * failure with no code.
 */
const statusItemSchema = z.discriminatedUnion("outcome", [
  z.object({ id: z.string().min(1), outcome: z.literal("success"), data: z.unknown() }).strict(),
  z.object({
    id: z.string().min(1), outcome: z.literal("refusal"), code: z.string().min(1), error: z.object({ message: z.string() }).strict(),
  }).strict(),
  z.object({ id: z.string().min(1), outcome: z.literal("failure"), error: z.object({ message: z.string() }).strict() }).strict(),
]);
/** The code of a status change the owner failed without classifying it. */
const STATUS_FAILED = "METRIC_VIEW_STATUS_FAILED";
const statusAnswerSchema = z.object({ items: z.array(statusItemSchema).nonempty() }).strict();

const metricObjectTarget = z.object({
  kind: z.literal("object"), objectType: z.literal(METRIC_VIEW), primaryKey: z.string().min(1),
}).strict();
const functionObjectTarget = z.object({
  kind: z.literal("object"), objectType: z.literal(FUNCTION), primaryKey: z.string().min(1),
}).strict();
const metricSaveTarget = z.discriminatedUnion("kind", [metricObjectTarget, panelFormTargetSchema.options[1]]);
const functionSaveTarget = z.discriminatedUnion("kind", [functionObjectTarget, panelFormTargetSchema.options[1]]);
const saveInputSchema = panelFormSaveInputSchema.omit({ revision: true })
  .extend({
    publicationAccess: objectPublicationAccessSchema.optional(),
    explanationRef: z.string().min(1).optional(),
  }).strict();
const deleteInputSchema = z.object({}).strict();
const reExplainInputSchema = z.object({
  missingOnly: z.boolean().optional(),
}).strict();
const reExplainFailureSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  operation: z.string().optional(),
  message: z.string().optional(),
}).passthrough();
const reExplainResultSchema = z.object({
  jobId: z.string().min(1),
  status: z.string().min(1),
  succeeded: z.number().optional(),
  failed: z.number().optional(),
  failures: z.array(reExplainFailureSchema).optional(),
}).passthrough();

/** Configurable polling cadence for async re-explain jobs (overridable in unit tests). */
export const reExplainPollOptions = {
  intervalMs: 500,
  timeoutMs: 120_000,
};

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One owner request's answer: the same outcome for every id it named (the owner turned the whole request down, or the
 * request got no authoritative answer), or the owner's answer per id.
 */
type StatusAnswer = { whole: SinglePanelOperationOutcome } | { items: Map<string, z.infer<typeof statusItemSchema>> };

async function changeStatus(host: Host, ids: string[], input: z.infer<typeof statusInputSchema>): Promise<StatusAnswer> {
  const envelope = await ownerPost(host, "/metricView/setStatus", { ids, ...input }, ownerEnvelopeSchema);
  if (!envelope.success) return { whole: ownerWriteFailure(envelope, STATUS_FAILED, "The owner could not change the status") };
  return { items: new Map(statusAnswerSchema.parse(envelope.data).items.map(item => [item.id, item])) };
}

/** The owner's answer for one metric: the saved metric, its refusal under the owner's code, or its failure. */
function statusOutcome(answer: StatusAnswer, id: string): SinglePanelOperationOutcome {
  if ("whole" in answer) return answer.whole;
  const item = answer.items.get(id)!;
  if (item.outcome === "refusal") return { kind: "refusal", code: item.code, message: item.error.message };
  if (item.outcome === "failure") return { kind: "failure", code: STATUS_FAILED, message: item.error.message };
  const data = runtimeJsonObjectSchema.parse(item.data);
  return { kind: "success", data, affected: affected(METRIC_VIEW, savedIdSchema.parse(data).id, [METRIC_VIEW]) };
}

/*
 * The impact a delete shows its confirming human: each selected object under its owner-read name, with the bindings a
 * metric takes with it. A function referenced by a metric, an action or a write task is refused by the owner; the
 * description says so and does not rejudge the rule.
 */
const deleteMetricViewImpact: PanelImpactInspector = {
  handlerRef: `${DELETE_METRIC_VIEW}.inspect-impact`,
  async inspect(host, calls) {
    const targets = calls.map(call => call.target as PanelRecordTarget);
    const records = await Promise.all(targets.map(async target =>
      metricImpactSchema.parse(await ownerRecord(host, target, "/metricView/queryById", "METRIC_VIEW_UNAVAILABLE"))));
    return {
      summary: tForLocale(host.locale, "panels.confirmation.deleteMetricViewImpact",
        { bindings: records.reduce((total, record) => total + record.bindings.length, 0) }),
      objects: targets.map((target, index) => ({
        target: { objectType: target.objectType, primaryKey: target.primaryKey }, label: records[index]!.name,
      })),
      total: targets.length,
    };
  },
};
const deleteFunctionImpact: PanelImpactInspector = {
  handlerRef: `${DELETE_FUNCTION}.inspect-impact`,
  async inspect(host, calls) {
    const targets = calls.map(call => call.target as PanelRecordTarget);
    return {
      summary: tForLocale(host.locale, "panels.confirmation.deleteFunctionImpact"),
      objects: await Promise.all(targets.map(async target => ({
        target: { objectType: target.objectType, primaryKey: target.primaryKey },
        label: await targetLabel(host, target, "/function/queryById", "FUNCTION_UNAVAILABLE"),
      }))),
      total: targets.length,
    };
  },
};

/*
 * The two read-only trials of a metric's unsaved definition. Both read the draft held by the form member the placing
 * panel names for them (its `readOperationInputs.<operation>.draft`), with the parameter values the reader chose, and
 * save nothing. The test answers in Markdown and reads the
 * parameter values from the function's own parameter definitions; the test-and-return-JSON takes them beside the
 * draft, and an optional saved binding, and its owner checks that the metric may run.
 */
const metricTrialTarget = metricSaveTarget.optional();
const functionExplainTarget = z.union([functionSaveTarget, metricSaveTarget]).optional();
const parameterDefinitionsSchema = z.array(z.object({ name: z.string() }).passthrough());
const trialDraftSchema = z.object({
  function: z.object({
    parameters: parameterDefinitionsSchema.nullish(),
  }).passthrough(),
}).passthrough();
const markdownResultSchema = panelReadOperationJsonResultSchema.options[0];
const jsonResultSchema = panelReadOperationJsonResultSchema.options[1];
const testedContentSchema = z.object({ md: z.string() }).passthrough();
const trialEnvelopeSchema = ownerEnvelopeSchema.extend({
  code: z.string().nullish(),
  truncated: z.boolean().optional(),
  rowLimit: z.number().nullish(),
  truncationHint: z.string().nullish(),
});

/** The draft with the chosen values written into the parameter definitions the trial reads them from. */
function withParameterValues(draft: Record<string, unknown>, parameters: Record<string, unknown>) {
  const copy = trialDraftSchema.parse(structuredClone(draft));
  const definitions = copy.function.parameters ?? [];
  for (const definition of definitions)
    if (Object.hasOwn(parameters, definition.name)) definition.value = parameters[definition.name];
  return copy;
}

const explainDraftFileSchema = z.object({ path: z.string().min(1), content: z.string() }).strict();
const explainDraftInputSchema = z.object({
  draft: runtimeJsonObjectSchema.optional(),
  operation: z.enum(["OPERATION_READ", "OPERATION_WRITE"]).optional(),
  files: z.array(explainDraftFileSchema).min(1).optional(),
  // Accept both the SDK read-operation envelope (`parameters: {}`) and direct function parameter definition arrays.
  parameters: z.union([z.array(runtimeJsonObjectSchema), runtimeJsonObjectSchema]).optional(),
  columnLabels: runtimeJsonObjectSchema.nullish(),
  bindingId: z.string().min(1).optional(),
}).strict();

function explainDraftBody(call: z.infer<typeof panelReadOperationCallSchema>) {
  const parsed = explainDraftInputSchema.parse(call.input);
  const rawDraft = parsed.draft;
  const embedded = rawDraft && typeof rawDraft.function === "object" && rawDraft.function !== null && !Array.isArray(rawDraft.function)
    ? rawDraft.function as Record<string, unknown>
    : rawDraft;
  const operation = parsed.operation
    ?? (typeof embedded?.operation === "string" ? embedded.operation : "OPERATION_READ");
  const candidateFiles = parsed.files ?? (Array.isArray(embedded?.files) ? embedded.files : undefined);
  const validatedFiles = z.array(explainDraftFileSchema).min(1).safeParse(candidateFiles);
  if (!validatedFiles.success) {
    throw new HttpError(400, "Function files are required to explain a draft", "FUNCTION_FILES_REQUIRED");
  }
  const parameters = Array.isArray(parsed.parameters)
    ? parsed.parameters
    : (Array.isArray(embedded?.parameters) ? embedded.parameters : []);
  const returnDef = embedded?.returnDef && typeof embedded.returnDef === "object" && !Array.isArray(embedded.returnDef)
    ? embedded.returnDef as Record<string, unknown>
    : null;
  const columnLabels = parsed.columnLabels ?? (returnDef?.columnLabels && typeof returnDef.columnLabels === "object" && !Array.isArray(returnDef.columnLabels)
    ? returnDef.columnLabels
    : undefined);
  return {
    operation,
    files: validatedFiles.data,
    parameters,
    ...(columnLabels !== undefined && columnLabels !== null ? { columnLabels } : {}),
  };
}

/** A read call carries its input as a JSON object; a metric trial reads its draft, parameter values and binding from it. */
function trialInput(call: z.infer<typeof panelReadOperationCallSchema>) {
  return panelReadOperationInputSchema.parse(call.input);
}

/** The owner's answer to a trial; a refusal keeps the owner's reason and code. */
async function trial(host: Host, path: string, body: unknown, refusalCode: string) {
  const envelope = await ownerPost(host, path, body, trialEnvelopeSchema);
  if (!envelope.success) throw new HttpError(422, envelope.message ?? "The owner refused the trial", envelope.code ?? refusalCode);
  return envelope;
}

/**
 * The owner's save body for the chosen target. Submitted fields go with it, so the owner changes only those and keeps
 * every other saved value; without them the values are the whole definition.
 */
function ownerSaveBody(target: PanelOperationTarget, input: Record<string, unknown>) {
  const { values, submittedFields, publicationAccess, explanationRef } = saveInputSchema.parse(input);
  const body: Record<string, unknown> = {
    ...valuesForTarget(target, values),
    ...(submittedFields && { submittedFields }),
    publicationAccess,
    ...(explanationRef !== undefined && { explanationRef }),
  };
  if (body.explanationRef === null || body.explanationRef === "") {
    delete body.explanationRef;
  }
  return body;
}


export const m5ServerOperations = [
  {
    handlerRef: `${METRIC_VIEW}.save`,
    labelKey: "panels.metricView.operations.save",
    kind: "form.save",
    binding: { kind: "PlatformObjectType", id: METRIC_VIEW },
    effect: "write",
    batch: false,
    targetType: METRIC_VIEW,
    targetSchema: metricSaveTarget,
    inputSchema: saveInputSchema,
    resultSchema: savedIdSchema,
    draftInput: (input: Record<string, unknown>) => saveInputSchema.parse(input).values,

    create: true,
    async execute(host: Host, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      return save(host, "/metricView/save", target, ownerSaveBody(target, input), "METRIC_VIEW_SAVE_FAILED", METRIC_VIEW, [METRIC_VIEW, FUNCTION]);
    },
  },
  {
    handlerRef: DELETE_METRIC_VIEW,
    labelKey: "panels.metricView.operations.delete",
    kind: "action",
    binding: { kind: "PlatformOperation", id: DELETE_METRIC_VIEW },
    effect: "write",
    batch: false,
    targetType: METRIC_VIEW,
    targetSchema: metricObjectTarget,
    inputSchema: deleteInputSchema,
    resultSchema: deletedSchema,
    targetInput: "metric",
    targetLabel: (host: Host, target: PanelRecordTarget) => targetLabel(host, target, "/metricView/queryById", "METRIC_VIEW_UNAVAILABLE"),
    inspectImpact: deleteMetricViewImpact,
    availability: refusalRead(METRIC_VIEW, "deleteRefusal"),
    async execute(host: Host, target: PanelOperationTarget): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Delete acts on a selected metric");
      return remove(host, "/metricView/delete", target, "METRIC_VIEW_DELETE_FAILED");
    },
  },
  {
    handlerRef: SET_METRIC_VIEW_STATUS,
    labelKey: "panels.metricView.operations.setStatus",
    kind: "action",
    binding: { kind: "PlatformOperation", id: SET_METRIC_VIEW_STATUS },
    effect: "write",
    batch: true,
    targetType: METRIC_VIEW,
    targetSchema: metricObjectTarget,
    inputSchema: statusInputSchema,
    resultSchema: savedIdSchema,
    targetInput: "metric",
    targetLabel: (host: Host, target: PanelRecordTarget) => targetLabel(host, target, "/metricView/queryById", "METRIC_VIEW_UNAVAILABLE"),
    async execute(host: Host, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("The status change acts on a selected metric");
      return statusOutcome(await changeStatus(host, [target.primaryKey], statusInputSchema.parse(input)), target.primaryKey);
    },
    async executeBatch(host: Host, calls: readonly PanelBatchCalls[number][]): Promise<PanelOperationOutcome> {
      // The owner takes one status and audience per request. Each item receives its own answer.
      const inputs = calls.map(call => statusInputSchema.parse(call.input));
      const keys = inputs.map(input => JSON.stringify(input));
      const answers = new Map<string, StatusAnswer>();
      let unanswered = "";
      for (const key of new Set(keys)) {
        const ids = calls.filter((_, index) => keys[index] === key).map(call => call.target.primaryKey);
        try {
          answers.set(key, await changeStatus(host, ids, inputs[keys.indexOf(key)]!));
        } catch (error) {
          unanswered = error instanceof Error ? error.message : String(error);
          answers.set(key, { whole: { kind: "unknown", message: unanswered } });
        }
      }
      if ([...answers.values()].every(answer => "whole" in answer && answer.whole.kind === "unknown"))
        return { kind: "unknown", message: unanswered };
      // A batch invocation is nonempty, so the items tuple starts with the first call's answer and spreads the rest.
      const [first, ...rest] = calls.map((call, index) => ({
        target: { objectType: call.target.objectType, primaryKey: call.target.primaryKey },
        outcome: statusOutcome(answers.get(keys[index]!)!, call.target.primaryKey),
      }));
      return { kind: "batch", items: [first!, ...rest] };
    },
  },
  {
    handlerRef: `${FUNCTION}.save`,
    labelKey: "panels.function.operations.save",
    kind: "form.save",
    binding: { kind: "PlatformObjectType", id: FUNCTION },
    effect: "write",
    batch: false,
    targetType: FUNCTION,
    targetSchema: functionSaveTarget,
    inputSchema: saveInputSchema,
    resultSchema: savedIdSchema,
    draftInput: (input: Record<string, unknown>) => saveInputSchema.parse(input).values,

    create: true,
    async execute(host: Host, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      return save(host, "/function/save", target, ownerSaveBody(target, input), "FUNCTION_SAVE_FAILED", FUNCTION, [FUNCTION]);
    },
  },
  {
    handlerRef: DELETE_FUNCTION,
    labelKey: "panels.function.operations.delete",
    kind: "action",
    binding: { kind: "PlatformOperation", id: DELETE_FUNCTION },
    effect: "write",
    batch: false,
    targetType: FUNCTION,
    targetSchema: functionObjectTarget,
    inputSchema: deleteInputSchema,
    resultSchema: deletedSchema,
    targetInput: "function",
    targetLabel: (host: Host, target: PanelRecordTarget) => targetLabel(host, target, "/function/queryById", "FUNCTION_UNAVAILABLE"),
    done: (host, name) => tForLocale(host.locale, "panels.function.deleted", { name }),
    inspectImpact: deleteFunctionImpact,
    availability: refusalRead(FUNCTION, "deleteRefusal"),
    async execute(host: Host, target: PanelOperationTarget): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Delete acts on a selected function");
      return remove(host, "/function/delete", target, "FUNCTION_DELETE_FAILED");
    },
  },
  {
    handlerRef: RE_EXPLAIN_FUNCTION,
    labelKey: "panels.function.operations.reExplain",
    kind: "action",
    binding: { kind: "PlatformOperation", id: RE_EXPLAIN_FUNCTION },
    effect: "write",
    batch: false,
    targetType: FUNCTION,
    targetSchema: functionObjectTarget,
    inputSchema: reExplainInputSchema,
    resultSchema: reExplainResultSchema,
    targetInput: "function",
    targetLabel: (host: Host, target: PanelRecordTarget) => targetLabel(host, target, "/function/queryById", "FUNCTION_UNAVAILABLE"),
    async execute(host: Host, target: PanelOperationTarget, input: Record<string, unknown> = {}): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Re-explain acts on a selected function");
      const { missingOnly } = reExplainInputSchema.parse(input);
      const envelope = await ownerPost(
        host,
        "/function/reExplain",
        { ids: [target.primaryKey], missingOnly: missingOnly ?? false },
        ownerEnvelopeSchema,
      );
      if (!envelope.success) return ownerWriteFailure(envelope, "FUNCTION_RE_EXPLAIN_FAILED", "The owner could not re-explain the function");
      let job = reExplainResultSchema.parse(envelope.data);
      const startedAt = Date.now();
      while (job.status === "running") {
        if (Date.now() - startedAt >= reExplainPollOptions.timeoutMs) {
          throw new HttpError(504, "Function re-explanation timed out", "FUNCTION_REEXPLAIN_TIMEOUT");
        }
        await delay(reExplainPollOptions.intervalMs);
        const statusEnvelope = await ownerGet(
          host,
          `/function/reExplain/${encodeURIComponent(job.jobId)}`,
          ownerEnvelopeSchema,
        );
        if (!statusEnvelope.success) {
          throw new HttpError(
            502,
            statusEnvelope.message ?? "Failed to read re-explain job status",
            "FUNCTION_REEXPLAIN_FAILED",
          );
        }
        job = reExplainResultSchema.parse(statusEnvelope.data);
      }
      const failures = job.failures ?? [];
      const targetFailure = failures.find((entry) => entry.id === target.primaryKey) ?? failures[0];
      if (targetFailure || (job.failed ?? 0) > 0 || job.status === "failed") {
        throw new HttpError(
          422,
          targetFailure?.message || "The owner failed to re-explain the function",
          "FUNCTION_REEXPLAIN_FAILED",
        );
      }
      if (job.status === "interrupted" && (job.succeeded ?? 0) === 0) {
        throw new HttpError(
          409,
          "Function re-explanation was interrupted before completion",
          "FUNCTION_REEXPLAIN_INTERRUPTED",
        );
      }
      const data = runtimeJsonObjectSchema.parse(job);
      return {
        kind: "success",
        data,
        affected: affected(FUNCTION, target.primaryKey, [FUNCTION, METRIC_VIEW]),
      };
    },
  },
  {
    handlerRef: EXPLAIN_FUNCTION_DRAFT,
    labelKey: "panels.function.operations.explainDraft",
    binding: { kind: "PlatformOperation", id: EXPLAIN_FUNCTION_DRAFT },
    kind: "action",
    effect: "read",
    batch: false,
    target: { source: "draft" },
    targetSchema: functionExplainTarget,
    inputSchema: panelReadOperationInputSchema,
    resultSchema: jsonResultSchema,
    async execute(host: Host, call: z.infer<typeof panelReadOperationCallSchema>) {
      const body = explainDraftBody(call);
      const envelope = await trial(host, "/function/explainDraft", body, "FUNCTION_EXPLAIN_DRAFT_REFUSED");
      return {
        kind: "json" as const,
        value: runtimeJsonValueSchema.parse(envelope.data ?? null),
      };
    },
  },
  {
    handlerRef: TEST_METRIC_VIEW,
    labelKey: "panels.metricView.operations.test",
    binding: { kind: "PlatformOperation", id: TEST_METRIC_VIEW },
    kind: "action",
    effect: "read",
    batch: false,
    target: { source: "draft" },
    targetSchema: metricTrialTarget,
    inputSchema: panelReadOperationInputSchema,
    resultSchema: markdownResultSchema,
    async execute(host: Host, call: z.infer<typeof panelReadOperationCallSchema>) {
      const { draft, parameters } = trialInput(call);
      const envelope = await trial(host, "/metricView/test", withParameterValues(draft, parameters), "METRIC_VIEW_TEST_REFUSED");
      return { kind: "markdown" as const, markdown: testedContentSchema.parse(envelope.data).md };
    },
  },
  {
    handlerRef: TEST_EXECUTE_METRIC_VIEW,
    labelKey: "panels.metricView.operations.testExecute",
    binding: { kind: "PlatformOperation", id: TEST_EXECUTE_METRIC_VIEW },
    kind: "action",
    effect: "read",
    batch: false,
    target: { source: "draft" },
    targetSchema: metricTrialTarget,
    inputSchema: panelReadOperationInputSchema,
    resultSchema: jsonResultSchema,
    async execute(host: Host, call: z.infer<typeof panelReadOperationCallSchema>) {
      const { draft, parameters, bindingId } = trialInput(call);
      const envelope = await trial(host, "/metricView/testExecute",
        { metricView: draft, param: parameters, ...(bindingId ? { bindingId } : {}) }, "METRIC_VIEW_TEST_EXECUTE_REFUSED");
      // A truncated run is a partial result: the reader sees that it is, and why, beside the rows.
      return {
        kind: "json" as const,
        value: runtimeJsonValueSchema.parse(envelope.data ?? null),
        ...(envelope.truncated
          ? { truncation: { rowLimit: envelope.rowLimit ?? null, hint: envelope.truncationHint ?? null } }
          : {}),
      };
    },
  },
] satisfies readonly PanelServerOperation[];
