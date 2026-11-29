import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentSessionHistoryValueSchema,
  agentSessionReplyItemSchema,
  decodeAgentSessionRunPosition,
  encodeAgentSessionRunPosition,
} from "@ontomato/contracts/agent-session-read-values";
import { AGENT_SESSION, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import type { RegisteredContinuousReadSink, RegisteredDataReadContext } from "../registered-data-read";

const sessionId = "11111111-1111-4111-8111-111111111111";
const runId = "33333333-3333-4333-8333-333333333333";
const streamId = "44444444-4444-4444-8444-444444444444";
const replacementStreamId = "55555555-5555-4555-8555-555555555555";
const owner = { domainId: "domain-1", userId: "user-1" };

const runtime = vi.hoisted(() => ({
  streamCalls: [] as Array<Record<string, unknown>>,
  frameSets: [] as Array<Array<Record<string, unknown>>>,
  snapshots: new Map<string, Record<string, unknown>>(),
  runCalls: [] as string[],
}));
const service = vi.hoisted(() => ({
  history: vi.fn(),
  ownRun: vi.fn(),
}));
const store = vi.hoisted(() => ({
  session: vi.fn(),
}));

vi.mock("../../../infrastructure/agent-runtime/client", () => ({
  RuntimeClient: class {
    async stream(
      cursor: Record<string, unknown>,
      onFrame: (frame: Record<string, unknown>) => Promise<void>,
      signal: AbortSignal,
    ) {
      runtime.streamCalls.push(structuredClone(cursor));
      const frames = runtime.frameSets[runtime.streamCalls.length - 1] ?? [];
      for (const frame of frames) {
        if (signal.aborted) return;
        await onFrame(frame);
      }
    }
    async run(id: string) {
      runtime.runCalls.push(id);
      return runtime.snapshots.get(id);
    }
    async sessionStatuses() {
      return [];
    }
  },
}));

vi.mock("../../assistant/service", () => ({
  assistantService: service,
}));

vi.mock("../../assistant/store", () => ({
  assistantStore: {
    session: store.session,
    listSessions: vi.fn(),
    renameSession: vi.fn(),
  },
}));

vi.mock("../../platform-home/service", () => ({
  favoriteTargetKey: (objectType: string, primaryKey: string) => JSON.stringify([objectType, primaryKey]),
  readFavoriteKeySet: vi.fn(async () => new Set()),
  isFavoriteTarget: vi.fn(async () => false),
}));

import { agentSessionDataReadRegistrations } from "../agent-session-panel";

function context(method: string): RegisteredDataReadContext {
  return {
    owner,
    credentials: { token: "token", locale: "en" },
    selection: { kind: "platform", typeId: AGENT_SESSION, method, primaryKey: sessionId },
    params: {},
    inputs: {},
    projection: {},
    cache: {},
    rowOperations: [],
  } as unknown as RegisteredDataReadContext;
}

function sink() {
  return {
    append: vi.fn(),
    value: vi.fn(),
    end: vi.fn(),
  } as {
    append: ReturnType<typeof vi.fn>;
    value: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  } & RegisteredContinuousReadSink;
}

function envelope(seq: number, event: Record<string, unknown>, stream = streamId) {
  return {
    type: "event",
    envelope: {
      sessionId,
      cursor: { runId, streamId: stream, seq },
      timestamp: "2026-11-29T00:00:00.000Z",
      event,
    },
  };
}

const pendingAssistant = {
  role: "assistant",
  content: [{ type: "text", text: "" }],
  api: null,
  provider: null,
  model: null,
  usage: null,
  stopReason: "pending",
  timestamp: 1,
};


const agentId = "22222222-2222-4222-8222-222222222222";
const userMessage = { role: "user", content: "question", timestamp: 2 };
const userRecord = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  runId,
  messageSeq: 2,
  contextSeq: 2,
  message: userMessage,
};


const toolCallId = "call-history-1";
const assistantRecord = {
  id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  runId,
  messageSeq: 3,
  contextSeq: 3,
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "checking the workspace" },
      { type: "text", text: "I will inspect it." },
      { type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "node skills/demo/run.mjs" } },
    ],
    api: null,
    provider: null,
    model: null,
    usage: {
      input: 3,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      reasoning: 4,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 3,
  },
};
const toolResultRecord = {
  id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  runId,
  messageSeq: 4,
  contextSeq: 4,
  message: {
    role: "toolResult",
    toolCallId,
    toolName: "bash",
    content: [{ type: "text", text: "history tool output" }],
    isError: false,
    outcome: "success",
    timestamp: 4,
  },
};

function internalRun() {
  return {
    id: runId,
    sessionId,
    status: "running",
    stopReason: null,
    errorMessage: null,
    answerMessageId: null,
    workspaceCommit: null,
    createdAt: "2026-11-29T00:00:00.000Z",
    finishedAt: null,
    resolvedSkills: [],
    executionUserId: null,
    definition: { systemPrompt: "private definition" },
  };
}

function serviceHistoryPage() {
  const run = internalRun();
  return {
    session: {
      id: sessionId,
      agentId,
      applicationId: null,
      title: "Session",
      workspaceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
      latestRun: { id: runId, status: "running", stopReason: null },
      origin: "user",
    },
    messages: [userRecord, assistantRecord, toolResultRecord],
    pendingQuestions: [],
    runs: [{ ...run, details: [], usageUpdate: null }],
    latestRun: {
      run,
      cursor: { runId, streamId, seq: 4 },
      messages: [userRecord],
      pendingQuestions: [],
      pendingMessages: [],
      toolExecutions: [],
      artifacts: [],
    },
    page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:2`, messageSeq: 2 },
  };
}

function registration(method: string) {
  return agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === method)!;
}

beforeEach(() => {
  runtime.streamCalls = [];
  runtime.frameSets = [];
  runtime.snapshots.clear();
  runtime.runCalls = [];
  service.history.mockReset();
  service.ownRun.mockReset();
  service.ownRun.mockResolvedValue(undefined);
  store.session.mockReset();
  store.session.mockResolvedValue({ id: sessionId });
});

describe("platform:AgentSession history and reply reads", () => {
  it("declares the paginated history value and the append reply item on the session owner", () => {
    expect(platformObjectTypes[AGENT_SESSION].reads?.history).toMatchObject({
      source: "object",
      params: { before: "cursor" },
      result: "platform:AgentSession/History",
    });
    expect(platformObjectTypes[AGENT_SESSION].reads?.reply).toMatchObject({
      source: "object",
      params: { position: "cursor" },
      requiredParams: ["position"],
      delivery: "append",
      result: "platform:AgentSession/ReplyItem",
    });
  });

  it("carries run, stream and sequence together in one serializable position", () => {
    const cursor = { runId, streamId, seq: 41 };
    expect(decodeAgentSessionRunPosition(encodeAgentSessionRunPosition(cursor))).toEqual(cursor);
  });

  it("validates a complete public history page and rejects system messages in the owner payload", () => {
    const run = {
      id: runId,
      status: "running",
      stopReason: null,
      errorMessage: null,
      answerMessageId: null,
      workspaceCommit: null,
      createdAt: "2026-11-29T00:00:00.000Z",
      finishedAt: null,
      process: [],
    };
    const record = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      runId,
      messageSeq: 2,
      contextSeq: 2,
      message: { role: "user", content: "question", timestamp: 2 },
    };
    const question = {
      requestId: "88888888-8888-4888-8888-888888888888",
      source: { session: { providerId: "workbench", sessionId }, runId },
      message: "Continue?",
      defaultAssumption: "Continue",
      options: [{ label: "Yes", isDefault: true }, { label: "No" }],
    };
    const snapshot = {
      run,
      cursor: { runId, streamId, seq: 4 },
      messages: [record],
      pendingQuestions: [question],
      pendingMessages: [],
      artifacts: [],
    };
    const history = {
      session: {
        id: sessionId,
        agentId: "22222222-2222-4222-8222-222222222222",
        applicationId: null,
        title: "Session",
        workspaceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
        latestRun: { id: runId, status: "running", stopReason: null },
        origin: "user",
      },
      messages: [record],
      pendingQuestions: [question],
      runs: [run],
      latestRun: snapshot,
      replyPosition: encodeAgentSessionRunPosition(snapshot.cursor),
      page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:2`, messageSeq: 2 },
    };
    expect(agentSessionHistoryValueSchema.safeParse(history).success).toBe(true);
    const privateHistory = structuredClone(history);
    privateHistory.messages[0].message.role = "system";
    expect(agentSessionHistoryValueSchema.safeParse(privateHistory).success).toBe(false);
    const mismatchedRun = structuredClone(history);
    mismatchedRun.latestRun!.cursor.runId = replacementStreamId;
    expect(agentSessionHistoryValueSchema.safeParse(mismatchedRun).success).toBe(false);
  });

  it("reads history through the formal service with the page cursor unchanged", async () => {
    const before = `${sessionId}:80`;
    service.history.mockResolvedValue(serviceHistoryPage());
    const readContext = context("history");
    readContext.params.before = before;
    const plan = await registration("history").plan(readContext);
    expect(plan.reads).toEqual([{}]);
    const result = agentSessionHistoryValueSchema.parse(await plan.present([{ status: "ready", payload: null }], readContext));
    expect(service.history).toHaveBeenCalledWith(sessionId, owner, { before });
    expect(agentSessionHistoryValueSchema.safeParse(result).success).toBe(true);
    expect(result.messages[0].message).toEqual(userMessage);
    expect(result.runs[0]).not.toHaveProperty("resolvedSkills");
    expect(result.runs[0]).not.toHaveProperty("executionUserId");
    expect(result.latestRun!.run).not.toHaveProperty("definition");
    expect(result.replyPosition).toBeNull();
  });

  it("supplies the running tail position as the opaque seed for the first reply observation", async () => {
    const page = serviceHistoryPage();
    const readContext = context("history");
    const plan = await registration("history").plan(readContext);
    const read = async () => agentSessionHistoryValueSchema.parse(
      await plan.present([{ status: "ready", payload: null }], readContext));
    service.history.mockResolvedValueOnce(page);
    const tail = await read();
    expect(tail.replyPosition).toBe(encodeAgentSessionRunPosition(tail.latestRun!.cursor));
    service.history.mockResolvedValueOnce({
      ...page, latestRun: { ...page.latestRun!, run: { ...page.latestRun!.run, status: "stopped", stopReason: "stop" } },
    }).mockResolvedValueOnce({ ...page, latestRun: null });
    expect((await read()).replyPosition).toBeNull();
    expect((await read()).replyPosition).toBeNull();
  });

  it("projects run times, token usage and display-only process entries into history", async () => {
    service.history.mockResolvedValue(serviceHistoryPage());
    const readContext = context("history");
    const plan = await registration("history").plan(readContext);
    const result = agentSessionHistoryValueSchema.parse(await plan.present([{ status: "ready", payload: null }], readContext));
    const run = result.runs[0]!;
    expect(run.createdAt).toBe("2026-11-29T00:00:00.000Z");
    expect(run).toHaveProperty("finishedAt");
    expect(run).not.toHaveProperty("usage");
    expect(run.usageReport).toBeUndefined();
    expect(result.messages.find(row => row.id === assistantRecord.id)?.message).toMatchObject({
      usageCounts: { input: 3, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 4, totalTokens: 15 },
    });
    expect(run.process).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "thinking", text: "checking the workspace", status: "done" }),
      expect.objectContaining({ kind: "note", text: "I will inspect it.", final: true }),
      expect.objectContaining({
        kind: "tool",
        toolCallId,
        toolName: "bash",
        skill: "demo",
        status: "completed",
        input: JSON.stringify({ command: "node skills/demo/run.mjs" }, null, 2),
        output: "history tool output",
      }),
    ]));
    expect(result.messages).toHaveLength(2);
    expect(JSON.stringify(result.messages)).not.toContain('"role":"toolResult"');
    expect(JSON.stringify(run.process)).not.toContain('"arguments"');
    expect(result.latestRun!.run.process).toEqual(run.process);
  });

  it("preserves top-level runtime presentation in the latest history cut and a replacement cut", async () => {
    const page = serviceHistoryPage();
    const diagnostic = { category: "diagnostic", key: "report", text: "Report opened", level: "info", action: null, ref: null, scope: "run" };
    const facts = {
      details: [{ detail: diagnostic, timestamp: 2 }],
      usageUpdate: { total: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
        last: { input: 11, output: 7, cacheRead: 5, cacheWrite: 3, reasoning: 2, totalTokens: 0 } },
    };
    const snapshot = { ...page.latestRun, ...facts };
    service.history.mockResolvedValue({ ...page, runs: [], latestRun: snapshot });
    const ctx = context("history");
    const history = agentSessionHistoryValueSchema.parse(await (await registration("history").plan(ctx)).present([{ status: "ready" }], ctx));
    runtime.snapshots.set(runId, snapshot);
    runtime.frameSets = [[{ type: "snapshot_required", runId, reason: "buffer_lost" }], []];
    const reader = sink();
    const stop = await registration("reply").continuous!.open(context("reply"), encodeAgentSessionRunPosition(snapshot.cursor), reader);
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(1));
    stop();
    for (const cut of [history.latestRun, reader.append.mock.calls[0]![0][0].snapshot]) {
      expect(cut.run.usageReport.lastCallTokens).toBe(28);
      expect(cut.run.process).toContainEqual(expect.objectContaining({ kind: "detail", detail: diagnostic }));
    }
  });

  it("keeps the opening question outside the process and a running tool in progress", async () => {
    const page = serviceHistoryPage();
    service.history.mockResolvedValue({ ...page, messages: [userRecord, assistantRecord] });
    const ctx = context("history");
    const history = agentSessionHistoryValueSchema.parse(await (await registration("history").plan(ctx)).present([{ status: "ready" }], ctx));
    expect(history.runs[0]!.process.filter(entry => entry.kind === "input")).toEqual([]);
    expect(history.runs[0]!.process).toContainEqual(expect.objectContaining({ kind: "tool", status: "running" }));
  });

  it("places an input received early but consumed after the assistant inside the response", async () => {
    const page = serviceHistoryPage();
    const steered = { ...userRecord, id: "77777777-7777-4777-8777-777777777777", messageSeq: 2, contextSeq: 3,
      message: { ...userMessage, content: "Follow up" } };
    const before = { ...assistantRecord, messageSeq: 3, contextSeq: 2 };
    service.history.mockResolvedValue({ ...page, messages: [steered, before] });
    const ctx = context("history");
    const history = agentSessionHistoryValueSchema.parse(await (await registration("history").plan(ctx)).present([{ status: "ready" }], ctx));
    for (const run of [history.runs[0]!, history.latestRun!.run]) {
      expect(run.process.at(-1)).toMatchObject({ kind: "input", messageId: steered.id, text: "Follow up" });
    }
  });

  it("resumes the exact runtime cursor, filters private system messages and does not renumber public frames", async () => {
    const initial = { runId, streamId, seq: 5 };
    runtime.frameSets = [[
      envelope(8, {
        type: "message_start",
        messageId: "66666666-6666-4666-8666-666666666666",
        message: pendingAssistant,
      }),
      envelope(9, {
        type: "message_end",
        messageId: "77777777-7777-4777-8777-777777777777",
        messageSeq: 2,
        contextSeq: null,
        message: { role: "system", content: "private supervisor instructions", timestamp: 2 },
      }),
      envelope(10, {
        type: "message_update",
        messageId: "66666666-6666-4666-8666-666666666666",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello" },
      }),
      envelope(11, {
        type: "message_update",
        messageId: "66666666-6666-4666-8666-666666666666",
        assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "{\"command\":" },
      }),
    ]];
    const readContext = context("reply");
    readContext.params.position = encodeAgentSessionRunPosition(initial);
    const reader = sink();
    const stop = await registration("reply").continuous!.open(readContext, undefined, reader);
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(2));
    stop();

    expect(service.ownRun).toHaveBeenCalledWith(sessionId, runId, owner);
    expect(runtime.streamCalls[0]).toEqual(initial);
    const delivered = reader.append.mock.calls.map(([items, position]) => ({ items, position }));
    expect(delivered.map(({ position }) => decodeAgentSessionRunPosition(position).seq)).toEqual([8, 10]);
    for (const { items } of delivered) {
      expect(items).toHaveLength(1);
      expect(agentSessionReplyItemSchema.safeParse(items[0]).success).toBe(true);
    }
    expect(delivered[1]!.items[0].envelope.event).toMatchObject({
      type: "message_content_changed",
      messageId: "66666666-6666-4666-8666-666666666666",
      contentKind: "text",
      delta: "Hello",
    });
    expect(JSON.stringify(delivered)).not.toContain("toolcall_delta");
    expect(JSON.stringify(delivered)).not.toContain("private supervisor instructions");
    expect(runtime.runCalls).toEqual([]);
    expect(reader.end).not.toHaveBeenCalled();
  });

  it("uses the consumer's last acknowledged position unchanged when a separate observation reconnects", async () => {
    runtime.frameSets = [[]];
    const first = sink();
    const firstStop = await registration("reply").continuous!.open(
      context("reply"),
      encodeAgentSessionRunPosition({ runId, streamId, seq: 8 }),
      first,
    );
    firstStop();
    const resumed = { runId, streamId, seq: 10 };
    const second = sink();
    const secondStop = await registration("reply").continuous!.open(
      context("reply"),
      encodeAgentSessionRunPosition(resumed),
      second,
    );
    secondStop();
    expect(runtime.streamCalls).toEqual([{ runId, streamId, seq: 8 }, resumed]);
    expect(service.ownRun).toHaveBeenCalledTimes(2);
  });

  it("answers snapshot_required with an authoritative filtered snapshot and resubscribes from its new position", async () => {
    const initial = { runId, streamId, seq: 11 };
    const replacement = { runId, streamId: replacementStreamId, seq: 12 };
    const questionId = "88888888-8888-4888-8888-888888888888";
    runtime.snapshots.set(runId, {
      run: {
        id: runId,
        sessionId,
        status: "running",
        stopReason: null,
        errorMessage: null,
        answerMessageId: null,
        workspaceCommit: null,
        createdAt: "2026-11-29T00:00:00.000Z",
        finishedAt: null,
        resolvedSkills: [],
        executionUserId: null,
        definition: { systemPrompt: "private definition" },
      },
      cursor: replacement,
      messages: [
        {
          id: "99999999-9999-4999-8999-999999999999",
          runId,
          messageSeq: 1,
          contextSeq: null,
          message: { role: "system", content: "private supervisor instructions", timestamp: 1 },
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          runId,
          messageSeq: 2,
          contextSeq: 2,
          message: { role: "user", content: "question", timestamp: 2 },
        },
      ],
      pendingQuestions: [{
        requestId: questionId,
        source: { session: { providerId: "workbench", sessionId }, runId },
        message: "Continue?",
        defaultAssumption: "Continue",
        options: [{ label: "Yes", isDefault: true }, { label: "No" }],
      }],
      pendingMessages: [
        { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", message: { role: "system", content: "private pending instructions", timestamp: 3 } },
      ],
      outcome: { ownerOnlyProbe: 123 },
      toolExecutions: [{ toolCallId: "active-tool", toolName: "read", args: { path: "report.md" }, status: "running", result: null }],
      artifacts: [],
    });
    runtime.frameSets = [
      [{ type: "snapshot_required", runId, reason: "stream_replaced" }],
      [envelope(13, {
        type: "message_update",
        messageId: "66666666-6666-4666-8666-666666666666",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "after replacement" },
      }, replacementStreamId), envelope(14, {
        type: "tool_execution_end", toolCallId: "active-tool", toolName: "read",
        isError: false, outcome: "success", result: { content: [{ type: "text", text: "done" }], details: {} },
      }, replacementStreamId)],
    ];
    const reader = sink();
    const stop = await registration("reply").continuous!.open(context("reply"), encodeAgentSessionRunPosition(initial), reader);
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(3));
    stop();

    const [snapshotItems, snapshotPosition] = reader.append.mock.calls[0]!;
    const replacementItem = snapshotItems[0];
    expect(agentSessionReplyItemSchema.safeParse(replacementItem).success).toBe(true);
    expect(replacementItem).toMatchObject({ type: "snapshot", snapshot: { run: { id: runId } } });
    expect(replacementItem.snapshot.run).not.toHaveProperty("definition");
    expect(replacementItem.snapshot.run).not.toHaveProperty("outcome");
    expect(replacementItem.snapshot.run.process).toContainEqual(expect.objectContaining({
      toolCallId: "active-tool", toolName: "read", input: JSON.stringify({ path: "report.md" }, null, 2),
    }));
    const endItem = reader.append.mock.calls[2]![0][0];
    expect(agentSessionReplyItemSchema.safeParse(endItem).success).toBe(true);
    expect(endItem.envelope.event.entry).toMatchObject({ toolCallId: "active-tool", status: "completed", output: "done" });
    expect(endItem.envelope.event.entry).not.toHaveProperty("input");
    expect(replacementItem.snapshot.messages).toHaveLength(1);
    expect(replacementItem.snapshot.messages[0].message.role).toBe("user");
    expect(replacementItem.snapshot.pendingMessages).toEqual([]);
    expect(replacementItem.snapshot.pendingQuestions[0]).toMatchObject({ requestId: questionId });
    expect(decodeAgentSessionRunPosition(snapshotPosition)).toEqual(replacement);
    expect(runtime.streamCalls[1]).toEqual(replacement);
    const [eventItems, eventPosition] = reader.append.mock.calls[1]!;
    expect(eventItems[0]).toMatchObject({ type: "event", envelope: { cursor: { seq: 13, streamId: replacementStreamId } } });
    expect(decodeAgentSessionRunPosition(eventPosition)).toEqual({ ...replacement, seq: 13 });
  });


  it("projects the same public message in history and append delivery", async () => {
    service.history.mockResolvedValue(serviceHistoryPage());
    const historyContext = context("history");
    const historyPlan = await registration("history").plan(historyContext);
    const history = agentSessionHistoryValueSchema.parse(
      await historyPlan.present([{ status: "ready", payload: null }], historyContext),
    );
    runtime.frameSets = [[envelope(8, {
      type: "message_end",
      messageId: userRecord.id,
      messageSeq: 2,
      contextSeq: 2,
      message: userMessage,
    })]];
    const reader = sink();
    const stop = await registration("reply").continuous!.open(
      context("reply"),
      encodeAgentSessionRunPosition({ runId, streamId, seq: 5 }),
      reader,
    );
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(1));
    stop();
    const appended = reader.append.mock.calls[0]![0][0];
    expect(appended.envelope.event.type).toBe("message_end");
    expect(appended.envelope.event.message).toEqual(history.messages[0]!.message);
  });


  it("delivers the most recent call as one owner-computed token number", async () => {
    runtime.frameSets = [[envelope(8, {
      type: "usage_updated",
      usage: {
        total: { input: 300, output: 100, cacheRead: 40, cacheWrite: 20, totalTokens: 460 },
        last: { input: 11, output: 7, cacheRead: 5, cacheWrite: 3, reasoning: 2, totalTokens: 0 },
        turn: null,
        messageId: null,
      },
    })]];
    const reader = sink();
    const stop = await registration("reply").continuous!.open(
      context("reply"),
      encodeAgentSessionRunPosition({ runId, streamId, seq: 5 }),
      reader,
    );
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(1));
    stop();
    const usage = reader.append.mock.calls[0]![0][0].envelope.event.usage;
    expect(usage).toEqual({
      counts: { input: 300, output: 100, cacheRead: 40, cacheWrite: 20, totalTokens: 460 },
      lastCallTokens: 28,
    });
    expect(usage).not.toHaveProperty("last");
  });

  it("rejects scalar, system and category-less append values while admitting an unknown process category", () => {
    const cursor = { runId, streamId, seq: 8 };
    const item = (event: unknown) => ({
      type: "event",
      envelope: { sessionId, cursor, timestamp: "2026-11-29T00:00:00.000Z", event },
    });
    expect(agentSessionReplyItemSchema.safeParse(item(42)).success).toBe(false);
    expect(agentSessionReplyItemSchema.safeParse(item({
      type: "message_end",
      messageId: userRecord.id,
      messageSeq: 2,
      contextSeq: 2,
      message: { role: "system", content: "private", timestamp: 2 },
    })).success).toBe(false);
    expect(agentSessionReplyItemSchema.safeParse(item({
      type: "process_changed",
      entry: {
        key: `detail:${runId}:d1`, runId, kind: "detail",
        detail: { key: "d1", text: "A future step" },
      },
    })).success).toBe(false);
    expect(agentSessionReplyItemSchema.safeParse(item({
      type: "process_changed",
      entry: {
        key: `detail:${runId}:d1`, runId, kind: "detail",
        detail: { key: "d1", text: "A warning", category: "diagnostic", ref: null, scope: "run" },
      },
    })).success).toBe(false);
    const future = agentSessionReplyItemSchema.parse(item({
      type: "process_changed",
      entry: {
        key: `detail:${runId}:d1`, runId, kind: "detail",
        detail: { key: "d1", text: "A future step", category: "future_category", ref: null, scope: "run", futureSpecific: "extra" },
      },
    }));
    expect(JSON.stringify(future)).not.toContain("futureSpecific");
  });

  it("delivers tool input and output as display text without structured arguments or result payloads", async () => {
    const args = { command: "node skills/demo/run.mjs", secretInput: "visible-input" };
    runtime.frameSets = [[
      envelope(8, { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args }),
      envelope(9, {
        type: "tool_execution_update",
        toolCallId: "call-1",
        toolName: "bash",
        args,
        partialResult: { text: "partial output", data: { hidden: "structured-secret" } },
      }),
      envelope(10, {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "final output" }], details: {} },
        isError: false,
        outcome: "success",
      }),
    ]];
    const reader = sink();
    const stop = await registration("reply").continuous!.open(
      context("reply"),
      encodeAgentSessionRunPosition({ runId, streamId, seq: 5 }),
      reader,
    );
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(3));
    stop();
    const entries = reader.append.mock.calls.map(([items]) => items[0].envelope.event.entry);
    expect(entries[0]).toMatchObject({ kind: "tool", status: "running", input: JSON.stringify(args, null, 2) });
    expect(entries[1]).toMatchObject({ kind: "tool", status: "running", output: "partial output" });
    expect(entries[2]).toMatchObject({ kind: "tool", status: "completed", output: "final output" });
    expect(entries[0]).not.toHaveProperty("output");
    expect(entries[1].input).toBe(JSON.stringify(args, null, 2));
    expect(entries[2]).not.toHaveProperty("input");
    for (const entry of entries) {
      expect(entry).not.toHaveProperty("args");
      expect(entry).not.toHaveProperty("result");
      expect(entry).not.toHaveProperty("partialResult");
    }
    expect(JSON.stringify(reader.append.mock.calls)).not.toContain("structured-secret");
  });

  it("keeps a tool update valid after reopening after its start", async () => {
    const args = { command: "status" };
    runtime.frameSets = [[envelope(9, {
      type: "tool_execution_update", toolCallId: "call-1", toolName: "bash",
      args, partialResult: { text: "progress" },
    })]];
    const reader = sink();
    const position = encodeAgentSessionRunPosition({ runId, streamId, seq: 8 });
    const stop = await registration("reply").continuous!.open(context("reply"), position, reader);
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(1));
    stop();

    const item = reader.append.mock.calls[0]![0][0];
    expect(agentSessionReplyItemSchema.safeParse(item).success).toBe(true);
    expect(item.envelope.event.entry).toMatchObject({
      toolCallId: "call-1", toolName: "bash", output: "progress", input: JSON.stringify(args, null, 2),
    });
    expect(item.envelope.event.entry).not.toHaveProperty("order");
  });

  it("keeps unprojected business result properties out of the public end item", async () => {
    runtime.frameSets = [[envelope(14, {
      type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null,
      answerMessageId: null, workspaceCommit: null, messages: [], outcome: { ownerOnlyProbe: 123 },
    })]];
    const reader = sink();
    const position = encodeAgentSessionRunPosition({ runId, streamId, seq: 13 });
    const stop = await registration("reply").continuous!.open(context("reply"), position, reader);
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(1));
    stop();

    const item = reader.append.mock.calls[0]![0][0];
    expect(item.envelope.event).not.toHaveProperty("outcome");
    expect(agentSessionReplyItemSchema.safeParse(item).success).toBe(true);
  });

  it("refuses to open a reply without the position handed out by the history snapshot", async () => {
    await expect(registration("reply").continuous!.open(context("reply"), undefined, sink()))
      .rejects.toMatchObject({ status: 400, code: "AGENT_SESSION_RUN_POSITION_REQUIRED" });
    expect(service.ownRun).not.toHaveBeenCalled();
  });
});
