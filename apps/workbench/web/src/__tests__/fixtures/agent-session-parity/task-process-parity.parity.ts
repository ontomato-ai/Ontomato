import { createApp, defineComponent, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import type { AgentHostRunSnapshot } from "@ontomato/contracts/agent-host";
import type { RuntimeCursor, RuntimeStreamFrame } from "@ontomato/contracts/agent-runtime-events";
import {
  agentSessionTaskProcessItemSchema, decodeAgentSessionRunPosition, type AgentSessionTaskProcessSnapshot,
} from "@ontomato/contracts/agent-session-read-values";
import { AGENT_SESSION, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { createAgentHostClient } from "../../../../../../../packages/agent-shell-ui/src/host";
import { useTaskProcess } from "../../../../../../../packages/agent-shell-ui/src/useTaskProcess";
import { registeredTaskResponse, type ResponseItem } from "../../../../../../../packages/agent-shell-ui/src/view";
import { createAgentSessionReadState } from "../../../../../../../packages/apps-sdk/src/chat/session-read";
import { agentSessionDataReadRegistrations } from "../../../../../../../packages/workbench-server/src/services/product-panels/agent-session-panel";
import type { RegisteredContinuousReadSink, RegisteredDataReadContext } from "../../../../../../../packages/workbench-server/src/services/product-panels/registered-data-read";
import { loadTaskProcessRecording, type TaskProcessRecording } from "./task-process-recording";
import { visibleTaskCard } from "./task-process-visible";

const source = vi.hoisted(() => ({ taskProcess: vi.fn(), session: vi.fn() }));
vi.mock("../../../../../../../packages/workbench-server/src/services/assistant/service", () => ({
  assistantService: { taskProcess: source.taskProcess },
}));
vi.mock("../../../../../../../packages/workbench-server/src/services/assistant/store", () => ({
  assistantStore: { session: source.session },
}));
vi.mock("../../../../../../../packages/workbench-server/src/services/platform-home/service", () => ({
  favoriteTargetKey: vi.fn(), isFavoriteTarget: vi.fn(), readFavoriteKeySet: vi.fn(),
}));

type EventFrame = Extract<RuntimeStreamFrame, { type: "event" }>;
type EndResponse = Parameters<RegisteredContinuousReadSink["end"]>[0];

function openTaskReader(snapshot: AgentSessionTaskProcessSnapshot) {
  return createAgentSessionReadState(snapshot);
}

type Reader = ReturnType<typeof openTaskReader>;

function eventPipe() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  return {
    response: new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    push(frames: readonly RuntimeStreamFrame[]) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    },
    finish() { controller.close(); },
  };
}

function originalSurface(recording: TaskProcessRecording, supplied: readonly AgentHostRunSnapshot[]) {
  const { parentSessionId, taskId, initial } = recording;
  const path = `/sessions/${encodeURIComponent(parentSessionId)}/tasks/${encodeURIComponent(taskId)}/process`;
  const requests: Array<{ after: Pick<RuntimeCursor, "seq" | "streamId">; pipe: ReturnType<typeof eventPipe> }> = [];
  const received: RuntimeCursor[] = [];
  let reads = 0;
  const client = createAgentHostClient({
    tasks: true,
    async request(url) {
      if (url === path) {
        const snapshot = supplied[reads++];
        if (!snapshot) throw new Error("Original card made an unplanned process GET");
        return Response.json(snapshot);
      }
      const target = new URL(url, "http://recording.invalid");
      expect(target.pathname).toBe(`${path}/events`);
      const pipe = eventPipe();
      requests.push({ after: { seq: Number(target.searchParams.get("afterSeq")), streamId: target.searchParams.get("streamId")! }, pipe });
      return pipe.response;
    },
    onEvent: (_session, envelope) => received.push(envelope.cursor),
  });
  const response = shallowRef<ResponseItem | null>(null);
  const root = document.createElement("div");
  const app = createApp(defineComponent({
    setup() {
      const task = useTaskProcess(client.tasks!, parentSessionId, taskId, initial.cursor.runId);
      return () => { response.value = task.response.value; return null; };
    },
  }));
  app.mount(root);
  return {
    view: () => visibleTaskCard(response.value),
    get reads() { return reads; },
    async subscription(index: number, cursor: RuntimeCursor) {
      await vi.waitFor(() => expect(requests).toHaveLength(index + 1));
      expect(requests[index]!.after).toEqual({ seq: cursor.seq, streamId: cursor.streamId });
      return requests[index]!.pipe;
    },
    async consume(pipe: ReturnType<typeof eventPipe>, frames: readonly EventFrame[]) {
      const count = received.length;
      pipe.push(frames);
      await vi.waitFor(() => expect(received.slice(count)).toEqual(frames.map(frame => frame.envelope.cursor)));
      // The shell queues parsed events for the next animation frame. Compare after that batch is visible.
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    },
    dispose: () => app.unmount(),
  };
}

function ownerSurface(recording: TaskProcessRecording, supplied: readonly AgentHostRunSnapshot[], privateMarkers: readonly string[] = []) {
  const declaration = platformObjectTypes[AGENT_SESSION].reads?.taskProcess;
  expect(declaration, "the real task process registration must be present").toMatchObject({
    source: "object", delivery: "append", params: { taskId: "taskId" }, result: "platform:AgentSession/TaskProcessItem",
  });
  const continuous = agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === "taskProcess")?.continuous;
  expect(continuous?.delivery).toBe("append");
  const owner = { domainId: "task-process-parity-domain", userId: "task-process-parity-reader" };
  const { parentSessionId, taskId } = recording;
  const context = {
    owner, credentials: { locale: "en" },
    selection: { kind: "platform", typeId: AGENT_SESSION, method: "taskProcess", primaryKey: parentSessionId },
    params: { taskId }, inputs: {}, projection: {}, cache: {}, rowOperations: [],
  } as unknown as RegisteredDataReadContext;
  const requests: Array<{ after: Pick<RuntimeCursor, "seq" | "streamId">; pipe: ReturnType<typeof eventPipe> }> = [];
  const endings: EndResponse[] = [];
  const detachments = new Set<() => void>();
  let reads = 0;
  let snapshots = 0;
  let reader: Reader | undefined;
  let position: string | undefined;
  let currentStop: (() => void) | undefined;
  let releasedTerminal: string | undefined;
  const gateway = {
    async admit(signal?: AbortSignal) {
      signal?.throwIfAborted();
    },
    async run(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const snapshot = supplied[reads++];
      if (!snapshot) throw new Error("Registered task process made an unplanned child snapshot read");
      return structuredClone(snapshot);
    },
    async events(after: Pick<RuntimeCursor, "seq" | "streamId">, signal: AbortSignal) {
      signal.throwIfAborted();
      const pipe = eventPipe();
      requests.push({ after: { seq: after.seq, streamId: after.streamId }, pipe });
      return pipe.response;
    },
  };
  source.session.mockReset().mockResolvedValue({ id: parentSessionId });
  source.taskProcess.mockReset().mockImplementation(async (session: string, key: string, viewer: typeof owner) => {
    expect({ session, key, viewer }).toEqual({ session: parentSessionId, key: taskId, viewer: owner });
    return gateway;
  });

  const sink: RegisteredContinuousReadSink = {
    append(items, next, gap) {
      expect(typeof next).toBe("string");
      expect(gap).toBeUndefined();
      for (const raw of items) {
        const item = agentSessionTaskProcessItemSchema.parse(raw);
        for (const marker of privateMarkers) expect(JSON.stringify(raw)).not.toContain(marker);
        if (item.type === "snapshot") {
          snapshots++;
          expect(item.snapshot.run).not.toHaveProperty("executionUserId");
          expect(item.snapshot.run).not.toHaveProperty("sessionId");
          expect(item.snapshot).not.toHaveProperty("toolExecutions");
          expect(item.snapshot.messages.some(row => recording.openingInputIds.includes(row.id))).toBe(false);
          if (!reader) reader = openTaskReader(item.snapshot);
          else reader.apply(item);
        } else {
          expect(item.envelope).not.toHaveProperty("sessionId");
          expect(reader, "a task item's initial dedicated snapshot must precede child events").toBeDefined();
          const event = item.envelope.event;
          if ("messageId" in event) expect(recording.openingInputIds).not.toContain(event.messageId);
          reader!.apply(item);
        }
      }
      position = next as string;
      expect(decodeAgentSessionRunPosition(position)).toEqual(reader?.value.cursor);
      if (reader?.value.run.status === "stopped") {
        const terminalPosition = position;
        const stop = currentStop!;
        queueMicrotask(() => {
          stop();
          releasedTerminal = terminalPosition;
        });
      }
    },
    value: response => endings.push(response),
    end: response => endings.push(response),
  };
  return {
    async open(after?: string) {
      await continuous!.admit!(context);
      const close = await continuous!.open(context, after, sink);
      const release = () => { if (detachments.delete(release)) close(); };
      detachments.add(release);
      currentStop = release;
      return release;
    },
    view: () => visibleTaskCard(registeredTaskResponse(reader!.value)),
    get position() { return position; },
    get snapshots() { return snapshots; },
    async subscription(index: number, cursor: RuntimeCursor) {
      await vi.waitFor(() => {
        expect(endings, "registered read ended before its child stream attached").toEqual([]);
        expect(requests).toHaveLength(index + 1);
      });
      expect(requests[index]!.after).toEqual({ seq: cursor.seq, streamId: cursor.streamId });
      return requests[index]!.pipe;
    },
    async consumed(cursor: RuntimeCursor) {
      await vi.waitFor(() => {
        expect(endings, "registered delivery failed or emitted a terminal status beside the last batch").toEqual([]);
        expect(reader?.value.cursor).toEqual(cursor);
      });
    },
    async finished(cursor: RuntimeCursor) {
      await vi.waitFor(() => expect(releasedTerminal && decodeAgentSessionRunPosition(releasedTerminal)).toEqual(cursor));
      expect(endings).toEqual([]);
    },
    dispose: () => detachments.forEach(close => close()),
  };
}

it("shows an unfinished tool as unknown when the child stops during preparation (controlled)", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const streamId = "22222222-2222-4222-8222-222222222222";
  const messageId = "33333333-3333-4333-8333-333333333333";
  const snapshot: AgentSessionTaskProcessSnapshot = {
    cursor: { runId, streamId, seq: 2 },
    run: { id: runId, status: "running", stopReason: null, answerMessageId: null, process: [{
      key: "preparing", kind: "toolPreparing", order: 2, messageId, runId, contentIndex: 0,
    }] },
    messages: [], pendingMessages: [],
  };
  const reader = openTaskReader(snapshot);
  expect(visibleTaskCard(registeredTaskResponse(reader.value))?.process).toMatchObject([{ kind: "tool", status: "running", input: "{}" }]);
  reader.apply({ type: "event", envelope: {
    cursor: { runId, streamId, seq: 3 }, timestamp: "2026-11-29T00:00:00.000Z",
    event: { type: "agent_end", status: "stopped", stopReason: "aborted", answerMessageId: null },
  } });
  expect(visibleTaskCard(registeredTaskResponse(reader.value))?.process).toMatchObject([{ kind: "tool", status: "unknown", input: "{}" }]);
});

async function compareSuffix(
  old: ReturnType<typeof originalSurface>, sdk: ReturnType<typeof ownerSurface>,
  originalPipe: ReturnType<typeof eventPipe>, ownerPipe: ReturnType<typeof eventPipe>,
  frames: readonly EventFrame[], toolCallId: string,
) {
  let from = 0;
  for (const [index, frame] of frames.entries()) {
    const { event, cursor } = frame.envelope;
    if (event.type !== "agent_end" && !((event.type === "tool_execution_update" || event.type === "tool_execution_end")
      && event.toolCallId === toolCallId)) continue;
    const batch = frames.slice(from, index + 1);
    ownerPipe.push(batch);
    await old.consume(originalPipe, batch);
    await sdk.consumed(cursor);
    expect(sdk.view(), `visible child card at seq ${cursor.seq}`).toEqual(old.view());
    if (event.type === "tool_execution_update" && event.partialResult.text) {
      expect(old.view()?.process).toContainEqual(expect.objectContaining({ kind: "tool", status: "running", output: event.partialResult.text }));
    }
    from = index + 1;
  }
  expect(from, "the recorded child suffix must end at its actual terminal frame").toBe(frames.length);
}

it("resumes the real inline task without replacing the card at its last consumed child position", async () => {
  const capture = loadTaskProcessRecording();
  const { initial, reconnect, partial, final } = capture;
  const old = originalSurface(capture, [initial]);
  const sdk = ownerSurface(capture, [initial, capture.replacement("T").snapshot]);
  try {
    const close = await sdk.open();
    const oldFirst = await old.subscription(0, initial.cursor);
    const sdkFirst = await sdk.subscription(0, initial.cursor);
    expect(sdk.view()).toEqual(old.view());

    const beforePartial = reconnect.prefix.filter(frame => frame.envelope.cursor.seq <= partial.cursor.seq);
    sdkFirst.push(beforePartial);
    await old.consume(oldFirst, beforePartial);
    await sdk.consumed(partial.cursor);
    expect(sdk.view()).toEqual(old.view());
    expect(old.view()?.process).toContainEqual(expect.objectContaining({ kind: "tool", status: "running", output: partial.text }));

    const beforeDisconnect = reconnect.prefix.filter(frame => frame.envelope.cursor.seq > partial.cursor.seq);
    sdkFirst.push(beforeDisconnect);
    await old.consume(oldFirst, beforeDisconnect);
    await sdk.consumed(reconnect.cursor);
    const acknowledged = sdk.position;
    expect(sdk.view()).toEqual(old.view());
    oldFirst.finish();
    close();

    await sdk.open(acknowledged);
    const oldReopened = await old.subscription(1, reconnect.cursor);
    const sdkReopened = await sdk.subscription(1, reconnect.cursor);
    expect({ legacyReads: old.reads, registeredSnapshotItems: sdk.snapshots }).toEqual({ legacyReads: 1, registeredSnapshotItems: 1 });
    await compareSuffix(old, sdk, oldReopened, sdkReopened, reconnect.suffix, partial.toolCallId);
    await sdk.consumed(final.cursor);
    await sdk.finished(final.cursor);
    expect(old.view()).toMatchObject({ running: false, answer: expect.any(String) });
    expect(old.view()?.answer).not.toBe("");
    console.info(`[06c recorded reconnect] ${capture.origin.version} child ${initial.cursor.runId} / ${initial.cursor.streamId}; initial ${initial.cursor.seq}, partial ${partial.cursor.seq}, acknowledged ${reconnect.cursor.seq}, terminal ${final.cursor.seq}; ${reconnect.prefix.length} prefix and ${reconnect.suffix.length} suffix frames.`);
  } finally {
    old.dispose();
    sdk.dispose();
  }
});

it("keeps controlled private task source fields out of registered author items (separate boundary probe)", async () => {
  const capture = loadTaskProcessRecording();
  const inputId = "ac106c00-0000-4000-8000-000000000001";
  const privateInput = "06C_PARITY_CONTROLLED_DELEGATION_INPUT";
  const executionId = "06C_PARITY_CONTROLLED_EXECUTION_ID";
  const { initial } = capture;
  const message = { role: "user" as const, content: privateInput, timestamp: Date.parse(initial.run.createdAt) };
  const opening = { id: inputId, runId: initial.cursor.runId, messageSeq: 1, contextSeq: 1, message };
  const seeded = {
    ...initial,
    run: { ...initial.run, executionUserId: executionId },
    messages: [opening, ...initial.messages],
  };
  const sdk = ownerSurface({ ...capture, openingInputIds: [inputId] }, [seeded], [privateInput, executionId]);
  try {
    await sdk.open();
    const pipe = await sdk.subscription(0, initial.cursor);
    expect(sdk.snapshots).toBe(1);
    const assistantStart = capture.reconnect.prefix.find(frame => frame.envelope.event.type === "message_start")!;
    const { cursor, sessionId, timestamp } = assistantStart.envelope;
    expect(cursor.seq).toBeGreaterThan(initial.cursor.seq + 1);
    pipe.push([{
      type: "event",
      envelope: { cursor: { ...cursor, seq: cursor.seq - 1 }, sessionId, timestamp,
        event: { type: "message_end", messageId: inputId, messageSeq: 1, contextSeq: 1, message } },
    }, assistantStart]);
    await sdk.consumed(cursor);
    expect(sdk.view()?.process.some(step => step?.kind === "input")).toBe(false);
    console.info("[06c author boundary probe] Controlled private input and execution markers supplied at the owner seam. This is not an additional 3010 run or frame.");
  } finally {
    sdk.dispose();
  }
});

it.each(["S", "T"] as const)("replaces the inline card at real child snapshot %s and follows its recorded suffix", async label => {
  const capture = loadTaskProcessRecording();
  const { initial, partial, final } = capture;
  const replacement = capture.replacement(label);
  const old = originalSurface(capture, [initial, replacement.snapshot]);
  const sdk = ownerSurface(capture, [initial, replacement.snapshot]);
  try {
    await sdk.open();
    const oldFirst = await old.subscription(0, initial.cursor);
    const sdkFirst = await sdk.subscription(0, initial.cursor);
    expect(sdk.view()).toEqual(old.view());
    sdkFirst.push(replacement.prefix);
    await old.consume(oldFirst, replacement.prefix);
    await vi.waitFor(() => expect(sdk.view()).toEqual(old.view()));
    if (label === "T") expect(old.view()?.process).toContainEqual(expect.objectContaining({ kind: "tool", status: "running", output: partial.text }));

    // Only a recovery control may come from the test. Its authoritative snapshot and both suffixes stay on the recording.
    oldFirst.push([replacement.control]);
    sdkFirst.push([replacement.control]);
    sdkFirst.finish();
    const cursor = replacement.snapshot.cursor;
    const oldReplaced = await old.subscription(1, cursor);
    const sdkReplaced = await sdk.subscription(1, cursor);
    expect({ legacyReads: old.reads, registeredSnapshotItems: sdk.snapshots }).toEqual({ legacyReads: 2, registeredSnapshotItems: 2 });
    await sdk.consumed(cursor);
    expect(sdk.view()).toEqual(old.view());
    const runningTool = replacement.snapshot.toolExecutions.find(tool => tool.toolCallId === partial.toolCallId);
    const partialVisible = sdk.view()?.process.some(step => step?.kind === "tool" && step.output === partial.text) ?? false;
    console.info(`[06c snapshot ${label}] real child cut ${cursor.seq}, ${replacement.suffix.length} retained suffix frames; recording mode: ${replacement.mode}; running tool snapshot result present: ${runningTool?.result != null}; earlier partial visible after replacement on both cards: ${partialVisible}.`);
    await compareSuffix(old, sdk, oldReplaced, sdkReplaced, replacement.suffix, partial.toolCallId);
    await sdk.consumed(final.cursor);
    await sdk.finished(final.cursor);
    expect(old.view()).toMatchObject({ running: false, answer: expect.any(String) });
    expect(old.view()?.answer).not.toBe("");
  } finally {
    old.dispose();
    sdk.dispose();
  }
});
