import { z } from "zod";
import {
  agentSessionTaskPageHrefSchema,
  agentSessionTaskSnapshotSchema,
  type AgentSessionTaskSnapshot,
} from "@ontomato/contracts/agent-session-task-snapshot";
import { agentTasksFrameSchema, type AgentTasksSnapshot } from "@ontomato/contracts/agent-tasks";
import { readSseFrames, RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { HttpError } from "../../utils/errors";
import {
  continuousErrorResponse,
  type RegisteredContinuousReadSink,
  type RegisteredDataReadContext,
} from "../product-panels/registered-data-read";
import type { ProductOwner } from "../product-governance/service-authentication";
import { assistantStore } from "./store";

function projectTaskSnapshot(snapshot: AgentTasksSnapshot): AgentSessionTaskSnapshot {
  return {
    sessionId: snapshot.sessionId,
    tasks: snapshot.tasks.map(task => {
      const { id, root, parentTaskId, status, error } = task;
      if (task.kind === "quality") {
        return {
          kind: "quality", id, root, parentTaskId, status, error, checks: task.checks,
          result: snapshot.qualityResults.find(result => result.taskId === id) ?? null,
        };
      }
      const { createdAt, agentName, title, process } = task;
      const displayProcess = process.mode === "page" && agentSessionTaskPageHrefSchema.safeParse(process.href).success
        ? { mode: process.mode, href: process.href }
        : { mode: process.mode === "inline" ? "inline" as const : "none" as const };
      return { kind: "agent", id, root, parentTaskId, status, error, createdAt, agentName, title, process: displayProcess };
    }),
    queuedRuns: snapshot.queuedRuns ?? [],
    preparationFailures: snapshot.preparationFailures ?? [],
  };
}

export async function readAgentSessionTaskSnapshot(owner: ProductOwner, sessionId: string) {
  const { assistantService } = await import("./service");
  return projectTaskSnapshot((await assistantService.tasks(sessionId, owner)).snapshot);
}

function selectedSession({ selection }: RegisteredDataReadContext): string {
  if (!selection.primaryKey) throw new HttpError(400, "Select an agent session before observing its tasks", "PANEL_SELECTION_REQUIRED");
  return selection.primaryKey;
}

export async function admitAgentSessionTaskSnapshot(context: RegisteredDataReadContext) {
  await assistantStore.session(selectedSession(context), context.owner);
}

const taskStreamFrameSchema = z.union([z.object({ type: z.literal("ready") }).strict(), agentTasksFrameSchema]);

async function deliverTaskSnapshots(
  sessionId: string,
  owner: ProductOwner,
  sink: RegisteredContinuousReadSink,
  signal: AbortSignal,
) {
  const { assistantService } = await import("./service");
  signal.throwIfAborted();
  const upstream = await new RuntimeClient(owner.domainId, undefined, owner.userId)
    .channelStream(`/v1/channel/sessions/${sessionId}/events`, signal);
  await readSseFrames(upstream, value => taskStreamFrameSchema.parse(value), async frame => {
    if (frame.type === "ready" || signal.aborted) return;
    const { snapshot } = await assistantService.tasks(sessionId, owner, frame);
    if (!signal.aborted) {
      // A task update can also signal a change to facts read through session history.
      sink.value({ status: "ready", value: agentSessionTaskSnapshotSchema.parse(projectTaskSnapshot(snapshot)) });
    }
  }, signal);
}

export function openAgentSessionTaskSnapshot(
  context: RegisteredDataReadContext,
  _position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  const sessionId = selectedSession(context);
  const controller = new AbortController();
  const { signal } = controller;
  void deliverTaskSnapshots(sessionId, context.owner, sink, signal).then(() => {
    if (!signal.aborted) sink.end({ status: "error", message: "Agent session task stream closed" });
  }, error => {
    if (!signal.aborted) sink.end(continuousErrorResponse(error));
  });
  return () => controller.abort();
}
