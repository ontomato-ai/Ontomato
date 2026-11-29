import { z } from "zod";
import { agentTasksSnapshotSchema, channelAgentTaskSchema, qualityTaskSchema } from "./agent-tasks";
import { qualityResultSchema } from "./agent-task-results";

export const agentSessionTaskPageHrefSchema = z.string().regex(
  /^\/(?!\/)[^\\\s\p{Cc}]*$/u,
  "Expected a site-relative task page link",
);

const agentTaskCardSchema = channelAgentTaskSchema.pick({
  kind: true, id: true, root: true, parentTaskId: true, createdAt: true,
  agentName: true, title: true, status: true, error: true,
}).extend({
  process: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("inline") }).strict(),
    z.object({ mode: z.literal("page"), href: agentSessionTaskPageHrefSchema }).strict(),
    z.object({ mode: z.literal("none") }).strict(),
  ]),
});

const qualityReviewCardSchema = qualityTaskSchema.pick({
  kind: true, id: true, root: true, status: true, error: true, checks: true,
}).extend({
  result: qualityResultSchema.pick({ score: true, summary: true, conclusion: true, fittedQuestion: true }).nullable(),
});

export const agentSessionTaskSnapshotSchema = agentTasksSnapshotSchema.pick({ sessionId: true }).extend({
  tasks: z.array(z.discriminatedUnion("kind", [agentTaskCardSchema, qualityReviewCardSchema])),
  queuedRuns: z.array(agentTasksSnapshotSchema.shape.queuedRuns.unwrap().element.pick({ runId: true, inputIds: true })),
  preparationFailures: z.array(agentTasksSnapshotSchema.shape.preparationFailures.unwrap().element.pick({
    runId: true, inputId: true, error: true,
  })),
});

export type AgentSessionTaskSnapshot = z.infer<typeof agentSessionTaskSnapshotSchema>;

export const agentSessionTaskSnapshotShape = {
  id: "platform:AgentSession/TaskSnapshot",
  schema: agentSessionTaskSnapshotSchema,
  meaning: "The current session's delegated task and quality review cards, queued inputs and preparation failures, replaced together when the session's work changes.",
} as const;
