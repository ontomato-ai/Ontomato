import "agent-session-legacy-reference/invariants";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createApp, h, ref } from "vue";
import { agentHostRunSnapshotSchema, type AgentHostRunSnapshot } from "@ontomato/contracts/agent-host";
import {
  agentSessionHistoryValueSchema,
  agentSessionReplyItemSchema,
  decodeAgentSessionRunPosition,
  encodeAgentSessionRunPosition,
} from "@ontomato/contracts/agent-session-read-values";
import { runtimeEventEnvelopeSchema, type RuntimeCursor, type RuntimeStreamFrame } from "@ontomato/contracts/agent-runtime-events";
import { agentSessionTaskSnapshotSchema, type AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import { agentTasksSnapshotSchema, type AgentTasksFrame, type AgentTasksSnapshot } from "@ontomato/contracts/agent-tasks";
import type { ProductPanelLiveReadFrame } from "@ontomato/contracts/panel-host";
import { AGENT_SESSION, platformObjectTypes, platformReadResultShapes } from "@ontomato/contracts/platform-object-types";
import {
  applyEnvelope,
  applyHistoryLive,
  applyHistoryPage,
  applyRunSnapshot,
  emptyConversation,
  createAgentHostClient,
  conversationItems,
  skillOfCommand,
  stepActivity,
} from "agent-session-legacy-reference";
import TaskCard from "../../../../../../../packages/agent-shell-ui/src/components/tasks/TaskCard.vue";
import { shellContextKey } from "../../../../../../../packages/agent-shell-ui/src/context";
import type { TaskCardView } from "../../../../../../../packages/agent-shell-ui/src/view";
import { createAgentSessionReadState } from "../../../../../../../packages/apps-sdk/src/chat/session-read";
import { agentSessionDataReadRegistrations } from "../../../../../../../packages/workbench-server/src/services/product-panels/agent-session-panel";
import type {
  RegisteredContinuousReadSink,
  RegisteredDataReadContext,
} from "../../../../../../../packages/workbench-server/src/services/product-panels/registered-data-read";
import {
  cursorKey, loadLocalError, loadRecordings, recordedEvents, referenceCuts, scenarios,
  type HistoryRecording, type Recording, type RunRecording,
} from "./recordings";
import { legacyView, sdkView } from "./visible";
import { coverageLedger } from "./coverage";
import { loadMetricTaskRecording, metricTaskRecordingDirectory } from "./metric-task-recording";

const boundary = vi.hoisted(() => ({
  history: vi.fn(),
  ownRun: vi.fn(),
  session: vi.fn(),
  run: vi.fn(),
  stream: vi.fn(),
  tasks: vi.fn(),
  taskStream: vi.fn(),
}));

vi.mock("../../../../../../../packages/workbench-server/src/services/assistant/service", () => ({
  assistantService: { history: boundary.history, ownRun: boundary.ownRun, tasks: boundary.tasks },
}));

vi.mock("../../../../../../../packages/workbench-server/src/services/assistant/store", () => ({
  assistantStore: { session: boundary.session },
}));

vi.mock("../../../../../../../packages/workbench-server/src/services/platform-home/service", () => ({
  favoriteTargetKey: vi.fn(),
  isFavoriteTarget: vi.fn(),
  readFavoriteKeySet: vi.fn(),
}));

vi.mock("../../../../../../../packages/workbench-server/src/infrastructure/agent-runtime/client", async original => ({
  ...await original<typeof import("../../../../../../../packages/workbench-server/src/infrastructure/agent-runtime/client")>(),
  RuntimeClient: class {
    readonly run = boundary.run;
    readonly stream = boundary.stream;
    readonly channelStream = boundary.taskStream;
  },
}));

const owner = { domainId: "parity-test-domain", userId: "parity-test-reader" };
const historyRead = agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === "history")!;
const replyRead = agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === "reply")!;
const recordedScenarios = scenarios.filter(scenario => scenario !== "error");

function context(method: string, sessionId: string, params: Record<string, unknown> = {}) {
  return {
    owner, credentials: { locale: "en" },
    selection: { kind: "platform", typeId: AGENT_SESSION, method, primaryKey: sessionId },
    params, inputs: {}, projection: {}, cache: {}, rowOperations: [],
  } as unknown as RegisteredDataReadContext;
}

async function readHistory(history: HistoryRecording) {
  const sessionId = history.response.session.id;
  const { before, runId } = history.query;
  if (runId) {
    // The isolated capture used the old run-scoped query, selecting the only run in the disposable conversation.
    // The registered tail-page read can use that receipt only when it names the actual latest run.
    expect(history.response.session.latestRun?.id).toBe(runId);
    expect(history.response.latestRun?.run.id).toBe(runId);
    expect(history.response.runs.map(run => run.id)).toEqual([runId]);
  }
  const query = before === undefined ? {} : { before };
  boundary.history.mockResolvedValueOnce(structuredClone(history.response));
  const readContext = context("history", sessionId, query);
  const plan = await historyRead.plan(readContext);
  const value = await plan.present([{ status: "ready", payload: null }], readContext);
  expect(boundary.history).toHaveBeenLastCalledWith(sessionId, owner, query);
  return agentSessionHistoryValueSchema.parse(value);
}

function sameCursor(left: RuntimeCursor, right: RuntimeCursor) {
  return cursorKey(left) === cursorKey(right);
}

function setupCase(recording: Recording) {
  boundary.history.mockReset();
  boundary.session.mockReset().mockResolvedValue({ id: recording.historyPages[0]!.response.session.id });
  boundary.ownRun.mockReset().mockResolvedValue(undefined);
  boundary.run.mockReset();
  boundary.stream.mockReset();

  expect(platformObjectTypes[AGENT_SESSION].reads?.history).toMatchObject({ result: "platform:AgentSession/History" });
  expect(platformObjectTypes[AGENT_SESSION].reads?.reply).toMatchObject({ result: "platform:AgentSession/ReplyItem", delivery: "append" });

  const initial = recording.historyPages.filter(page => page.stage === "initial");
  const settled = recording.historyPages.filter(page => page.stage === "settled");
  expect(initial.length, "at most one distinct opening history response").toBeLessThanOrEqual(1);
  expect(settled, "capture the post-run settled history response").toHaveLength(1);
  const sessionId = (initial[0] ?? settled[0])!.response.session.id;
  expect(recording.historyPages.every(page => page.response.session.id === sessionId)).toBe(true);
  for (const run of recording.runs) {
    const start = run.initialSnapshot.cursor;
    expect(run.initialSnapshot.run.sessionId).toBe(sessionId);
    let last = start.seq;
    for (const { cursor, sessionId: envelopedSession } of recordedEvents(run)) {
      expect(envelopedSession).toBe(sessionId);
      expect({ runId: cursor.runId, streamId: cursor.streamId }).toEqual({ runId: start.runId, streamId: start.streamId });
      expect(cursor.seq, "captured public runtime frames must be ordered, with sequence gaps permitted for filtered frames").toBeGreaterThan(last);
      last = cursor.seq;
    }
  }
  return { sessionId };
}

function assertScenario(recording: Recording) {
  const events = recording.runs.flatMap(run => recordedEvents(run).map(frame => frame.event));
  const final = [...events].reverse().find(event => event.type === "agent_end");
  expect(final, "the real recording must reach the terminal event").toBeDefined();
  switch (recording.scenario) {
    case "ordinary":
      expect(events.some(event => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")).toBe(true);
      break;
    case "tool":
      expect(events.some(event => event.type === "tool_execution_start" && Object.keys(event.args).length > 0), "capture a tool with visible arguments").toBe(true);
      expect(events.some(event => event.type === "tool_execution_end" && event.result.content.some(part => part.type === "text" && part.text.length > 0)), "capture a tool with expanded output").toBe(true);
      break;
    case "question":
      expect(events.some(event => event.type === "pending_questions_changed" && event.pendingQuestions.some(question => question.options?.length)), "capture a visible question with choices").toBe(true);
      break;
    case "collaboration":
      expect(recording.taskSnapshots.some(entry => entry.snapshot.tasks.some(task => task.kind === "agent")), "capture the old task view's real delegated task reference").toBe(true);
      break;
    case "artifact":
      expect(events.some(event => event.type === "artifact_registered"), "capture the official artifact reference").toBe(true);
      break;
    case "stop":
      expect(final).toMatchObject({ stopReason: "aborted" });
      break;
    case "error":
      expect(final).toMatchObject({ stopReason: "error", errorMessage: expect.any(String) });
      break;
    case "input-during-run": {
      const firstRun = recording.runs[0]!;
      const end = recordedEvents(firstRun).find(envelope => envelope.event.type === "agent_end");
      expect(end, "capture the first run's terminal event").toBeDefined();
      expect(recording.acceptedSends.slice(1).some(receipt => receipt.received < Date.parse(end!.timestamp)),
        "capture a second accepted send before the first run ended").toBe(true);
      const injected = recordedEvents(firstRun).some(envelope => envelope.event.type === "input_received");
      const queued = recording.taskSnapshots.some(entry => entry.snapshot.queuedRuns?.some(run => run.inputIds.length));
      expect(injected || queued, "capture the runtime input event or task feed's actual queued input").toBe(true);
      break;
    }
  }
}

type Reader = ReturnType<typeof createAgentSessionReadState>;
type Stream = { after: RuntimeCursor; frames: readonly RuntimeStreamFrame[]; holdUntilClose?: true };

async function driveReply(
  sessionId: string, reader: Reader | null, position: string, streams: Stream[],
  reference?: AgentHostRunSnapshot, afterFrame?: (frame: RuntimeStreamFrame, state: Reader["value"]) => void,
) {
  const continuous = replyRead.continuous!;
  expect(continuous.delivery).toBe("append");
  const readContext = context("reply", sessionId, { position });
  let next = position;
  let activeReader = reader;
  let lastError: unknown;
  let comparisonError: unknown;
  let complete!: () => void;
  const finished = new Promise<void>(resolve => (complete = resolve));
  let start!: () => void;
  const attached = new Promise<void>(resolve => (start = resolve));
  let calls = 0;
  boundary.run.mockReset();
  boundary.stream.mockReset().mockImplementation(async (
    cursor: RuntimeCursor, receive: (frame: RuntimeStreamFrame) => Promise<void>, signal: AbortSignal,
  ) => {
    await attached;
    const input = streams[calls++];
    expect(input, "unexpected official runtime stream open").toBeDefined();
    expect(cursor, "owner must open from the consumer's recorded run/stream/sequence").toEqual(input!.after);
    for (const frame of input!.frames) {
      if (signal.aborted) break;
      await receive(structuredClone(frame));
      if (activeReader && afterFrame) {
        try {
          afterFrame(frame, activeReader.value);
        } catch (error) {
          comparisonError = error;
          complete();
          return;
        }
      }
    }
    if (calls === streams.length) complete();
    if (input!.holdUntilClose) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  if (reference) {
    boundary.run.mockImplementation(async (id: string) => {
      expect(id).toBe(reference.run.id);
      return structuredClone(reference);
    });
  }
  const sink: RegisteredContinuousReadSink = {
    append(items, cursor, gap) {
      expect(gap, "no undocumented gap flag for this runtime transcript").toBeUndefined();
      expect(typeof cursor).toBe("string");
      for (const raw of items) {
        const item = agentSessionReplyItemSchema.parse(raw);
        if (activeReader) activeReader.apply(item);
        else if (item.type === "snapshot") activeReader = createAgentSessionReadState(item.snapshot);
        else throw new Error("The registered replacement must supply the SDK's initial cut");
      }
      next = cursor as string;
      expect(decodeAgentSessionRunPosition(next)).toEqual(activeReader?.value.cursor);
    },
    value: () => { lastError = "reply delivered a value to an append subscriber"; complete(); },
    end: state => { lastError = state; complete(); },
  };
  await continuous.admit?.(readContext);
  const close = await continuous.open(readContext, position, sink);
  try {
    start();
    await finished;
    if (comparisonError) throw comparisonError;
    expect(lastError).toBeUndefined();
    expect(calls).toBe(streams.length);
    expect(boundary.run).toHaveBeenCalledTimes(reference ? 1 : 0);
    expect(boundary.ownRun).toHaveBeenLastCalledWith(sessionId, streams[0]!.after.runId, owner);
    return { position: next, reader: activeReader! };
  } finally {
    close();
  }
}

function oldAt(history: HistoryRecording | undefined, run: RunRecording, until: number) {
  const old = emptyConversation(run.initialSnapshot.run.sessionId);
  if (history?.response.latestRun) {
    applyHistoryPage(old, structuredClone(history.response));
    applyHistoryLive(old, structuredClone(history.response.latestRun));
  } else {
    applyRunSnapshot(old, structuredClone(run.initialSnapshot));
  }
  for (const envelope of recordedEvents(run).slice(0, until)) applyEnvelope(old, structuredClone(envelope));
  return old;
}

function compactedOrderWitness(reference: AgentHostRunSnapshot, run: RunRecording) {
  if (reference.cursor.runId !== "b7011969-4cb7-4bf7-800c-4878341dfbf1" || reference.cursor.seq !== 698) return;
  const settlement = recordedEvents(run).find(entry => entry.cursor.seq === 720)!;
  const event = settlement.event;
  if (event.type !== "message_end" || event.message.role !== "assistant") {
    throw new Error("The compacted 3000 reference needs the recorded assistant settlement");
  }
  const pending = reference.pendingMessages.find(row => row.id === event.messageId)?.message;
  expect(pending?.role === "assistant" && pending.content.map(block => block.type)).toEqual(["text", "toolCall"]);
  const [thinking, note, tool] = event.message.content;
  if (thinking?.type !== "thinking" || note?.type !== "text" || tool?.type !== "toolCall" || typeof tool.arguments.op !== "string") {
    throw new Error("The recorded settlement needs the original thinking, note and tool slots");
  }
  return { seq: settlement.cursor.seq, note: note.text, toolName: tool.name, summary: tool.arguments.op };
}

type VisibleView = ReturnType<typeof legacyView> | ReturnType<typeof sdkView>;
type CompactedOrderWitness = NonNullable<ReturnType<typeof compactedOrderWitness>>;
type VisibleProcessStep = { kind: string; text?: string; toolName?: string; summary?: string; input?: string; messageId?: string };

function compareWithoutCompactedOrder(view: VisibleView, witness: CompactedOrderWitness) {
  const run = view.runs[0]!;
  const response = run.response;
  if (!response) return view;
  const steps = response.process as VisibleProcessStep[];
  const at = steps.findIndex((step, index) => step.kind === "tool" && step.toolName === witness.toolName
    && step.summary === witness.summary && steps[index + 1]?.kind === "note" && steps[index + 1]?.text === witness.note);
  if (at < 0) return view;
  const process = [...response.process];
  [process[at], process[at + 1]] = [process[at + 1], process[at]];
  return { ...view, runs: [{ ...run, response: { ...response, process } }, ...view.runs.slice(1)] };
}

function reportFixedReplacement(cut: RuntimeCursor, position: RuntimeCursor, expected: VisibleView, actual: VisibleView) {
  const steps = (view: VisibleView) => view.runs[0]?.response?.process as VisibleProcessStep[];
  if (cut.runId === "3f646943-f960-4060-aed8-f3d2ea086029" && cut.seq === 238 && position.seq === 572) {
    const oldTool = steps(expected).find(row => row.kind === "tool" && row.toolName === "write");
    const newTool = steps(actual).find(row => row.kind === "tool" && row.toolName === "write");
    expect(newTool, "03 restored named tool at its real settlement").toEqual(oldTool);
    expect(newTool?.input).toContain('"path"');
    console.info(`[fixed replacement] 03 238→572: write summary old=${oldTool?.summary} SDK=${newTool?.summary}; input matches (${newTool?.input?.length} characters).`);
  } else if (cut.runId === "bc21b43f-26fa-43fc-a97e-8b98285b1167" && cut.seq === 796 && position.seq === 796) {
    const replyId = "f95d3786-ddac-461e-880a-e45af10fb333";
    const at = steps(actual).findIndex(row => row.kind === "input" && row.messageId === replyId);
    expect(steps(actual).slice(at - 1, at + 1)).toEqual(steps(expected).slice(at - 1, at + 1));
    expect(steps(actual).slice(at - 1, at + 1).map(row => row.kind)).toEqual(["note", "input"]);
    console.info(`[fixed replacement] 04 796: old and SDK place the note immediately before the reader's ${steps(actual)[at]?.text} answer.`);
  } else if (cut.runId === "232af5ce-4e8a-4f11-90fa-9f3e892ac274" && cut.seq === 1736 && position.seq === 1736) {
    const inputId = "7ed3898c-b7d5-4dd6-ad25-dd8c90865693";
    const at = steps(actual).findIndex(row => row.kind === "input" && row.messageId === inputId);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(steps(actual)[at]).toEqual(steps(expected)[at]);
    console.info(`[fixed replacement] 10 1736: old and SDK put the same new input in process at index ${at}, with no separate message.`);
  }
}

async function openReader(recording: Recording, run: RunRecording) {
  const start = run.initialSnapshot.cursor;
  const source = recording.historyPages.find(page => page.response.latestRun
    && sameCursor(page.response.latestRun.cursor, start));
  if (source) {
    const history = await readHistory(source);
    const registered = history.latestRun;
    expect(registered?.cursor, "the registered history must retain the actual runtime's cut").toEqual(start);
    return { history, reader: createAgentSessionReadState(registered!, history.messages), legacyHistory: source };
  }
  // Old send returns the real run cut even when no history GET landed on its exact cursor.
  const { reader } = await driveReply(run.initialSnapshot.run.sessionId, null, encodeAgentSessionRunPosition(start), [
    { after: start, frames: [{ type: "snapshot_required", runId: start.runId, reason: "buffer_lost" }] },
    { after: start, frames: [] },
  ], run.initialSnapshot);
  return { history: null, reader, legacyHistory: undefined };
}

function taskEventResponse(frames: readonly unknown[]) {
  const sse = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
}

function taskFrames(snapshots: readonly AgentTasksSnapshot[]) {
  return snapshots.map(snapshot => ({ ...snapshot, type: "tasks_snapshot", settled: false }));
}

async function observeLegacyTasks(sessionId: string, frames: readonly unknown[]) {
  expect(frames.length, "legacy task transport needs recorded task data").toBeGreaterThan(0);
  const client = createAgentHostClient({
    tasks: true,
    async request(path) {
      expect(path).toBe(`/sessions/${encodeURIComponent(sessionId)}/tasks/events`);
      return taskEventResponse(frames);
    },
  });
  const received: AgentTasksFrame[] = [];
  await new Promise<void>((resolve, reject) => {
    const close = client.tasks!.subscribe(sessionId, {
      frame(frame) {
        received.push(frame);
        if (received.length === frames.length) {
          close();
          resolve();
        }
      },
      error: reject,
    });
  });
  return received;
}

function renderedTask(task: TaskCardView, sessionId: string) {
  const root = document.createElement("div");
  const app = createApp({ render: () => h(TaskCard, { task, sessionId }) });
  // Only the labels used by the folded card are needed in this fixture.
  const labelsKey: symbol = shellContextKey;
  app.provide(labelsKey, {
    labels: ref({ tasks: { status: {
      starting: "Starting", running: "Running", completed: "Done", failed: "Failed", cancelled: "Cancelled",
    } } }),
  });
  app.mount(root);
  try {
    return {
      id: root.firstElementChild?.id,
      name: root.querySelector(".executor")?.textContent,
      title: root.querySelector(".detail")?.textContent,
      status: root.querySelector(".status > span:last-child")?.textContent,
      expandable: root.querySelector("button.task-summary")?.getAttribute("aria-expanded"),
    };
  } finally {
    app.unmount();
  }
}

function soleDelegatedTask(tasks: readonly (TaskCardView | { kind: "quality" })[]): TaskCardView {
  const task = tasks[0];
  expect(tasks).toHaveLength(1);
  if (task?.kind !== "agent") throw new Error("Expected the recorded delegated card");
  return task;
}

/*
 * Excluded from comparison: CSS, DOM IDs, translated labels, relative elapsed text based on browser now, animation,
 * transport heartbeats and private/provider internals. They are layout, clock or service controls, not read values.
 * We do compare visible timed run facts, process ordering, tool status and both expansion texts, question options,
 * usage, terminal outcome, collaboration references and artifact references. In particular, raw task fixtures are
 * never merged into the SDK answer. The independently bound task read and original task source are compared separately.
 */
describe("original tool command display", () => {
  it("names the skill whose script a bash command runs", () => {
    expect(skillOfCommand("python skills/ontomato-analyst/scripts/query.py --q x")).toBe("ontomato-analyst");
    expect(skillOfCommand("cd /w && node ./skills/report-writer/run.mjs")).toBe("report-writer");
    expect(skillOfCommand("python outputs/skills.py")).toBeNull();
  });

  it("shows asking for data as calling the skill, and reading the script as neither", () => {
    const step = (command: string) => ({ toolName: "bash", skill: "ontomato-analyst", args: { command } });
    expect(stepActivity(step("cd skills/ontomato-analyst && node ontomato.mjs ask --question q"))).toBe("skill");
    expect(stepActivity(step("cat skills/ontomato-analyst/ontomato.mjs"))).toBe("run");
  });
});

describe("128 original AgentSession page and registered SDK reads", () => {
  it.each(recordedScenarios)("%s: recorded history", async scenario => {
    for (const recording of loadRecordings(scenario)) {
      setupCase(recording);
      assertScenario(recording);
      for (const entry of recording.historyPages) {
        const actual = await readHistory(entry);
        const old = emptyConversation(entry.response.session.id);
        applyHistoryPage(old, structuredClone(entry.response), entry.stage === "older");
        if (entry.response.latestRun) applyHistoryLive(old, structuredClone(entry.response.latestRun));
        const runs = entry.response.runs.map(run => run.id);
        const latest = actual.latestRun && createAgentSessionReadState(actual.latestRun, actual.messages).value;
        expect(sdkView(actual, latest ? [latest] : [], runs)).toEqual(legacyView(old, runs, null));
      }
    }
  });

  it.each(recordedScenarios)("%s: whole run using the same retained 128 events", async scenario => {
    for (const recording of loadRecordings(scenario)) {
      const { sessionId } = setupCase(recording);
      assertScenario(recording);
      for (const run of recording.runs) {
        const { history, reader, legacyHistory } = await openReader(recording, run);
        const start = run.initialSnapshot.cursor;
        const old = oldAt(legacyHistory, run, 0);
        const ids = [start.runId];
        console.info(`[${scenario} live] run ${start.runId}: ${run.frames.length} retained frames, ${run.omittedCount} omitted. Omitted frames limit claims about intermediate visible state.`);
        expect.soft(sdkView(history, [reader.value], ids), "initial visible state")
          .toEqual(legacyView(old, ids, null));

        let preparingOrder: number | undefined;
        let firstDifference: { cursor: RuntimeCursor; expected: unknown; actual: unknown } | undefined;
        await driveReply(sessionId, reader, encodeAgentSessionRunPosition(start), [{ after: start, frames: run.frames }], undefined, (frame, state) => {
          if (frame.type !== "event") return;
          applyEnvelope(old, structuredClone(frame.envelope));
          const { cursor, event } = frame.envelope;
          const fixedUsage = cursor.runId === "1a479e6c-277b-43f1-a58b-a1c8fb235644" && cursor.seq === 206;
          const fixedTool = cursor.runId === "3f646943-f960-4060-aed8-f3d2ea086029" && [126, 177, 178].includes(cursor.seq);
          if (firstDifference && !fixedUsage && !fixedTool) return;
          const expected = legacyView(old, ids, null);
          if (fixedUsage) {
            const oldUsage = expected.runs[0]?.response?.usage?.counts.totalTokens;
            const sdkUsage = state.run.usage?.counts.totalTokens;
            console.info(`[fixed evidence] 02 seq 206: old tokens ${oldUsage}; SDK tokens ${sdkUsage}.`);
            expect.soft(oldUsage, "02 captured original usage at seq 206").toBe(7576);
            expect.soft(sdkUsage, "02 SDK usage at the same recorded assistant settlement").toBe(7576);
          }
          if (fixedTool && cursor.seq === 126) {
            expect(event).toMatchObject({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1 } });
            expect.soft(expected.runs[0]?.response?.process, "03 original Preparing row at seq 126").toContainEqual(expect.objectContaining({
              kind: "tool", toolName: "", status: "running", input: "{}", output: "",
            }));
            const preparing = state.run.process.find(entry => entry.kind === "toolPreparing"
              && entry.messageId === "369d51ad-d5cb-4b3f-9cd1-7ffe3286f015" && entry.contentIndex === 1);
            expect.soft(preparing, "03 SDK Preparing row at the same recorded assistant content index").toBeDefined();
            preparingOrder = preparing?.order;
            console.info(`[fixed evidence] 03 seq 126: SDK Preparing position ${preparingOrder}.`);
          }
          if (fixedTool && cursor.seq !== 126) {
            const toolCallId = "call_00_YQSNTnrpU0Vk82L3O2yC4396";
            const tool = state.run.process.filter(entry => entry.kind === "tool" && entry.toolCallId === toolCallId);
            console.info(`[fixed evidence] 03 seq ${cursor.seq}: SDK actual call positions ${tool.map(entry => entry.order).join(", ")}; Preparing position ${preparingOrder}.`);
            expect.soft(tool, `03 SDK associates seq ${cursor.seq} with one actual call at the Preparing position`).toEqual([
              expect.objectContaining({ toolCallId, toolName: "bash", status: "running", order: preparingOrder }),
            ]);
            expect.soft(state.run.process, `03 SDK replaces the Preparing row by seq ${cursor.seq}`).not.toContainEqual(expect.objectContaining({
              kind: "toolPreparing", messageId: "369d51ad-d5cb-4b3f-9cd1-7ffe3286f015", contentIndex: 1,
            }));
          }
          if (firstDifference) return;
          const actual = sdkView(history, [state], ids);
          if (!isDeepStrictEqual(actual, expected)) firstDifference = { cursor, expected, actual };
        });
        if (firstDifference) {
          expect.soft(firstDifference.actual, `first differing retained position ${cursorKey(firstDifference.cursor)}`)
            .toEqual(firstDifference.expected);
        }
        const end = recordedEvents(run).at(-1)!.cursor;
        expect.soft(sdkView(history, [reader.value], ids), `terminal visible state ${cursorKey(end)}`)
          .toEqual(legacyView(old, ids, null));
      }
    }
  });

  it.each(recordedScenarios)("%s: reconnects at the same acknowledged consumer position", async scenario => {
    for (const recording of loadRecordings(scenario)) {
      const { sessionId } = setupCase(recording);
      assertScenario(recording);
      for (const run of recording.runs) {
        const start = run.initialSnapshot.cursor;
        const events = recordedEvents(run);
        const ids = [start.runId];
        const positions = new Set<number>();
        const observedPositions = new Set(referenceCuts(run).map(({ cursor }) => cursor.seq));
        for (const observed of observedPositions) {
          const prefixCount = events.filter(({ cursor }) => cursor.seq <= observed).length;
          const { history, reader, legacyHistory } = await openReader(recording, run);
          const prefix = await driveReply(sessionId, reader, encodeAgentSessionRunPosition(start), [
            { after: start, frames: run.frames.slice(0, prefixCount), holdUntilClose: true },
          ]);
          // The owner may withhold a runtime frame. Resume both old and new after the last public item the new
          // consumer actually acknowledged, and replay the same raw suffix even if it starts with withheld frames.
          const acknowledged = decodeAgentSessionRunPosition(prefix.position);
          if (positions.has(acknowledged.seq)) continue;
          positions.add(acknowledged.seq);
          expect(acknowledged).toEqual(reader.value.cursor);
          const count = events.filter(({ cursor }) => cursor.seq <= acknowledged.seq).length;
          const old = oldAt(legacyHistory, run, count);
          expect(old.runs[start.runId]?.cursor).toEqual({ seq: acknowledged.seq, streamId: acknowledged.streamId });
          const label = `observed ${observed}, both acknowledge ${cursorKey(acknowledged)}`;
          expect.soft(sdkView(history, [reader.value], ids), `before reconnect: ${label}`)
            .toEqual(legacyView(old, ids, null));

          let firstDifference: { cursor: RuntimeCursor; expected: unknown; actual: unknown } | undefined;
          const suffix = run.frames.slice(count);
          await driveReply(sessionId, reader, prefix.position, [{ after: acknowledged, frames: suffix }], undefined, (frame, state) => {
            if (frame.type !== "event") return;
            applyEnvelope(old, structuredClone(frame.envelope));
            if (firstDifference) return;
            const cursor = frame.envelope.cursor;
            const expected = legacyView(old, ids, null);
            const actual = sdkView(history, [state], ids);
            if (!isDeepStrictEqual(actual, expected)) firstDifference = { cursor, expected, actual };
          });
          if (firstDifference) {
            expect.soft(firstDifference.actual, `reopened after ${label}; first differing retained position ${cursorKey(firstDifference.cursor)}`)
              .toEqual(firstDifference.expected);
          }
          const end = events.at(-1)?.cursor ?? acknowledged;
          expect.soft(sdkView(history, [reader.value], ids), `reconnected terminal visible state after ${label}`)
            .toEqual(legacyView(old, ids, null));
        }
        console.info(`[${scenario} reconnect] run ${start.runId}: independent acknowledged positions ${[...positions].join(", ")}.`);
      }
    }
  });

  it.each(recordedScenarios)("%s: same independent snapshot and retained suffix at every observed cut", async scenario => {
    for (const recording of loadRecordings(scenario)) {
      const { sessionId } = setupCase(recording);
      assertScenario(recording);
      for (const run of recording.runs) {
        const references = referenceCuts(run);
        const events = recordedEvents(run);
        const cutKeys = new Set(references.map(snapshot => cursorKey(snapshot.cursor)));
        const intersecting = events.filter(event => cutKeys.has(cursorKey(event.cursor))).length;
        const ids = [run.initialSnapshot.run.id];
        console.info(`[${scenario} cuts] run ${ids[0]}: ${cutKeys.size} known cursors; ${intersecting}/${events.length} intersect retained events. Tested cuts: ${references.map(value => value.cursor.seq).join(", ")}.`);
        for (const reference of references) {
          const cut = reference.cursor;
          const label = `${scenario} ${cursorKey(cut)}`;
          const compacted = compactedOrderWitness(reference, run);

          // Start both sides at the same official cut. A cut need not coincide with a retained SSE frame.
          // Only the control frame is introduced here; the runtime result is independently captured.
          const start = run.initialSnapshot.cursor;
          const { history, reader, legacyHistory } = await openReader(recording, run);
          const { position } = await driveReply(sessionId, reader, encodeAgentSessionRunPosition(start), [
            { after: start, frames: [{ type: "snapshot_required", runId: cut.runId, reason: "buffer_lost" }] },
            { after: cut, frames: [] },
          ], reference);
          const old = oldAt(legacyHistory, run, 0);
          applyRunSnapshot(old, structuredClone(reference));
          const oldCut = legacyView(old, ids, null);
          const sdkCut = sdkView(history, [reader.value], ids);
          expect.soft(sdkCut, `replaced at ${label}`).toEqual(oldCut);
          reportFixedReplacement(cut, cut, oldCut, sdkCut);

          const suffix = run.frames.filter(frame => frame.type === "event" && frame.envelope.cursor.seq > cut.seq);
          let firstDifference: { cursor: RuntimeCursor; expected: unknown; actual: unknown } | undefined;
          let orderUnavailable = 0;
          await driveReply(sessionId, reader, position, [{ after: cut, frames: suffix }], undefined, (frame, state) => {
            if (frame.type !== "event") return;
            applyEnvelope(old, structuredClone(frame.envelope));
            if (firstDifference) return;
            const cursor = frame.envelope.cursor;
            let expected: VisibleView = legacyView(old, ids, null);
            let actual: VisibleView = sdkView(history, [state], ids);
            reportFixedReplacement(cut, cursor, expected, actual);
            if (compacted && cursor.seq >= compacted.seq) {
              const legacy = compareWithoutCompactedOrder(expected, compacted);
              const sdk = compareWithoutCompactedOrder(actual, compacted);
              if (legacy !== expected || sdk !== actual) orderUnavailable++;
              expected = legacy;
              actual = sdk;
            }
            if (!isDeepStrictEqual(actual, expected)) firstDifference = { cursor, expected, actual };
          });
          if (firstDifference) {
            expect.soft(firstDifference.actual, `replacement at ${label}; first differing retained position ${cursorKey(firstDifference.cursor)}`)
              .toEqual(firstDifference.expected);
          }
          const end = suffix.at(-1);
          const final = end?.type === "event" ? end.envelope.cursor : cut;
          const actual = sdkView(history, [reader.value], ids);
          const expected = legacyView(old, ids, null);
          if (compacted && final.seq >= compacted.seq) {
            expect.soft(compareWithoutCompactedOrder(actual, compacted), `retained suffix after ${label}, excluding only the compacted pair order`)
              .toEqual(compareWithoutCompactedOrder(expected, compacted));
            console.info(`[capture limitation] ${label}; order of the adjacent note/tool pair cannot be verified at ${orderUnavailable}/${suffix.length} retained suffix frames; all other values and positions are compared.`);
          } else {
            expect.soft(actual, `retained suffix after ${label}`).toEqual(expected);
          }
        }
      }
    }
  });

  it("compares a local runtime run error through history, live, reconnect and replacement (not a 128 recording)", async () => {
    const recording = loadLocalError();
    const { sessionId } = setupCase(recording);
    assertScenario(recording);
    const run = recording.runs[0]!;
    const start = run.initialSnapshot.cursor;
    const events = recordedEvents(run);
    const terminal = events.at(-1)!;
    const ids = [start.runId];
    if (terminal.event.type !== "agent_end" || terminal.event.stopReason !== "error" || !terminal.event.errorMessage) {
      throw new Error("The local runtime receipt needs its own real agent_end error");
    }
    const stopped = referenceCuts(run).slice().reverse().find(cut => sameCursor(cut.cursor, terminal.cursor))!;
    const outcome = { stopReason: terminal.event.stopReason, errorMessage: terminal.event.errorMessage };
    expect(stopped.run).toMatchObject({ status: "stopped", ...outcome });
    const compareEnd = (route: string, actual: ReturnType<typeof sdkView>, expected: ReturnType<typeof legacyView>) => {
      expect(actual, route).toEqual(expected);
      expect(actual.runs[0]?.response, route).toMatchObject({
        running: false, finishedAt: Date.parse(terminal.timestamp), end: outcome,
      });
    };

    const historyInput = recording.historyPages[0]!;
    const historyCut = historyInput.response.latestRun!;
    expect(historyCut.cursor).toEqual(terminal.cursor);
    const history = await readHistory(historyInput);
    const oldHistory = emptyConversation(sessionId);
    applyHistoryPage(oldHistory, structuredClone(historyInput.response));
    applyHistoryLive(oldHistory, structuredClone(historyCut));
    compareEnd("local runtime error in formal history with host display metadata supplied at the seam", sdkView(history, [createAgentSessionReadState(history.latestRun!, history.messages).value], ids),
      legacyView(oldHistory, ids, null));

    const live = await openReader(recording, run);
    await driveReply(sessionId, live.reader, encodeAgentSessionRunPosition(start), [{
      after: start, frames: run.frames,
    }]);
    const oldLive = oldAt(live.legacyHistory, run, events.length - 1);
    applyEnvelope(oldLive, structuredClone(terminal));
    compareEnd("local runtime error in uninterrupted reply", sdkView(live.history, [live.reader.value], ids), legacyView(oldLive, ids, null));

    const reconnect = await openReader(recording, run);
    const prefix = await driveReply(sessionId, reconnect.reader, encodeAgentSessionRunPosition(start), [{
      after: start, frames: run.frames.slice(0, -1), holdUntilClose: true,
    }]);
    const acknowledged = decodeAgentSessionRunPosition(prefix.position);
    const consumed = events.filter(({ cursor }) => cursor.seq <= acknowledged.seq).length;
    const oldReconnected = oldAt(reconnect.legacyHistory, run, consumed);
    expect(oldReconnected.runs[start.runId]?.cursor).toEqual({ seq: acknowledged.seq, streamId: acknowledged.streamId });
    await driveReply(sessionId, reconnect.reader, prefix.position, [{
      after: acknowledged, frames: run.frames.slice(consumed),
    }]);
    for (const envelope of events.slice(consumed)) applyEnvelope(oldReconnected, structuredClone(envelope));
    compareEnd("local runtime error after the shared acknowledged position", sdkView(reconnect.history, [reconnect.reader.value], ids),
      legacyView(oldReconnected, ids, null));

    const replacement = await openReader(recording, run);
    await driveReply(sessionId, replacement.reader, encodeAgentSessionRunPosition(start), [
      { after: start, frames: [{ type: "snapshot_required", runId: start.runId, reason: "buffer_lost" }] },
      { after: stopped.cursor, frames: [] },
    ], stopped);
    const oldReplacement = oldAt(replacement.legacyHistory, run, 0);
    applyRunSnapshot(oldReplacement, structuredClone(stopped));
    compareEnd("local runtime error in the terminal replacement snapshot", sdkView(replacement.history, [replacement.reader.value], ids),
      legacyView(oldReplacement, ids, null));
    console.info(`[local runtime error, not 128] terminal ${cursorKey(stopped.cursor)}; ${outcome.errorMessage}; history with host display metadata seam, uninterrupted reply, reconnect after ${acknowledged.seq}, replacement.`);
  });

  it("keeps the original message-scoped and timed detail order across history, live and replacement (controlled four frames)", async () => {
    const id = (value: number) => `cccccccc-cccc-4ccc-8ccc-${String(value).padStart(12, "0")}`;
    const sessionId = id(1), runId = id(2), streamId = id(3), m1 = id(4), m2 = id(5);
    const ms = (delta: number) => Date.UTC(2026, 10, 29, 12) + delta;
    const iso = (delta: number) => new Date(ms(delta)).toISOString();
    const cursor = (seq: number) => ({ runId, streamId, seq });
    function assistantRow(messageId: string, text: string, seq: number, delta: number) {
      return { id: messageId, runId, messageSeq: seq, contextSeq: seq, message: {
        role: "assistant", api: null, provider: "fixture", model: null, usage: null,
        stopReason: "stop", timestamp: ms(delta), content: [{ type: "text", text }],
      } };
    }
    const first = assistantRow(m1, "M1", 1, 100), second = assistantRow(m2, "M2", 2, 300);
    const timed = { key: "timed", category: "diagnostic", scope: "run", ref: null, text: "D@200", level: "info", action: null };
    const scoped = { key: "scoped", category: "diagnostic", scope: "message", ref: m1, text: "D->M1", level: "info", action: null };
    const details = [{ detail: timed, timestamp: ms(200) }, { detail: scoped, timestamp: ms(400) }];
    const run = { id: runId, sessionId, status: "running", createdAt: iso(0), finishedAt: null, stopReason: null,
      errorMessage: null, answerMessageId: null, workspaceCommit: null, resolvedSkills: [] };
    const initial = agentHostRunSnapshotSchema.parse({ run, cursor: cursor(0), messages: [], details: [],
      pendingQuestions: [], pendingMessages: [], toolExecutions: [], artifacts: [] });
    const restored = agentHostRunSnapshotSchema.parse({ ...initial, cursor: cursor(4), messages: [first, second], details });
    const frame = (seq: number, delta: number, event: unknown): RuntimeStreamFrame => ({
      type: "event", envelope: runtimeEventEnvelopeSchema.parse({ sessionId, cursor: cursor(seq), timestamp: iso(delta), event }),
    });
    const endMessage = ({ id: messageId, message, messageSeq, contextSeq }: ReturnType<typeof assistantRow>) => ({
      type: "message_end", messageId, message, messageSeq, contextSeq,
    });
    const frames = [frame(1, 100, endMessage(first)), frame(2, 200, { type: "run_detail", detail: timed }),
      frame(3, 300, endMessage(second)), frame(4, 400, { type: "run_detail", detail: scoped })];
    const ids = [runId];
    const original = emptyConversation(sessionId);
    const originalCut = emptyConversation(sessionId);
    applyRunSnapshot(original, structuredClone(initial));
    applyRunSnapshot(originalCut, structuredClone(restored));
    for (const item of frames) if (item.type === "event") applyEnvelope(original, structuredClone(item.envelope));

    const response = (cut: AgentHostRunSnapshot): HistoryRecording => ({ stage: "initial", query: {}, response: {
      session: { id: sessionId, agentId: id(6), applicationId: null, title: "Detail order", createdAt: iso(0), updatedAt: iso(400),
        latestRun: { id: runId, status: "running", stopReason: null } },
      messages: cut.messages, pendingQuestions: [], runs: [{ ...cut.run, details: cut.details }], latestRun: cut,
      page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:${cut.messages.length}`, messageSeq: cut.messages.length },
    } });
    const labels = (view: VisibleView) => (view.runs[0]?.response?.process ?? []).map(raw => {
      const entry = raw as { kind: string; text?: string; detail?: { text: string } };
      return entry.kind === "detail" ? entry.detail?.text : entry.text;
    });
    const expected = ["M1", "D->M1", "D@200", "M2"];
    expect(labels(legacyView(original, ids, null)), "original uninterrupted order").toEqual(expected);
    expect(labels(legacyView(originalCut, ids, null)), "original snapshot order").toEqual(expected);

    const history = await readHistory(response(restored));
    expect(labels(sdkView(history, [], ids)), "registered history via SDK order and shared renderer").toEqual(expected);
    const opening = await readHistory(response(initial));
    const reader = createAgentSessionReadState(opening.latestRun!, opening.messages);
    const live = await driveReply(sessionId, reader, encodeAgentSessionRunPosition(cursor(0)), [{ after: cursor(0), frames }]);
    expect(labels(sdkView(null, [reader.value], ids)), "registered append order").toEqual(expected);
    await driveReply(sessionId, reader, live.position, [
      { after: cursor(4), frames: [{ type: "snapshot_required", runId, reason: "buffer_lost" }] },
      { after: cursor(4), frames: [] },
    ], restored);
    expect(labels(sdkView(null, [reader.value], ids)), "registered same-position replacement order").toEqual(expected);
    console.info("[controlled detail order, not 128] original live and snapshot plus registered history, append and replacement: M1 -> D(ref=M1) -> D@200 -> M2.");
  });

  it("compares the original task cards with the bound session task snapshot read and replacement stream", async () => {
    for (const recording of loadRecordings("collaboration")) {
      const { sessionId } = setupCase(recording);
      // These are captured task GETs framed for replay. They did not come from the old SSE.
      const frames = taskFrames(recording.taskReads.map(({ snapshot }) => snapshot));
      const snapshots = await observeLegacyTasks(sessionId, frames);
      const visible = [];
      const oldValues: AgentSessionTaskSnapshot[] = [];
      for (const snapshot of snapshots) {
        const cards: AgentSessionTaskSnapshot["tasks"] = [];
        for (const task of snapshot.tasks) {
          const run = recording.runs.find(candidate => candidate.initialSnapshot.run.id === task.root.runId);
          expect(run, "the captured task belongs under a recorded reply").toBeDefined();
          const paired = recording.taskSnapshots.find(entry => entry.at.runId === task.root.runId
            && isDeepStrictEqual(entry.snapshot.tasks, snapshot.tasks));
          const reference = paired && referenceCuts(run!).find(cut => sameCursor(cut.cursor, paired.at));
          const old = reference ? emptyConversation(sessionId) : oldAt(undefined, run!, recordedEvents(run!).length);
          if (reference) {
            applyRunSnapshot(old, structuredClone(reference));
            if (task.status === "running") expect(old.runs[task.root.runId]?.status).toBe("running");
          }
          const reply = conversationItems(old, snapshot).find(item => item.kind === "response" && item.runId === task.root.runId);
          if (task.kind === "quality") {
            const review = reply?.kind === "response" && reply.reviews.find(item => item.task.id === task.id);
            if (!review) throw new Error("Original view has no review card at the recorded reply");
            const { id, status, error } = review.task;
            const { root, checks } = task;
            const result = review.result;
            cards.push({
              kind: "quality", id, root, status, error, checks, result: result && {
                score: result.score, summary: result.summary, conclusion: result.conclusion, fittedQuestion: result.fittedQuestion,
              },
            });
            continue;
          }
          const matching = reply?.kind === "response" && reply.process.find(block => block.kind === "task" && block.task.id === task.id);
          expect(matching).toMatchObject({
            kind: "task",
            task: {
              id: task.id, root: task.root, runId: task.runId, title: task.title, agentName: task.agentName, status: task.status,
              process: task.process, results: task.results,
            },
          });
          if (!matching || matching.kind !== "task") throw new Error("Original view has no delegated card at the recorded parent reply");
          const { id, root, status, error, agentName, title, parentTaskId, createdAt, process } = matching.task;
          cards.push({
            kind: "agent", id, root, status, error, agentName, title, parentTaskId, createdAt,
            process: process.mode === "page" ? { mode: "page", href: process.href } : { mode: process.mode },
          });
          visible.push({ taskId: task.id, replyRunId: task.root.runId, delegatedRunId: task.runId, status: task.status, process: task.process.mode,
            ...(reference && { pairedSeq: reference.cursor.seq }), results: task.results.length });
        }
        oldValues.push({
          sessionId, tasks: cards,
          queuedRuns: (snapshot.queuedRuns ?? []).map(({ runId, inputIds }) => ({ runId, inputIds })),
          preparationFailures: (snapshot.preparationFailures ?? []).map(({ runId, inputId, error }) => ({ runId, inputId, error })),
        });
      }
      expect(visible.map(({ status }) => status)).toEqual(expect.arrayContaining(["running", "completed"]));
      console.info(`[legacy task view] ${recording.source}: ${JSON.stringify(visible)}. Task GETs have no run cursor; only a separate parent GET witness may align one.`);

      const declaration = platformObjectTypes[AGENT_SESSION].reads?.taskSnapshot;
      const registration = agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === "taskSnapshot");
      expect(declaration, "the separate authorized per-session task read must be formally available").toMatchObject({
        source: "object", result: "platform:AgentSession/TaskSnapshot", delivery: "value", params: {},
      });
      expect(registration?.continuous?.delivery).toBe("value");
      const schema = platformReadResultShapes.get(declaration!.result)!.schema;
      const taskContext = context("taskSnapshot", sessionId);
      boundary.tasks.mockReset();
      for (const [index, { snapshot }] of recording.taskReads.entries()) {
        boundary.tasks.mockResolvedValueOnce({ snapshot: structuredClone(snapshot) });
        const plan = await registration!.plan(taskContext);
        const result = await plan.present([{ status: "ready", payload: null }], taskContext);
        expect(boundary.tasks).toHaveBeenLastCalledWith(sessionId, owner);
        expect(schema.parse(result), `bound read of recorded task GET ${index}`).toEqual(oldValues[index]);
      }

      boundary.taskStream.mockReset().mockResolvedValue(taskEventResponse(frames));
      let delivered = 0;
      boundary.tasks.mockReset().mockImplementation(async (selected: string, viewer: typeof owner, frame: AgentTasksFrame) => {
        expect(selected).toBe(sessionId);
        expect(viewer).toEqual(owner);
        const { snapshot } = recording.taskReads[delivered]!;
        expect(frame).toEqual({ ...snapshot, type: "tasks_snapshot", settled: false });
        return { snapshot: structuredClone(snapshot) };
      });
      const continuous = registration!.continuous!;
      let complete!: () => void;
      let fail!: (error: unknown) => void;
      const finished = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
      await continuous.admit!(taskContext);
      const release = await continuous.open(taskContext, undefined, {
        append: () => fail(new Error("Task snapshots replace the value")),
        end: response => fail(response),
        value(response, position) {
          try {
            expect(position).toBeUndefined();
            expect(response.status).toBe("ready");
            if (response.status !== "ready") throw new Error("Task snapshot was not ready");
            expect(schema.parse(response.value), `whole replacement of recorded task GET ${delivered}`).toEqual(oldValues[delivered]);
            if (++delivered === oldValues.length) complete();
          } catch (error) {
            fail(error);
          }
        },
      });
      try {
        await finished;
        expect(boundary.taskStream).toHaveBeenCalledTimes(1);
        expect(boundary.taskStream).toHaveBeenCalledWith(`/v1/channel/sessions/${sessionId}/events`, expect.any(AbortSignal));
      } finally {
        release();
      }
    }
  });

  it.skipIf(!metricTaskRecordingDirectory)("replays the successful MetricView task through the old card and registered terminal replacements", async () => {
    const { capture, storage, childProcess } = loadMetricTaskRecording(metricTaskRecordingDirectory!);
    const { build, sessionId, parentRunId, taskId, persisted } = capture;
    const root = { sessionId, runId: parentRunId };
    expect(build.version).toContain("ci425428");
    expect(capture.parentCursor.runId).toBe(parentRunId);
    expect(capture.childCursor).toEqual(childProcess.cursor);
    expect(capture.provider).toBe("ontology");
    expect(persisted).toMatchObject({
      taskId, requestedBySession: sessionId, requestedByRun: parentRunId,
      agentName: "取数员", agentNamePresent: true, agentNameType: "string",
      titlePresent: true, titleType: "string", titleCharacters: 23,
    });
    expect(storage.delegates).toEqual([persisted]);

    expect(childProcess).toMatchObject({ http: 200, run: taskId, status: "stopped" });
    const execution = storage.candidates.find(call => call.run_id === taskId && call.method === "execute-metric");
    expect(execution).toMatchObject({ tool_error: "false", known_metric_id_in_args: true });
    expect(childProcess.filtered).toContainEqual(expect.objectContaining({ callId: execution!.call_id, error: false }));
    const outputs = childProcess.filtered.filter(call => !call.error).flatMap(call => call.items);
    expect(outputs).toContainEqual(expect.objectContaining({ knownId: true, knownRevision: true, receipt: capture.metricReceipt }));
    expect(outputs).toContainEqual(expect.objectContaining({ receipt: capture.metricReceipt, aggregateRows: capture.metricRows }));
    expect(capture.metricRows).toHaveLength(6);
    expect(capture.metricRows.reduce((sum, row) => sum + row.count, 0)).toBe(1634);

    const registration = agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === "taskSnapshot");
    const continuous = registration?.continuous;
    expect(continuous?.delivery).toBe("value");
    if (!registration || !continuous?.admit) throw new Error("The registered task read and its admission must exist");
    const taskContext = context("taskSnapshot", sessionId);
    const display = { id: `agent-task-${taskId}`, name: persisted.agentName, title: "[private text withheld]", status: "Done", expandable: "false" };
    const taskFacts = { id: taskId, root, agentName: persisted.agentName, status: "completed", process: { mode: "inline" } };

    boundary.tasks.mockReset();
    for (const stage of [capture.firstRead, capture.terminalRead]) {
      expect(stage.oldPath).toBe(`/api/assistant/sessions/${sessionId}/tasks`);
      expect(stage.binding).toEqual([{
        source: { kind: "registered", applicationId: "app-builder", useId: "app-builder" },
        memberPath: [{ member: "chat" }],
        dataName: "taskSnapshot",
        inputs: { sessionTarget: { className: AGENT_SESSION, primaryKey: sessionId } },
      }]);
      expect(stage.results).toHaveLength(1);
      const recorded = stage.results[0];
      if (recorded?.status !== "ready") throw new Error("Expected the recorded ready read-batch item");
      const old = agentTasksSnapshotSchema.parse(stage.oldData);
      const oldTask = soleDelegatedTask(old.tasks);
      expect(oldTask).toMatchObject({
        ...taskFacts,
        runId: taskId,
        agentRef: { providerId: capture.provider, agentId: persisted.agentId },
        sessionRef: { providerId: capture.provider, sessionId: persisted.childSessionId },
      });
      expect(renderedTask(oldTask, sessionId)).toEqual(display);
      boundary.tasks.mockResolvedValueOnce({ snapshot: old });
      const plan = await registration.plan(taskContext);
      const value = agentSessionTaskSnapshotSchema.parse(await plan.present([{ status: "ready", payload: null }], taskContext));
      expect(boundary.tasks).toHaveBeenLastCalledWith(sessionId, owner);
      expect(value).toEqual(recorded.value);
      const card = soleDelegatedTask(value.tasks);
      expect(card).toMatchObject(taskFacts);
      expect(renderedTask(card, sessionId)).toEqual(display);
    }

    const { privateFrames, publicValueFrames } = capture;
    expect(privateFrames).toHaveLength(2);
    expect(publicValueFrames).toHaveLength(2);
    const oldFrames = await observeLegacyTasks(sessionId, privateFrames);
    for (const frame of oldFrames) {
      expect(frame.sessionId).toBe(sessionId);
      const card = soleDelegatedTask(frame.tasks);
      expect(card).toMatchObject({ ...taskFacts, runId: taskId });
      expect(renderedTask(card, sessionId)).toEqual(display);
    }

    // Only the Workbench task stream was captured. Supply its task facts at the existing
    // owner seam and use the test transport for Runtime framing, as with the earlier GET fixtures.
    boundary.session.mockReset().mockResolvedValue({ id: sessionId });
    boundary.taskStream.mockReset().mockResolvedValue(taskEventResponse(privateFrames));
    boundary.tasks.mockReset().mockImplementation(async (selected: string, viewer: typeof owner, frame: AgentTasksFrame) => {
      expect(selected).toBe(sessionId);
      expect(viewer).toEqual(owner);
      const { type: _type, settled: _settled, ...snapshot } = frame;
      return { snapshot };
    });
    const delivered: ProductPanelLiveReadFrame[] = [];
    const append = vi.fn();
    const end = vi.fn();
    await continuous.admit(taskContext);
    expect(boundary.session).toHaveBeenCalledWith(sessionId, owner);
    const release = await continuous.open(taskContext, undefined, {
      append,
      end,
      value(response, position) {
        delivered.push({ kind: "value", index: 0, response, ...(position !== undefined && { position }) });
      },
    });
    try {
      // The replay body is finite. Both observed values arrived before it closed.
      await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
      expect(end).toHaveBeenCalledWith({ status: "error", message: "Agent session task stream closed" });
      expect(append).not.toHaveBeenCalled();
      expect(boundary.tasks.mock.calls.map(([, , frame]) => frame)).toEqual(oldFrames);
      expect(publicValueFrames[0]).toEqual(publicValueFrames[1]);
      expect(delivered).toEqual(publicValueFrames);
      for (const frame of delivered) {
        if (frame.kind !== "value" || frame.response.status !== "ready") throw new Error("Expected a ready whole replacement");
        const card = soleDelegatedTask(agentSessionTaskSnapshotSchema.parse(frame.response.value).tasks);
        expect(card).toMatchObject(taskFacts);
        expect(renderedTask(card, sessionId)).toEqual(display);
      }
    } finally {
      release();
    }
    console.info(`[MetricView ${build.version}] task ${taskId} / parent ${parentRunId}: ${persisted.agentName}, completed, inline; two whole terminal values; metric receipt ${capture.metricReceipt}`);
  });

  it("accounts for eleven required state boundaries without inventing cuts", () => {
    const captures: Recording[] = [];
    for (const scenario of scenarios) {
      try {
        captures.push(...loadRecordings(scenario));
      } catch (error) {
        console.info(`[capture unavailable] ${scenario}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    expect(captures.length, "the ledger requires actual recordings").toBeGreaterThan(0);
    const ledger = coverageLedger(captures);
    for (const entry of ledger) {
      if (entry.actual.length) {
        console.info(`[cut coverage] ${entry.name}: ${entry.actual.length} independent recorded inputs. First: ${entry.actual[0]!.cursor} (${entry.actual[0]!.source})`);
      } else {
        console.info(`[cut coverage] ${entry.name}: ${entry.missing}. ${entry.alternative ? `Fixed-revision alternative: ${entry.alternative.test} covers ${entry.alternative.covers}` : "no corresponding alternative evidence"}`);
      }
    }
    expect(ledger.filter(entry => entry.blocked).map(entry => entry.name), "uncovered required boundaries").toEqual([]);
  });
});
