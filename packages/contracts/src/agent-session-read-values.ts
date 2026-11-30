import { z } from "zod";
import { runtimeArtifactSchema } from "./agent-runtime-artifacts";
import {
  runtimeRunDetailCategorySchema,
  runtimeRunDetailSchema,
  runtimeRunDetailScopeSchema,
} from "./agent-runtime-details";
import {
  agentQuestionOptionsSchema,
  runtimeCursorSchema,
  runtimeIdSchema,
  runtimeKeySchema,
  runtimeRunStatusSchema,
  runtimeSequenceSchema,
  runtimeStopReasonSchema,
  runtimeTimestampSchema,
  sessionOriginSchema,
} from "./agent-runtime-values";

/** The runtime-owned run position carried by this read. The workbench neither renumbers nor reassigns it. */
export const agentSessionRunPositionSchema = runtimeCursorSchema;
export type AgentSessionRunPosition = z.infer<typeof agentSessionRunPositionSchema>;

export const agentSessionUsageCountSchema = z.object({
  input: runtimeSequenceSchema,
  output: runtimeSequenceSchema,
  cacheRead: runtimeSequenceSchema,
  cacheWrite: runtimeSequenceSchema,
  reasoning: runtimeSequenceSchema.optional(),
  totalTokens: runtimeSequenceSchema,
}).strict();
export type AgentSessionUsageCount = z.infer<typeof agentSessionUsageCountSchema>;
const timestampMsSchema = runtimeSequenceSchema;
const visibleTextSchema = z.object({ type: z.literal("text"), text: z.string() }).strict();
const visibleImageSchema = z.object({
  type: z.literal("image"),
  data: z.string(),
  mimeType: runtimeKeySchema,
}).strict();
const visibleThinkingSchema = z.object({ type: z.literal("thinking"), thinking: z.string() }).strict();
const toolActivitySchema = z.enum(["read", "write", "edit", "run", "skill", "other", "schema", "values", "query", "knowledge", "dataset", "compute"]);
const toolPreparingBlockSchema = z.object({ type: z.literal("toolPreparing") }).strict();
/** Tool input is the same display text the former page showed; it is not admitted as structured arguments. */
const visibleToolCallSchema = z.object({
  type: z.literal("toolCall"),
  id: runtimeKeySchema,
  name: runtimeKeySchema,
  activity: toolActivitySchema,
  text: z.string(),
  skill: runtimeKeySchema.nullable(),
  input: z.string(),
}).strict();

const messageSourceSchema = z.union([
  z.object({
    session: z.object({ providerId: runtimeKeySchema, sessionId: runtimeIdSchema }).strict(),
    runId: runtimeIdSchema,
  }).strict(),
  z.object({ kind: z.enum(["external", "user"]) }).strict(),
]);

const agentSessionAssistantMessageSchema = z.object({
  role: z.literal("assistant"),
  content: z.array(z.union([visibleTextSchema, visibleThinkingSchema, toolPreparingBlockSchema, visibleToolCallSchema])),
  phase: z.enum(["process", "answer"]).optional(),
  usageCounts: agentSessionUsageCountSchema.optional(),
  stopReason: z.enum(["pending", "stop", "length", "toolUse", "error", "aborted"]),
  errorMessage: z.string().optional(),
  timestamp: timestampMsSchema,
  durationMs: z.number().nonnegative().finite().optional(),
}).strict();

export const agentSessionMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(z.union([visibleTextSchema, visibleImageSchema]))]),
    timestamp: timestampMsSchema,
  }).strict(),
  agentSessionAssistantMessageSchema,
  z.object({
    role: z.literal("notification"),
    kind: z.enum(["agent-message", "agent-result", "agent-question", "agent-answer"]),
    source: messageSourceSchema,
    replyTo: runtimeIdSchema.optional(),
    selectedOption: z.number().int().nonnegative().optional(),
    answerId: runtimeIdSchema.optional(),
    defaultAssumption: z.string().optional(),
    options: agentQuestionOptionsSchema.optional(),
    outcome: z.enum(["completed", "failed", "cancelled"]).optional(),
    content: z.string(),
    timestamp: timestampMsSchema,
  }).strict(),
]);
export type AgentSessionMessage = z.infer<typeof agentSessionMessageSchema>;

export const agentSessionMessageRecordSchema = z.object({
  id: runtimeIdSchema,
  runId: runtimeIdSchema.nullable(),
  messageSeq: runtimeSequenceSchema,
  contextSeq: runtimeSequenceSchema.nullable(),
  message: agentSessionMessageSchema,
}).strict();
export type AgentSessionMessageRecord = z.infer<typeof agentSessionMessageRecordSchema>;

export const agentSessionPendingMessageSchema = z.object({
  id: runtimeIdSchema,
  message: agentSessionMessageSchema,
}).strict();

export const agentSessionPendingQuestionSchema = z.object({
  requestId: runtimeIdSchema,
  source: z.object({
    session: z.object({ providerId: runtimeKeySchema, sessionId: runtimeIdSchema }).strict(),
    runId: runtimeIdSchema,
  }).strict(),
  message: z.string(),
  defaultAssumption: z.string(),
  options: agentQuestionOptionsSchema.optional(),
}).strict();
export type AgentSessionPendingQuestion = z.infer<typeof agentSessionPendingQuestionSchema>;

export const agentSessionUsageSchema = z.object({
  counts: agentSessionUsageCountSchema,
  /** One display-ready number for the most recent call; its per-kind breakdown stays inside the owner. */
  lastCallTokens: runtimeSequenceSchema.optional(),
}).strict();
export type AgentSessionUsage = z.infer<typeof agentSessionUsageSchema>;

const knownDetailCategory = (category: string) => runtimeRunDetailCategorySchema.safeParse(category).success;
const otherProcessDetailSchema = z.object({
  key: runtimeKeySchema,
  text: z.string().min(1),
  ref: z.string().min(1).nullable(),
  scope: runtimeRunDetailScopeSchema,
  category: z.string().min(1).refine(category => !knownDetailCategory(category), "Known process categories use their declared fields"),
}).strip();
/** Known categories keep the runtime's validated display shape; future categories keep only their common display facts. */
export const agentSessionProcessDetailSchema = z.union([runtimeRunDetailSchema, otherProcessDetailSchema]);
export type AgentSessionProcessDetail = z.infer<typeof agentSessionProcessDetailSchema>;

const processBase = {
  key: runtimeKeySchema,
  runId: runtimeIdSchema,
  /** Display order assigned by the session owner from the runtime order; it is not a run-event sequence. */
  order: runtimeSequenceSchema,
};
const toolProcessEntrySchema = z.object({
  ...processBase,
  kind: z.literal("tool"),
  toolCallId: runtimeKeySchema,
  toolName: runtimeKeySchema,
  activity: toolActivitySchema,
  text: z.string(),
  skill: runtimeKeySchema.nullable(),
  status: z.enum(["running", "completed", "failed", "unknown"]),
  input: z.string(),
  output: z.string(),
}).strict();
const detailProcessEntrySchema = z.object({
  ...processBase,
  kind: z.literal("detail"),
  /** When this detail first appeared, in milliseconds since the epoch. */
  timestamp: timestampMsSchema.optional(),
  detail: agentSessionProcessDetailSchema,
}).strict();
const inputProcessEntrySchema = z.object({
  ...processBase,
  kind: z.literal("input"),
  messageId: runtimeIdSchema,
  text: z.string(),
  replyTo: runtimeIdSchema.optional(),
  question: z.string().optional(),
}).strict();

export const agentSessionProcessEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    ...processBase,
    kind: z.literal("note"),
    messageId: runtimeIdSchema,
    text: z.string(),
    final: z.boolean(),
  }).strict(),
  z.object({
    ...processBase,
    kind: z.literal("thinking"),
    messageId: runtimeIdSchema,
    text: z.string(),
    status: z.enum(["streaming", "done"]),
  }).strict(),
  z.object({
    ...processBase, kind: z.literal("toolPreparing"), messageId: runtimeIdSchema, contentIndex: runtimeSequenceSchema,
  }).strict(),
  toolProcessEntrySchema,
  detailProcessEntrySchema,
  inputProcessEntrySchema,
]);
export type AgentSessionProcessEntry = z.infer<typeof agentSessionProcessEntrySchema>;

export const agentSessionRunStateSchema = z.object({
  id: runtimeIdSchema,
  status: runtimeRunStatusSchema,
  stopReason: runtimeStopReasonSchema.nullable(),
  errorMessage: z.string().nullable(),
  answerMessageId: runtimeIdSchema.nullable(),
  workspaceCommit: z.string().nullable(),
  createdAt: runtimeTimestampSchema,
  finishedAt: runtimeTimestampSchema.nullable(),
}).strict();

export const agentSessionRunValueSchema = agentSessionRunStateSchema.extend({
  usageReport: agentSessionUsageSchema.optional(),
  process: z.array(agentSessionProcessEntrySchema),
}).strict();
export type AgentSessionRunValue = z.infer<typeof agentSessionRunValueSchema>;

export const agentSessionRunStatusSchema = z.object({
  id: runtimeIdSchema,
  status: runtimeRunStatusSchema,
  stopReason: runtimeStopReasonSchema.nullable(),
  delegatedRunning: z.boolean().optional(),
}).strict();

export const agentSessionSessionValueSchema = z.object({
  id: runtimeIdSchema,
  agentId: runtimeIdSchema,
  applicationId: z.string().nullable(),
  title: z.string(),
  workspaceId: runtimeIdSchema.nullable().optional(),
  createdAt: runtimeTimestampSchema,
  updatedAt: runtimeTimestampSchema,
  latestRun: agentSessionRunStatusSchema.nullable(),
  origin: sessionOriginSchema.optional(),
}).strict();

/** The authoritative cut of one run. Snapshots replace the volatile partial state at exactly `position`. */
export const agentSessionRunSnapshotValueSchema = z.object({
  run: agentSessionRunValueSchema,
  cursor: agentSessionRunPositionSchema,
  messages: z.array(agentSessionMessageRecordSchema),
  pendingQuestions: z.array(agentSessionPendingQuestionSchema),
  pendingMessages: z.array(agentSessionPendingMessageSchema),
  artifacts: z.array(runtimeArtifactSchema),
}).strict().superRefine((snapshot, ctx) => {
  if (snapshot.run.id !== snapshot.cursor.runId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cursor", "runId"], message: "A run snapshot position names the same run as the snapshot" });
  }
});
export type AgentSessionRunSnapshotValue = z.infer<typeof agentSessionRunSnapshotValueSchema>;

export const agentSessionHistoryPageSchema = z.object({
  olderCursor: z.string().nullable(),
  nextCursor: z.string().nullable(),
  throughCursor: z.string(),
  messageSeq: runtimeSequenceSchema,
}).strict();

/** One authorized history page; the tail page also carries the latest run snapshot and its resumable position. */
export const agentSessionHistoryValueSchema = z.object({
  session: agentSessionSessionValueSchema,
  messages: z.array(agentSessionMessageRecordSchema),
  pendingQuestions: z.array(agentSessionPendingQuestionSchema),
  runs: z.array(agentSessionRunValueSchema),
  latestRun: agentSessionRunSnapshotValueSchema.nullable(),
  /** Opaque initial position for reply on a running tail page. Pass this string back unchanged. */
  replyPosition: z.string().min(1).nullable(),
  page: agentSessionHistoryPageSchema,
}).strict().superRefine((history, ctx) => {
  if (!history.latestRun) return;
  if (history.session.latestRun?.id !== history.latestRun.run.id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["session", "latestRun", "id"], message: "The tail history snapshot is for the session's latest run" });
  }
});
export type AgentSessionHistoryValue = z.infer<typeof agentSessionHistoryValueSchema>;

export const agentSessionPublicEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run_started") }).strict(),
  z.object({
    type: z.literal("input_received"),
    messageId: runtimeIdSchema,
    messageSeq: runtimeSequenceSchema,
    message: agentSessionMessageSchema,
  }).strict(),
  z.object({
    type: z.literal("message_start"),
    messageId: runtimeIdSchema,
    message: agentSessionMessageSchema,
  }).strict(),
  z.object({
    type: z.literal("message_content_changed"),
    messageId: runtimeIdSchema,
    contentIndex: runtimeSequenceSchema,
    contentKind: z.enum(["text", "thinking"]),
    delta: z.string(),
  }).strict(),
  z.object({
    type: z.literal("message_end"),
    messageId: runtimeIdSchema,
    messageSeq: runtimeSequenceSchema,
    contextSeq: runtimeSequenceSchema.nullable(),
    message: agentSessionMessageSchema,
  }).strict(),
  z.object({
    type: z.literal("pending_questions_changed"),
    pendingQuestions: z.array(agentSessionPendingQuestionSchema),
  }).strict(),
  z.object({
    type: z.literal("tool_preparing"), messageId: runtimeIdSchema, contentIndex: runtimeSequenceSchema,
  }).strict(),
  z.object({ type: z.literal("process_started"), entry: toolProcessEntrySchema.omit({ order: true, output: true }) }).strict(),
  z.object({
    type: z.literal("process_changed"),
    entry: z.discriminatedUnion("kind", [
      toolProcessEntrySchema.omit({ order: true }).partial({
        toolName: true, activity: true, text: true, skill: true, input: true, output: true,
      }),
      detailProcessEntrySchema.omit({ order: true }),
    ]),
  }).strict(),
  z.object({ type: z.literal("artifact_registered"), artifact: runtimeArtifactSchema }).strict(),
  z.object({ type: z.literal("usage_updated"), usage: agentSessionUsageSchema }).strict(),
  z.object({
    type: z.literal("agent_end"),
    status: z.literal("stopped"),
    stopReason: runtimeStopReasonSchema,
    errorMessage: z.string().nullable(),
    answerMessageId: runtimeIdSchema.nullable(),
    workspaceCommit: z.string().nullable(),
  }).strict(),
]);
export type AgentSessionPublicEvent = z.infer<typeof agentSessionPublicEventSchema>;

/** Public run envelopes keep the runtime's own cursor; filtered private or internal events can leave sequence gaps. */
export const agentSessionRunEventEnvelopeSchema = z.object({
  sessionId: runtimeIdSchema,
  cursor: agentSessionRunPositionSchema,
  timestamp: runtimeTimestampSchema,
  event: agentSessionPublicEventSchema,
}).strict();
export type AgentSessionRunEventEnvelope = z.infer<typeof agentSessionRunEventEnvelopeSchema>;

export const agentSessionReplyItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    snapshot: agentSessionRunSnapshotValueSchema,
  }).strict(),
  z.object({
    type: z.literal("event"),
    envelope: agentSessionRunEventEnvelopeSchema,
  }).strict(),
]);
export type AgentSessionReplyItem = z.infer<typeof agentSessionReplyItemSchema>;

const taskProcessAssistantMessageSchema = agentSessionAssistantMessageSchema.omit({
  usageCounts: true, errorMessage: true, durationMs: true,
});
export type AgentSessionTaskProcessAssistantMessage = z.infer<typeof taskProcessAssistantMessageSchema>;

/** A child run's display cut. Delegation instructions, provider coordinates and shell-only data stay with the owner. */
const agentSessionTaskProcessSnapshotSchema = z.object({
  run: agentSessionRunValueSchema.pick({ id: true, status: true, stopReason: true, answerMessageId: true, process: true }),
  cursor: agentSessionRunPositionSchema,
  messages: z.array(agentSessionMessageRecordSchema.extend({ message: taskProcessAssistantMessageSchema })),
  pendingMessages: z.array(agentSessionPendingMessageSchema.extend({ message: taskProcessAssistantMessageSchema })),
}).strict().superRefine((snapshot, ctx) => {
  if (snapshot.run.id !== snapshot.cursor.runId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cursor", "runId"], message: "A task process position names the same run as the snapshot" });
  }
});
export type AgentSessionTaskProcessSnapshot = z.infer<typeof agentSessionTaskProcessSnapshotSchema>;

const taskProcessSharedEventSchema = agentSessionPublicEventSchema.refine(event =>
  event.type === "run_started" || event.type === "message_content_changed" || event.type === "tool_preparing"
  || event.type === "process_started" || event.type === "process_changed");

const agentSessionTaskProcessEventSchema = z.union([
  taskProcessSharedEventSchema,
  z.object({
    type: z.literal("message_start"), messageId: runtimeIdSchema, message: taskProcessAssistantMessageSchema,
  }).strict(),
  z.object({
    type: z.literal("message_end"), messageId: runtimeIdSchema, messageSeq: runtimeSequenceSchema,
    contextSeq: runtimeSequenceSchema.nullable(), message: taskProcessAssistantMessageSchema,
  }).strict(),
  z.object({
    type: z.literal("process_changed"), entry: inputProcessEntrySchema.omit({ order: true }),
  }).strict(),
  z.object({
    type: z.literal("agent_end"), status: z.literal("stopped"), stopReason: runtimeStopReasonSchema,
    answerMessageId: runtimeIdSchema.nullable(),
  }).strict(),
]);
export type AgentSessionTaskProcessEvent = z.infer<typeof agentSessionTaskProcessEventSchema>;

export const agentSessionTaskProcessItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), snapshot: agentSessionTaskProcessSnapshotSchema }).strict(),
  z.object({
    type: z.literal("event"),
    envelope: agentSessionRunEventEnvelopeSchema.omit({ sessionId: true }).extend({ event: agentSessionTaskProcessEventSchema }),
  }).strict(),
]);
export type AgentSessionTaskProcessItem = z.infer<typeof agentSessionTaskProcessItemSchema>;

/** Continuous positions are strings on the panel transport; the cursor itself remains the runtime's unmodified identity. */
export function encodeAgentSessionRunPosition(cursor: AgentSessionRunPosition): string {
  return JSON.stringify({ runId: cursor.runId, streamId: cursor.streamId, seq: cursor.seq });
}

export function decodeAgentSessionRunPosition(position: string): AgentSessionRunPosition {
  return agentSessionRunPositionSchema.parse(JSON.parse(position));
}

export const agentSessionHistoryShape = {
  id: "platform:AgentSession/History",
  schema: agentSessionHistoryValueSchema,
  meaning: "One authorized page of public session messages and display facts with its history cursors. A running tail page carries the latest run snapshot and an opaque replyPosition for first observation.",
} as const;

export const agentSessionReplyItemShape = {
  id: "platform:AgentSession/ReplyItem",
  schema: agentSessionReplyItemSchema,
  meaning: "One public generation, display or lifecycle event envelope, or an authoritative replacement snapshot after the runtime reports snapshot_required; positions are the runtime's own runId, streamId and seq.",
} as const;

export const agentSessionRunArtifactsShape = {
  id: "platform:AgentSession/RunArtifacts",
  schema: z.array(runtimeArtifactSchema),
  meaning: "The selected run's complete produced artifact metadata, including repeated paths; an empty list means no artifacts were produced by the time of the read.",
} as const;

export const agentSessionTaskProcessItemShape = {
  id: "platform:AgentSession/TaskProcessItem",
  schema: agentSessionTaskProcessItemSchema,
  meaning: "A delegated task card's authorized child run display snapshot or event, with its runtime position for continuous delivery.",
} as const;
