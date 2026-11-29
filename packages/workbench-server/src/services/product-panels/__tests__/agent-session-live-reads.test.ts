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

function registration(method: string) {
  return agentSessionDataReadRegistrations.find(item => item.typeId === AGENT_SESSION && item.method === method)!;
}

beforeEach(() => {
  runtime.streamCalls = [];
  runtime.frameSets = [];
  runtime.snapshots.clear();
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
      toolExecutions: [],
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
    const page = { first: true };
    service.history.mockResolvedValue(page);
    const readContext = context("history");
    readContext.params.before = before;
    const plan = await registration("history").plan(readContext);
    expect(plan.reads).toEqual([{}]);
    await expect(plan.present([{ status: "ready", payload: null }], readContext)).resolves.toBe(page);
    expect(service.history).toHaveBeenCalledWith(sessionId, owner, { before });
  });

  it("resumes the exact runtime cursor, filters private system messages and does not renumber public frames", async () => {
    const initial = { runId, streamId, seq: 7 };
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
    expect(JSON.stringify(delivered)).not.toContain("private supervisor instructions");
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
      toolExecutions: [],
      artifacts: [],
    });
    runtime.frameSets = [
      [{ type: "snapshot_required", runId, reason: "stream_replaced" }],
      [envelope(13, {
        type: "message_update",
        messageId: "66666666-6666-4666-8666-666666666666",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "after replacement" },
      }, replacementStreamId)],
    ];
    const reader = sink();
    const stop = await registration("reply").continuous!.open(context("reply"), encodeAgentSessionRunPosition(initial), reader);
    await vi.waitFor(() => expect(reader.append).toHaveBeenCalledTimes(2));
    stop();

    const [snapshotItems, snapshotPosition] = reader.append.mock.calls[0]!;
    const replacementItem = snapshotItems[0];
    expect(agentSessionReplyItemSchema.safeParse(replacementItem).success).toBe(true);
    expect(replacementItem).toMatchObject({ type: "snapshot", snapshot: { run: { id: runId } } });
    expect(replacementItem.snapshot.run).not.toHaveProperty("definition");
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

  it("refuses to open a reply without the position handed out by the history snapshot", async () => {
    await expect(registration("reply").continuous!.open(context("reply"), undefined, sink()))
      .rejects.toMatchObject({ status: 400, code: "AGENT_SESSION_RUN_POSITION_REQUIRED" });
    expect(service.ownRun).not.toHaveBeenCalled();
  });
});
