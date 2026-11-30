import { z } from "zod";
import { runtimeIdSchema as id,runtimeTimestampSchema } from "./agent-runtime-values";

export const agentTaskStatusSchema = z.enum(["starting", "running", "completed", "failed", "cancelled"]);
/** Why a task did not complete; the owner chooses the code, the message is its own text when it has one. */
export const agentTaskErrorSchema = z.object({ code: z.string().min(1), message: z.string().nullable() }).strict();
/** A completed check's conclusion; a check that did not complete has none, only its task's error. */
export const qualityResultSchema = z.object({
  taskId: id, score: z.number().finite(),
  /** One line for the business user on why the score is what it is; absent for checks settled before it was asked. */
  summary: z.string().nullable(),
  conclusion: z.string(), fittedQuestion: z.string(),
}).strict();

/** The formal outputs one check covers: those its reply cited from one retrieval. */
export const qualityChecksSchema=z.object({ datasets: z.array(z.object({ id, title: z.string().nullable() }).strict()) }).strict();

/** The session and reply under which the task is displayed. */
export const agentTaskRootSchema = z.object({ sessionId: id, runId: id }).strict();
const taskCardBaseSchema = z.object({
  id,
  root: agentTaskRootSchema,
  status: agentTaskStatusSchema,
  error: agentTaskErrorSchema.nullable(),
  parentTaskId: id.nullable(),
  /** Absent for jobs admitted before their start times were kept. */
  createdAt: runtimeTimestampSchema.nullable(),
}).strict();

export const agentTaskCardFieldsSchema = taskCardBaseSchema.extend({
  kind: z.literal("agent"),
  title: z.string(),
  agentName: z.string().min(1),
});

export const qualityTaskFieldsSchema = taskCardBaseSchema.extend({
  kind: z.literal("quality"),
  checks: qualityChecksSchema,
});

export const sessionQueuedRunSchema = z.object({ runId: id, inputIds: z.array(id) }).strict();
export const sessionPreparationFailureSchema = z.object({ runId: id, inputId: id, error: z.string() }).strict();

/**
 * The checks one reply scheduled, as the ontology service projects them. `parentTaskId` names the retriever task
 * that delivered the outputs, null for a metric the assistant ran itself. The reply is settled once no check or
 * candidate job of it still runs.
 */
export const replyQualitySchema=z.object({
  quality: z.array(z.object({
    kind: z.literal("quality"),id,parentTaskId: id.nullable(),status: agentTaskStatusSchema,error: agentTaskErrorSchema.nullable(),createdAt: runtimeTimestampSchema.nullable(),
    process: z.object({mode:z.literal("none")}).strict(),checks: qualityChecksSchema,
  }).strict()),
  qualityResults: z.array(qualityResultSchema),
  settled: z.boolean(),
}).strict();
export const agentFileSchema=z.object({
  id,name:z.string().min(1).refine(name=>!/[\\/\0]/u.test(name) && name!=="." && name!=="..","Expected a file name"),mediaType:z.string().min(1),href:z.string().min(1),
}).strict();
