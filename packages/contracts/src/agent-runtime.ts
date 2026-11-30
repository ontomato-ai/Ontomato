import { agentRunContextSchema, agentAuthoritySchema, agentPendingQuestionSchema, agentExecutionActorRefSchema, agentRefSchema } from "./agent-channel";
import { workspaceCommitSchema } from "./workspaces";
import { serviceLogCorrelationSchema } from "./service-logging";
import { z } from "zod";
import { modelSelectionSchema } from "./model-settings";
import { codeLimitsSchema } from "./agent-runtime-code";
import { runtimeMcpRefSchema } from "./agent-runtime-mcp";
import { runtimeArtifactSchema } from "./agent-runtime-artifacts";
import { runtimeBusinessCallbacksSchema } from "./agent-runtime-business-callbacks";
import { runtimePresentationCallbackSchema } from "./agent-presentation";
import {
  runtimeToolExecutionSchema,
  runtimeUsageUpdateSchema,
} from "./agent-runtime-events";
import { runtimeRunDetailSchema } from "./agent-runtime-details";
import {
  runtimeMessageSchema,
  runtimeSettledMessageSchema,
  runtimeRunInputSchema,
} from "./agent-runtime-messages";
import {
  runtimeRegisteredSkillSchema,
  runtimeSkillVersionSchema,
} from "./agent-runtime-skills";
import {
  runtimeCursorSchema,
  runtimeIdSchema,
  runtimeJsonValueSchema,
  runtimeKeySchema,
  runtimeRunStatusSchema,
  runtimeStopReasonSchema,
  runtimeSequenceSchema,
  runtimeTimestampSchema,
} from "./agent-runtime-values";

/** Lowercase HTTP header names after transport normalization. No caller-supplied host ID. */
export const runtimeServiceHeadersSchema = z.object({
  authorization: z.string().regex(/^Bearer \S+$/),
  "x-correlation-id": serviceLogCorrelationSchema,
});
export const runtimeRequestHeadersSchema = runtimeServiceHeadersSchema.extend({
  "x-domain-id": runtimeKeySchema,
});
/** On session/run/call creation, the key is the resource UUID chosen before admission. */
export const runtimeAdmissionHeadersSchema = runtimeRequestHeadersSchema.extend(
  {
    "idempotency-key": runtimeIdSchema,
  },
);

/** Hosts send a complete non-secret definition on every run; model IDs are domain-local. */
export const runtimeAgentDefinitionSchema = z
  .object({
    agentId: runtimeKeySchema.optional(),
    engine: runtimeKeySchema.optional(),
    systemPrompt: z.string(),
    context: z.string().optional(),
    modelId: modelSelectionSchema.shape.modelId,
    reasoningLevel: modelSelectionSchema.shape.reasoningLevel,
    skills: z.array(runtimeSkillVersionSchema),
    sandbox: z.object({ limits: codeLimitsSchema }).strict(),
    // Optional loop protection, counted per run: the run stops as aborted with the reason once the
    // total exceeds maxCalls, or once maxSameShape calls share a tool name and digit-free arguments.
    toolCallPolicy: z
      .object({
        maxCalls: z.number().int().positive(),
        maxSameShape: z.number().int().positive(),
      })
      .strict()
      .optional(),
    externalMcp: z.array(runtimeMcpRefSchema),
    delegationTargets: z.array(agentRefSchema).nullable().optional(),
  })
  .strict();

/** Stored definitions predate the engine's ownership of context compaction. */
export const storedRuntimeAgentDefinitionSchema = z.preprocess(value => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const { compaction: _legacyCompaction, ...definition } = value as Record<string, unknown>;
  return definition;
}, runtimeAgentDefinitionSchema);

export const runtimeCreateSessionRequestSchema = z.object({ workspaceId: runtimeIdSchema.optional() }).strict();
export const runtimeStartRunRequestSchema = z
  .object({
    language: runtimeKeySchema,
    definition: runtimeAgentDefinitionSchema,
    input: runtimeRunInputSchema,
    channel: agentRunContextSchema.optional(),
    authority: agentAuthoritySchema.optional(),
    executionActor: agentExecutionActorRefSchema.nullable().optional(),
    presentationCallback: runtimePresentationCallbackSchema.optional(),
    /** Run-scoped Workbench capabilities kept outside the engine process. */
    businessCallbacks: runtimeBusinessCallbacksSchema.optional(),
  })
  .strict();

export const runtimeSessionSchema = z
  .object({
    id: runtimeIdSchema,
    domainId: runtimeKeySchema,
    workspaceId: runtimeIdSchema.nullable().optional(),
    activeRunId: runtimeIdSchema.nullable(),
    latestRunId: runtimeIdSchema.nullable(),
    createdAt: runtimeTimestampSchema,
    updatedAt: runtimeTimestampSchema,
  })
  .strict();
const runtimeRunFields = {
  id: runtimeIdSchema,
  sessionId: runtimeIdSchema,
  domainId: runtimeKeySchema,
  status: runtimeRunStatusSchema,
  correlationId: runtimeKeySchema,
  language: runtimeKeySchema,
  createdAt: runtimeTimestampSchema,
  finishedAt: runtimeTimestampSchema.nullable(),
  stopReason: runtimeStopReasonSchema.nullable(),
  errorMessage: z.string().nullable(),
  /**
   * The run's final answer message, set when the run stops: on a normal stop, its last model assistant message
   * when that message has text and no tool call; otherwise null. Every other message is process.
   */
  answerMessageId: runtimeIdSchema.nullable(),
  /** Commit created by this run, never the workspace HEAD from another run. */
  workspaceCommit: workspaceCommitSchema.nullable(),
  channel: agentRunContextSchema.optional(),
  executionUserId: runtimeKeySchema.nullable().optional(),
  resolvedSkills: z.array(runtimeRegisteredSkillSchema),
  /** Legacy run snapshots may contain redacted environment metadata. */
  environment: z.object({
    values: z.record(z.string()),
    secretNames: z.array(z.string()),
  }).optional(),
};
export const runtimeRunSchema = z
  .object({
    ...runtimeRunFields,
    definition: runtimeAgentDefinitionSchema,
  })
  .strict()
  .refine(
    (run) => (run.status === "running") === (run.finishedAt === null),
    "Only running runs have no finishedAt timestamp",
  );
/** Conversation read model shared by runtime history and application hosts. */
export const runtimeRunViewSchema = z.object({
  id: runtimeRunFields.id,
  sessionId: runtimeRunFields.sessionId,
  status: runtimeRunFields.status,
  stopReason: runtimeRunFields.stopReason,
  errorMessage: runtimeRunFields.errorMessage,
  answerMessageId: runtimeRunFields.answerMessageId,
  workspaceCommit: runtimeRunFields.workspaceCommit,
  createdAt: runtimeRunFields.createdAt,
  finishedAt: runtimeRunFields.finishedAt,
  resolvedSkills: runtimeRunFields.resolvedSkills,
  executionUserId: runtimeRunFields.executionUserId,
}).strict();
export type RuntimeRunView = z.infer<typeof runtimeRunViewSchema>;
export const runtimeRunPresentationSchema = z.object({
  outcome: runtimeJsonValueSchema.optional(),
  details: z.array(z.object({
    detail: runtimeRunDetailSchema,
    timestamp: z.number(),
  }).strict()).optional(),
  usageUpdate: runtimeUsageUpdateSchema.nullable().optional(),
}).strict();
export type RuntimeRunPresentation = z.infer<typeof runtimeRunPresentationSchema>;
export const runtimeAdmissionResponseSchema = z
  .object({
    run: runtimeRunSchema,
    // True means the same committed admission was returned, never another execution.
    replayed: z.boolean(),
  })
  .strict();
export const runtimeCreateSessionResponseSchema = z
  .object({
    session: runtimeSessionSchema,
    replayed: z.boolean(),
  })
  .strict();

/** Inputs receive an ID and sequence on receipt; runId stays null until a safe consumption boundary. */
export const runtimeMessageRecordSchema = z
  .object({
    id: runtimeIdSchema,
    runId: runtimeIdSchema.nullable(),
    messageSeq: runtimeSequenceSchema,
    contextSeq: runtimeSequenceSchema.nullable(),
    message: runtimeSettledMessageSchema,
  })
  .strict();
export const runtimeRunSnapshotSchema = z
  .object({
    run: runtimeRunSchema,
    cursor: runtimeCursorSchema,
    messages: z.array(runtimeMessageRecordSchema),
    pendingQuestions: z.array(agentPendingQuestionSchema),
    // Latest full live partials through cursor, not deltas to append to settled messages.
    pendingMessages: z.array(
      z.object({ id: runtimeIdSchema, message: runtimeMessageSchema }).strict(),
    ),
    toolExecutions: z.array(runtimeToolExecutionSchema),
    artifacts: z.array(runtimeArtifactSchema),
    ...runtimeRunPresentationSchema.shape,
  })
  .strict();
export const runtimeSessionSnapshotSchema = z
  .object({
    session: runtimeSessionSchema,
    // Includes settled messages of the active run; merge using message IDs, never array offsets.
    messages: z.array(runtimeMessageRecordSchema),
    pendingQuestions: z.array(agentPendingQuestionSchema),
    latestRun: runtimeRunSnapshotSchema.nullable(),
  })
  .strict();
/** Lightweight status reads exclude messages, definitions, artifacts and error text. */
export const runtimeSessionStatusSchema = z
  .object({
    session: runtimeSessionSchema,
    latestRun: z
      .object({
        id: runtimeIdSchema,
        status: runtimeRunStatusSchema,
        stopReason: runtimeStopReasonSchema.nullable(),
        delegatedRunning: z.boolean().optional(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const runtimeSessionStatusesRequestSchema = z
  .object({
    sessionIds: z.array(runtimeIdSchema),
  })
  .strict();
export const runtimeSessionStatusesResponseSchema = z
  .object({
    // Same order as sessionIds; any missing/inaccessible session rejects the entire request.
    sessions: z.array(runtimeSessionStatusSchema),
  })
  .strict();
export const runtimeRunMessagesRequestSchema = z
  .object({
    runIds: z.array(runtimeIdSchema),
  })
  .strict();
export const runtimeRunMessagesResponseSchema = z
  .object({
    // Same order as runIds; any missing/inaccessible run rejects the entire request.
    runs: z.array(z.object({
      runId: runtimeIdSchema,
      messages: z.array(runtimeMessageRecordSchema),
    }).strict()),
  })
  .strict();
export type RuntimeRunMessages = z.infer<typeof runtimeRunMessagesResponseSchema>["runs"];
/** Without waitFor the current state is returned at once; with it, at stop or after timeoutMs. */
export const runtimeRunStatusQuerySchema = z
  .object({
    waitFor: z.literal("stopped").optional(),
    timeoutMs: z.coerce.number().int().min(0).max(60000).optional(),
  })
  .strict();
export const runtimeRunStatusResponseSchema = z
  .object({ run: runtimeRunViewSchema })
  .strict();
export type RuntimeRunStatusQuery = z.infer<typeof runtimeRunStatusQuerySchema>;
export const runtimeEventSubscriptionSchema = z
  .object({
    afterSeq: runtimeSequenceSchema,
    streamId: runtimeIdSchema,
  })
  .strict();
export const runtimeCancelRequestSchema = z.object({}).strict();
export const runtimeCancelResponseSchema = z
  .object({ run: runtimeRunSchema })
  .strict()
  .refine(
    ({ run }) => run.status !== "running",
    "Cancellation responds after the run settles",
  );

export type RuntimeAgentDefinition = z.infer<
  typeof runtimeAgentDefinitionSchema
>;
export type RuntimeCreateSessionRequest = z.infer<
  typeof runtimeCreateSessionRequestSchema
>;
export type RuntimeCreateSessionResponse = z.infer<
  typeof runtimeCreateSessionResponseSchema
>;
export type RuntimeStartRunRequest = z.infer<
  typeof runtimeStartRunRequestSchema
>;
export type RuntimeSession = z.infer<typeof runtimeSessionSchema>;
export type RuntimeRun = z.infer<typeof runtimeRunSchema>;
export type RuntimeRunSnapshot = z.infer<typeof runtimeRunSnapshotSchema>;
export type RuntimeSessionSnapshot = z.infer<
  typeof runtimeSessionSnapshotSchema
>;
export type RuntimeAdmissionResponse = z.infer<
  typeof runtimeAdmissionResponseSchema
>;
export type RuntimeRegisteredSkill = z.infer<
  typeof runtimeRegisteredSkillSchema
>;
export type RuntimeCancelResponse = z.infer<typeof runtimeCancelResponseSchema>;

export type RuntimeSessionStatus = z.infer<typeof runtimeSessionStatusSchema>;
export type RuntimeSessionStatusesRequest = z.infer<
  typeof runtimeSessionStatusesRequestSchema
>;
export type RuntimeSessionStatusesResponse = z.infer<
  typeof runtimeSessionStatusesResponseSchema
>;

export type RuntimeMessageRecord = z.infer<typeof runtimeMessageRecordSchema>;
