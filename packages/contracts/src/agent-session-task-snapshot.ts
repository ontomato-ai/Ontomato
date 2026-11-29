import { z } from "zod";
import {
  agentTaskCardFieldsSchema, qualityResultSchema, qualityTaskFieldsSchema,
  sessionPreparationFailureSchema, sessionQueuedRunSchema,
} from "./agent-task-results";
import { runtimeIdSchema } from "./agent-runtime-values";

export const agentSessionTaskPageHrefSchema = z.string().regex(
  /^\/(?!\/)[^\\\s\p{Cc}]*$/u,
  "Expected a site-relative task page link",
);

const agentTaskCardSchema = agentTaskCardFieldsSchema.extend({
  process: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("inline") }).strict(),
    z.object({ mode: z.literal("page"), href: agentSessionTaskPageHrefSchema }).strict(),
    z.object({ mode: z.literal("none") }).strict(),
  ]),
});

const qualityReviewCardSchema = qualityTaskFieldsSchema.pick({
  kind: true, id: true, root: true, status: true, error: true, checks: true,
}).extend({
  result: qualityResultSchema.pick({ score: true, summary: true, conclusion: true, fittedQuestion: true }).nullable(),
});

export const agentSessionTaskSnapshotSchema = z.object({
  sessionId: runtimeIdSchema,
  tasks: z.array(z.discriminatedUnion("kind", [agentTaskCardSchema, qualityReviewCardSchema])),
  queuedRuns: z.array(sessionQueuedRunSchema),
  preparationFailures: z.array(sessionPreparationFailureSchema),
}).strict();

export type AgentSessionTaskSnapshot = z.infer<typeof agentSessionTaskSnapshotSchema>;

export const agentSessionTaskSnapshotShape = {
  id: "platform:AgentSession/TaskSnapshot",
  schema: agentSessionTaskSnapshotSchema,
  meaning: "The current session's delegated task and quality review cards, queued inputs and preparation failures, replaced together when the session's work changes.",
} as const;
