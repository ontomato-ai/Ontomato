import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentHostRunSnapshotSchema } from "@ontomato/contracts/agent-host";
import { runtimeCursorSchema } from "@ontomato/contracts/agent-runtime-values";
import { runtimeStreamFrameSchema, type RuntimeCursor, type RuntimeStreamFrame } from "@ontomato/contracts/agent-runtime-events";

type EventFrame = Extract<RuntimeStreamFrame, { type: "event" }>;
type RecoveryControl = Extract<RuntimeStreamFrame, { type: "snapshot_required" }>;
type TaskBuild = { version: string; sources: Array<{ id: string; revision: string }> };

interface Manifest {
  error?: string;
  before?: TaskBuild;
  after?: TaskBuild;
  child?: { taskId: string; runId: string; streamId: string; initial: RuntimeCursor };
  consume?: { cut: RuntimeCursor; receipt: { status: number }; partial: RuntimeCursor };
  replace?: { S: RuntimeCursor; T: RuntimeCursor; mode: string };
  terminal?: { cursor: RuntimeCursor; status: string; stopReason: string };
  ordinaryCard?: { status: string; markers: string[] };
  compare?: Array<{ label: string; matched: boolean }>;
}

function sameCursor(left: RuntimeCursor, right: RuntimeCursor) {
  return left.runId === right.runId && left.streamId === right.streamId && left.seq === right.seq;
}

export function loadTaskProcessRecording() {
  const root = process.env.ONTOMATO_TASK_PROCESS_PARITY_RECORDING;
  if (!root) throw new Error("Set ONTOMATO_TASK_PROCESS_PARITY_RECORDING to the reviewed 06c child recording directory");
  function json<T>(name: string): T {
    return JSON.parse(readFileSync(resolve(root!, name), "utf8")) as T;
  }
  const manifest = json<Manifest>("manifest.json");
  const { before, after, child, consume, replace, terminal, ordinaryCard, compare } = manifest;
  if (manifest.error || !before?.version || !before.sources?.length || !isDeepStrictEqual(before, after)
      || !child || !consume || !replace || !terminal || !ordinaryCard || !compare) {
    throw new Error(`06c requires the complete reviewed 3010 child recording with stable revisions in ${root}`);
  }
  const selected = json<{
    path: string; parent: string; item: {
      id: string; kind: string; root: { sessionId: string; runId: string };
      process: { mode: string; runtimeRunId: string; runtimeSessionId: string };
    };
  }>("子任务定位.json");
  const { parent: parentSessionId, item: task } = selected;
  const { taskId, runId, streamId } = child;
  const childPath = `/api/assistant/sessions/${parentSessionId}/tasks/${taskId}/process`;
  if (selected.path !== childPath || task.kind !== "agent" || task.id !== taskId || task.root.sessionId !== parentSessionId
    || task.process.mode !== "inline" || task.process.runtimeRunId !== runId || task.root.runId === runId) {
    throw new Error("06c requires the one authorized inline child selected from the real parent task response");
  }
  function snapshot(name: string, expected: RuntimeCursor) {
    const { path, status, body } = json<{ path: string; status: number; body: unknown }>(name);
    const result = agentHostRunSnapshotSchema.parse(body);
    if (path !== childPath || status !== 200 || result.run.id !== runId || result.run.sessionId !== task.process.runtimeSessionId
      || result.cursor.runId !== runId || result.cursor.streamId !== streamId || !sameCursor(result.cursor, runtimeCursorSchema.parse(expected))) {
      throw new Error(`The child snapshot source, identity or position disagrees with its receipt in ${name}`);
    }
    return result;
  }
  const initial = snapshot("子快照-initial.json", child.initial);
  const final = snapshot("子快照-terminal.json", terminal.cursor);
  if (initial.run.status !== "running" || final.run.status !== "stopped" || final.run.stopReason !== terminal.stopReason) {
    throw new Error("06c needs a real running child cut and the same child's terminal cut");
  }
  function lane(label: string, after: RuntimeCursor) {
    const receipt = json<{ path: string; requested: RuntimeCursor; accepted: { status: number }; kept: unknown[] }>(`receipt-${label}.json`);
    const frames = readFileSync(resolve(root!, `frames-${label}.jsonl`), "utf8").trim().split("\n")
      .map(line => runtimeStreamFrameSchema.parse(JSON.parse(line)));
    const events = frames.filter((frame): frame is EventFrame => frame.type === "event");
    const controls = frames.filter((frame): frame is RecoveryControl => frame.type === "snapshot_required");
    let previous = after.seq;
    const wrongPosition = events.some(({ envelope }) => {
      const { cursor, sessionId } = envelope;
      const invalid = cursor.runId !== runId || cursor.streamId !== streamId || sessionId !== initial.run.sessionId || cursor.seq <= previous;
      previous = cursor.seq;
      return invalid;
    });
    const requested = receipt.requested;
    // The browser event bridge receives the child stream and sequence. The route supplies the child run identity.
    if (!sameCursor(requested, after) || new URL(receipt.path, "http://recording.invalid").pathname !== `${childPath}/events`
      || receipt.accepted.status !== 204 || receipt.kept.length !== frames.length || wrongPosition || controls.some(control => control.runId !== runId)) {
      throw new Error(`Wrong source, position or retained count for child stream ${label}`);
    }
    return { events, controls };
  }
  const continuous = lane("continuous", initial.cursor).events;
  const partialFrame = continuous.find(frame => sameCursor(frame.envelope.cursor, consume.partial));
  const partialEvent = partialFrame?.envelope.event;
  if (!partialFrame || partialEvent?.type !== "tool_execution_update" || !partialEvent.partialResult.text
    || ordinaryCard.status !== "running" || !ordinaryCard.markers.some(marker => partialEvent.partialResult.text.includes(marker))) {
    throw new Error("The retained real child partial-output frame must match the original running card observation");
  }
  const end = continuous.at(-1);
  if (!end || end.envelope.event.type !== "agent_end" || !sameCursor(end.envelope.cursor, final.cursor)) {
    throw new Error("The uninterrupted child stream must reach the recorded terminal snapshot");
  }
  const consumed = lane("consume", initial.cursor).events;
  const consumedPrefix = continuous.filter(frame => frame.envelope.cursor.seq <= consume.cut.seq);
  if (consume.receipt.status !== 204 || !consumed.at(-1) || !sameCursor(consumed.at(-1)!.envelope.cursor, consume.cut)
    || !isDeepStrictEqual(consumed, consumedPrefix)) {
    throw new Error("The actual detached child prefix must stop at the same consumed position as the uninterrupted observation");
  }
  function suffix(label: string, cut: RuntimeCursor) {
    const { events } = lane(label, cut);
    const expected = continuous.filter(frame => frame.envelope.cursor.seq > cut.seq);
    if (!compare!.some(row => row.label === label && row.matched) || !events.length || !isDeepStrictEqual(events, expected)) {
      throw new Error(`The recorded ${label} suffix disagrees with the uninterrupted child stream after seq ${cut.seq}`);
    }
    return events;
  }
  const reconnect = { cursor: consume.cut, prefix: consumed, suffix: suffix("resumed", consume.cut) };
  const replacements = {
    S: snapshot("子快照-替换S.json", replace.S),
    T: snapshot("子快照-部分输出后T.json", replace.T),
  };
  const openingInputIds = initial.messages.filter(row => row.message.role === "user").map(row => row.id);
  return {
    origin: before, parentSessionId, taskId, initial, final, reconnect, openingInputIds,
    partial: { cursor: partialFrame.envelope.cursor, text: partialEvent.partialResult.text, toolCallId: partialEvent.toolCallId },
    replacement(label: "S" | "T") {
      const reference = replacements[label];
      if (reference.run.status !== "running" || !reference.toolExecutions.some(tool => tool.status === "running")) {
        throw new Error(`The genuine ${label} child snapshot must contain the running tool`);
      }
      const control: RecoveryControl = { type: "snapshot_required", runId, reason: "buffer_lost" };
      return {
        snapshot: reference, control, prefix: continuous.filter(frame => frame.envelope.cursor.seq <= reference.cursor.seq),
        suffix: suffix(`replace${label}`, reference.cursor), mode: replace!.mode,
      };
    },
  };
}

export type TaskProcessRecording = ReturnType<typeof loadTaskProcessRecording>;
