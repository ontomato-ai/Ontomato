import { functionPackageRecipeSchema } from "./function-package";
import { runtimeStopReasonSchema } from "./agent-runtime-values";
import { z } from "zod";
import { querySubgraphSchema } from "./query-subgraph";
import {
  runtimeJsonValueSchema,
  runtimeJsonObjectSchema,
} from "./agent-runtime-values";

const id = z.string().uuid();
export const fieldSourceSchema = z
  .object({
    key: z.string().min(1),
    className: z.string().min(1),
    attrName: z.string().min(1),
    asGroupBy: z.boolean(),
    statCal: z.boolean(),
  })
  .strict();
export const truncationSchema = z
  .object({
    truncated: z.literal(true),
    rowLimit: z.number().int().positive(),
    truncationHint: z.string().min(1),
  })
  .strict();
const metricRecipeSchema = functionPackageRecipeSchema.extend({
  kind: z.literal("metric"), metricId: z.string(), bindingId: z.string().optional(), revision: z.string(),
  files: functionPackageRecipeSchema.shape.files.optional(),
  columnLabels: functionPackageRecipeSchema.shape.columnLabels.optional(),
  sha256: z.string().optional(),
}).strict();
// Only immutable v1 snapshots may carry the former source-text field.
const historicalRecipeSchema = z.union([
  z.object({ kind: z.literal("python"), code: z.string().min(1), sha256: z.string() }).strict(),
  z.object({ kind: z.literal("dsl"), dsl: runtimeJsonObjectSchema,
    executedCode: z.string().optional(), sha256: z.string().optional() }).strict(),
  z.object({ kind: z.literal("metric"), metricId: z.string(), bindingId: z.string().optional(),
    revision: z.string(), parameters: runtimeJsonObjectSchema,
    executedCode: z.string().optional(), sha256: z.string().optional() }).strict(),
]);
export const recipeSchema = z.union([functionPackageRecipeSchema, metricRecipeSchema, historicalRecipeSchema]);
export const selfCheckSchema = z
  .object({
    scope: z.string(),
    filters: z.string(),
    grain: z.string(),
    denominator: z.string(),
    nullGroups: z.string(),
  })
  .strict();
export const datasetPayloadSchema = z
  .object({
    schema: z.enum(["workbench.dataset.v1", "workbench.dataset.v2"]),
    title: z.string().min(1),
    question: z.string().min(1),
    columns: z.array(
      z
        .object({
          key: z.string(),
          label: z.string(),
          type: z.string().nullable(),
        })
        .strict(),
    ),
    rows: z.array(z.record(runtimeJsonValueSchema)),
    recipe: recipeSchema,
    // Optional only while reading datasets created before the source-analysis cutover.
    sourceAnalysis: querySubgraphSchema.optional(),
    outKeyRefs: z.array(fieldSourceSchema).optional(),
    truncation: truncationSchema.nullable(),
    assumptions: z.array(z.string()),
    decisionIds: z.array(id),
    selfCheck: selfCheckSchema.nullable(),
    execution: z.object({ receiptId: id, executedAt: z.string() }).strict(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const { recipe } = data;
    const legacy = recipe.kind === "dsl" || recipe.kind === "python" || "executedCode" in recipe;
    if (data.schema === "workbench.dataset.v2" ? legacy : recipe.kind === "files" || "files" in recipe)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Recipe does not match the dataset version" });
    if (recipe.kind === "files" && !data.sourceAnalysis)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "File recipes require source analysis" });
    const keys = data.columns.map((c) => c.key).sort(),
      sources = data.sourceAnalysis ? data.sourceAnalysis.nodes.filter((n) => n.kind === "output").map((n) => n.key).sort() : (data.outKeyRefs ?? []).map((c) => c.key).sort();
    if (
      new Set(keys).size !== keys.length ||
      (data.sourceAnalysis && JSON.stringify(data.sourceAnalysis.nodes
        .filter((n) => n.kind === "output").map((n) => n.key).sort()) !== JSON.stringify(keys)) ||
      JSON.stringify(keys) !== JSON.stringify(sources) ||
      data.rows.some(
        (row) =>
          JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(keys),
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Dataset row, column and source keys must match exactly",
      });
  });
export function datasetSourceClasses(payload: DatasetPayload): string[] {
  if (payload.sourceAnalysis)
    return payload.sourceAnalysis.nodes.flatMap(node => node.kind === "class" ? [node.className] : []);
  if (payload.schema === "workbench.dataset.v1")
    return (payload.outKeyRefs ?? []).flatMap(ref => ref.className ? [ref.className] : []);
  return [];
}

export const retrievalInputSchema = z
  .object({
    question: z.string().trim().min(1),
    timeoutSeconds: z.number().int().min(1).max(600).optional(),
    userQuotes: z.array(z.string()).default([]),
    classNames: z.array(z.string()).optional(),
    previousDatasetIds: z.array(id).default([]),
    interaction: z.enum(["resumable", "non_interactive"]).default("resumable"),
  })
  .strict();
const retrievalRunStateSchema = z.object({
  status: z.enum(["running", "stopped"]), stopReason: runtimeStopReasonSchema.nullable(), errorMessage: z.string().nullable(),
});
export const retrievalDeliverySchema = z.object({
  cursor: z.number().int().positive(), runId: id,
  data: z.object({
    answer: z.string(), run: retrievalRunStateSchema.nullable(), error: z.string().optional(),
    runtimeSessionId: id.optional(), runtimeRunId: id.optional(),
    datasets: z.array(z.object({ id, sha256: z.string(), title: z.string(), rowCount: z.number().int().nonnegative(),
      truncation: truncationSchema.nullable() })),
  }),
});
export const retrievalSnapshotSchema = z.object({
  retrieverPending: z.boolean().optional(),
  admissionError: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  /** Delivered formal outputs; a metric run's only datasets, since it has no runtime files. */
  outputIds: z.array(id),
  id,
  revision: z.number().int(),
  runtimeSessionId: id.nullable(),
  runtimeRunId: id.nullable(),
  run: z
    .object({
      status: z.enum(["running", "stopped"]),
      stopReason: runtimeStopReasonSchema.nullable(),
      errorMessage: z.string().nullable(),
    })
    .nullable(),
  /** Delivery cursor, independent of the runtime event stream's streamId/seq. */
  cursor: z.number().int().nonnegative(),
  deliveries: z.array(retrievalDeliverySchema),
  datasetArtifactIds: z.array(id),
  decisionRevision: z.number().int(),
});
export const retrievalAnswersSchema = z
  .object({
    timeoutSeconds: z.number().int().min(1).max(600).optional(),
    expectedRunId: id,
    expectedDecisionRevision: z.number().int().nonnegative(),
    message: z.string().trim().min(1),
  })
  .strict();
/** The retriever submits its own query logic; a metric delivery is a separate host entrance. */
export const submissionRecipeSchema = functionPackageRecipeSchema.omit({ filesSha256: true, executionInputSha256: true });
export const prepareDatasetSchema = z
  .object({
    recipe: submissionRecipeSchema,
    sourceAnalysis: querySubgraphSchema.optional(),
    title: z.string().min(1),
    question: z.string().min(1).optional(),
    assumptions: z.array(z.string()),
    selfCheck: selfCheckSchema,
    decisionIds: z.array(id).optional(),
  })
  .strict().superRefine((data, context) => {
    if (data.sourceAnalysis) context.addIssue({ code: z.ZodIssueCode.custom, message: "Sources are derived from the query files" });
  });
export type DatasetPayload = z.infer<typeof datasetPayloadSchema>;
function storedV2Recipe(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  const { kind, package: bundle, legacySource, packageSha256, ...recipe } = value as Record<string, unknown>;
  if (kind !== "metric" && kind !== "package") return value;

  const source = bundle ?? legacySource;
  if (recipe.files === undefined && source !== undefined)
    recipe.files = source && typeof source === "object" && "files" in source ? source.files : null;
  // The previous digests covered the entire manifest and used a different execution input.
  if (recipe.filesSha256 === undefined && (source !== undefined || packageSha256 !== undefined))
    delete recipe.executionInputSha256;
  return { ...recipe, kind: kind === "package" ? "files" : kind };
}

/** Decode immutable dataset files into the current read view. */
export function storedDataset(value: unknown): DatasetPayload {
  const current: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete current.metricUses;
  if (current.schema === "workbench.dataset.v2") current.recipe = storedV2Recipe(current.recipe);
  const check = current.selfCheck;
  if (check && typeof check === "object" && "comparisons" in check) {
    const { comparisons: _comparisons, ...rest } = check as Record<string, unknown>;
    current.selfCheck = rest;
  }
  return datasetPayloadSchema.parse(current);
}
export type RetrievalInput = z.infer<typeof retrievalInputSchema>;
export type RetrievalSnapshot = z.infer<typeof retrievalSnapshotSchema>;

export const retrievalEvidenceSchema = z.object({ input: retrievalInputSchema, snapshot: retrievalSnapshotSchema }).strict();
export const retrievalCallerInputSchema = z.object({ classNames: z.array(z.string()), continuationIds: z.array(id), deadlineAt: z.string().datetime(), recentUserMessages: z.array(z.string()).default([]) }).strict();
export const retrievalCallerSchema = z.object({ id, closed: z.boolean(), retrievals: z.array(z.object({ retrievalId: id, runId: id }).strict()) }).strict();

export const retrievalCallerAdmissionSchema = z.object({ id, expiresAt: z.string().datetime({ offset: true }) }).strict();
export type RetrievalCallerInput = z.infer<typeof retrievalCallerInputSchema>;

export const retrievalCallerUserQuotesSchema = z.object({ recentUserMessages: z.array(z.string()) }).strict();
