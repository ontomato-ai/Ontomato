import { decodeAgentSessionRunPosition, encodeAgentSessionRunPosition, type AgentSessionRunPosition } from "@ontomato/contracts/agent-session-read-values";
import { readRuntimeFrames } from "../../infrastructure/agent-runtime/client";
import { HttpError } from "../../utils/errors";
import {
  continuousErrorResponse,
  type RegisteredContinuousReadSink,
  type RegisteredDataReadContext,
} from "../product-panels/registered-data-read";
import { projectAgentSessionTaskProcess } from "./session-panel-reads";

function selectedTask(context: RegisteredDataReadContext) {
  const sessionId = context.selection.primaryKey;
  if (!sessionId) throw new HttpError(400, "Select an agent session before observing its task process", "PANEL_SELECTION_REQUIRED");
  return { sessionId, taskId: context.params.taskId as string };
}

function invalidPosition(): never {
  throw new HttpError(400, "Agent session task process position is invalid", "AGENT_SESSION_RUN_POSITION_INVALID");
}

function resumePosition(position: string | number | undefined): AgentSessionRunPosition | undefined {
  if (position === undefined) return undefined;
  if (typeof position !== "string") return invalidPosition();
  try {
    return decodeAgentSessionRunPosition(position);
  } catch {
    return invalidPosition();
  }
}

export async function admitAgentSessionTaskProcess(context: RegisteredDataReadContext) {
  const { sessionId, taskId } = selectedTask(context);
  const { assistantService } = await import("./service");
  await assistantService.taskProcess(sessionId, taskId, context.owner);
}

async function deliverTaskProcess(
  { sessionId, taskId }: ReturnType<typeof selectedTask>,
  owner: RegisteredDataReadContext["owner"],
  cursor: AgentSessionRunPosition | undefined,
  sink: RegisteredContinuousReadSink,
  signal: AbortSignal,
) {
  const { assistantService } = await import("./service");
  let boundRun = cursor?.runId;
  let boundSession: string | undefined;
  for (;;) {
    if (signal.aborted) return;
    const { client, process } = await assistantService.taskProcess(sessionId, taskId, owner);
    if (signal.aborted) return;
    const { runtimeSessionId, runtimeRunId } = process;
    if (boundRun !== undefined && boundRun !== runtimeRunId) invalidPosition();
    if (boundSession !== undefined && boundSession !== runtimeSessionId) {
      throw new HttpError(404, "Task process not found", "NOT_FOUND");
    }
    boundRun = runtimeRunId;
    boundSession = runtimeSessionId;

    // The authoritative cut is also needed on resume to keep pre-reply inputs private during replay.
    const raw = await client.run(runtimeSessionId, runtimeRunId);
    if (signal.aborted) return;
    if (raw.run.id !== runtimeRunId || raw.run.sessionId !== runtimeSessionId || raw.cursor.runId !== runtimeRunId) {
      throw new HttpError(502, "The task process snapshot does not belong to the authorized run", "PANEL_READ_OWNER_RESPONSE_INVALID");
    }
    const { snapshot, eventOf } = projectAgentSessionTaskProcess(raw);
    if (cursor && cursor.streamId === snapshot.cursor.streamId && cursor.seq > snapshot.cursor.seq) invalidPosition();
    if (!cursor || cursor.streamId !== snapshot.cursor.streamId || snapshot.run.status === "stopped") {
      cursor = snapshot.cursor;
      sink.append([{ type: "snapshot", snapshot }], encodeAgentSessionRunPosition(cursor));
    }
    if (snapshot.run.status === "stopped" || signal.aborted) return;

    let current = cursor;
    let replace = false;
    let ended = false;
    const stream = new AbortController();
    const upstreamSignal = AbortSignal.any([signal, stream.signal]);
    const upstream = await client.events(runtimeSessionId, runtimeRunId, current, upstreamSignal);
    await readRuntimeFrames(upstream, async frame => {
      if (upstreamSignal.aborted) return;
      if (frame.type === "snapshot_required") {
        if (frame.runId !== runtimeRunId) {
          throw new HttpError(502, "The task process replacement does not belong to the authorized run", "PANEL_READ_OWNER_RESPONSE_INVALID");
        }
        replace = true;
        stream.abort();
        return;
      }
      const envelope = frame.envelope;
      if (envelope.sessionId !== runtimeSessionId || envelope.cursor.runId !== runtimeRunId
        || envelope.cursor.streamId !== current.streamId || envelope.cursor.seq <= current.seq) {
        throw new HttpError(502, "The task process event does not follow the authorized position", "PANEL_READ_OWNER_RESPONSE_INVALID");
      }
      current = envelope.cursor;
      const event = eventOf(envelope);
      if (event) sink.append([{ type: "event", envelope: { cursor: current, timestamp: envelope.timestamp, event } }],
        encodeAgentSessionRunPosition(current));
      if (envelope.event.type === "agent_end") {
        ended = true;
        stream.abort();
      }
    }, upstreamSignal);
    if (ended || signal.aborted) return;
    if (!replace) throw new Error("Agent session task process stream closed");
    cursor = undefined;
  }
}

export function openAgentSessionTaskProcess(
  context: RegisteredDataReadContext,
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  const selected = selectedTask(context);
  const cursor = resumePosition(position);
  const controller = new AbortController();
  const { signal } = controller;
  // The consumer applies the terminal item, then queues release so the bridge can acknowledge it first.
  void deliverTaskProcess(selected, context.owner, cursor, sink, signal).catch(error => {
    if (!signal.aborted) sink.end(continuousErrorResponse(error));
  });
  return () => controller.abort();
}
