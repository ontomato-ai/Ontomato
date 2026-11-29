import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { RuntimeRunSnapshot } from "@ontomato/contracts/agent-runtime";
import { codeLimitsSchema } from "@ontomato/contracts/agent-runtime-code";
import type { RuntimeAgentEvent } from "@ontomato/contracts/agent-runtime-events";
import {
  agentSessionTaskProcessItemSchema,
  encodeAgentSessionRunPosition,
} from "@ontomato/contracts/agent-session-read-values";
import type { ChannelAgentTask } from "@ontomato/contracts/agent-tasks";
import { AGENT_SESSION, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { HttpError } from "../../../utils/errors";
import { assistantStore } from "../../assistant/store";
import { PanelReadBatchCache } from "../member-path";
import type { RegisteredDataReadContext, RegisteredDataReadRegistration } from "../registered-data-read";

const id = (value: number) => `11111111-1111-4111-8111-${String(value).padStart(12, "0")}`;
const parentSession = id(1), taskId = id(2), childSession = id(3), childRun = id(4), parentRun = id(5);
const streamId = id(6), replacementStreamId = id(7), noteId = id(8), answerId = id(9);
const instructionId = id(10), questionId = id(11), inputId = id(12);
const parentTask = "/v1/channel/sessions/" + parentSession + "/tasks";
const processPath = parentTask + "/" + taskId + "/process";
const eventPath = processPath + "/events";
const reader = { domainId: "reader-domain", userId: "authorized-reader" };
const credentials = { token: "viewer-token" };
const time = "2026-11-29T00:10:00.000Z";
const context: RegisteredDataReadContext = {
  owner: reader, credentials,
  selection: { kind: "platform", typeId: AGENT_SESSION, method: "taskProcess", primaryKey: parentSession },
  params: { taskId }, inputs: {}, rowOperations: [],
  cache: new PanelReadBatchCache(reader, credentials),
  projection: {
    id: "builtin-product-task-process-fixture", name: "Task process", description: "",
    componentId: "@ontomato/sdk:AgentChat", config: {}, inputs: {}, outputs: {}, data: {},
    visibility: "platform", domainId: null, ownerId: null, revision: 1, createdAt: time, updatedAt: time, editable: false,
  },
};
const task: ChannelAgentTask = {
  kind: "agent", id: taskId, root: { sessionId: parentSession, runId: parentRun }, parentTaskId: null,
  status: "running", error: null, createdAt: time, agentName: "Analyst", title: "Calculate the totals",
  process: { mode: "inline", runtimeSessionId: childSession, runtimeRunId: childRun },
  requestedBy: { session: { providerId: "workbench", sessionId: parentSession }, runId: parentRun },
  agentRef: { providerId: "private-child-provider", agentId: id(13) },
  sessionRef: { providerId: "private-child-provider", sessionId: childSession },
  runId: childRun, results: [],
};
const instruction = { role: "user", content: "Private delegation instruction", timestamp: 1 } as const;
const note = { role: "assistant", api: null, provider: "private-model-provider", model: null,
  usage: null, stopReason: "stop", timestamp: 2, content: [{ type: "text", text: "I will inspect the rows." }],
} as const;
const question = { role: "notification", kind: "agent-question",
  source: { session: task.sessionRef, runId: childRun }, content: "Which month?", timestamp: 3,
  defaultAssumption: "April",
} as const;
const input = { role: "notification", kind: "agent-answer",
  source: { kind: "user" }, replyTo: questionId, content: "Use May", timestamp: 4,
} as const;
const timestampedAnswer = { ...note, timestamp: 5, content: [{ type: "text", text: "The total is 42." }] } as const;
const usageCounts = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 };

function snapshot(seq: number, stream = streamId, stopped = false): RuntimeRunSnapshot {
  return {
    run: {
      id: childRun, sessionId: childSession, domainId: reader.domainId, correlationId: "run-correlation",
      language: "en", status: stopped ? "stopped" : "running", createdAt: time, finishedAt: stopped ? time : null,
      stopReason: stopped ? "stop" : null, errorMessage: null, answerMessageId: stopped ? answerId : null,
      workspaceCommit: "c".repeat(40), resolvedSkills: [], executionUserId: "private-execution-user",
      definition: {
        systemPrompt: "Private system prompt", modelId: "private-model", reasoningLevel: "low",
        skills: [], sandbox: { limits: codeLimitsSchema.parse({}) }, externalMcp: [],
      },
    },
    cursor: { runId: childRun, streamId: stream, seq },
    messages: [
      { id: instructionId, runId: childRun, messageSeq: 1, contextSeq: 1, message: instruction },
      { id: noteId, runId: childRun, messageSeq: 2, contextSeq: 2,
        message: { ...note, content: [...note.content],
          usage: { ...usageCounts, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      { id: questionId, runId: childRun, messageSeq: 3, contextSeq: 3, message: question },
      ...(stopped ? [
        { id: inputId, runId: childRun, messageSeq: 4, contextSeq: 4, message: input },
        { id: answerId, runId: childRun, messageSeq: 5, contextSeq: 5,
          message: { ...timestampedAnswer, content: [...timestampedAnswer.content] } },
      ] : []),
    ],
    pendingMessages: [],
    pendingQuestions: [{ requestId: questionId, source: question.source, message: question.content, defaultAssumption: "April" }],
    toolExecutions: [{
      toolCallId: "tool-1", toolName: "bash", args: { command: "node skills/demo/run.mjs" }, status: "completed",
      result: { content: [{ type: "text", text: "Partial rows" }], details: { artifactIds: [], data: { private: "Private tool facts" } } },
    }],
    artifacts: [],
    usageUpdate: { last: usageCounts, total: null, turn: null, messageId: noteId },
    outcome: { private: "Private result" },
  };
}

function frame(seq: number, event: RuntimeAgentEvent, stream = streamId) {
  return { type: "event", envelope: { sessionId: childSession, cursor: { runId: childRun, streamId: stream, seq }, timestamp: time, event } };
}

function runtime(readSnapshot: () => RuntimeRunSnapshot, tasks = () => [task]) {
  const sources: ReturnType<typeof source>[] = [];
  function source(url: URL, signal: AbortSignal) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(writer) { controller = writer; }, cancel });
    return {
      url, signal, cancel, response: new Response(body),
      send(value: unknown) { controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(value) + "\n\n")); },
    };
  }
  const fetch = vi.fn<Parameters<typeof globalThis.fetch>, ReturnType<typeof globalThis.fetch>>(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    expect(headers.get("x-domain-id")).toBe(reader.domainId);
    expect(headers.get("x-ontomato-user-id")).toBe(reader.userId);
    if (url.pathname === parentTask) return Response.json({ sessionId: parentSession, tasks: tasks(), qualityResults: [] });
    if (url.pathname === processPath) return Response.json(readSnapshot());
    if (url.pathname === eventPath) {
      const stream = source(url, init!.signal!);
      sources.push(stream);
      return stream.response;
    }
    throw new Error("Unexpected runtime request " + url.pathname);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, sources };
}

function sink() {
  const calls: Array<["append", unknown, string | number] | ["end", unknown]> = [];
  const append = vi.fn((items: readonly unknown[], position: string | number) => {
    calls.push(["append", agentSessionTaskProcessItemSchema.parse(items[0]), position]);
    expect(items).toHaveLength(1);
  });
  const end = vi.fn((response: unknown) => { calls.push(["end", response]); });
  return { append, end, calls, value: vi.fn() };
}

let continuous: NonNullable<RegisteredDataReadRegistration["continuous"]>;

beforeAll(async () => {
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  configureI18n({
    defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } },
  });
  const { registeredDataReads } = await import("../registered-data-reads");
  continuous = registeredDataReads.find(read => read.typeId === AGENT_SESSION && read.method === "taskProcess")!.continuous!;
}, 30_000);

beforeEach(() => {
  vi.stubEnv("AGENT_RUNTIME_URL", "https://runtime.fixture");
  vi.stubEnv("AGENT_RUNTIME_SERVICE_TOKEN", "fixture-token");
  vi.spyOn(assistantStore, "session").mockImplementation(async (session, owner) => {
    if (session !== parentSession || owner.userId !== reader.userId || owner.domainId !== reader.domainId)
      throw new HttpError(404, "Conversation not found", "NOT_FOUND");
    return {
      id: parentSession, domain_id: reader.domainId, owner_id: reader.userId, agent_id: id(14),
      workspace_id: null, title: "Analysis", origin: "user", latest_run_id: null, application_id: null,
      created_at: new Date(time), updated_at: new Date(time),
    };
  });
  vi.spyOn(assistantStore, "turns").mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("admits only the reader's inline task on the parent session and rechecks the card itself", async () => {
  const peer = { ...task, id: id(15) };
  let mode: ChannelAgentTask["process"] = task.process;
  const { fetch } = runtime(() => snapshot(1), () => [{ ...task, process: mode }, peer]);
  for (const view of [
    { ...context, owner: { ...reader, userId: "other-user" } },
    { ...context, owner: { ...reader, domainId: "other-domain" } },
    { ...context, selection: { ...context.selection, primaryKey: childSession } },
  ]) await expect(continuous.admit!(view)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  expect(fetch).not.toHaveBeenCalled();
  await expect(continuous.admit!({ ...context, params: { taskId: id(16) } })).rejects.toMatchObject({ status: 404 });
  for (const nonInline of [{ mode: "none" }, { mode: "page", href: "/same-site" }] as const) {
    mode = nonInline;
    await expect(continuous.admit!(context)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(continuous.admit!({ ...context, params: { taskId: peer.id } })).resolves.toBeUndefined();
  }
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(Array(5).fill(parentTask));
});

it("delivers one terminal child snapshot without subscribing or ending the consumer's observation", async () => {
  const { fetch, sources } = runtime(() => snapshot(30, streamId, true));
  const output = sink();
  const release = await continuous.open(context, undefined, output);
  try {
    await vi.waitFor(() => expect(output.append).toHaveBeenCalledTimes(1));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(continuous.delivery).toBe("append");
    expect(platformObjectTypes[AGENT_SESSION].reads!.taskProcess).toMatchObject({ params: { taskId: "taskId" }, requiredParams: ["taskId"] });
    expect(output.calls.map(([kind]) => kind)).toEqual(["append"]);
    expect(output.end).not.toHaveBeenCalled();
    expect(output.calls[0]).toMatchObject(["append", { type: "snapshot", snapshot: {
      cursor: { runId: childRun, streamId, seq: 30 },
      run: { status: "stopped", answerMessageId: answerId, process: expect.arrayContaining([
        expect.objectContaining({ kind: "note", text: "I will inspect the rows." }),
        expect.objectContaining({ kind: "input", replyTo: questionId, text: "Use May", question: "Which month?" }),
        expect.objectContaining({ kind: "tool", output: "Partial rows" }),
      ]) },
      messages: [
        expect.objectContaining({ id: noteId }),
        expect.objectContaining({ id: answerId, message: expect.objectContaining({ content: [{ type: "text", text: "The total is 42." }] }) }),
      ],
    } }, encodeAgentSessionRunPosition({ runId: childRun, streamId, seq: 30 })]);
    const published = JSON.stringify(output.calls);
    for (const value of [instruction.content, childSession, "private-child-provider", "private-execution-user", "private-model-provider",
      "Private system prompt", "Private tool facts", "Private result", "usageCounts", "usageUpdate", "workspaceCommit", "pendingQuestions"])
      expect(published).not.toContain(value);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([parentTask, processPath]);
    expect(sources).toHaveLength(0);
  } finally {
    release();
  }
});

it("resumes the admitted child, replaces its cut when required, and releases the source after the terminal event", async () => {
  let latest = snapshot(8);
  const { sources, fetch } = runtime(() => latest);
  const output = sink();
  const release = await continuous.open(context, encodeAgentSessionRunPosition({ runId: childRun, streamId, seq: 1 }), output);
  try {
    await vi.waitFor(() => expect(sources).toHaveLength(1));
    const first = sources[0]!;
    expect(first.url.searchParams.toString()).toBe("afterSeq=1&streamId=" + streamId);
    expect(output.calls).toEqual([]);
    first.send(frame(2, { type: "input_received", messageId: instructionId, messageSeq: 1, message: instruction }));
    first.send(frame(3, { type: "message_end", messageId: instructionId, messageSeq: 1, contextSeq: 1, message: instruction }));
    first.send(frame(4, { type: "usage_updated", usage: { last: usageCounts, total: null, turn: null, messageId: noteId } }));
    first.send(frame(5, { type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash", args: { command: "echo demo" },
      partialResult: { text: "Still working", data: { private: "Hidden partial data" } } }));
    first.send(frame(6, { type: "message_end", messageId: inputId, messageSeq: 4, contextSeq: 4, message: input }));
    await vi.waitFor(() => expect(output.append).toHaveBeenCalledTimes(2));
    expect(output.calls).toMatchObject([
      ["append", { type: "event", envelope: { cursor: { seq: 5 }, event: { type: "process_changed", entry: { output: "Still working" } } } },
        encodeAgentSessionRunPosition({ runId: childRun, streamId, seq: 5 })],
      ["append", { type: "event", envelope: { cursor: { seq: 6 }, event: { type: "process_changed", entry: { kind: "input", text: "Use May", question: "Which month?" } } } },
        encodeAgentSessionRunPosition({ runId: childRun, streamId, seq: 6 })],
    ]);
    expect(JSON.stringify(output.calls)).not.toMatch(/Private delegation instruction|Hidden partial data|private-child-provider/);
    latest = snapshot(19, replacementStreamId);
    first.send({ type: "snapshot_required", runId: childRun, reason: "stream_replaced" });
    await vi.waitFor(() => expect(sources).toHaveLength(2));
    expect(first.signal.aborted).toBe(true);
    expect(first.cancel).toHaveBeenCalledTimes(1);
    const second = sources[1]!;
    expect(second.url.searchParams.toString()).toBe("afterSeq=19&streamId=" + replacementStreamId);
    expect(output.calls[2]).toMatchObject(["append", { type: "snapshot", snapshot: { cursor: { seq: 19, streamId: replacementStreamId } } },
      encodeAgentSessionRunPosition({ runId: childRun, streamId: replacementStreamId, seq: 19 })]);
    second.send(frame(20, { type: "message_end", messageId: answerId, messageSeq: 5, contextSeq: 5,
      message: { ...timestampedAnswer, content: [...timestampedAnswer.content] } }, replacementStreamId));
    second.send(frame(22, { type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: answerId,
      messages: [instruction], workspaceCommit: "c".repeat(40), outcome: { private: "Private result" } }, replacementStreamId));
    await vi.waitFor(() => expect(second.cancel).toHaveBeenCalledTimes(1));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(output.calls.at(-1)).toEqual(["append", {
      type: "event", envelope: { cursor: { runId: childRun, streamId: replacementStreamId, seq: 22 }, timestamp: time,
        event: { type: "agent_end", status: "stopped", stopReason: "stop", answerMessageId: answerId } },
    }, encodeAgentSessionRunPosition({ runId: childRun, streamId: replacementStreamId, seq: 22 })]);
    expect(output.end).not.toHaveBeenCalled();
    expect(second.signal.aborted).toBe(true);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual([parentTask, processPath, eventPath, parentTask, processPath, eventPath]);
  } finally {
    release();
  }
});

it("attaches after the first running snapshot and cancels the source when the card releases it", async () => {
  const { sources } = runtime(() => snapshot(8));
  const output = sink();
  const release = await continuous.open(context, undefined, output);
  try {
    await vi.waitFor(() => expect(sources).toHaveLength(1));
    expect(output.calls).toMatchObject([["append", { type: "snapshot", snapshot: { cursor: { runId: childRun, streamId, seq: 8 } } },
      encodeAgentSessionRunPosition({ runId: childRun, streamId, seq: 8 })]]);
    expect(sources[0]!.url.searchParams.toString()).toBe("afterSeq=8&streamId=" + streamId);
  } finally {
    release();
  }
  const upstream = sources[0]!;
  await vi.waitFor(() => expect(upstream.cancel).toHaveBeenCalledTimes(1));
  expect(upstream.signal.aborted).toBe(true);
  expect(output.end).not.toHaveBeenCalled();
});

it("never follows the run named by a forged resume cursor or returns a different child snapshot", async () => {
  const { fetch, sources } = runtime(() => ({ ...snapshot(8), run: { ...snapshot(8).run, sessionId: id(30) } }));
  const forged = sink();
  const releaseForged = await continuous.open(context, encodeAgentSessionRunPosition({ runId: id(30), streamId, seq: 1 }), forged);
  await vi.waitFor(() => expect(forged.end).toHaveBeenCalledWith(expect.objectContaining({ code: "AGENT_SESSION_RUN_POSITION_INVALID" })));
  expect(forged.append).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([parentTask]);
  releaseForged();

  const mismatch = sink();
  const releaseMismatch = await continuous.open(context, undefined, mismatch);
  await vi.waitFor(() => expect(mismatch.end).toHaveBeenCalledWith(expect.objectContaining({ code: "PANEL_READ_OWNER_RESPONSE_INVALID" })));
  expect(mismatch.append).not.toHaveBeenCalled();
  expect(sources).toHaveLength(0);
  releaseMismatch();
});
