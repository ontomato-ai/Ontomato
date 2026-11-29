import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import express, { type Express } from "express";
import { AgentChannel } from "../../../../../agent-runtime/src/channel";
import { createRuntimeHttp } from "../../../../../agent-runtime/src/http";
import type { AgentRuntime } from "../../../../../agent-runtime/src/runtime";
import type { AgentRunIntent } from "@ontomato/contracts/agent-channel";
import type { Scope } from "../../../../../agent-runtime/src/store";
import { PANEL_LIVE_READS_PATH, productPanelLiveReadFrameSchema } from "@ontomato/contracts/panel-host";
import * as javaPanelReads from "../java-panel-reads";
import * as productStore from "../../../infrastructure/product-current";
import { readSseData } from "@ontomato/contracts/sse";
import type { ProductPanelLiveReadFrame } from "@ontomato/contracts/panel-host";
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
import type { RegisteredContinuousReadSink, RegisteredDataReadContext, RegisteredDataReadRegistration } from "../registered-data-read";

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

function runtime(readSnapshot: () => RuntimeRunSnapshot) {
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
  const { access, providerReads } = siblingRuntime(["A", "B"]);
  const card = { ...context, params: { taskId: siblingIds.A } };
  for (const view of [
    { ...card, owner: { ...reader, userId: "other-user" } },
    { ...card, owner: { ...reader, domainId: "other-domain" } },
    { ...card, selection: { ...context.selection, primaryKey: childSession } },
  ]) await expect(continuous.admit!(view)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  expect(providerReads).toEqual([]);
  await expect(continuous.admit!({ ...context, params: { taskId: id(16) } })).rejects.toMatchObject({ status: 404 });
  for (const nonInline of [{ mode: "none" }, { mode: "page", href: "/same-site" }] as const) {
    access.processA = nonInline;
    await expect(continuous.admit!(card)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(continuous.admit!({ ...context, params: { taskId: siblingIds.B } })).resolves.toBeUndefined();
  }
  expect(providerReads).toEqual([siblingIds.A, siblingIds.B, siblingIds.A, siblingIds.B]);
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
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([processPath]);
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
      .toEqual([processPath, eventPath, processPath, eventPath]);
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
  let latest = snapshot(8);
  const { fetch, sources } = runtime(() => latest);
  const forged = sink();
  const releaseForged = await continuous.open(context, encodeAgentSessionRunPosition({ runId: id(30), streamId, seq: 1 }), forged);
  await vi.waitFor(() => expect(forged.end).toHaveBeenCalledWith(expect.objectContaining({ code: "AGENT_SESSION_RUN_POSITION_INVALID" })));
  expect(forged.append).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([processPath]);
  releaseForged();

  latest = { ...snapshot(8), cursor: { runId: id(30), streamId, seq: 8 } };
  const invalidCut = sink();
  const releaseInvalidCut = await continuous.open(context, undefined, invalidCut);
  await vi.waitFor(() => expect(invalidCut.end).toHaveBeenCalledWith(expect.objectContaining({ code: "PANEL_READ_OWNER_RESPONSE_INVALID" })));
  expect(invalidCut.append).not.toHaveBeenCalled();
  expect(sources).toHaveLength(0);
  releaseInvalidCut();

  latest = snapshot(8);
  const mismatch = sink();
  const releaseMismatch = await continuous.open(context, undefined, mismatch);
  await vi.waitFor(() => expect(sources).toHaveLength(1));
  latest = { ...snapshot(9), run: { ...snapshot(9).run, sessionId: id(30) } };
  sources[0]!.send({ type: "snapshot_required", runId: childRun, reason: "stream_replaced" });
  await vi.waitFor(() => expect(mismatch.end).toHaveBeenCalledWith(expect.objectContaining({ code: "NOT_FOUND" })));
  expect(mismatch.append).toHaveBeenCalledTimes(1);
  expect(sources).toHaveLength(1);
  releaseMismatch();
});

// Exercise the two production Express routers without opening a port. Only the wire is in memory.
function requestApp(app: Express, url: URL, init: globalThis.RequestInit = {}) {
  const req = new IncomingMessage(new Socket());
  req.method = init.method ?? "GET";
  req.url = url.pathname + url.search;
  new Headers(init.headers).forEach((value, key) => { req.headers[key] = value; });
  if (typeof init.body === "string") Object.assign(req, { body: JSON.parse(init.body) });
  const res = new ServerResponse(req);
  return new Promise<Response>(resolve => {
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      res.emit("close");
    };
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        writer = controller;
        Object.assign(res, {
          flushHeaders() { resolve(new Response(stream, { status: res.statusCode })); },
          write(chunk: string) {
            if (!closed) controller.enqueue(Buffer.from(chunk));
            return !closed;
          },
          end(chunk?: string | Buffer) {
            resolve(new Response(res.statusCode === 204 ? null : chunk?.toString(), { status: res.statusCode }));
            close();
          },
        });
      },
      cancel: close,
    });
    init.signal?.addEventListener("abort", () => {
      if (!closed) writer.close();
      close();
    }, { once: true });
    app(req, res);
  });
}

const siblingIds = { A: id(31), B: id(32) };
type Card = keyof typeof siblingIds;

function siblingRuntime(order: readonly Card[]) {
  const parent = { session: { providerId: "workbench", sessionId: parentSession }, runId: parentRun };
  const actor = { id: id(40), domainId: reader.domainId };
  const scope = { hostId: "workbench-host", domainId: reader.domainId };
  const intents = order.map((card): AgentRunIntent => {
    const providerId = card === "A" ? "ontology" : "workbench";
    return {
      id: siblingIds[card], session: { providerId, sessionId: card === "A" ? id(51) : id(52) },
      inputId, title: card, agentName: card, language: "en", status: "running", cancelled: false, error: null, createdAt: time,
      channel: { actor, requestedBy: parent, root: parent, authority: { classNames: [], executionKind: "live" },
        agent: { providerId, agentId: id(60) } },
    };
  });
  const rows = intents.map(intent => ({ intent, rootRunId: parentRun,
    scope: { ...scope, hostId: intent.session.providerId + "-host" } }));
  const sources = new Map<string, { send: (seq: number) => void; release: ReturnType<typeof vi.fn> }>();
  const runtime = {
    options: { hosts: [{ id: scope.hostId, token: "fixture-token", providers: ["workbench"] }],
      agentProviders: ["workbench", "ontology"].map(provider => ({
        id: provider, hostId: provider + "-host", url: "https://" + provider + ".fixture", token: "provider-token",
      })) },
    store: { session: vi.fn().mockResolvedValue({}), messages: vi.fn().mockImplementation(async (_scope, session) =>
      session === parentSession ? [] : [{ id: inputId, message: instruction }]) },
    snapshot(_scope: Scope, run: string) {
      const result = snapshot(1);
      result.run.id = result.cursor.runId = run;
      result.run.sessionId = intents.find(intent => intent.id === run)!.session.sessionId;
      result.messages = [];
      return result;
    },
    subscribe(_scope: Scope, run: string, _seq: number, _stream: string, emit: (value: unknown) => void) {
      const release = vi.fn();
      sources.set(run, { release, send(seq) {
        const item = frame(seq, { type: "tool_execution_update", toolCallId: "tool-1", toolName: "bash",
          args: {}, partialResult: { text: "row " + seq } });
        item.envelope.cursor.runId = run;
        item.envelope.sessionId = intents.find(intent => intent.id === run)!.session.sessionId;
        emit(item);
      } });
      return release;
    },
  };
  const engine = runtime as unknown as AgentRuntime;
  const channel = new AgentChannel(engine);
  Object.assign(engine, { channel });
  vi.spyOn(channel.facts, "descendants").mockResolvedValue(rows);
  vi.spyOn(channel.facts, "task").mockImplementation(async (domain, run) =>
    domain === reader.domainId ? rows.find(row => row.intent.id === run) ?? null : null);
  vi.spyOn(channel.facts, "queuedRuns").mockResolvedValue([]);
  vi.spyOn(channel.facts, "preparationFailures").mockResolvedValue([]);
  vi.spyOn(channel.facts, "pendingQuestions").mockResolvedValue([]);
  const app = createRuntimeHttp(engine);
  const providerReads: string[] = [];
  const access: { denyA: boolean; wait: Promise<void>; processA?: ChannelAgentTask["process"] } = {
    denyA: false, wait: Promise.resolve(),
  };
  vi.stubGlobal("fetch", vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "runtime.fixture") return requestApp(app, url, init);
    expect(url.pathname).toBe("/read");
    const { execution, actor: caller } = JSON.parse(String(init?.body));
    const intent = intents.find(intent => intent.id === execution.runId)!;
    expect(url.hostname).toBe(intent.session.providerId + ".fixture");
    expect(caller).toEqual(actor);
    providerReads.push(intent.id);
    await access.wait;
    if (access.denyA && intent.id === siblingIds.A)
      return Response.json({ error: { code: "FORBIDDEN", message: "Provider A revoked this task" } }, { status: 403 });
    const inline = { mode: "inline", runtimeSessionId: intent.session.sessionId, runtimeRunId: intent.id };
    return Response.json({ status: "running", settled: false, results: [], files: [],
      process: intent.id === siblingIds.A ? access.processA ?? inline : inline });
  }));
  return { access, providerReads, sources };
}

it.each(["AB", "BA"])("reads only the selected task's provider when sibling A is denied (%s)", async order => {
  const { access, providerReads, sources } = siblingRuntime(order === "AB" ? ["A", "B"] : ["B", "A"]);
  access.denyA = true;
  const selected = { ...context, params: { taskId: siblingIds.B } };
  await continuous.admit!(selected);
  expect(providerReads.splice(0)).toEqual([siblingIds.B]);
  const output = sink();
  const stop = await continuous.open(selected, undefined, output);
  try {
    await vi.waitFor(() => expect(sources.has(siblingIds.B)).toBe(true));
    expect(output.calls[0]).toMatchObject(["append", { type: "snapshot", snapshot: { cursor: { runId: siblingIds.B } } },
      encodeAgentSessionRunPosition({ runId: siblingIds.B, streamId, seq: 1 })]);
    sources.get(siblingIds.B)!.send(2);
    await vi.waitFor(() => expect(output.calls[1]).toMatchObject(["append", { type: "event" },
      encodeAgentSessionRunPosition({ runId: siblingIds.B, streamId, seq: 2 })]));
    // The snapshot and event routes must each consult B, even when A precedes it in storage.
    expect(providerReads.splice(0)).toEqual([siblingIds.B, siblingIds.B]);
    await expect(continuous.admit!({ ...context, params: { taskId: siblingIds.A } })).rejects.toMatchObject({
      status: 403, code: "FORBIDDEN", message: "Provider A revoked this task",
    });
    expect(providerReads).toEqual([siblingIds.A]);
  } finally {
    stop();
  }
});

it("drops held and late rows only for the revoked card on the same live-reads heartbeat", async () => {
  vi.useFakeTimers();
  const { sources, access, providerReads } = siblingRuntime(["B", "A"]);
  const cards: Card[] = ["A", "B"];
  const source = { kind: "registered", applicationId: "agents", useId: "chat" } as const;
  const reads = cards.map(card => ({ source, memberPath: [{ member: card }], dataName: "process",
    inputs: { selected: { className: AGENT_SESSION, primaryKey: parentSession }, taskId: siblingIds[card] } }));
  const panelId = "builtin-product-chat";
  vi.spyOn(javaPanelReads, "locateViaJava").mockResolvedValue({ viewer: reader, entries: [{
    kind: "ready", entry: { applicationId: "agents", use: {
      id: "chat", names: { en: "Chat" }, pageKey: "chat", path: "/agents/chat", panelId,
    } },
  }] });
  vi.spyOn(javaPanelReads, "readViaJava").mockImplementation(async (_viewer, paths) => ({
    viewer: reader, results: paths.map(() => ({ status: "ready" as const })),
  }));
  vi.spyOn(productStore, "findCurrentProduct").mockImplementation(async (_domain, kind, key) => {
    const projectionId = "builtin-product-task-process";
    const base = { name: key, description: "", visibility: "platform" };
    const definition = kind === "panel" && key === panelId ? {
      ...base, content: { html: "<div></div>" }, manifest: { state: {}, members: Object.fromEntries(
        cards.map(card => [card, { target: { projectionId } }])),
      },
    } : key === projectionId && {
      ...base, componentId: "@ontomato/sdk:AgentChat", config: {}, outputs: {},
      inputs: { selected: { kind: "object", objectType: AGENT_SESSION }, taskId: { kind: "scalar", type: "string" } },
      data: { process: { source: { object: { input: "selected" } },
        read: "taskProcess", params: { taskId: { input: "taskId" } } } },
    };
    if (!definition) throw new Error("Unknown placement " + key);
    return { id: key, domainId: null, ownerId: null, revision: 1, createdAt: new Date(time), updatedAt: new Date(time), definition };
  });
  const { createProductPanelReadRouter } = await import("../../../api/routes/product-panel-data");
  const app = express().use(createProductPanelReadRouter((_req, _res, next) => next()));
  const connection = new AbortController();
  const frames: ProductPanelLiveReadFrame[] = [];
  const rows = () => frames.filter(frame => frame.kind === "append").map(frame => [frame.index, frame.position]);
  const position = (card: Card, seq: number) => encodeAgentSessionRunPosition({ runId: siblingIds[card], streamId, seq });
  // Observe the actual owner-to-route deliveries, including a callback already issued when its source is released.
  const ownerOpen = continuous.open;
  const delivered: string[] = [];
  let lateA!: () => void;
  vi.spyOn(continuous, "open").mockImplementation((ctx, start, downstream) => ownerOpen(ctx, start, {
    ...downstream,
    append(...batch: Parameters<RegisteredContinuousReadSink["append"]>) {
      delivered.push(ctx.params.taskId as string);
      if (ctx.params.taskId === siblingIds.A) lateA = () => downstream.append(...batch);
      downstream.append(...batch);
    },
  }));
  let resumeProvider!: () => void;
  let receiving: Promise<boolean> | undefined;
  try {
    const response = await requestApp(app, new URL(PANEL_LIVE_READS_PATH, "https://workbench.fixture"), {
      method: "POST", headers: { tk: credentials.token }, body: JSON.stringify({ reads }), signal: connection.signal,
    });
    receiving = readSseData(response, data => {
      if (!(data && typeof data === "object" && "ok" in data)) frames.push(productPanelLiveReadFrameSchema.parse(data));
      return false;
    }, () => !connection.signal.aborted);
    await vi.advanceTimersByTimeAsync(0);
    expect(rows(), JSON.stringify(frames)).toHaveLength(2);
    const a = sources.get(siblingIds.A)!, b = sources.get(siblingIds.B)!;
    expect(a).toBeDefined();
    expect(b).toBeDefined();

    delivered.length = 0;
    providerReads.length = 0;
    access.wait = new Promise<void>(resolve => { resumeProvider = resolve; });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(providerReads.length).toBeGreaterThan(0);
    a.send(2);
    b.send(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(rows(), JSON.stringify(frames)).toHaveLength(2);
    expect(delivered.sort()).toEqual([siblingIds.A, siblingIds.B]);
    access.denyA = true;
    resumeProvider();
    await vi.advanceTimersByTimeAsync(0);
    expect(frames.filter(f => f.kind === "status")).toEqual([
      { kind: "status", index: 0, response: { status: "forbidden", reason: "Provider A revoked this task" } },
    ]);
    expect(a.release).toHaveBeenCalledTimes(1);
    expect(b.release).not.toHaveBeenCalled();
    lateA();
    b.send(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(rows().slice(2)).toEqual([[1, position("B", 2)], [1, position("B", 3)]]);
    expect(frames.filter(f => f.kind === "heartbeat")).toHaveLength(1);
    expect(connection.signal.aborted).toBe(false);
  } finally {
    resumeProvider?.();
    connection.abort();
    await receiving;
    vi.useRealTimers();
  }
});
