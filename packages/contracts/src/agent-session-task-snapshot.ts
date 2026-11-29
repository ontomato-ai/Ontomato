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
  kind: true, id: true, root: true, parentTaskId: true, status: true, error: true, checks: true,
}).extend({ result: qualityResultSchema.nullable() });

export const agentSessionTaskSnapshotSchema = agentTasksSnapshotSchema.pick({ sessionId: true }).extend({
  tasks: z.array(z.discriminatedUnion("kind", [agentTaskCardSchema, qualityReviewCardSchema])),
  queuedRuns: agentTasksSnapshotSchema.shape.queuedRuns.unwrap(),
  preparationFailures: agentTasksSnapshotSchema.shape.preparationFailures.unwrap(),
});

export type AgentSessionTaskSnapshot = z.infer<typeof agentSessionTaskSnapshotSchema>;

export const agentSessionTaskSnapshotShape = {
  id: "platform:AgentSession/TaskSnapshot",
  schema: agentSessionTaskSnapshotSchema,
  meaning: "The current session's delegated task and quality review cards, queued inputs and preparation failures, replaced together when the session's work changes.",
} as const;
