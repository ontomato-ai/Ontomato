import { z } from "zod";
import { runtimeMessageRecordSchema } from "./agent-runtime";
import { agentRefSchema, agentSessionRefSchema, agentExecutionRefSchema, agentNotificationSchema, agentPendingQuestionSchema } from "./agent-channel";
import {
  agentTaskCardFieldsSchema, agentTaskErrorSchema, agentTaskStatusSchema, qualityResultSchema,
  qualityTaskFieldsSchema, sessionPreparationFailureSchema, sessionQueuedRunSchema,
} from "./agent-task-results";
export { agentTaskStatusSchema, agentTaskErrorSchema, agentTaskRootSchema, qualityResultSchema } from "./agent-task-results";
import { runtimeIdSchema, runtimeTimestampSchema } from "./agent-runtime-values";

/**
 * Work in a conversation: agent executions under the reply that delegated them, and quality checks under the reply that
 * cited the checked outputs. Each projection is read from its existing owner; nothing here is stored as a task.
 */
const id = runtimeIdSchema;
/** A task's own agent run, readable while and after it runs; none before the run was admitted, or for a job. */
export const agentTaskProcessSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inline"), runtimeSessionId: id, runtimeRunId: id }).strict(),
  z.object({ mode: z.literal("page"), href: z.string().min(1) }).strict(),
  z.object({ mode: z.literal("none") }).strict(),
]);
export const qualityTaskSchema = qualityTaskFieldsSchema.extend({
  process: z.object({ mode: z.literal("none") }).strict(),
});
export const channelAgentTaskSchema = agentTaskCardFieldsSchema.extend({
  requestedBy: agentExecutionRefSchema,
  agentRef: agentRefSchema, sessionRef: agentSessionRefSchema, runId: id,
  process: agentTaskProcessSchema,
  results: z.array(z.object({ kind: z.string(), href: z.string(), title: z.string() }).strict()),
});
export const agentTaskSchema = z.discriminatedUnion("kind", [qualityTaskSchema,channelAgentTaskSchema]);
export const agentTasksSnapshotSchema = z.object({
  sessionId: id,
  tasks: z.array(agentTaskSchema),
  /** Authoritative human questions, also while the conversation has no active run. */
  pendingQuestions: z.array(agentPendingQuestionSchema).optional(),
  qualityResults: z.array(qualityResultSchema),
  notifications: z.array(runtimeMessageRecordSchema.extend({ message: agentNotificationSchema })).optional(),
  /** Failed preparations have no run; the intent owns this diagnostic, never a synthetic user message. */
  preparationFailures: z.array(sessionPreparationFailureSchema.extend({ createdAt: runtimeTimestampSchema })).optional(),
  /** Runs accepted and waiting in the session queue before starting (`status === "starting"`). */
  queuedRuns: z.array(sessionQueuedRunSchema.extend({ createdAt: runtimeTimestampSchema })).optional(),
}).strict();
/**
 * One `event: tasks` frame of a session's task stream: always the complete snapshot. `settled` says nothing will change
 * until the conversation's next input. Keep the stream open while human questions are pending.
 */
export const agentTasksFrameSchema = agentTasksSnapshotSchema.extend({
  type: z.literal("tasks_snapshot"),
  settled: z.boolean(),
}).strict();

export type AgentTaskStatus = z.infer<typeof agentTaskStatusSchema>;
export type AgentTaskError = z.infer<typeof agentTaskErrorSchema>;
export type QualityTask = z.infer<typeof qualityTaskSchema>;
export type AgentTask = z.infer<typeof agentTaskSchema>;
export type QualityResult = z.infer<typeof qualityResultSchema>;
export type AgentTasksSnapshot = z.infer<typeof agentTasksSnapshotSchema>;
export type AgentTasksFrame = z.infer<typeof agentTasksFrameSchema>;

export type ChannelAgentTask = z.infer<typeof channelAgentTaskSchema>;
