import { z } from "zod";
import type { AgentHostRunSnapshot, AgentHostSessionHistory } from "./agent-host";
import type { RuntimeCursor, RuntimeEventEnvelope } from "./agent-runtime-events";
import {
  runtimeIdSchema,
  runtimeJsonValueSchema,
  runtimeKeySchema,
  runtimeSequenceSchema,
  runtimeTimestampSchema,
  sessionOriginSchema,
} from "./agent-runtime-values";

/*
 * RuntimeClient already validates canonical runtime messages, run snapshots and stream events with the runtime-owned
 * schemas. Those schema modules cannot be imported for value evaluation here without routing owner assembly back
 * through the platform catalogue, so the wire schemas below validate this read's envelope, position and privacy
 * invariants while type-only imports keep the canonical public types visible instead of copied.
 */
/** The runtime-owned run position carried by this read. The workbench neither renumbers nor reassigns it. */
export const agentSessionRunPositionSchema = z.object({
  runId: runtimeIdSchema,
  streamId: runtimeIdSchema,
  seq: runtimeSequenceSchema,
}).strict();
export type AgentSessionRunPosition = RuntimeCursor;

function isSystemMessage(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { role?: unknown }).role === "system");
}

function rejectSystem(value: unknown, ctx: z.RefinementCtx, path: (string | number)[]) {
  if (isSystemMessage(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "Private system messages are not part of the session read model" });
  }
}

/** Message bodies are validated by the runtime at its service boundary; this owner shape carries only their public record envelope. */
export const agentSessionMessageRecordSchema = z.object({
  id: runtimeIdSchema,
  runId: runtimeIdSchema.nullable(),
  messageSeq: runtimeSequenceSchema,
  contextSeq: runtimeSequenceSchema.nullable(),
  message: runtimeJsonValueSchema,
}).strict().superRefine((record, ctx) => rejectSystem(record.message, ctx, ["message"]));

const agentQuestionOptionSchema = z.object({
  label: runtimeKeySchema,
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
}).strict();
export const agentSessionQuestionOptionsSchema = z.array(agentQuestionOptionSchema).min(1)
  .refine(options => options.filter(option => option.isDefault).length === 1, "Exactly one option must be the default");

export const agentSessionPendingQuestionSchema = z.object({
  requestId: runtimeIdSchema,
  source: z.object({
    session: z.object({ providerId: runtimeKeySchema, sessionId: runtimeIdSchema }).strict(),
    runId: runtimeIdSchema,
  }).strict(),
  message: z.string(),
  defaultAssumption: z.string(),
  options: agentSessionQuestionOptionsSchema.optional(),
}).strict();

const presentationValues = {
  outcome: runtimeJsonValueSchema.optional(),
  details: z.array(runtimeJsonValueSchema).optional(),
  usageUpdate: runtimeJsonValueSchema.nullable().optional(),
};

export const agentSessionRunValueSchema = z.object({
  id: runtimeIdSchema,
  sessionId: runtimeIdSchema,
  status: z.enum(["running", "stopped"]),
  stopReason: z.enum(["stop", "length", "toolUse", "error", "aborted"]).nullable(),
  errorMessage: z.string().nullable(),
  answerMessageId: runtimeIdSchema.nullable(),
  workspaceCommit: z.string().nullable(),
  createdAt: runtimeTimestampSchema,
  finishedAt: runtimeTimestampSchema.nullable(),
  resolvedSkills: z.array(runtimeJsonValueSchema),
  executionUserId: runtimeKeySchema.nullable().optional(),
  ...presentationValues,
}).strict();

export const agentSessionRunStatusSchema = z.object({
  id: runtimeIdSchema,
  status: z.enum(["running", "stopped"]),
  stopReason: z.enum(["stop", "length", "toolUse", "error", "aborted"]).nullable(),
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
const runSnapshotWireSchema = z.object({
  run: agentSessionRunValueSchema,
  cursor: agentSessionRunPositionSchema,
  messages: z.array(agentSessionMessageRecordSchema),
  pendingQuestions: z.array(agentSessionPendingQuestionSchema),
  pendingMessages: z.array(z.object({ id: runtimeIdSchema, message: runtimeJsonValueSchema }).strict()),
  toolExecutions: z.array(runtimeJsonValueSchema),
  artifacts: z.array(runtimeJsonValueSchema),
  ...presentationValues,
}).strict().superRefine((snapshot, ctx) => {
  if (snapshot.run.id !== snapshot.cursor.runId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cursor", "runId"], message: "A run snapshot position names the same run as the snapshot" });
  }
  snapshot.pendingMessages.forEach((record, index) => rejectSystem(record.message, ctx, ["pendingMessages", index, "message"]));
});
export const agentSessionRunSnapshotValueSchema = runSnapshotWireSchema as unknown as z.ZodType<AgentHostRunSnapshot>;

export const agentSessionHistoryPageSchema = z.object({
  olderCursor: z.string().nullable(),
  nextCursor: z.string().nullable(),
  throughCursor: z.string(),
  messageSeq: runtimeSequenceSchema,
}).strict();

/** One authorized history page; the tail page also carries the latest run snapshot and its resumable position. */
const historyWireSchema = z.object({
  session: agentSessionSessionValueSchema,
  messages: z.array(agentSessionMessageRecordSchema),
  pendingQuestions: z.array(agentSessionPendingQuestionSchema),
  runs: z.array(agentSessionRunValueSchema),
  latestRun: agentSessionRunSnapshotValueSchema.nullable(),
  page: agentSessionHistoryPageSchema,
}).strict().superRefine((history, ctx) => {
  if (!history.latestRun) return;
  if (history.session.latestRun?.id !== history.latestRun.run.id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["session", "latestRun", "id"], message: "The tail history snapshot is for the session's latest run" });
  }
});
export const agentSessionHistoryValueSchema = historyWireSchema as unknown as z.ZodType<AgentHostSessionHistory>;

/** Public run envelopes keep the runtime's own cursor; filtered private events can leave sequence gaps. */
const runEventEnvelopeWireSchema = z.object({
  sessionId: runtimeIdSchema,
  cursor: agentSessionRunPositionSchema,
  timestamp: runtimeTimestampSchema,
  event: runtimeJsonValueSchema,
}).strict().superRefine((envelope, ctx) => {
  const event = envelope.event;
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  const type = (event as { type?: unknown }).type;
  if (type === "message_start" || type === "message_end" || type === "turn_end") {
    rejectSystem((event as { message?: unknown }).message, ctx, ["event", "message"]);
  }
  if (type === "agent_end") {
    const messages = (event as { messages?: unknown }).messages;
    if (Array.isArray(messages)) messages.forEach((message, index) => rejectSystem(message, ctx, ["event", "messages", index]));
  }
});
export const agentSessionRunEventEnvelopeSchema = runEventEnvelopeWireSchema as unknown as z.ZodType<RuntimeEventEnvelope>;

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
  meaning: "One authorized page of public session messages with its history cursors; the tail page also carries the latest run snapshot and the runtime cursor from which reply delivery resumes.",
} as const;

export const agentSessionReplyItemShape = {
  id: "platform:AgentSession/ReplyItem",
  schema: agentSessionReplyItemSchema,
  meaning: "One public run event envelope, or an authoritative replacement snapshot after the runtime reports snapshot_required; positions are the runtime's own runId, streamId and seq.",
} as const;

export type AgentSessionHistoryValue = AgentHostSessionHistory;
export type AgentSessionReplyItem = z.infer<typeof agentSessionReplyItemSchema>;
export type AgentSessionRunSnapshotValue = AgentHostRunSnapshot;
