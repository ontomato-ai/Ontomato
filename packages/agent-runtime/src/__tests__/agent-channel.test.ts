import { randomUUID } from "node:crypto";
import { agentTasksSnapshotSchema } from "@ontomato/contracts/agent-tasks";
import { readSseData } from "@ontomato/contracts/sse";
import { codeLimitsSchema } from "@ontomato/contracts/agent-runtime-code";
import { PREVIEW_CONVERSATION_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN } from "@ontomato/contracts/execution-context";
import { MID_ROUND_RESULT_NOTIFICATION_FACT } from "@ontomato/contracts/agent-visibility";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentChannel } from "../channel";
import { ChannelStore, type ChannelBinding } from "../channel-store";
import { AgentRuntime } from "../runtime";
import { openSkillCallback } from "../skill-callback";
import { RuntimeError } from "../errors";
import { runtimeLogger } from "../logging";
import { SessionEngines } from "../session-engines";
import { createRuntimeHttp } from "../http";
import { canonical, RuntimeStore, type MessageRow, type Scope } from "../store";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RuntimeRun, RuntimeStartRunRequest } from "@ontomato/contracts/agent-runtime";
import { agentRunIntentSchema, type AgentInput, type AgentNotification, type AgentPrepareRequest, type AgentRunContext, type AgentRunIntent } from "@ontomato/contracts/agent-channel";
import type { AddressInfo } from "node:net";
const sessionId = "11111111-1111-4111-8111-111111111111", runId = "22222222-2222-4222-8222-222222222222", inputId = "33333333-3333-4333-8333-333333333333";
const scope = { hostId: "test-host", domainId: "a" };
const source = { session: { providerId: "registered-custom", sessionId }, runId };
const context = { agent: { providerId: "registered-custom", agentId: "reviewer" }, actor: { id: runId, domainId: "a" }, authority: { classNames: ["Orders"], executionKind: "live" as const }, requestedBy: null, root: source };
const run = { id: runId, language: "en", sessionId, channel: context } as RuntimeRun;
const notification: AgentNotification = { role: "notification", kind: "agent-answer", replyTo: inputId, source, content: "Use the confirmed period", timestamp: 1 };
afterEach(() => { vi.unstubAllGlobals(); });
function channel() {
  let locked = false;
  const runtime = { options: { agentProviders: [{ id: "registered-custom", hostId: scope.hostId, url: "http://provider.test/channel", token: "service" }] }, store: { messages: vi.fn(async () => []), readOpenAdmission: vi.fn(async () => undefined), finalReply: vi.fn(async () => ({ role: "assistant", content: [{ type: "text", text: "Saved final reply" }], timestamp: 1 })), artifactReferences: vi.fn(async () => [{ id: inputId, sourceArtifactId: inputId, path: `outputs/agents/${inputId}/${inputId}-delivered.dataset.json` }]) },
    locked: async (_scope: unknown, _session: unknown, fn: () => Promise<unknown>) => { locked = true; try { return await fn(); } finally { locked = false; } },
    questionsChanged: vi.fn(async()=>{}),
    publishSessionRun: vi.fn(),
    delegatedRunDelivered: vi.fn(),
    inputInFlight: vi.fn(() => []),
    linkAgentFiles: vi.fn(async () => [{ id: inputId, name: "delivered.dataset.json", path: `outputs/agents/${inputId}/${inputId}-delivered.dataset.json` }]),
  } as unknown as AgentRuntime;
  const port = new AgentChannel(runtime);
  port.remember(context,{token:"initiating-token",apiKey:null});
  vi.spyOn(port.facts,"intent").mockResolvedValue({ id: runId, session: source.session, channel: context, inputId, status: "running", language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false });
  vi.spyOn(port.facts,"questions").mockResolvedValue([]);
  vi.spyOn(port.facts,"question").mockResolvedValue({...notification, kind: "agent-question", content: "Which period?"});
  vi.spyOn(port.facts,"pendingQuestions").mockResolvedValue([]);
  vi.spyOn(port.facts,"queuedRuns").mockResolvedValue([]);
  vi.spyOn(port.facts,"waiting").mockResolvedValue(null);
  vi.spyOn(port.facts,"latestOrNull").mockResolvedValue(null);
  vi.spyOn(port.facts,"claimNext").mockResolvedValue(undefined);
  return { runtime, channel: port, locked: () => locked };
}

const humanChannel = { ...context, userRecipient: { session: source.session, actor: context.actor } };
const browserBinding = { viewId: "55555555-5555-4555-8555-555555555555" };
const initiatingCredential = { token: "initiating-token", apiKey: null };
const userInput = { role: "user", content: "Show a page", timestamp: 1 } as const;
const receipt = (message: AgentInput): MessageRow => ({ id: inputId, runId: null, messageSeq: 8, contextSeq: null, message });

function presentationAdmission(activeRunId: string | null = null) {
  const { runtime, channel: port } = channel();
  const receipts = new Map<string, MessageRow & { sessionId: string; intentId: string | null }>();
  const intents = new Map<string, AgentRunIntent>();
  const prepares: AgentPrepareRequest[] = [];
  runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [context.agent.providerId] }];
  Object.assign(runtime, { channel: port });
  runtime.store.session = vi.fn().mockResolvedValue({ activeRunId });
  runtime.acceptsInput = vi.fn().mockReturnValue(false);
  const starts = vi.fn<Parameters<AgentRuntime["start"]>, ReturnType<AgentRuntime["start"]>>();
  runtime.start = starts;
  vi.spyOn(port.facts, "receipt").mockImplementation(async (_scope, id) => receipts.get(id) ?? null);
  vi.spyOn(port.facts, "binding").mockResolvedValue({ agent: context.agent, actor: context.actor, parent: null });
  let seq = 0;
  vi.spyOn(port.facts, "receive").mockImplementation(async (_scope, sessionId, message, options) => {
    const id = options?.id ?? inputId;
    const receipt = { id, sessionId, intentId: options?.intentId ?? null, runId: null, messageSeq: ++seq, contextSeq: null, message };
    receipts.set(id, receipt);
    return receipt;
  });
  vi.spyOn(port.facts, "pending").mockImplementation(async (_scope, sessionId, _mode, runId) =>
    [...receipts.values()]
      .filter(row => row.sessionId === sessionId && row.runId === null && (!runId || !row.intentId || row.intentId === runId))
      .sort((a, b) => a.messageSeq - b.messageSeq));
  vi.spyOn(port.facts, "reserve").mockImplementation(async (_scope, sessionId, id, inputId, channel, options) => {
    const intent: AgentRunIntent = {
      id, session: { providerId: channel.agent.providerId, sessionId }, channel, inputId,
      language: options.language, context: options.context, status: "starting", createdAt: new Date(0).toISOString(),
      error: null, cancelled: false, executionUserId: options.executionUserId,
      ...(options.agentName !== undefined && { agentName: options.agentName }),
    };
    intents.set(id, intent);
    receipts.get(inputId)!.intentId = id;
    return intent;
  });
  vi.mocked(port.facts.intent).mockImplementation(async (_scope, id) => intents.get(id)!);
  vi.mocked(port.facts.latestOrNull).mockImplementation(async (_scope, _session, exceptRunId) =>
    [...intents.values()].filter(intent => intent.id !== exceptRunId).at(-1) ?? null);
  const starting = (id: string) => [...intents.values()].filter(intent => intent.session.sessionId === id && intent.status === "starting");
  vi.mocked(port.facts.waiting).mockImplementation(async (_scope, id) => starting(id).at(-1)?.id ?? null);
  vi.mocked(port.facts.claimNext).mockImplementation(async (_scope, id) => starting(id)[0]);
  vi.spyOn(port.facts, "task").mockImplementation(async (_domain, id) => {
    const intent = intents.get(id);
    return intent ? { scope, intent } : null;
  });
  vi.spyOn(port.facts, "latestInChain").mockImplementation(async (_scope, root) => [...intents.values()]
    .filter(intent => intent.session.sessionId === root.session.sessionId && intent.channel.root.runId === root.runId)
    .at(-1)!.id);
  vi.spyOn(port.facts, "update").mockResolvedValue();
  vi.spyOn(port.facts, "closePending").mockResolvedValue();
  vi.spyOn(port.facts, "children").mockResolvedValue([]);
  vi.spyOn(port.facts, "hasRun").mockResolvedValue(false);
  const callback = { url: "http://provider.test/display", credential: "one-run-callback" };
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof globalThis.fetch>[1]>) => {
    if (url.endsWith("/list")) {
      return Response.json({ agents: [{ ref: context.agent, name: "Reviewer", description: "Reviews" }] });
    }
    const request = JSON.parse(String(init.body)) as AgentPrepareRequest;
    prepares.push(request);
    const prepared: RuntimeStartRunRequest = {
      language: request.language, input: request.input,
      definition: { systemPrompt: "", modelId: null, skills: [], externalMcp: [],
        sandbox: { limits: codeLimitsSchema.parse({ memoryBytes: 1_000_000_000, wallTimeMs: 60_000, cpuSeconds: 60 }) } },
      presentationCallback: callback,
    };
    return Response.json(prepared);
  });
  const submit = (input: AgentInput = userInput, channel: AgentRunContext = humanChannel) =>
    port.request(scope, sessionId, runId, channel, input, "en", { workspaceId: sessionId },
      initiatingCredential, undefined, browserBinding);
  return { runtime, port, prepares, starts, callback, intents, receipts, submit };
}

it.each([
  { kind: "live" as const, held: "account-A", provider: "account-A", refused: false },
  { kind: "live" as const, held: "account-A", provider: "account-B", refused: false },
  { kind: "live" as const, held: null, provider: "account-B", refused: false },
  { kind: "preview" as const, held: "account-A", provider: "account-A", refused: false },
  { kind: "preview" as const, held: "account-A", provider: "account-B", refused: true },
  { kind: "preview" as const, held: null, provider: "account-B", refused: true },
  { kind: "preview" as const, held: null, provider: null, refused: false },
])("continues a $kind run holding $held under the provider's choice $provider only when live", async ({ kind, held, provider, refused }) => {
  const { port, prepares, starts, intents, submit } = presentationAdmission();
  let chosen: string | null = "account-F";
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
    if (!url.endsWith("/prepare")) return Response.json({ accepted: true });
    const prepared = await (await answer(url, init)).json();
    return Response.json({ ...prepared, executionActor: chosen === null ? null : { userId: chosen, domainId: scope.domainId } });
  });
  // A person's message opens the run: nothing is held or inherited, so the provider chooses and the run starts as its choice.
  await submit();
  expect(prepares[0]!.executionActor).toBeNull();
  expect(starts.mock.calls[0]?.[5]).toMatchObject({ executionActor: { userId: "account-F" } });
  // A continued run holds its conversation's account, offered to its provider. A live one starts as whatever the provider
  // now chooses (its agent's configuration changed from A to B, say) and records it; a preview's must keep it.
  chosen = provider;
  const continued = intents.get(runId)!;
  intents.set(runId, { ...continued, executionUserId: held, status: "starting", error: null,
    channel: { ...continued.channel, authority: { ...continued.channel.authority, executionKind: kind } } });
  const prepared = port.prepare(intents.get(runId)!);
  if (refused) await expect(prepared).rejects.toMatchObject({ status: 403, code: "EXECUTION_ACCOUNT_CHANGED" });
  else await prepared;
  expect(prepares.at(-1)!.executionActor).toEqual(held === null ? null : { userId: held, domainId: scope.domainId });
  expect(starts).toHaveBeenCalledTimes(refused ? 1 : 2);
  if (!refused) {
    expect((starts.mock.calls[1]?.[5] as RuntimeStartRunRequest).executionActor ?? null)
      .toEqual(provider === null ? null : { userId: provider, domainId: scope.domainId });
    expect(intents.get(runId)!.executionUserId).toBe(provider);
  }
});

it.each([
  { kind: "live" as const, parent: "account-A", provider: "account-B", refused: false },
  { kind: "live" as const, parent: null, provider: "account-B", refused: false },
  { kind: "preview" as const, parent: "account-A", provider: "account-A", refused: false },
  { kind: "preview" as const, parent: "account-A", provider: "account-B", refused: true },
  { kind: "preview" as const, parent: null, provider: "account-B", refused: true },
  { kind: "preview" as const, parent: null, provider: null, refused: false },
])("runs a $kind delegated agent as its provider chooses only when live (parent $parent, provider $provider)", async ({ kind, parent, provider, refused }) => {
  const { port, prepares, starts, intents, receipts } = presentationAdmission();
  const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", childInput = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const authority = { classNames: ["Orders"], executionKind: kind };
  intents.set(parentId, { id: parentId, session: source.session, channel: { ...context, authority }, inputId: parentId, status: "running",
    language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false, executionUserId: parent });
  receipts.set(childInput, { id: childInput, sessionId: childId, intentId: childId, runId: null, messageSeq: 1, contextSeq: null, message: userInput });
  const child: AgentRunIntent = { id: childId, session: { providerId: context.agent.providerId, sessionId: childId },
    channel: { ...context, authority, requestedBy: { session: source.session, runId: parentId } }, inputId: childInput, status: "starting",
    language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false };
  intents.set(childId, child);
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
    if (!url.endsWith("/prepare")) return Response.json({ accepted: true });
    const prepared = await (await answer(url, init)).json();
    return Response.json({ ...prepared, executionActor: provider === null ? null : { userId: provider, domainId: scope.domainId } });
  });
  // A refused child reports its failure to its parent; that delivery is not what this test is about.
  vi.spyOn(port as unknown as { notify: () => Promise<void> }, "notify").mockResolvedValue();
  const prepared = port.prepare(child);
  if (refused) await expect(prepared).rejects.toMatchObject({ status: 403, code: "EXECUTION_ACCOUNT_CHANGED" });
  else await prepared;
  // Either way the provider is offered the delegating run's account; only a preview must keep it.
  expect(prepares.at(-1)!.executionActor).toEqual(parent === null ? null : { userId: parent, domainId: scope.domainId });
  expect(starts).toHaveBeenCalledTimes(refused ? 0 : 1);
  if (!refused) expect((starts.mock.calls[0]?.[5] as RuntimeStartRunRequest).executionActor ?? null)
    .toEqual(provider === null ? null : { userId: provider, domainId: scope.domainId });
});

it("passes the direct root binding to prepare once and keeps it out of intent context and later preparation", async () => {
  const { port, prepares, starts, callback, intents, submit } = presentationAdmission();
  await submit();
  expect(prepares[0]).toMatchObject({ presentationBinding: browserBinding, context: { workspaceId: sessionId } });
  expect(intents.get(runId)).not.toHaveProperty("presentationBinding");
  expect(intents.get(runId)?.context).toEqual({ workspaceId: sessionId });
  expect(starts.mock.calls[0]?.[5]).toMatchObject({ presentationCallback: callback });
  expect(await submit()).toMatchObject({ replayed: true });
  expect(prepares).toHaveLength(1);
  await port.prepare(intents.get(runId)!);
  expect(prepares.at(-1)).not.toHaveProperty("presentationBinding");
  expect((starts.mock.calls.at(-1)?.[5] as RuntimeStartRunRequest).presentationCallback).toBeUndefined();
});

it.each(["delegated", "notification"] as const)("omits a supplied binding on %s prepare", async (kind) => {
  const { prepares, starts, intents, submit } = presentationAdmission();
  const parent = { session: source.session, runId: inputId };
  intents.set(inputId, { id: inputId, session: source.session, channel: context, language: "en", inputId,
    status: "running", createdAt: new Date(0).toISOString(), error: null, cancelled: false });
  if (kind === "delegated") await submit(userInput, { ...humanChannel, requestedBy: parent });
  else await submit({ role: "notification", kind: "agent-message", source: { kind: "external" }, content: "Continue work", timestamp: 2 });
  expect(prepares).toHaveLength(1);
  expect(prepares[0]).not.toHaveProperty("presentationBinding");
  expect((starts.mock.calls[0]?.[5] as RuntimeStartRunRequest).presentationCallback).toBeUndefined();
});

it("drops a queued binding on model stop before later preparation", async () => {
  const queued = presentationAdmission(inputId);
  expect(await queued.submit()).toMatchObject({ delivery: { status: "starting" } });
  expect(queued.prepares).toHaveLength(0);
  const pending = queued.intents.get(runId)!;
  await queued.port.stopModel(scope, runId);
  await queued.port.prepare(pending);
  expect(queued.prepares).toHaveLength(1);
  expect(queued.prepares[0]).not.toHaveProperty("presentationBinding");
});

it.each([200, 404])("cancels only admitted executions when the child host returns %i", async hostStatus => {
  const { runtime, channel: port } = channel();
  const parent = await port.facts.intent(scope, runId);
  const child = (id: string, status: AgentRunIntent["status"]): AgentRunIntent => ({
    ...parent, id, session: { ...parent.session, sessionId: id }, status,
    channel: { ...parent.channel, requestedBy: source },
  });
  const preparing = child(sessionId, "starting");
  const rejected = child(inputId, "failed");
  const running = child("44444444-4444-4444-8444-444444444444", "running");
  const failedAfterAdmission = child("55555555-5555-4555-8555-555555555555", "failed");
  const children = [preparing, rejected, running, failedAfterAdmission];
  const intents = new Map([parent, ...children].map(intent => [intent.id, intent]));
  const admitted = new Set([parent.id, running.id, failedAfterAdmission.id]);
  vi.mocked(port.facts.intent).mockImplementation(async (_scope, id) => intents.get(id)!);
  vi.spyOn(port.facts, "children").mockImplementation(async (_domain, execution) =>
    execution.runId === parent.id ? children.map(intent => ({ scope, intent })) : []);
  vi.spyOn(port.facts, "hasRun").mockImplementation(async (_scope, id) => admitted.has(id));
  vi.spyOn(port.facts, "closePending").mockResolvedValue();
  vi.spyOn(port.facts, "update").mockResolvedValue();
  runtime.cancel = vi.fn();

  const hostCancellations: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
    expect(new URL(url).pathname).toBe("/channel/cancel");
    const { execution } = JSON.parse(String(init.body));
    hostCancellations.push(execution.runId);
    if (execution.runId === running.id && hostStatus === 404) {
      return Response.json({ error: { code: "NOT_FOUND", message: "Hosted execution is missing" } }, { status: hostStatus });
    }
    return Response.json({ accepted: true });
  });

  const result = port.cancel(scope, parent);
  if (hostStatus === 200) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toMatchObject({
    name: "AggregateError",
    errors: [expect.objectContaining({ status: 404, code: "NOT_FOUND", message: "Hosted execution is missing" })],
  });

  expect(new Set(hostCancellations)).toEqual(admitted);
  expect(runtime.cancel).toHaveBeenCalledWith(scope, running.id, true);
  expect(runtime.cancel).toHaveBeenCalledWith(scope, parent.id, true);
  expect(preparing).toMatchObject({ status: "cancelled", cancelled: true });
  expect(rejected.cancelled).toBe(true);
});

it("cannot prepare a bound run again after its delivery has settled", async () => {
  const settled = presentationAdmission();
  await settled.submit();
  const finished = settled.intents.get(runId)!;
  finished.status = "completed";
  vi.spyOn(settled.port, "callback").mockResolvedValue({
    status: "completed", settled: true, process: { mode: "none" }, results: [], files: [],
  });
  await settled.port.stopped(scope, { ...run, channel: humanChannel });
  await expect(settled.port.prepare(finished)).rejects.toMatchObject({ code: "CALLER_CREDENTIAL_INVALID" });
  expect(settled.prepares).toHaveLength(1);
});

it("drops a submitted presentation binding at the credentialFrom HTTP entry", async () => {
  const { runtime, channel: port } = channel();
  runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [context.agent.providerId] }];
  Object.assign(runtime, { channel: port });
  const original = await port.facts.intent(scope, runId);
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: { ...original, channel: humanChannel } });
  const request = vi.spyOn(port, "request").mockResolvedValue({} as Awaited<ReturnType<AgentChannel["request"]>>);
  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  await new Promise<void>(done => server.once("listening", done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/channel/sessions/${sessionId}/runs`;
    const response = await fetch(url, {
      method: "POST", headers: { authorization: "Bearer fixture-host-token", "Content-Type": "application/json",
        "x-domain-id": scope.domainId, "x-correlation-id": "fixture", "idempotency-key": inputId },
      body: JSON.stringify({ channel: humanChannel, input: userInput, language: "en",
        credentialFrom: runId, presentationBinding: browserBinding }),
    });
    expect(response.status).toBe(202);
    expect(request.mock.calls[0]?.at(-1)).toBeUndefined();
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
});

it("accepts a delegated process cursor from the URL and rejects invalid cursor queries", async () => {
  const streamId = "55555555-5555-4555-8555-555555555555";
  const taskId = inputId;
  const targetScope = { ...scope, hostId: "child-host" };
  const process = vi.fn().mockResolvedValue({ scope: targetScope, runId });
  const subscribe = vi.fn(async () => () => {});
  const runtime = {
    options: { hosts: [{ id: scope.hostId, token: "fixture-host-token" }] },
    channel: { process },
    subscribe,
  } as unknown as AgentRuntime;
  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  await new Promise<void>(done => server.once("listening", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/channel/sessions/${sessionId}/tasks/${taskId}/process/events`;
  const request = (query: string) => fetch(`${url}?${query}`, {
    headers: { authorization: "Bearer fixture-host-token", "x-domain-id": scope.domainId, "x-correlation-id": "fixture" },
  });
  try {
    const valid = await request(`afterSeq=3&streamId=${streamId}`);
    expect(valid.status).toBe(200);
    expect(valid.headers.get("content-type")).toContain("text/event-stream");
    expect(process).toHaveBeenCalledWith(scope, sessionId, taskId);
    expect(subscribe).toHaveBeenCalledWith(targetScope, runId, 3, streamId, expect.any(Function));
    await valid.body!.cancel();

    subscribe.mockClear();
    for (const query of [
      `afterSeq=-1&streamId=${streamId}`, `afterSeq=3.5&streamId=${streamId}`,
      `afterSeq=&streamId=${streamId}`, `afterSeq=3&afterSeq=4&streamId=${streamId}`,
      "afterSeq=3&streamId=invalid",
    ]) {
      const invalid = await request(query);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    }
    expect(subscribe).not.toHaveBeenCalled();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
});

type ExecutionKind = AgentRunContext["authority"]["executionKind"];

function cancelIntentRoute(selectedKind: ExecutionKind, queued: boolean, storedIntent: boolean) {
  const { runtime, channel: port } = channel();
  const selected = {
    id: runId, session: source.session, inputId, language: "en",
    status: queued ? "starting" : "running", createdAt: new Date(0).toISOString(), error: null, cancelled: false,
    channel: { ...humanChannel, authority: { ...humanChannel.authority, executionKind: selectedKind } },
  } satisfies AgentRunIntent;
  const latest = {
    ...selected, id: inputId,
    channel: { ...selected.channel, authority: { ...selected.channel.authority, executionKind: selectedKind === "live" ? "preview" : "live" } },
  } satisfies AgentRunIntent;
  vi.mocked(port.facts.intent).mockResolvedValue(selected);
  const latestRun = vi.mocked(port.facts.latestOrNull).mockResolvedValue(latest);
  const cancel = vi.spyOn(port, "cancel").mockResolvedValue();
  const closeAdmission = vi.fn().mockResolvedValue(true);
  const cancelRun = vi.fn().mockResolvedValue({});
  const readRun = vi.fn().mockResolvedValue({ run: { ...run, channel: selected.channel } });
  Object.assign(runtime.store, {
    pool: { query: vi.fn().mockResolvedValue({ rows: storedIntent ? [{ intent: selected }] : [{}] }) },
    table: (name: string) => name,
    session: vi.fn().mockResolvedValue({ id: sessionId }),
    run: readRun,
    closeAdmission,
  });
  runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [source.session.providerId] }];
  Object.assign(runtime, { channel: port, cancel: cancelRun, closeRunIntent: AgentRuntime.prototype.closeRunIntent });
  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  const started = new Promise<void>(done => server.once("listening", done));
  async function request(callerKind?: ExecutionKind) {
    await started;
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/sessions/${sessionId}/run-intents/${runId}/cancel`, {
      method: "POST",
      headers: { authorization: "Bearer fixture-host-token", "x-domain-id": scope.domainId, "x-correlation-id": "fixture",
        "Content-Type": "application/json" },
      body: JSON.stringify(callerKind ? { executionKind: callerKind } : {}),
    });
  }
  async function close() {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
  return { selected, latestRun, cancel, closeAdmission, cancelRun, readRun, request, close };
}

it.each([
  { selected: "live", queued: false, caller: "preview", status: 422 },
  { selected: "preview", queued: false, caller: "preview", status: 204 },
  { selected: "live", queued: true, caller: "preview", status: 422 },
  { selected: "preview", queued: true, caller: "preview", status: 204 },
  { selected: "live", queued: true, caller: undefined, status: 204 },
] as const)("admits cancellation by the selected $selected intent regardless of latest identity (queued: $queued, caller: $caller)",
  async ({ selected, queued, caller, status }) => {
    const fixture = cancelIntentRoute(selected, queued, true);
    try {
      const response = await fixture.request(caller);
      expect(response.status).toBe(status);
      if (status === 422) {
        expect(await response.json()).toMatchObject({ error: { code: PREVIEW_WRITE_FORBIDDEN, message: PREVIEW_CONVERSATION_WRITE_MESSAGE } });
        expect(fixture.cancel).not.toHaveBeenCalled();
      } else {
        expect(await response.text()).toBe("");
        expect(fixture.cancel.mock.calls).toEqual([[scope, fixture.selected]]);
      }
      expect(fixture.latestRun).not.toHaveBeenCalled();
      expect(fixture.closeAdmission).not.toHaveBeenCalled();
      expect(fixture.cancelRun).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

it.each([["live", 422], ["preview", 204]] as const)("uses a stored %s run's actual identity without a channel intent",
  async (selected, status) => {
    const fixture = cancelIntentRoute(selected, false, false);
    try {
      const response = await fixture.request("preview");
      expect(response.status).toBe(status);
      expect(fixture.readRun.mock.calls).toEqual([[scope, runId]]);
      expect(fixture.latestRun).not.toHaveBeenCalled();
      if (status === 422) {
        expect(await response.json()).toMatchObject({ error: { code: PREVIEW_WRITE_FORBIDDEN } });
        expect(fixture.closeAdmission).not.toHaveBeenCalled();
        expect(fixture.cancelRun).not.toHaveBeenCalled();
      } else {
        expect(fixture.closeAdmission.mock.calls).toEqual([[scope, runId, "run", sessionId]]);
        expect(fixture.cancelRun.mock.calls).toEqual([[scope, runId]]);
      }
    } finally {
      await fixture.close();
    }
  });

function processFixture(order: "A then B" | "B then A", bMode: "inline" | "page" | "none" = "inline") {
  const { runtime, channel: port } = channel();
  const uuid = (n: number) => `77777777-7777-4777-8777-${String(n).padStart(12, "0")}`;
  const otherSession = uuid(1), otherRun = uuid(2), streamId = uuid(3);
  const otherRoot = { session: { ...source.session, sessionId: otherSession }, runId: otherRun };
  runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [source.session.providerId] }];
  runtime.options.agentProviders!.push(
    { id: "provider-a", hostId: "host-a", url: "http://provider-a.test/channel", token: "fixture-a" },
    { id: "provider-b", hostId: "host-b", url: "http://provider-b.test/channel", token: "fixture-b" },
  );
  function intent(id: string, session: AgentRunIntent["session"], requestedBy: AgentRunContext["requestedBy"]): AgentRunIntent {
    return {
      id, session, inputId: uuid(20 + Number(id.slice(-2))), language: "en", status: "running", createdAt: new Date(0).toISOString(),
      error: null, cancelled: false, agentName: "Analyst", executionUserId: "selected-execution-user",
      channel: { ...context, agent: { ...context.agent, providerId: session.providerId }, requestedBy },
    };
  }
  const parent = intent(runId, source.session, null);
  const otherParent = intent(otherRun, otherRoot.session, null);
  const a = intent(uuid(4), { providerId: "provider-a", sessionId: uuid(5) }, source);
  const b = intent(uuid(6), { providerId: "provider-b", sessionId: uuid(7) }, source);
  const nested = intent(uuid(8), { providerId: "provider-b", sessionId: uuid(9) }, { session: a.session, runId: a.id });
  const foreign = intent(uuid(10), { providerId: "provider-b", sessionId: uuid(11) }, otherRoot);
  const all = [parent, otherParent, a, b, nested, foreign];
  runtime.store.session = vi.fn(async ({ domainId }: Scope, id: string) => {
    if (id !== sessionId && id !== otherSession) throw new RuntimeError(404, "NOT_FOUND", "Session not found");
    return { id, domainId, activeRunId: null, latestRunId: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
  });
  vi.spyOn(runtime.store, "messages").mockImplementation(async (_scope, id) =>
    all.filter(entry => entry.session.sessionId === id).map(entry => ({ ...receipt(userInput), id: entry.inputId })));
  vi.spyOn(port.facts, "preparationFailures").mockResolvedValue([]);
  vi.spyOn(port.facts, "task").mockImplementation(async (domainId, id) => {
    const selected = all.find(entry => entry.id === id);
    return domainId === scope.domainId && selected ? { scope: port.scope(selected.session, domainId), intent: selected } : null;
  });
  vi.mocked(port.facts.intent).mockImplementation(async (parentScope, id) => {
    const selected = all.find(entry => entry.id === id && port.scope(entry.session, scope.domainId).hostId === parentScope.hostId);
    if (!selected || parentScope.domainId !== scope.domainId) throw new RuntimeError(404, "NOT_FOUND", "Intent not found");
    return selected;
  });
  vi.spyOn(port.facts, "descendants").mockImplementation(async (domainId, sessions) => {
    if (domainId !== scope.domainId) return [];
    const owns = (id: string) => sessions.some(session => session.providerId === source.session.providerId && session.sessionId === id);
    const selected = owns(sessionId) ? [...(order === "A then B" ? [a, b] : [b, a]), nested] : owns(otherSession) ? [foreign] : [];
    return selected.map(intent => ({ scope: port.scope(intent.session, domainId), intent,
      rootRunId: owns(sessionId) ? runId : otherRun }));
  });
  const refused = { code: "FORBIDDEN", message: "Provider A revoked process access" };
  const providerRead = vi.fn(async (url: string, init?: globalThis.RequestInit) => {
    const execution = JSON.parse(String(init?.body)).execution as { session: AgentRunIntent["session"]; runId: string };
    const intent = all.find(task => task.id === execution.runId)!;
    const provider = runtime.options.agentProviders!.find(entry => entry.id === intent.session.providerId)!;
    expect(url).toBe(provider.url + "/read");
    expect(new Headers(init?.headers).get("x-domain-id")).toBe(scope.domainId);
    expect(JSON.parse(String(init?.body))).toEqual({
      execution: { session: intent.session, runId: intent.id }, actor: intent.channel.actor,
      executionActor: { userId: intent.executionUserId, domainId: scope.domainId },
    });
    if (intent.id === a.id) return Response.json({ error: refused }, { status: 403 });
    const mode = intent.id === b.id ? bMode : "inline";
    const process = mode === "inline" ? { mode, runtimeSessionId: intent.session.sessionId, runtimeRunId: intent.id }
      : mode === "page" ? { mode, href: "/tasks/project" } : { mode };
    return Response.json({ status: "running", settled: false, process, results: [], files: [] });
  });
  const snapshot = vi.fn(async (ownerScope: Scope, id: string) => ({ run: { id }, scope: ownerScope }));
  const subscribe = vi.fn<Parameters<AgentRuntime["subscribe"]>, ReturnType<AgentRuntime["subscribe"]>>(
    async (_ownerScope, id, _seq, _stream, send) => {
      send({ type: "snapshot_required", runId: id, reason: "buffer_lost" });
      return () => {};
    },
  );
  Object.assign(runtime, { channel: port, snapshot, subscribe });
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", providerRead);
  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  const started = new Promise<void>(done => server.once("listening", done));
  async function request(taskId: string, suffix: string, parentId = sessionId, domain = scope.domainId) {
    await started;
    return realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/channel/sessions/${parentId}/tasks/${taskId}/process${suffix}`, {
      headers: { authorization: "Bearer fixture-host-token", "x-domain-id": domain, "x-correlation-id": "fixture" },
    });
  }
  async function close() {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
  return { port, a, b, nested, foreign, streamId, refused, request, close, providerRead, snapshot, subscribe };
}

describe.each(["A then B", "B then A"] as const)("locates one task with siblings ordered %s", order => {
  it.each(["snapshot", "events", "admission"] as const)("lets B read %s regardless of A's provider refusal", async kind => {
    const fixture = processFixture(order);
    const { a, b, streamId, refused, request, close, providerRead, snapshot, subscribe } = fixture;
    const suffix = kind === "events" ? `/events?afterSeq=3&streamId=${streamId}` : kind === "admission" ? "/admission" : "";
    function providerReads() {
      return providerRead.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).execution.runId as string);
    }
    try {
      const healthy = await request(b.id, suffix);
      const selected = providerReads();
      let data: unknown;
      if (kind === "events" && healthy.headers.get("content-type")?.includes("text/event-stream")) {
        const reader = healthy.body!.getReader();
        try {
          const frame = new TextDecoder().decode((await reader.read()).value).split("\n").find(line => line.startsWith("data: "));
          data = JSON.parse(frame!.slice(6));
        } finally {
          await reader.cancel();
        }
      } else {
        const body = await healthy.text();
        data = body && healthy.headers.get("content-type")?.includes("application/json") ? JSON.parse(body) : body || undefined;
      }
      providerRead.mockClear();
      const denied = await request(a.id, suffix);
      const deniedBody = await denied.text();
      expect({ status: healthy.status, reads: selected }).toEqual({ status: kind === "admission" ? 204 : 200, reads: [b.id] });
      expect(denied.status).toBe(403);
      expect(JSON.parse(deniedBody)).toMatchObject({ error: refused });
      expect(providerReads()).toEqual([a.id]);
      const childScope = { hostId: "host-b", domainId: scope.domainId };
      if (kind === "snapshot") {
        expect(data).toEqual({ run: { id: b.id }, scope: childScope });
        expect(snapshot.mock.calls).toEqual([[childScope, b.id]]);
      } else {
        expect(snapshot).not.toHaveBeenCalled();
      }
      if (kind === "events") {
        expect(data).toEqual({ type: "snapshot_required", runId: b.id, reason: "buffer_lost" });
        expect(subscribe.mock.calls).toEqual([[childScope, b.id, 3, streamId, expect.any(Function)]]);
      } else {
        expect(subscribe).not.toHaveBeenCalled();
      }
      if (kind === "admission") expect(data).toBeUndefined();
    } finally {
      await close();
    }
  });
});

it.each(["own non-delegated run", "another parent", "another domain"] as const)("rejects %s before a provider process read", async boundary => {
  const { b, foreign, request, close, providerRead, snapshot, subscribe } = processFixture("A then B");
  try {
    // A foreign task shares root metadata with the parent fixture, but its persisted requestedBy names the other parent.
    const response = await request(boundary === "own non-delegated run" ? runId : boundary === "another parent" ? foreign.id : b.id,
      "", sessionId, boundary === "another domain" ? "other-domain" : scope.domainId);
    expect({ status: response.status, processReads: providerRead.mock.calls.length }).toEqual({ status: 404, processReads: 0 });
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND", message: "Task process not found" } });
    expect(snapshot).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it("reads a nested task through its persisted parent execution without calling the denied intermediate provider", async () => {
  const { port, a, nested, request, close, providerRead, snapshot } = processFixture("A then B");
  try {
    const response = await request(nested.id, "");
    const childScope = { hostId: "host-b", domainId: scope.domainId };
    expect({ status: response.status, providerReads: providerRead.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).execution.runId) })
      .toEqual({ status: 200, providerReads: [nested.id] });
    expect(port.facts.intent).toHaveBeenCalledWith({ ...scope, hostId: "host-a" }, a.id);
    expect(snapshot.mock.calls).toEqual([[childScope, nested.id]]);
    expect(await response.json()).toEqual({ run: { id: nested.id }, scope: childScope });
  } finally {
    await close();
  }
});

it.each(["page", "none"] as const)("does not expose a %s task as an inline process", async mode => {
  const { b, request, close, providerRead, snapshot, subscribe } = processFixture("A then B", mode);
  try {
    const response = await request(b.id, "/admission");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND", message: "Task process not found" } });
    expect(providerRead.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).execution.runId)).toEqual([b.id]);
    expect(snapshot).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it("a registered provider sees typed inputs outside the lock; PI keeps their receipt identity", async () => {
  const { channel: port, locked } = channel();
  vi.spyOn(port.facts, "pending").mockResolvedValue([{ id: inputId, runId: null, intentId: null, messageSeq: 8, contextSeq: null, message: notification }]);
  const fetch = vi.fn(async (_url: unknown, init: { body?: string }) => {
    expect(locked()).toBe(false);
    expect(JSON.parse(init.body as string)).toMatchObject({ mode: "steer", input: notification, agent: context.agent, actor: context.actor });
    expect(init).toMatchObject({headers:expect.objectContaining({tk:"initiating-token"})});
    return Response.json({ accepted: true });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await port.prepareSteer(scope, run, receipt(notification))).toMatchObject({ id: inputId });
  expect(fetch.mock.calls[0][0]).toBe("http://provider.test/channel/prepare");
});
it("does not turn a provider refusal into model input or an empty success", async () => {
  const { channel: port } = channel();
  vi.spyOn(port.facts, "pending").mockResolvedValue([{ id: inputId, runId: null, intentId: null, messageSeq: 8, contextSeq: null, message: notification }]);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "CALLER_EXPIRED", message: "Caller expired" } }, { status: 403 })));
  await expect(port.prepareSteer(scope, run, receipt(notification))).rejects.toMatchObject({ code: "CALLER_EXPIRED" });
});
it("rejects an unrelated recipient before receiving an input or calling a provider", async () => {
  const { channel: port } = channel();
  vi.spyOn(port.facts, "binding").mockResolvedValue({ agent: context.agent, actor: context.actor, parent: null });
  const receive = vi.spyOn(port.facts, "receive");
  await expect(port.execute(scope, run, { op: "send", session: source.session, message: "Do work" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(receive).not.toHaveBeenCalled();
});
it("a later parent run can read work its conversation delegated in an earlier run", async () => {
  const { channel: port } = channel();
  const child = { id: inputId, session: { providerId: source.session.providerId, sessionId: inputId }, channel: { ...context, root: { ...source,runId: "44444444-4444-4444-8444-444444444444" }, requestedBy: { ...source, runId: "44444444-4444-4444-8444-444444444444" } }, inputId, status: "completed" as const, language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false };
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope,intent: child });
  vi.spyOn(port, "callback").mockResolvedValue({ status: "completed", process: { mode: "none" }, results: [],files:[],settled:true });
  await expect(port.execute(scope,run,{ op: "read",taskId: inputId })).resolves.toMatchObject({ taskId: inputId,status: "completed" });
});

it("keeps provider file references on an externally readable root task while adding its final reply", async () => {
  const { channel: port } = channel();
  const rootTask = { id: inputId, session: { providerId: source.session.providerId, sessionId: inputId }, channel: { ...context, requestedBy: null }, inputId, status: "completed" as const, language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false };
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: rootTask });
  const file = { id: inputId, name: "delivered.dataset.json", mediaType: "application/json", href: "/file" };
  vi.spyOn(port, "callback").mockResolvedValue({ status: "completed", process: { mode: "none" }, results: [], files: [file], settled: true });
  const external = { kind: "external" as const, actor: context.actor, authority: context.authority, language: "en", credential: { token: null, apiKey: null } };
  await expect(port.execute(scope, external, { op: "read", taskId: inputId })).resolves.toMatchObject({ content: "Saved final reply", files: [file] });
});

it("wakes the idle delegating execution on its original chain after a later run has finished", async () => {
  const { runtime, channel: port } = channel();
  const origin = await port.facts.intent(scope, runId);
  const laterRunId = "44444444-4444-4444-8444-444444444444";
  const later = {
    ...origin, id: laterRunId, status: "completed" as const, language: "en",
    channel: { ...context, actor: { ...context.actor, id: laterRunId }, root: { ...source, runId: laterRunId } },
  };
  const delegatingRun = {
    ...origin, status: "completed" as const, language: "zh-CN",
    executionUserId: "recipient-executor", context: { workspaceId: sessionId },
  };
  const child = {
    ...origin, id: inputId, session: { ...source.session, sessionId: inputId }, status: "completed" as const,
    channel: { ...context, requestedBy: source }, executionUserId: "child-executor",
  };
  runtime.store.session = vi.fn().mockResolvedValue({ activeRunId: null, latestRunId: laterRunId });
  vi.mocked(port.facts.intent).mockImplementation(async (_scope, id) => id === child.id ? child : delegatingRun);
  vi.spyOn(port.facts, "latest").mockResolvedValue(later);
  vi.spyOn(port.facts, "binding").mockResolvedValue({ agent: context.agent, actor: context.actor, parent: null });
  vi.spyOn(port.facts, "delivered").mockResolvedValue(undefined);
  let deliveredNotification: AgentNotification | undefined;
  vi.spyOn(port.facts, "receive").mockImplementation(async (_scope, _session, message) => {
    deliveredNotification = message as AgentNotification;
    return { id: inputId, runId: null, messageSeq: 3, contextSeq: null, message };
  });
  vi.spyOn(port.facts, "reserve").mockImplementation(async (_scope, _session, id, inputId, channel, options) =>
    ({ ...origin, id, inputId, channel, status: "starting", ...options }));
  vi.spyOn(port, "callback").mockResolvedValue({
    status: "completed", process: { mode: "none" }, results: [], files: [], settled: true,
  });
  const prepare = vi.spyOn(port, "prepare").mockResolvedValue();

  await port.changed(scope, child.id, "delivery");

  expect(prepare).toHaveBeenCalledTimes(1);
  const [wake] = prepare.mock.calls[0];
  expect(wake.id).not.toBe(delegatingRun.id);
  expect(wake).toMatchObject({
    channel: delegatingRun.channel, language: delegatingRun.language,
    executionUserId: delegatingRun.executionUserId, context: delegatingRun.context,
  });
  expect(port.credential(wake.channel)).toEqual({ token: "initiating-token", apiKey: null });
  expect(runtime.linkAgentFiles).not.toHaveBeenCalled();
  expect(deliveredNotification?.content).toBe(`Task ${child.id} completed. Read its result with the agent tool's read.`);
  expect(deliveredNotification?.outcome).toBe("completed");
});

it("maps files before the completion signal and keeps the result readable after handing off engine release", async () => {
  const { runtime, channel: port } = channel();
  const child = { ...delegatedChild(), status: "completed" as const };
  const parent = { ...child, id: runId, session: source.session, channel: context };
  vi.mocked(port.facts.intent).mockImplementation(async (_scope, id) => id === child.id ? child : parent);
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: child });
  const result = { status: "completed", settled: true, process: { mode: "none" }, results: [], files: [{ id: inputId, name: "delivered.dataset.json", mediaType: "application/json", href: "/file" }] };
  vi.spyOn(port, "callback").mockResolvedValueOnce({ ...result, settled: false }).mockResolvedValue(result);
  const deliver = vi.spyOn(port, "deliver").mockImplementation(async () => {
    expect(runtime.delegatedRunDelivered).not.toHaveBeenCalled();
    return { messageId: inputId, taskId: null, sessionRef: source.session };
  });

  await port.changed(scope, child.id, "delivery");
  expect(runtime.delegatedRunDelivered).not.toHaveBeenCalled();

  await port.changed(scope, child.id, "delivery");

  expect(runtime.linkAgentFiles).toHaveBeenCalledTimes(1);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(vi.mocked(runtime.linkAgentFiles).mock.invocationCallOrder[0]).toBeLessThan(deliver.mock.invocationCallOrder[0]);
  const message = deliver.mock.calls[0][2] as AgentNotification;
  expect(message).toMatchObject({ outcome: "completed", content: `Task ${child.id} completed. Read its result with the agent tool's read.` });
  expect(message).not.toHaveProperty("files");
  expect(runtime.store.finalReply).not.toHaveBeenCalled();
  expect(runtime.delegatedRunDelivered).toHaveBeenCalledWith(scope, child.session.sessionId, child.id);

  await expect(port.execute(scope, run, { op: "read", taskId: child.id })).resolves.toMatchObject({
    content: "Saved final reply",
    files: [{ id: inputId, name: "delivered.dataset.json", path: `outputs/agents/${inputId}/${inputId}-delivered.dataset.json` }],
  });
});

it("message reads expose conversation progress without transferring the child's system prompt", async () => {
  const { runtime,channel: port } = channel();
  const child = { id: inputId, session: { providerId: source.session.providerId,sessionId: inputId },channel: { ...context,requestedBy: source },inputId,language: "en",status: "completed" as const,createdAt: new Date(0).toISOString(),error: null,cancelled: false };
  vi.spyOn(port.facts,"task").mockResolvedValue({ scope,intent: child });
  vi.spyOn(port,"callback").mockResolvedValue({ status: "completed",process: { mode: "none" },results: [],files:[{id:inputId,name:"delivered.dataset.json",mediaType:"application/json",href:"/file"}],settled:true });
  vi.spyOn(port,"file").mockResolvedValue(new Response("original dataset"));
  vi.spyOn(runtime.store,"messages").mockResolvedValue([
    { id: runId,runId: inputId,messageSeq: 1, contextSeq: null,message: { role: "system",content: "Private host instructions",timestamp: 1 } },
    { id: inputId,runId: inputId,messageSeq: 2, contextSeq: null,message: notification },
  ]);
  const result = await port.execute(scope,run,{ op: "read",taskId: inputId,view: "messages" }) as { messages: Array<{ id: string }>;files: unknown[] };
  expect(result.messages.map(message => message.id)).toEqual([inputId]);
  expect(result).toMatchObject({ content: "Saved final reply" });
  expect(result.files).toEqual([{id:inputId,name:"delivered.dataset.json",path:`outputs/agents/${inputId}/${inputId}-delivered.dataset.json`}]);
  expect(runtime.linkAgentFiles).not.toHaveBeenCalled();
  expect(runtime.store.artifactReferences).toHaveBeenCalledWith(scope, sessionId, inputId);
});

it("does not prepare a child intent cancelled concurrently with its admission", async () => {
  const { channel: port } = channel();
  const pending = vi.spyOn(port.facts,"pending").mockResolvedValue([]);
  mockStartDirectory(port);
  vi.spyOn(port.facts,"reserve").mockImplementation(async (_scope,sessionId,id,inputId,channel,options) => ({ id,session: { providerId: channel.agent.providerId,sessionId },channel,language: options.language,inputId,status: "cancelled",createdAt: new Date(0).toISOString(),error: null,cancelled: true }));
  await expect(port.execute(scope,run,{ op: "start",agent: context.agent,message: "Inspect knowledge" })).resolves.toMatchObject({ status: "cancelled" });
  expect(pending).not.toHaveBeenCalled();
});




function mockStartDirectory(port: AgentChannel, name = "Reviewer") {
  const target = port as unknown as { post: (...args: unknown[]) => Promise<unknown> };
  return vi.spyOn(target, "post").mockResolvedValue({ agents: [{ ref: context.agent, name, description: "Reviews" }] });
}

function delegatedChild(status: AgentRunIntent["status"] = "running"): AgentRunIntent {
  return {
    id: inputId,
    session: { providerId: source.session.providerId, sessionId: inputId },
    channel: { ...context, requestedBy: source },
    inputId,
    language: "en",
    status,
    createdAt: new Date(0).toISOString(),
    error: null,
    cancelled: false,
  };
}

it("wait wakes for a delivered result notification after its engine handoff without reading the delivery itself", async () => {
  const { runtime, channel: port } = channel();
  const child = delegatedChild();
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: child });
  const callback = vi.spyOn(port, "callback");
  const pending = vi.spyOn(port.facts, "pending").mockResolvedValue([]);

  let resolved = false;
  const waiting = port.execute(scope, run, { op: "wait", taskId: child.id }).then(result => { resolved = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  expect(callback).not.toHaveBeenCalled();
  pending.mockResolvedValue([{ id: inputId, runId: null, intentId: runId, messageSeq: 8, contextSeq: null, message: deliveredResult }]);
  (port as unknown as { emitChange(scope: Scope, sessionId: string): void }).emitChange(scope, sessionId);
  await new Promise(resolve => setImmediate(resolve));
  expect(resolved).toBe(false);
  vi.mocked(runtime.inputInFlight).mockReturnValue([{ id: inputId, message: deliveredResult }]);
  port.inputHandedOff(scope, sessionId);

  await expect(waiting).resolves.toEqual({ taskId: child.id, state: "input-available", input: { kind: "agent-result", taskId: inputId, outcome: "completed" } });
  expect(callback).not.toHaveBeenCalled();
});

it("wait returns when a question or user input reaches the waiting run", async () => {
  const { runtime, channel: port } = channel();
  const child = delegatedChild();
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: child });
  const pending = vi.spyOn(port.facts, "pending");
  const question = { ...notification, kind: "agent-question" as const };
  pending.mockResolvedValueOnce([{ id: inputId, runId: null, intentId: runId, messageSeq: 8, contextSeq: null, message: question }]);
  vi.mocked(runtime.inputInFlight).mockReturnValueOnce([{ id: inputId, message: question }]);
  await expect(port.execute(scope, run, { op: "wait", taskId: child.id })).resolves.toMatchObject({ state: "input-available", input: { kind: "agent-question", taskId: runId, requestId: inputId } });
  const user = { role: "user" as const, content: "Use a narrower period", timestamp: 2 };
  pending.mockResolvedValueOnce([{ id: inputId, runId: null, intentId: runId, messageSeq: 8, contextSeq: null, message: user }]);
  vi.mocked(runtime.inputInFlight).mockReturnValueOnce([{ id: inputId, message: user }]);
  await expect(port.execute(scope, run, { op: "wait", taskId: child.id })).resolves.toMatchObject({ state: "input-available", input: { kind: "user" } });
});

it("aborts a waiting tool call with its run signal", async () => {
  const { channel: port } = channel();
  const child = delegatedChild();
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: child });
  vi.spyOn(port.facts, "pending").mockResolvedValue([]);
  const controller = new AbortController();
  const waiting = port.execute(scope, run, { op: "wait", taskId: child.id }, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await expect(waiting).rejects.toBe(controller.signal.reason);
});

it("does not treat repeated event-driven waits as repeated no-progress tool calls", () => {
  const enforce = (AgentRuntime.prototype as unknown as { enforceToolCallPolicy(active: { controller: AbortController; run: { definition: { toolCallPolicy: { maxCalls: number; maxSameShape: number } } }; toolCalls: number; toolShapes: Map<string, number> }, toolName: string, args: unknown): void }).enforceToolCallPolicy;
  const active = {
    controller: new AbortController(),
    run: { definition: { toolCallPolicy: { maxCalls: 100, maxSameShape: 2 } } },
    toolCalls: 0,
    toolShapes: new Map<string, number>(),
  };
  for (let index = 0; index < 3; index++) enforce(active, "agent", { op: "wait", taskId: inputId });
  expect(active.controller.signal.aborted).toBe(false);
  enforce(active, "bash", { command: "pwd" });
  enforce(active, "bash", { command: "pwd" });
  expect(active.controller.signal.aborted).toBe(true);
});

it("only the delegating run can wait for a child result", async () => {
  const { channel: port } = channel();
  const child = { ...delegatedChild(), channel: { ...context, requestedBy: { session: source.session, runId: inputId } } };
  vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: child });
  await expect(port.execute(scope, run, { op: "wait", taskId: child.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("authorizes a deep task by reading only the requested intent and its ancestors", async () => {
  const { channel: port } = channel();
  const middleId = "44444444-4444-4444-8444-444444444444";
  const middle = { id: middleId,session: { providerId: source.session.providerId,sessionId: middleId },channel: { ...context,requestedBy: source },agentName: "Reviewer",inputId: middleId,language: "en",status: "completed" as const,createdAt: new Date(0).toISOString(),error: null,cancelled: false };
  const child = { ...middle,id: inputId,session: { ...middle.session,sessionId: inputId },channel: { ...context,requestedBy: { session: middle.session,runId: middleId } } };
  const task = vi.spyOn(port.facts,"task").mockResolvedValue({ scope,intent: child });
  vi.mocked(port.facts.intent).mockResolvedValue(middle);
  vi.spyOn(port,"callback").mockResolvedValue({ status: "completed",process: { mode: "none" },results: [],files:[],settled:true });
  await expect(port.execute(scope,run,{ op: "read",taskId: inputId })).resolves.toMatchObject({ taskId: inputId });
  expect(task).toHaveBeenCalledWith(scope.domainId,inputId);
  expect(port.facts.intent).toHaveBeenCalledTimes(1);
  expect(port.facts.intent).toHaveBeenCalledWith(scope,middleId);
});

it.each(["read","cancel"])("rejects %s outside the caller's delegation chain before provider access", async op => {
  const { channel: port } = channel();
  const unrelated = { id: inputId,session: { ...source.session,sessionId: inputId },channel: context,inputId,language: "en",status: "completed" as const,createdAt: new Date(0).toISOString(),error: null,cancelled: false };
  vi.spyOn(port.facts,"task").mockResolvedValue({ scope,intent: unrelated });
  const callback = vi.spyOn(port,"callback");
  await expect(port.execute(scope,run,{ op,taskId: inputId })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(callback).not.toHaveBeenCalled();
});

it("merges each registered provider's own list directly and then applies the query", async () => {
  const { runtime,channel: port } = channel();
  runtime.options.agentProviders!.push({ id: "another-provider",hostId: "another-host",url: "http://another.test/channel",token: "another-service" });
  const fetch = vi.fn(async (_url: unknown,init: { body?: string }) => {
    const body = JSON.parse(init.body!);
    expect(body.actor).toEqual(context.actor);
    return Response.json({ agents: [{ ref: { providerId: body.providerId,agentId: "agent" },name: body.providerId === "registered-custom" ? "Reviewer" : "Writer",description: "" }] });
  });
  vi.stubGlobal("fetch",fetch);
  await expect(port.execute(scope,run,{ op: "list",query: "review" })).resolves.toEqual({ agents: [{ ref: { providerId: "registered-custom",agentId: "agent" },name: "Reviewer",description: "" }] });
  expect(fetch.mock.calls.map(call => call[0])).toEqual(["http://provider.test/channel/list","http://another.test/channel/list"]);
});

it("projects only the conversation subtree returned by the store, retaining its root reply", async () => {
  const { runtime,channel: port } = channel();
  const middleId = "44444444-4444-4444-8444-444444444444";
  const middle = { id: middleId,session: { providerId: source.session.providerId,sessionId: middleId },channel: { ...context,requestedBy: source },agentName: "Reviewer",inputId: middleId,language: "en",status: "completed" as const,createdAt: new Date(0).toISOString(),error: null,cancelled: false };
  const child = { ...middle,id: inputId,inputId,session: { ...middle.session,sessionId: inputId },channel: { ...context,requestedBy: { session: middle.session,runId: middleId } } };
  runtime.store.session = vi.fn(async () => ({ id: sessionId,domainId: scope.domainId,activeRunId: null,latestRunId: runId,createdAt: new Date(0).toISOString(),updatedAt: new Date(0).toISOString() }));
  const descendants = vi.spyOn(port.facts,"descendants").mockResolvedValue([{ scope,intent: middle,rootRunId: runId },{ scope,intent: child,rootRunId: runId }]);
  vi.spyOn(port.facts,"preparationFailures").mockResolvedValue([]);
  vi.spyOn(port,"callback").mockResolvedValue({ status: "completed",process: { mode: "none" },results: [],files:[],settled:true });
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({agents:[{ref:context.agent,name:"Reviewer",description:"Reviews"}]})));
  vi.spyOn(runtime.store,"messages").mockImplementation(async (_scope,id) => id === sessionId ? [] : [{ id,runId: id,messageSeq: 1, contextSeq: null,message: notification }]);
  const result = await port.tasks(scope,sessionId);
  expect(descendants).toHaveBeenCalledWith(scope.domainId,[source.session]);
  expect(result.tasks.map(task => ({ id: task.id,root: task.root,parentTaskId: task.parentTaskId }))).toEqual([
    { id: middleId,root: { sessionId,runId },parentTaskId: null },
    { id: inputId,root: { sessionId,runId },parentTaskId: middleId },
  ]);
  expect(result.tasks.map(task => task.kind === "agent" ? task.agentName : null)).toEqual(["Reviewer", "Reviewer"]);
});

it.each([undefined, "   "])("rejects a historical task without a usable display name at Runtime read and subscribe (%s)", async agentName => {
  const { runtime, channel: port } = channel();
  const historical: AgentRunIntent = agentRunIntentSchema.parse({
    id: inputId, inputId, session: { ...source.session, sessionId: inputId },
    channel: { ...context, requestedBy: source },
    language: "en", status: "completed", createdAt: new Date(0).toISOString(), error: null, cancelled: false,
    ...(agentName !== undefined && { agentName }),
  });
  Object.assign(runtime, { channel: port });
  runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [context.agent.providerId] }];
  runtime.store.session = vi.fn(async (viewer, id) => {
    if (viewer.domainId !== scope.domainId || id !== sessionId) throw new RuntimeError(404, "NOT_FOUND", "Resource not found");
    return { id, domainId: scope.domainId, activeRunId: null, latestRunId: runId, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
  });
  const descendants = vi.spyOn(port.facts, "descendants").mockResolvedValue([{ scope, intent: historical, rootRunId: runId }]);
  vi.spyOn(port.facts, "preparationFailures").mockResolvedValue([]);
  vi.mocked(runtime.store.messages).mockResolvedValue([{ ...receipt(notification), id: inputId }]);
  const delivery = vi.spyOn(port, "callback").mockResolvedValue({
    status: "completed", settled: true, process: { mode: "none" }, results: [], files: [],
  });

  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, domainId = scope.domainId) => fetch(`${origin}/v1/channel/sessions/${sessionId}/${path}`, {
    headers: { authorization: "Bearer fixture-host-token", "x-domain-id": domainId, "x-correlation-id": "fixture" },
  });
  try {
    const denied = await request("tasks", "unrelated-domain");
    expect(denied.status).toBe(404);
    await denied.text();
    expect(descendants).not.toHaveBeenCalled();

    for (const endpoint of ["tasks", "events"]) {
      const response = await request(endpoint);
      try {
        expect.soft(response.status, endpoint).toBe(500);
        if (response.status === 500) {
          expect(await response.json()).toMatchObject({
            error: { code: "DELEGATED_TASK_NAME_MISSING", message: expect.stringContaining("display name") },
          });
        }
      } finally {
        if (!response.bodyUsed) await response.body?.cancel();
      }
    }
    expect(delivery).not.toHaveBeenCalled();

    historical.agentName = "Named task";
    const stream = await request("events");
    expect(stream.status).toBe(200);
    const frames: unknown[] = [];
    await readSseData(stream, async frame => {
      frames.push(frame);
      if (frames.length === 2) {
        historical.agentName = agentName;
        const changed = await fetch(`${origin}/v1/channel/runs/${runId}/changed`, {
          method: "POST",
          headers: { authorization: "Bearer fixture-host-token", "x-domain-id": scope.domainId, "x-correlation-id": "fixture", "content-type": "application/json" },
          body: JSON.stringify({ kind: "progress" }),
        });
        expect(changed.status).toBe(200);
        await changed.text();
      }
      return frames.length === 3;
    }, () => true);
    expect(frames).toEqual([
      { type: "ready" },
      expect.objectContaining({ type: "tasks_snapshot", tasks: [expect.objectContaining({ agentName: "Named task" })] }),
      { type: "error", error: { code: "DELEGATED_TASK_NAME_MISSING", message: expect.stringContaining("display name") } },
    ]);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
});

it.each([
  { scenario: "uses the current directory name after a direct root round", directRound: true, directoryName: "Current data reviewer", refusal: undefined },
  { scenario: "refuses an unreadable directory even with a named predecessor", directRound: false, directoryName: undefined, refusal: "FORBIDDEN" },
  { scenario: "refuses a directory entry with no display name", directRound: true, directoryName: "", refusal: "INVALID_PROVIDER_DIRECTORY" },
])("$scenario", async ({ directRound, directoryName, refusal }) => {
  const { runtime, channel: port, locked } = channel();
  const parent = { ...run, channel: humanChannel };
  const bindings = new Map<string, ChannelBinding>([[sessionId, { agent: context.agent, actor: context.actor, parent: null }]]);
  const parentIntent: AgentRunIntent = {
    id: runId, session: source.session, channel: humanChannel, inputId, status: "running",
    language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false,
  };
  const persisted = new Map([[runId, parentIntent]]);
  const messages = new Map<string, MessageRow & { sessionId: string }>();
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    const [host, domain, id, value, input] = args;
    if (sql.startsWith("WITH RECURSIVE delegated")) {
      expect(host).toBe(scope.domainId);
      const parents = args[1] as string[];
      const rows = [...persisted.values()].flatMap(intent => {
        const parent = intent.channel.requestedBy;
        return parent && parents.includes(JSON.stringify(parent.session))
          ? [{ host_id: scope.hostId, intent, root_run_id: parent.runId }] : [];
      });
      return { rows };
    }
    if (sql.includes("FOR UPDATE") && sql.includes("intent->'session'")) {
      const intent = persisted.get(String(domain))!;
      expect(host).toBe(scope.domainId);
      expect(id).toBe(JSON.stringify(intent.session));
      return { rows: [{ intent }] };
    }
    expect([host, domain]).toEqual([scope.hostId, scope.domainId]);
    const key = String(id);
    if (sql.startsWith("INSERT INTO admissions")) {
      const intent = agentRunIntentSchema.parse(JSON.parse(JSON.stringify(input)));
      expect(intent.session.sessionId).toBe(value);
      persisted.set(key, intent);
    } else if (sql.startsWith("UPDATE admissions SET intent=")) {
      persisted.set(key, agentRunIntentSchema.parse(value));
    } else if (sql.startsWith("INSERT INTO sessions") || sql.startsWith("UPDATE sessions SET channel=")) {
      bindings.set(key, value as ChannelBinding);
    } else if (sql.startsWith("INSERT INTO messages")) {
      messages.set(key, { id: key, sessionId: String(value), runId: null, messageSeq: 1, contextSeq: null, message: input as AgentNotification });
    } else if (sql.startsWith("SELECT channel FROM sessions")) {
      return { rows: [{ channel: bindings.get(key) }] };
    } else if (sql.includes("session_id=$3") && sql.includes("ORDER BY intent->>'createdAt' DESC")) {
      const latest = [...persisted.values()]
        .filter(intent => intent.session.sessionId === key && intent.id !== value)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
      return { rows: latest ? [{ intent: latest }] : [] };
    } else if (sql.startsWith("SELECT intent FROM admissions")) {
      const intent = persisted.get(key);
      return { rows: intent ? [{ intent }] : [] };
    } else if (!sql.startsWith("UPDATE sessions SET preparing_run_id=") && !sql.startsWith("UPDATE messages SET intent_id=")) {
      throw new Error("Unexpected storage query: " + sql);
    }
    return { rowCount: 1, rows: [{}] };
  });
  Object.assign(runtime.store, {
    table: (name: string) => name, pool: { query }, transaction: (operation: (client: { query: typeof query }) => unknown) => operation({ query }),
    admission: vi.fn(), lockOpenAdmission: vi.fn(),
    session: vi.fn(async (_scope: Scope, id: string) => {
      expect(bindings.has(id)).toBe(true);
      return { id, domainId: scope.domainId, activeRunId: null, latestRunId: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
    }),
    run: vi.fn(async () => ({ run: parent, seq: 0, streamId: randomUUID() })),
  });
  vi.mocked(port.facts.intent).mockRestore();
  vi.mocked(port.facts.latestOrNull).mockRestore();
  vi.spyOn(port.facts, "receive").mockImplementation(async (_scope, sid, message, options) => {
    const id = options?.id ?? randomUUID();
    const record = { id, sessionId: sid, runId: null, messageSeq: 2, contextSeq: null, message };
    messages.set(id, record);
    return record;
  });
  vi.spyOn(port.facts, "receipt").mockImplementation(async (_scope, id) => {
    const row = messages.get(id);
    return row ? { ...row, intentId: null } : null;
  });
  vi.mocked(runtime.store.messages).mockImplementation(async (_scope, sid) => [...messages.values()].filter(row => row.sessionId === sid));
  vi.spyOn(port.facts, "preparationFailures").mockResolvedValue([]);
  vi.spyOn(port, "prepare").mockResolvedValue();
  vi.spyOn(port, "callback").mockResolvedValue({ status: "completed", settled: true, process: { mode: "none" }, results: [], files: [] });
  const directory = mockStartDirectory(port, "Data reviewer");
  port.remember(humanChannel, initiatingCredential);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-11-30T01:00:00Z"));
    const child = await port.execute(scope, parent, { op: "start", agent: context.agent, message: "Review the result" }) as { taskId: string; sessionRef: typeof source.session };
    const named = await port.facts.intent(scope, child.taskId);
    expect(named.agentName).toBe("Data reviewer");
    await port.facts.update(scope, { ...named, status: "completed" });

    const sid = child.sessionRef.sessionId;
    if (directRound) {
      vi.setSystemTime(new Date("2026-11-30T01:01:00Z"));
      const directRun = randomUUID();
      const ownedActor = { ...context.actor, id: randomUUID() };
      const originalBinding = await port.facts.binding(scope, sid);
      // Workbench's human send rebinds the actual agent and reader while the Runtime preserves the creating parent.
      await port.facts.bind(scope, sid, { agent: context.agent, actor: ownedActor, parent: originalBinding.parent });
      await port.request(scope, sid, directRun, {
        ...context, actor: ownedActor, requestedBy: null, root: { session: child.sessionRef, runId: directRun },
        userRecipient: { session: child.sessionRef, actor: ownedActor },
      }, userInput, "en", undefined, initiatingCredential);
      const direct = await port.facts.latestOrNull(scope, sid);
      expect(direct).toMatchObject({ id: directRun, channel: { requestedBy: null } });
      expect(direct).not.toHaveProperty("agentName");
      await port.facts.update(scope, { ...direct!, status: "completed" });
    }

    directory.mockImplementation(async (_provider, path, request, domain, credential) => {
      expect(locked()).toBe(false);
      expect(path).toBe("/list");
      expect(request).toMatchObject({ providerId: context.agent.providerId, actor: context.actor });
      expect(domain).toBe(scope.domainId);
      expect(credential).toEqual(initiatingCredential);
      if (directoryName === undefined) throw new RuntimeError(403, "FORBIDDEN", "Directory access was removed");
      return { agents: [{ ref: context.agent, name: directoryName, description: "Reviews" }] };
    });

    vi.setSystemTime(new Date("2026-11-30T01:02:00Z"));
    const before = { inputs: messages.size, intents: persisted.size };
    const continuation = port.execute(scope, parent, { op: "send", session: child.sessionRef, message: "Check once more" });
    if (refusal) {
      await expect(continuation).rejects.toMatchObject({ code: refusal });
      expect({ inputs: messages.size, intents: persisted.size }).toEqual(before);
      return;
    }
    const continued = await continuation as { taskId: string };
    expect(await port.facts.latestOrNull(scope, sid)).toMatchObject({ id: continued.taskId, channel: { requestedBy: source } });
    const snapshot = agentTasksSnapshotSchema.parse(JSON.parse(JSON.stringify(await port.tasks(scope, sessionId))));
    expect(snapshot.tasks).toContainEqual(expect.objectContaining({ id: continued.taskId, kind: "agent", agentName: directoryName }));
  } finally {
    vi.useRealTimers();
  }
});

it("ordinary busy send refuses before receipt, while replyTo selects steering automatically",async()=>{
  const {runtime,channel:port}=channel();
  runtime.store.session=vi.fn().mockResolvedValue({activeRunId:runId});
  const target={...source.session,sessionId:inputId};
  vi.spyOn(port.facts,"binding").mockResolvedValue({agent:context.agent,actor:context.actor,parent:source});
  const receive=vi.spyOn(port.facts,"receive");
  await expect(port.deliver(target,context.actor,{...notification,kind:"agent-message",replyTo:undefined})).rejects.toMatchObject({code:"SESSION_BUSY"});
  expect(receive).not.toHaveBeenCalled();
  vi.spyOn(port.facts,"question").mockResolvedValue({...notification,kind:"agent-question",source:{session:target,runId:inputId}});
  const deliver=vi.spyOn(port,"deliver").mockResolvedValue({messageId:inputId,taskId:null,sessionRef:target});
  await port.execute(scope,run,{op:"send",session:target,message:"Confirmed",replyTo:inputId});
  expect(deliver).toHaveBeenCalledWith(target,context.actor,expect.objectContaining({kind:"agent-answer",replyTo:inputId}),expect.objectContaining({steer:true}));
});
it("a question without a creator is output on its own run and does not stop it",async()=>{
  const {runtime,channel:port}=channel();runtime.inputReceived=vi.fn();
  vi.spyOn(port.facts,"binding").mockResolvedValue({agent:context.agent,actor:context.actor,parent:null});
  const receive=vi.spyOn(port.facts,"receive").mockResolvedValue({id:inputId,runId,messageSeq:8, contextSeq: null,message:notification});
  await expect(port.execute(scope,run,{op:"send",session:"parent",message:"Which period?",needsInput:true,defaultAssumption:"Current year"})).resolves.toMatchObject({questionId:inputId,taskId:runId,recipient:"caller"});
  expect(receive).toHaveBeenCalledWith(scope,sessionId,expect.objectContaining({kind:"agent-question",defaultAssumption:"Current year"}),{outputRunId:runId});
});
it("fails explicitly after runtime memory is lost and never passes a missing credential to prepare",async()=>{
  const {runtime}=channel(),port=new AgentChannel(runtime);
  vi.spyOn(port.facts,"intent").mockResolvedValue({id:runId,session:source.session,channel:context,inputId,status:"running",language:"en",createdAt:new Date(0).toISOString(),error:null,cancelled:false});
  vi.spyOn(port.facts,"pending").mockResolvedValue([{id:inputId,runId:null,intentId:null,messageSeq:8, contextSeq: null,message:notification}]);const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
  await expect(port.prepareSteer(scope, run, receipt(notification))).rejects.toMatchObject({code:"CALLER_CREDENTIAL_INVALID",message:expect.stringContaining("please start again")});
  expect(fetch).not.toHaveBeenCalled();
});
it("retains only the root credential until delegated business attachments finish, then drops it",async()=>{
  const {runtime,channel:port}=channel();
  const child={id:inputId,session:{...source.session,sessionId:inputId},channel:{...context,requestedBy:source},inputId,language:"en",status:"running" as const,createdAt:new Date(0).toISOString(),error:null,cancelled:false};
  const reserve=vi.spyOn(port.facts,"reserve").mockResolvedValue(child);vi.spyOn(port,"prepare").mockResolvedValue();
  mockStartDirectory(port);
  await port.execute(scope,run,{op:"start",agent:context.agent,message:"Inspect"});
  expect(runtime.publishSessionRun).toHaveBeenCalledWith(scope, {
    type: "delegated_changed", sessionId, runId,
  });
  expect(reserve.mock.calls[0]?.[5]).toMatchObject({ agentName: "Reviewer" });
  expect(JSON.stringify(reserve.mock.calls)).not.toContain("initiating-token");
  vi.mocked(port.facts.intent).mockImplementation(async (_scope,id) => id===child.id ? {...child,status:"completed"} : {...child,id:runId,session:source.session,channel:context});
  const projection={status:"completed",process:{mode:"none"},results:[],files:[]};
  const read=vi.spyOn(port,"callback").mockResolvedValue({...projection,settled:false});
  vi.spyOn(port,"deliver").mockResolvedValue({messageId:inputId,taskId:null,sessionRef:source.session});
  await port.changed(scope,inputId,"delivery");expect(port.credential(context).token).toBe("initiating-token");
  read.mockResolvedValue({...projection,settled:true});
  await port.changed(scope,inputId,"quality");expect(()=>port.credential(context)).toThrow("please start again");
});

it.each(["idle", "sealing"] as const)("keeps the root credential across child delivery to a %s parent", async phase => {
  const { runtime, port, intents, receipts, submit } = presentationAdmission();
  await submit();
  const root = intents.get(runId)!;
  root.status = "running";
  receipts.get(root.inputId)!.runId = root.id;

  const child = delegatedChild();
  const reserve = vi.mocked(port.facts.reserve);
  const reserveInput = reserve.getMockImplementation()!;
  reserve.mockImplementationOnce(async () => {
    intents.set(child.id, child);
    return child;
  });
  const directory = mockStartDirectory(port);
  const prepare = vi.spyOn(port, "prepare").mockResolvedValue();
  await port.execute(scope, run, { op: "start", agent: context.agent, message: "Inspect" });
  directory.mockRestore();

  const finishedRoot = { ...run, stopReason: "stop" as const, errorMessage: null };
  const finishedChild = { ...finishedRoot, id: child.id, sessionId: child.session.sessionId, channel: child.channel };
  vi.spyOn(port.facts, "delivered").mockResolvedValue(undefined);
  let settled = false;
  vi.spyOn(port, "callback").mockImplementation(async (intent, op) => op === "read"
    ? { status: "completed", settled: intent.id !== child.id || settled, files: [], process: { mode: "none" }, results: [] }
    : { accepted: true });
  if (phase === "idle") {
    const next = await port.nextLocked(scope, finishedRoot);
    await port.stopped(scope, finishedRoot, next);
  } else {
    vi.mocked(runtime.store.session).mockResolvedValue({ activeRunId: runId } as Awaited<ReturnType<typeof runtime.store.session>>);
  }

  const nextChild = await port.nextLocked(scope, finishedChild);
  await port.stopped(scope, finishedChild, nextChild);
  expect(port.credential(context)).toEqual(initiatingCredential);
  expect(prepare.mock.calls.some(([intent]) => intent.session.sessionId === sessionId)).toBe(false);

  reserve.mockImplementationOnce(async (...args) => {
    const [, , , inputId] = args;
    expect(receipts.get(inputId)?.message).toMatchObject({ kind: "agent-result" });
    expect(port.credential(context)).toEqual(initiatingCredential);
    return reserveInput(...args);
  });
  settled = true;
  await port.changed(scope, child.id, "delivery");

  if (phase === "sealing") {
    const next = await port.nextLocked(scope, finishedRoot);
    expect(next?.channel.root).toEqual(source);
    await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: false, latestRunId: next!.id });
    await port.stopped(scope, finishedRoot, next);
  }
  const [followup] = prepare.mock.calls.at(-1)!;
  expect(followup.session).toEqual(source.session);
  expect(followup.channel.root).toEqual(source);
  expect(port.credential(followup.channel)).toEqual(initiatingCredential);
  receipts.get(followup.inputId)!.runId = followup.id;
  await port.stopped(scope, { ...finishedRoot, id: followup.id },
    await port.nextLocked(scope, { ...finishedRoot, id: followup.id }));
  expect(() => port.credential(context)).toThrow(expect.objectContaining({ code: "CALLER_CREDENTIAL_INVALID" }));
});

it("reports a finished root while its host is still settling", async () => {
  const { port, intents, receipts, submit } = presentationAdmission();
  await submit();
  const root = intents.get(runId)!;
  root.status = "running";
  receipts.get(root.inputId)!.runId = root.id;
  vi.spyOn(port, "callback").mockImplementation(async (_intent, action) => action === "read"
    ? { status: "completed", settled: false, files: [], process: { mode: "none" }, results: [] }
    : { accepted: true });

  const stopped = { ...run, stopReason: "stop" as const, errorMessage: null };
  await port.stopped(scope, stopped, await port.nextLocked(scope, stopped));

  expect(port.credential(context)).toEqual(initiatingCredential);
  await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: true, latestRunId: runId });
});

it.each(["delegated", "detached"] as const)("uses the parent path through a %s session to decide whether its grandchild can wake the root", async kind => {
  const { port, intents, receipts, submit } = presentationAdmission();
  await submit();
  const root = intents.get(runId)!;
  root.status = "running";
  receipts.get(root.inputId)!.runId = root.id;
  const admit = async (requestedBy: AgentRunContext["requestedBy"]) => {
    const id = randomUUID(), childSessionId = randomUUID();
    await port.request(scope, childSessionId, id, { ...context, requestedBy }, userInput, "en", undefined, initiatingCredential);
    const intent = intents.get(id)!;
    intent.status = "running";
    receipts.get(intent.inputId)!.runId = intent.id;
    return intent;
  };
  const child = await admit(kind === "delegated" ? source : null);
  const grandchild = await admit({ session: child.session, runId: child.id });
  vi.spyOn(port, "callback").mockImplementation(async (_intent, action) => action === "read"
    ? { status: "completed", settled: true, files: [], process: { mode: "none" }, results: [] }
    : { accepted: true });
  const stop = async (intent: AgentRunIntent) => {
    const stopped = { ...run, id: intent.id, sessionId: intent.session.sessionId, channel: intent.channel,
      stopReason: "stop" as const, errorMessage: null };
    await port.stopped(scope, stopped, await port.nextLocked(scope, stopped));
  };
  const deliver = vi.spyOn(port, "deliver").mockImplementation(async (target, _actor, input) => {
    if ("runId" in input.source && input.source.runId === grandchild.id) {
      await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: kind === "detached", latestRunId: runId });
    }
    return { messageId: inputId, taskId: null, sessionRef: target };
  });

  await stop(root);
  await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: kind === "detached", latestRunId: runId });
  await stop(child);
  await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: kind === "detached", latestRunId: runId });
  await stop(grandchild);
  expect(deliver).toHaveBeenCalledWith(child.session, context.actor, expect.objectContaining({
    source: { session: grandchild.session, runId: grandchild.id },
  }), { resultRecipientRunId: child.id });
  await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: true, latestRunId: runId });
});

it("releases the credential when explicit cancellation removes a queued root before preparation", async () => {
  const { runtime, port, intents, submit } = presentationAdmission();
  await submit();
  intents.get(runId)!.status = "running";
  vi.mocked(runtime.store.session).mockResolvedValue({ activeRunId: runId } as Awaited<ReturnType<typeof runtime.store.session>>);

  const queuedRoot = { ...humanChannel, root: { ...source, runId: inputId } };
  await port.request(scope, sessionId, inputId, queuedRoot, userInput, "en", undefined, initiatingCredential);
  expect(port.credential(queuedRoot)).toEqual(initiatingCredential);
  await port.cancel(scope, intents.get(inputId)!);
  expect(() => port.credential(queuedRoot)).toThrow(expect.objectContaining({ code: "CALLER_CREDENTIAL_INVALID" }));
});

it.each(["before", "after"] as const)("cancels a queued delegate %s the root stops", async order => {
  const { runtime, port, intents, receipts, submit } = presentationAdmission();
  await submit();
  const root = intents.get(runId)!;
  root.status = "running";
  receipts.get(root.inputId)!.runId = root.id;

  const oldChild = delegatedChild("completed");
  intents.set(oldChild.id, oldChild);
  vi.mocked(port.facts.binding).mockImplementation(async (_scope, id) => ({
    agent: context.agent, actor: context.actor, parent: id === sessionId ? null : source,
  }));
  vi.mocked(runtime.store.session).mockImplementation(async (_scope, id) =>
    ({ activeRunId: id === oldChild.session.sessionId ? oldChild.id : root.id }) as Awaited<ReturnType<typeof runtime.store.session>>);
  runtime.store.run = vi.fn().mockResolvedValue({ run });
  const sent = await port.execute(scope, run, { op: "send", session: oldChild.session, message: "Use the revised scope", steer: true }) as { taskId: string };
  const queued = intents.get(sent.taskId)!;
  expect(queued.status).toBe("starting");
  vi.spyOn(port.facts, "latestInChain").mockResolvedValue(root.id);
  vi.spyOn(port, "callback").mockImplementation(async (_intent, op) => op === "read"
    ? { status: "completed", settled: true, files: [], process: { mode: "none" }, results: [] }
    : { accepted: true });

  const finishedRoot = { ...run, stopReason: "stop" as const, errorMessage: null };
  const stopRoot = async () => port.stopped(scope, finishedRoot, await port.nextLocked(scope, finishedRoot));
  const cancelQueued = async () => port.cancel(scope, queued);
  const [first, second] = order === "before" ? [cancelQueued, stopRoot] : [stopRoot, cancelQueued];
  await first();
  await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: false, latestRunId: runId });
  await second();
  await expect(port.chainStatus(scope, sessionId, runId)).resolves.toEqual({ settled: true, latestRunId: runId });
});

it("turns an expired initiating credential into an explicit restart instruction",async()=>{
  const {channel:port}=channel();
  vi.spyOn(port.facts,"pending").mockResolvedValue([{id:inputId,runId:null,intentId:null,messageSeq:8, contextSeq: null,message:notification}]);
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({success:false},{status:401})));
  await expect(port.prepareSteer(scope, run, receipt(notification))).rejects.toMatchObject({code:"CALLER_CREDENTIAL_INVALID",message:expect.stringContaining("please start again")});
});

it("projects the original question, default and reply as one context message for steering and a new round",async()=>{
  const {channel:port}=channel();
  vi.spyOn(port.facts,"pending").mockResolvedValue([{id:inputId,runId:null,intentId:null,messageSeq:8, contextSeq: null,message:notification}]);
  vi.spyOn(port.facts,"question").mockResolvedValue({role:"notification",kind:"agent-question",source,content:"Which period?",defaultAssumption:"Current year",timestamp:0});
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({accepted:true})));
  const { message: inserted, id } = await port.prepareSteer(scope, run, receipt(notification));
  const nextRound=await port.modelMessage(scope.domainId,notification);
  expect(inserted).toEqual(nextRound);expect(inserted.role).toBe("user");
  expect(inserted.content).toContain("Question:\nWhich period?\nDefault assumption:\nCurrent year\nAnswer:\nUse the confirmed period");
  expect(notification.content).toBe("Use the confirmed period");expect(id).toBe(inputId);
  expect(port.facts.question).toHaveBeenCalledWith(scope.domainId,inputId);
});

const deliveredResult = {
  role: "notification",
  kind: "agent-result",
  source: { session: { ...source.session, sessionId: inputId }, runId: inputId },
  content: "Retrieval completed",
  outcome: "completed",
  timestamp: 2,
} as const;
const deliveryRow: MessageRow = {
  id: inputId, runId, messageSeq: 8, contextSeq: 8, message: deliveredResult,
};
const humanRun = { ...run, channel: humanChannel };

it("adds the fact once when rebuilding a direct human round after consuming a delivery", async () => {
  const { channel: port } = channel();
  const original = await port.modelMessage(scope.domainId, deliveredResult);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accepted: true })));
  const project = async () => (await port.prepareSteer(scope, humanRun, deliveryRow)).message;
  const first = await project();
  expect(first.content).toBe(`${original.content}\n${MID_ROUND_RESULT_NOTIFICATION_FACT}`);
  expect(await project()).toEqual(first);
  expect(deliveryRow.message.content).toBe("Retrieval completed");
});

it("leaves deliveries to a delegated round unchanged even with a human recipient", async () => {
  const { channel: port } = channel();
  const delegatedRun = { ...humanRun, channel: { ...humanChannel, requestedBy: deliveredResult.source } };
  const original = await port.modelMessage(scope.domainId, deliveredResult);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accepted: true })));
  expect((await port.prepareSteer(scope, delegatedRun, deliveryRow)).message).toEqual(original);
});

it.each(["native","external"])("forwards %s caller language to each provider without translating its directory",async kind=>{
  const {channel:port}=channel();
  const fetch=vi.fn(async (_url:unknown,init:{body?:string})=>{
    expect(JSON.parse(init.body!).language).toBe("zh-CN");
    return Response.json({agents:[{ref:context.agent,name:"取数员",description:"提供方说明"}]});
  });vi.stubGlobal("fetch",fetch);
  const caller=kind==="native"?{...run,language:"zh-CN"}:{kind:"external" as const,actor:context.actor,authority:context.authority,language:"zh-CN",credential:{token:"initiating-token",apiKey:null}};
  await expect(port.execute(scope,caller,{op:"list"})).resolves.toMatchObject({agents:[{name:"取数员",description:"提供方说明"}]});
});

it.each(["running","preparing"])("web input joins the %s execution and reaches the shared steer preparation",async phase=>{
  const {runtime,channel:port}=channel();
  const message={role:"user" as const,content:"Use the current period",timestamp:2};
  const record={id:inputId,runId:null,intentId:null,messageSeq:9,contextSeq:null,message};
  runtime.store.session=vi.fn().mockResolvedValue({activeRunId:phase==="running"?runId:null});
  runtime.acceptsInput=vi.fn(()=>phase==="running");runtime.inputReceived=vi.fn();
  vi.spyOn(port.facts,"binding").mockResolvedValue({agent:context.agent,actor:context.actor,parent:null});
  vi.spyOn(port.facts,"receipt").mockResolvedValue(null);
  vi.mocked(port.facts.waiting).mockResolvedValue(phase==="preparing"?runId:null);
  vi.spyOn(port.facts,"receive").mockResolvedValue(record);
  const reserve=vi.spyOn(port.facts,"reserve");
  const result=await port.request(scope,sessionId,inputId,context,message,"en",undefined,{token:"initiating-token",apiKey:null});
  expect(result.delivery).toMatchObject({runId,delivery:"steer",status:phase==="running"?"running":"starting"});
  expect(reserve).not.toHaveBeenCalled();
  vi.spyOn(port.facts,"pending").mockResolvedValue([record]);
  const fetch=vi.fn(async(_url:unknown,init:{body?:string})=>{expect(JSON.parse(init.body!)).toMatchObject({mode:"steer",inputId,input:message,runId});return Response.json({accepted:true});});
  vi.stubGlobal("fetch",fetch);
  expect(await port.prepareSteer(scope, run, record)).toMatchObject({ id: inputId, message });
});

it("web input after sealing reserves one next intent without preparing against the closing run",async()=>{
  const {runtime,channel:port}=channel();
  runtime.store.session=vi.fn().mockResolvedValue({activeRunId:runId});runtime.acceptsInput=vi.fn(()=>false);
  vi.spyOn(port.facts,"binding").mockResolvedValue({agent:context.agent,actor:context.actor,parent:null});
  vi.spyOn(port.facts,"receipt").mockResolvedValue(null);
  vi.spyOn(port.facts,"receive").mockResolvedValue({id:inputId,runId:null,messageSeq:9,contextSeq:null,message:{role:"user",content:"New period",timestamp:2}});
  const next={id:inputId,session:source.session,channel:{...context,root:{...source,runId:inputId}},inputId,status:"starting" as const,language:"en",createdAt:new Date(0).toISOString(),error:null,cancelled:false};
  const reserve=vi.spyOn(port.facts,"reserve").mockResolvedValue(next),prepare=vi.spyOn(port,"prepare").mockResolvedValue();
  const result=await port.request(scope,sessionId,inputId,next.channel,{role:"user",content:"New period",timestamp:2},"en",undefined,{token:"initiating-token",apiKey:null});
  expect(result.delivery).toMatchObject({delivery:"run",runId:inputId,status:"starting"});
  expect(prepare).not.toHaveBeenCalled();
  vi.spyOn(port.facts,"update").mockResolvedValue();vi.mocked(port.facts.claimNext).mockResolvedValue(next);
  vi.mocked(port.facts.intent).mockImplementation(async(_scope,id)=>id===inputId?next:{...next,id:runId,channel:context,status:"running"});
  expect(await port.nextLocked(scope,{...run,stopReason:"stop",errorMessage:null})).toBe(next);
  expect(reserve).toHaveBeenCalledTimes(1);
});

it("keeps the run's fixed executor while its actor and credential remain the initiator", async () => {
  const {channel:port}=channel();
  vi.spyOn(port.facts,"pending").mockResolvedValue([{id:inputId,runId:null,intentId:null,messageSeq:8,contextSeq:null,message:notification}]);
  const prepared=vi.fn(async (_url:unknown,init:NonNullable<Parameters<typeof fetch>[1]>)=>{
    const body=JSON.parse(String(init.body));
    expect(body.actor).toEqual(context.actor);
    expect(body.executionActor).toEqual({userId:"executor",domainId:scope.domainId});
    expect(body.input.source).toEqual(notification.source);
    expect(body).not.toHaveProperty("executionCredentials");
    expect(init.headers).toMatchObject({tk:"initiating-token"});
    return Response.json({accepted:true});
  });vi.stubGlobal("fetch",prepared);
  const fixed={...run,executionUserId:"executor"};
  await port.prepareSteer(scope, fixed, receipt(notification));
  expect(notification).not.toHaveProperty("executionActor");
});

it("keeps a selected user equal to the initiator distinct from null self mode",async()=>{
 const {channel:port}=channel();
 vi.spyOn(port.facts,"pending").mockResolvedValue([{id:inputId,runId:null,intentId:null,messageSeq:8,contextSeq:null,message:notification}]);
 const actors:unknown[]=[];
 vi.stubGlobal("fetch",vi.fn(async (_url:unknown,init:NonNullable<Parameters<typeof fetch>[1]>)=>{actors.push(JSON.parse(String(init.body)).executionActor);return Response.json({accepted:true});}));
 await port.prepareSteer(scope, {...run,executionUserId:null}, receipt(notification));
 await port.prepareSteer(scope, {...run,executionUserId:"initiator-user"}, receipt(notification));
 expect(actors).toEqual([null,{userId:"initiator-user",domainId:"a"}]);
});

it.each(["running","completed"] as const)("delivers a %s child's service question to its declared human, never its parent agent or model input",async status=>{
 const {runtime,channel:port}=channel();
 const recipient={session:source.session,actor:context.actor};
 const child={id:inputId,session:{...source.session,sessionId:inputId},inputId,language:"en",status,cancelled:false,error:null,createdAt:new Date(0).toISOString(),channel:{...context,requestedBy:source,userRecipient:recipient}};
 vi.mocked(port.facts.intent).mockResolvedValue(child);
 vi.spyOn(port.facts,"receipt").mockResolvedValue(null);
 const receive=vi.spyOn(port.facts,"receive").mockResolvedValue({id:runId,runId,messageSeq:2,contextSeq:null,message:notification});
 const deliver=vi.spyOn(port,"deliver");
 const question={source:{session:child.session,runId:inputId},message:"Run this task?",defaultAssumption:"Do not execute",options:[{label:"No",isDefault:true},{label:"Yes"}]};
 expect(await port.userQuestion(scope,runId,question)).toEqual({questionId:runId,source:question.source,recipient});
 expect(receive).toHaveBeenCalledWith(scope,sessionId,expect.objectContaining({recipient:"user",source:question.source}),{id:runId,outputRunId:source.runId});
 expect(deliver).not.toHaveBeenCalled();expect(runtime.questionsChanged).toHaveBeenCalledWith(scope,sessionId);
 vi.mocked(port.facts.intent).mockResolvedValue({...child,channel:context});
 await expect(port.userQuestion(scope,runId,question)).rejects.toMatchObject({code:"USER_SESSION_UNAVAILABLE"});
});

it("records a real option and forwards the ordinary user answer outside the receiving lock without waking the root",async()=>{
 const {runtime,channel:port,locked}=channel();
 const question:AgentNotification={role:"notification",kind:"agent-question",recipient:"user",source:{session:{...source.session,sessionId:inputId},runId:inputId},content:"Execute?",defaultAssumption:"No",options:[{label:"No",isDefault:true},{label:"Yes"}],timestamp:1};
 vi.spyOn(port.facts,"question").mockResolvedValue(question);
 vi.spyOn(port.facts,"userQuestion").mockResolvedValue({scope,sessionId,record:{id:inputId,runId,messageSeq:2,contextSeq:null,message:question}});
 vi.spyOn(port.facts,"pendingQuestions").mockResolvedValue([{requestId:inputId,source:question.source as typeof source,message:"Execute?",defaultAssumption:"No",options:question.options}]);
 vi.spyOn(port.facts,"receipt").mockResolvedValue(null);
 const receive=vi.spyOn(port.facts,"receive").mockImplementation(async(_scope,_session,message,options)=>({id:options!.id!,runId,messageSeq:3,contextSeq:null,message}));
 const deliver=vi.spyOn(port,"deliver").mockImplementation(async(ref,_actor,message)=>{
   expect(locked()).toBe(false);expect(ref).toEqual((question.source as typeof source).session);
   expect(message).toMatchObject({source:{kind:"user"},selectedOption:1,respondent:context.actor,answerId:runId,replyTo:inputId});
   return {sessionRef:ref,messageId:inputId,taskId:null};
 });
 const prepare=vi.spyOn(port,"prepare");
 const input:AgentNotification={...notification,source:{kind:"user"},selectedOption:1};
 expect(await port.request(scope,sessionId,runId,context,input,"en",undefined,{token:"new-human-credential",apiKey:null})).toMatchObject({delivery:{delivery:"receipt",status:"completed"}});
 expect(deliver).toHaveBeenCalledTimes(1);expect(prepare).not.toHaveBeenCalled();
 expect(receive).toHaveBeenCalledWith(scope,sessionId,expect.objectContaining({respondent:context.actor}),{id:runId,outputRunId:runId});
 expect(runtime.questionsChanged).toHaveBeenCalled();
 const saved=await receive.mock.results[0].value;
 vi.mocked(port.facts.receipt).mockResolvedValue({...saved,sessionId,intentId:null});
 const laterActor={...context.actor,id:inputId};
 const replay=await port.request(scope,sessionId,runId,{...context,actor:laterActor},input,"en",undefined,{token:"new-human-credential",apiKey:null});
 expect(replay.replayed).toBe(true);expect(replay.input.message).toMatchObject({respondent:context.actor});
 await expect(port.request(scope,sessionId,runId,{...context,actor:laterActor},{...input,selectedOption:0},"en",undefined,{token:"new-human-credential",apiKey:null})).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
});

it("wakes an idle questioning session for the ordinary user answer with the human's fresh actor",async()=>{
 const {runtime,channel:port}=channel();
 runtime.store.session=vi.fn().mockResolvedValue({activeRunId:null});
 const fresh={id:inputId,domainId:"a"};
 vi.spyOn(port.facts,"binding").mockResolvedValue({agent:context.agent,actor:context.actor,parent:null});
 vi.spyOn(port.facts,"receive").mockResolvedValue({id:inputId,runId:null,messageSeq:3,contextSeq:null,message:{...notification,source:{kind:"user"}}});
 const previous={id:runId,session:source.session,channel:context,inputId,language:"en",status:"completed" as const,createdAt:new Date(0).toISOString(),error:null,cancelled:false};
 vi.spyOn(port.facts,"latestOrNull").mockResolvedValue(previous);
 const reserve=vi.spyOn(port.facts,"reserve").mockImplementation(async(_scope,_session,id,inputId,channel)=>({...previous,id,inputId,channel,status:"starting"}));
 const prepare=vi.spyOn(port,"prepare").mockResolvedValue();
 await port.deliver(source.session,fresh,{...notification,source:{kind:"user"},selectedOption:1,answerId:inputId},{steer:true});
 expect(reserve.mock.calls[0][4]).toMatchObject({actor:fresh,root:source});expect(prepare).toHaveBeenCalledTimes(1);
});

it.each([
 {recipient:"user"},{selectedOption:1},{respondent:context.actor},{answerId:inputId},
])("rejects host-only provenance in an agent/CLI send: %j",async fields=>{
 const {channel:port}=channel();
 const receive=vi.spyOn(port.facts,"receive");
 await expect(port.execute(scope,run,{op:"send",session:"parent",message:"Approved",replyTo:inputId,...fields})).rejects.toMatchObject({name:"ZodError"});
 expect(receive).not.toHaveBeenCalled();
});
it("parses a task-stream notification with no invented pending-question property",()=>{
 expect(agentTasksSnapshotSchema.parse({sessionId,tasks:[],qualityResults:[],pendingQuestions:[],notifications:[{
   id:inputId,runId,messageSeq:1,contextSeq:null,message:notification,
 }]}).notifications?.[0].message).toEqual(notification);
});

it("authenticates the session command, uses its active run, delegates a preview run as itself and refuses late calls", async () => {
  const { channel: port } = channel();
  const workspace = await mkdtemp(path.join(os.tmpdir(), "channel-cmd-"));
  const activeRun: RuntimeRun = {
    ...run,
    status: "running",
    executionUserId: "exec-user",
    channel: humanChannel,
    definition: {
      systemPrompt: "", modelId: null, skills: [], externalMcp: [], delegationTargets: [context.agent],
      sandbox: { limits: codeLimitsSchema.parse({ memoryBytes: 1_000_000_000, wallTimeMs: 60_000, cpuSeconds: 60 }) },
    },
  };
  const secret = "session-channel-secret";
  const active = { scope, run: activeRun, controller: new AbortController(), sealed: false, workspace, skillCommands: new Set() };
  const session = { runId: runId as string | undefined, credential: Buffer.from(secret) };
  const runtime = Object.assign(Object.create(AgentRuntime.prototype), {
    channel: port,
    active: new Map([[canonical([scope.hostId, scope.domainId, runId]), active]]),
    sessionEngines: Object.assign(Object.create(SessionEngines.prototype), {
      live: new Map([[canonical([scope.hostId, scope.domainId, sessionId]), session]]),
    }),
  }) as AgentRuntime;
  const listener = await openSkillCallback({
    sessionChannelCommand: (...args) => runtime.sessionChannelCommand(...args),
    async withBusinessCallback() {},
  });
  const baseUrl = `http://${listener.endpoint.host}:${listener.endpoint.port}`;
  const commandUrl = (host = scope.hostId, domain = scope.domainId, id = sessionId) =>
    `${baseUrl}/v1/channel/hosts/${host}/domains/${domain}/sessions/${id}/commands`;
  const post = (url: string, headers: Record<string, string>, body: unknown = { op: "list" }) => fetch(url, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const credential = { "X-Ontomato-Callback-Credential": secret };
  try {
    expect((await post(commandUrl(), {})).status).toBe(401);
    expect((await post(commandUrl("other-host"), credential)).status).toBe(401);
    expect((await post(commandUrl(scope.hostId, "other-domain"), credential)).status).toBe(401);
    expect((await post(commandUrl(), { "X-Ontomato-Callback-Credential": "wrong-secret" })).status).toBe(401);
    expect((await post(commandUrl(), credential, { op: "list", caller: "forged" })).status).toBe(400);

    // 6. Live run start via script channel inherits requestedBy/root/userRecipient and can be read/cancelled natively
    const childId = inputId;
    const childIntent: AgentRunIntent = {
      id: childId,
      session: { providerId: "registered-custom", sessionId: childId },
      channel: { ...humanChannel, requestedBy: source },
      language: "en",
      inputId: childId,
      status: "running",
      createdAt: new Date(0).toISOString(),
      error: null,
      cancelled: false,
    };
    const reserve = vi.spyOn(port.facts, "reserve").mockResolvedValue(childIntent);
    vi.spyOn(port, "prepare").mockResolvedValue();
    mockStartDirectory(port);
    const outsideList = await post(commandUrl(), {
      "X-Ontomato-Callback-Credential": secret,
      "X-Ontomato-Run-Id": runId,
    }, { op: "start", agent: { providerId: "registered-custom", agentId: "other" }, message: "Count active rows" });
    expect(outsideList.status).toBe(403);
    expect((await outsideList.json()).error).toMatchObject({ code: "AGENT_NOT_DELEGATABLE" });
    expect(reserve).not.toHaveBeenCalled();
    // What a caller says about its execution context is not its identity: the run's channel is.
    const started = await post(commandUrl(), {
      "X-Ontomato-Callback-Credential": secret,
      "X-Ontomato-Run-Id": runId,
      "X-Ontomato-Execution-Context": "preview",
    }, { op: "start", agent: context.agent, message: "Count active rows" });
    expect(started.status).toBe(200);
    const startedBody = await started.json();
    expect(startedBody).toEqual({
      taskId: childId,
      sessionRef: { providerId: context.agent.providerId, sessionId: expect.any(String) },
      status: "running",
    });
    expect(reserve.mock.calls[0]?.[4]).toMatchObject({
      requestedBy: source,
      root: context.root,
      actor: context.actor,
      authority: context.authority,
      userRecipient: humanChannel.userRecipient,
    });

    const cancel = vi.spyOn(port, "cancel").mockResolvedValue();
    vi.spyOn(port.facts, "task").mockResolvedValue({ scope, intent: childIntent });
    vi.mocked(port.facts.intent).mockImplementation(async (_scope, id) =>
      id === childId ? childIntent : { id: runId, session: source.session, channel: humanChannel, inputId, status: "running", language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false },
    );
    await port.execute(scope, activeRun, { op: "cancel", taskId: childId });
    expect(cancel).toHaveBeenCalledWith(scope, childIntent);

    // 7. A preview run delegates as itself: the agent it starts inherits the same preview authority
    const previewAuthority = { ...humanChannel.authority, executionKind: "preview" as const };
    active.run = { ...activeRun, channel: { ...humanChannel, authority: previewAuthority } };
    reserve.mockClear();
    const previewStart = await post(commandUrl(), {
      "X-Ontomato-Callback-Credential": secret,
      "X-Ontomato-Run-Id": runId,
    }, { op: "start", agent: context.agent, message: "Count active rows" });
    expect(previewStart.status).toBe(200);
    expect(reserve.mock.calls[0]?.[4]).toMatchObject({ requestedBy: source, authority: previewAuthority });

    active.sealed = true;
    expect((await post(commandUrl(), credential)).status).toBe(409);
    session.runId = undefined;
    expect((await post(commandUrl(), credential)).status).toBe(409);
  } finally {
    await listener.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

const nextRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const followUpId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function currentRun(channel: AgentRunContext, status: "starting" | "running") {
  const fixture = presentationAdmission(status === "running" ? runId : null);
  const { runtime, port, intents } = fixture;
  const activeRun = { ...run, status: "running" as const, channel };
  intents.set(runId, {
    id: runId, session: source.session, channel, inputId, status, language: "en",
    createdAt: new Date(0).toISOString(), error: null, cancelled: false,
  });
  const active = { scope, run: activeRun, sealed: false, controller: new AbortController() };
  Object.assign(runtime, {
    active: new Map(status === "running" ? [[canonical([scope.hostId, scope.domainId, runId]), active]] : []),
    acceptsInput: AgentRuntime.prototype.acceptsInput,
    inputReceived: vi.fn(),
  });
  const send = (id: string, channel: AgentRunContext, input: AgentInput) =>
    port.request(scope, sessionId, id, { ...channel, root: { session: source.session, runId: id } },
      input, "en", undefined, initiatingCredential, undefined, browserBinding);
  const finish = () => port.nextLocked(scope, { ...activeRun, status: "stopped", stopReason: "stop", errorMessage: null });
  return { ...fixture, runtime, port, send, finish, activeRun };
}

it.each([
  { previous: "Previous name", name: "Current directory name" },
  { previous: undefined, name: "Current directory name" },
  { previous: "Previous name", name: undefined },
  { previous: "Previous name", name: "Current directory name", rebind: true },
])("resolves a new delegated admission at settlement from the current directory ($previous → $name, rebind $rebind)", async ({ previous, name, rebind }) => {
  const parent = { session: { ...source.session, sessionId: nextRunId }, runId: followUpId };
  const delegated = { ...context, requestedBy: parent, root: parent };
  const { runtime, port, intents, receipts, activeRun } = currentRun(delegated, "running");
  const original = intents.get(runId)!;
  original.agentName = previous;
  port.remember(delegated, initiatingCredential);
  vi.mocked(port.facts.binding).mockResolvedValue({ agent: delegated.agent, actor: delegated.actor, parent });
  const message = { ...notification, source: parent };
  const accepted = await port.deliver(source.session, context.actor, message, { steer: true, requestedBy: parent });
  expect(accepted).toMatchObject({ messageId: inputId, taskId: null });
  const pending = receipts.get(inputId)!;
  expect(pending).toMatchObject({ intentId: runId, runId: null, message });

  const stopped = { ...activeRun, status: "stopped" as const, stopReason: "stop" as const, errorMessage: null };
  vi.mocked(runtime.store.session).mockResolvedValue({ id: sessionId, domainId: scope.domainId, latestRunId: runId,
    activeRunId: runId, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() });
  let finished = false;
  Object.assign(runtime.store, {
    finish: vi.fn(async () => {
      finished = true;
      vi.mocked(runtime.store.session).mockImplementation(async () => ({
        id: sessionId, domainId: scope.domainId, activeRunId: null, latestRunId: runId,
        createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
      }));
    }),
    run: vi.fn(async () => ({ run: stopped, seq: 0, streamId: randomUUID() })),
    events: vi.fn(async () => []),
  });
  const finalize = vi.spyOn(port, "stopped").mockResolvedValue();
  const wake = vi.fn();
  const held = new Map<string, Promise<unknown>>();
  Object.assign(runtime, {
    channel: port, workspaces: { saveSession: async () => null }, sessionEngines: { settled: async () => {} },
    locked: AgentRuntime.prototype.locked, locks: held, waiters: new Map([[canonical([scope.hostId, scope.domainId, runId]), new Set([wake])]]),
  });
  const directory = mockStartDirectory(port);
  directory.mockImplementation(async (_provider, path, body, domain, credential) => {
    expect(path).toBe("/list");
    expect(finished).toBe(true);
    expect(held.size).toBe(0);
    expect(body).toMatchObject({ providerId: delegated.agent.providerId, actor: delegated.actor });
    expect(domain).toBe(scope.domainId);
    expect(credential).toEqual(initiatingCredential);
    await runtime.locked(scope, sessionId, async () => {
      if (rebind) vi.mocked(port.facts.binding).mockResolvedValue({
        agent: delegated.agent, actor: { ...delegated.actor, id: "another-reader" }, parent,
      });
    });
    if (!name) throw new RuntimeError(403, "FORBIDDEN", "Directory access was removed");
    return { agents: [{ ref: delegated.agent, name, description: "" }] };
  });
  const active = { scope, run: activeRun, sealed: false, pending: new Map() } as Parameters<AgentRuntime["settle"]>[0];
  const logError = vi.spyOn(runtimeLogger, "error");
  try {
    await AgentRuntime.prototype["settle"].call(runtime, active, "stop", null);
    if (!name || rebind) {
      expect(logError).toHaveBeenCalledWith(
        `Delegated follow-up admission failed (${rebind ? "AGENT_CHANGED" : "FORBIDDEN"})`, expect.any(Error),
      );
    } else expect(logError).not.toHaveBeenCalled();
  } finally {
    logError.mockRestore();
  }
  expect.soft(directory).toHaveBeenCalledOnce();
  expect(wake).toHaveBeenCalledOnce();
  expect(original.status).toBe("completed");
  const next = [...intents.values()].filter(intent => intent.id !== runId);
  if (name && !rebind) {
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ agentName: name, inputId: pending.id, channel: delegated });
    expect(finalize).toHaveBeenCalledWith(scope, stopped, next[0]);
  } else {
    expect(next).toEqual([]);
    expect(await port.facts.pending(scope, sessionId)).toContainEqual(pending);
    expect(finalize).toHaveBeenCalledWith(scope, stopped, undefined);
  }
});

it("runs a channel command after queuing human input and keeps that input out of the background run", async () => {
  const { port, send, finish, activeRun, prepares } = currentRun(context, "running");

  expect((await send(nextRunId, humanChannel, userInput)).delivery).toMatchObject({
    runId: nextRunId, delivery: "run", status: "starting",
  });
  expect(prepares).toEqual([]);

  const directory = { agents: [{ ref: context.agent, name: "Reviewer", description: "Reviews results" }] };
  const prepare = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: Parameters<typeof fetch>[1]) =>
    url.endsWith("/list") ? Response.json(directory) : prepare(url, init));
  await expect(port.execute(scope, activeRun, { op: "list" })).resolves.toMatchObject(directory);
  expect(await port.facts.pending(scope, sessionId, undefined, activeRun.id)).toEqual([]);

  await port.prepare((await finish())!);
  expect(prepares[0]).toMatchObject({
    runId: nextRunId, input: userInput, userRecipient: humanChannel.userRecipient, presentationBinding: browserBinding,
  });
});

it("queues unattended requests and keeps subsequent human input in the running human turn", async () => {
  const { port, send, finish, activeRun, prepares } = currentRun(humanChannel, "running");
  const unattended = { ...userInput, content: "Run the external analysis" };
  expect((await send(nextRunId, context, unattended)).delivery).toMatchObject({
    runId: nextRunId, delivery: "run", status: "starting",
  });

  expect((await send(followUpId, humanChannel, userInput)).delivery).toMatchObject({
    runId, delivery: "steer", status: "running",
  });
  const prepare = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) =>
    JSON.parse(String(init.body)).mode === "steer" ? Response.json({ accepted: true }) : prepare(url, init));
  expect((await port.facts.pending(scope, sessionId, undefined, activeRun.id)).map(row => row.message)).toEqual([userInput]);

  await port.prepare((await finish())!);
  expect(prepares[0]).toMatchObject({ runId: nextRunId, input: unattended, userRecipient: null });
});

it("keeps the conversation's first settled identity when a later live page request starts another run", async () => {
  const preview = { ...humanChannel, authority: { ...humanChannel.authority, executionKind: "preview" as const } };
  const { send, intents, runtime } = currentRun(preview, "running");
  // The first run is sealed, so the live page input cannot steer it and must start a follow-up.
  (intents.get(runId)!.status as AgentRunIntent["status"]) = "completed";
  (runtime as unknown as { active: Map<string, { sealed: boolean }> }).active.get(canonical([scope.hostId, scope.domainId, runId]))!.sealed = true;
  expect((await send(nextRunId, humanChannel, userInput)).delivery).toMatchObject({ runId: nextRunId, delivery: "run" });
  expect(intents.get(nextRunId)!.channel.authority.executionKind).toBe("preview");
});

it("refuses a preview web request or external caller writing into a live conversation before receipt", async () => {
  const { port, send, receipts, runtime } = currentRun(humanChannel, "running");
  const preview = { ...humanChannel, authority: { ...humanChannel.authority, executionKind: "preview" as const } };
  const refusal = { status: 422, code: "PREVIEW_WRITE_FORBIDDEN", message: "这是正式对话，预览里不能接着聊，请新开一个对话" };
  await expect(send(nextRunId, preview, userInput)).rejects.toMatchObject(refusal);

  const external = { kind: "external" as const, actor: context.actor, authority: preview.authority, language: "en", credential: initiatingCredential };
  await expect(port.execute(scope, external, { op: "send", session: source.session, message: "External preview input", steer: true }))
    .rejects.toMatchObject(refusal);
  expect(receipts.size).toBe(0);
  expect(runtime.inputReceived).not.toHaveBeenCalled();
});

it("delivers a preview child's result as ordinary input to the live run open in its conversation", async () => {
  const fixture = currentRun(humanChannel, "running");
  const childId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const childSession = { providerId: "registered-custom", sessionId: childId };
  fixture.intents.set(childId, {
    id: childId, session: childSession, channel: { ...humanChannel, requestedBy: source }, inputId: childId,
    status: "completed", language: "en", createdAt: new Date(0).toISOString(), error: null, cancelled: false,
  });
  vi.spyOn(fixture.port.facts, "delivered").mockResolvedValue(undefined);
  const delivered = await fixture.port.deliver(source.session, context.actor, {
    role: "notification", kind: "agent-result", source: { session: childSession, runId: childId },
    outcome: "completed", content: "3 rows", timestamp: 2,
  }, { resultRecipientRunId: runId });
  expect(delivered.taskId).toBeNull();
  expect(fixture.runtime.inputReceived).toHaveBeenCalledWith(scope, runId, expect.objectContaining({
    message: expect.objectContaining({ kind: "agent-result" }),
  }));
});

it("records the authority a provider settles with the run, so queueing and delegation read the run's real identity", async () => {
  const { port, intents, submit, runtime } = presentationAdmission();
  const previewAuthority = { ...humanChannel.authority, executionKind: "preview" as const };
  const provider = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
    const prepared = await (await provider(url, init)).json();
    return Response.json({ ...prepared, authority: previewAuthority });
  });
  // The stored intent, not the object being prepared, is what later readers see.
  const reserve = vi.mocked(port.facts.reserve).getMockImplementation()!;
  vi.mocked(port.facts.reserve).mockImplementation(async (...args) => {
    const intent = await reserve(...args);
    intents.set(intent.id, structuredClone(intent));
    return intent;
  });
  vi.mocked(port.facts.intent).mockImplementation(async (_scope, id) => structuredClone(intents.get(id)!));
  vi.mocked(port.facts.update).mockImplementation(async (_scope, intent) => { intents.set(intent.id, structuredClone(intent)); });
  // A live message to a conversation its provider keeps as a preview's.
  await submit();
  expect(intents.get(runId)!.channel.authority).toEqual(previewAuthority);
  expect((runtime.start as ReturnType<typeof vi.fn>).mock.calls[0]?.[5]).toMatchObject({ channel: { authority: previewAuthority } });
  // A preview's message joins it while it waits, as a run of the same identity.
  vi.mocked(port.facts.waiting).mockResolvedValue(runId);
  intents.set(runId, { ...intents.get(runId)!, status: "starting" });
  const joined = await port.request(scope, sessionId, nextRunId, { ...humanChannel, authority: previewAuthority,
    root: { session: source.session, runId: nextRunId } }, userInput, "en", undefined, initiatingCredential);
  expect(joined.delivery).toMatchObject({ runId, delivery: "steer" });
});

it("keeps the original human message when the background turn is still preparing", async () => {
  const { port, send, finish, prepares } = currentRun(context, "starting");
  const message = { ...userInput, content: "Keep both lines\n  and this indentation." };
  const accepted = await send(nextRunId, humanChannel, message);
  expect(accepted.delivery).toMatchObject({ runId: nextRunId, delivery: "run", status: "starting" });
  expect(accepted.input.message).toEqual(message);
  expect(prepares).toEqual([]);

  await port.prepare((await finish())!);
  expect(prepares[0]).toMatchObject({ runId: nextRunId, input: message, userRecipient: humanChannel.userRecipient });
});

it("coalesces consecutive human messages at the queue tail across background preparation and execution in 1 -> 2 -> 3 order", async () => {
  const thirdId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const { runtime, port, send, finish, prepares, intents, receipts, starts } = currentRun(context, "starting");
  const msg1 = { ...userInput, content: "first human message", timestamp: 10 };
  const msg2 = { ...userInput, content: "second human message", timestamp: 20 };
  const msg3 = { ...userInput, content: "third human message", timestamp: 30 };

  // Two human messages arrive while the background turn is still preparing.
  const first = await send(nextRunId, humanChannel, msg1);
  const second = await send(followUpId, humanChannel, msg2);
  expect(first.delivery).toMatchObject({ runId: nextRunId, delivery: "run", status: "starting" });
  expect(second.delivery).toMatchObject({ runId: nextRunId, delivery: "steer", status: "starting" });

  // Background turn transitions from preparing to running, then a third human message arrives.
  intents.get(runId)!.status = "running";
  vi.mocked(runtime.store.session).mockResolvedValue({ activeRunId: runId } as never);
  (runtime as unknown as { active: Map<string, unknown> }).active.set(
    canonical([scope.hostId, scope.domainId, runId]),
    { scope, run: { ...run, status: "running", channel: context }, sealed: false, controller: new AbortController() },
  );
  const third = await send(thirdId, humanChannel, msg3);
  expect(third.delivery).toMatchObject({ runId: nextRunId, delivery: "steer", status: "starting" });

  // Background finishes; the single merged human round is claimed and consumes 1 -> 2 -> 3 in strict order.
  const claimed = await finish();
  expect(claimed?.id).toBe(nextRunId);
  starts.mockImplementation(async (_host, _scope, _sessionId, id) => {
    const intent = intents.get(id)!;
    intent.status = "running";
    receipts.get(intent.inputId)!.runId = id;
    return {} as never;
  });
  await port.prepare(claimed!);
  expect(prepares[0]).toMatchObject({ runId: nextRunId, input: msg1, userRecipient: humanChannel.userRecipient });

  const prepare = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) =>
    JSON.parse(String(init.body)).mode === "steer" ? Response.json({ accepted: true }) : prepare(url, init));
  const pending = await port.facts.pending(scope, sessionId, undefined, nextRunId);
  expect(pending.map(row => row.message)).toEqual([msg2, msg3]);
  // Simulate the runtime receiving the engine acknowledgments.
  for (const row of pending) receipts.get(row.id)!.runId = nextRunId;

  // No second out-of-order human round remains in the queue.
  const afterHuman = await port.nextLocked(scope, { ...run, id: nextRunId, status: "stopped", stopReason: "stop", errorMessage: null, channel: humanChannel });
  expect(afterHuman).toBeUndefined();
});

it("does not coalesce a new human message ahead of an intervening unattended queued reservation", async () => {
  const unattendedQueuedId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const secondHumanId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const { runtime, send, intents } = currentRun(context, "running");
  // Seal the running background turn so a new unattended request queues behind H1 instead of steering B.
  (runtime as unknown as { active: Map<string, { sealed: boolean }> }).active.get(
    canonical([scope.hostId, scope.domainId, runId]),
  )!.sealed = true;

  expect((await send(nextRunId, humanChannel, { ...userInput, content: "human 1" })).delivery).toMatchObject({
    runId: nextRunId, delivery: "run", status: "starting",
  });
  expect((await send(unattendedQueuedId, context, { ...userInput, content: "unattended 1" })).delivery).toMatchObject({
    runId: unattendedQueuedId, delivery: "run", status: "starting",
  });
  expect((await send(secondHumanId, humanChannel, { ...userInput, content: "human 2" })).delivery).toMatchObject({
    runId: secondHumanId, delivery: "run", status: "starting",
  });
  expect([...intents.values()].filter(i => i.status === "starting").map(i => i.id)).toEqual([
    nextRunId,
    unattendedQueuedId,
    secondHumanId,
  ]);
});

it("ChannelStore.waiting queries tail starting intent (DESC) while claimNext queries head (ASC) and skips deleted rows", async () => {
  const queries: string[] = [];
  const store = {
    table: (name: string) => `"agent_runtime".${name}`,
    pool: {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("ORDER BY m.seq DESC")) return { rows: [{ key: followUpId }] };
        if (sql.includes("SET preparing_run_id=")) return { rows: [{ preparing_run_id: nextRunId }] };
        return { rows: [{ intent: { id: nextRunId, session: source.session, channel: humanChannel, inputId, language: "en", status: "starting", createdAt: new Date(0).toISOString(), error: null, cancelled: false } }] };
      }),
    },
  } as unknown as RuntimeStore;
  const facts = new ChannelStore(store);

  await expect(facts.waiting(scope, sessionId)).resolves.toBe(followUpId);
  const claimed = await facts.claimNext(scope, sessionId);
  expect(claimed?.id).toBe(nextRunId);
  expect(queries[0]).toContain("NOT a.deleted");
  expect(queries[0]).toContain("ORDER BY m.seq DESC LIMIT 1");
  expect(queries[1]).toContain("NOT a.deleted");
  expect(queries[1]).toContain("ORDER BY m.seq ASC LIMIT 1");
});

it("exposes GET /v1/channel/intents/:runId scoped to host and domain and releases session chains on DELETE /v1/sessions/:sessionId", async () => {
  const { runtime, channel: port } = channel();
  const intent: AgentRunIntent = {
    id: nextRunId, session: source.session, channel: { ...context, root: { session: source.session, runId: nextRunId } },
    inputId, language: "en", status: "starting", createdAt: new Date(0).toISOString(), error: null, cancelled: false,
  };
  port.remember(intent.channel, initiatingCredential);
  vi.spyOn(port.facts, "intent").mockImplementation(async (reqScope, id) => {
    if (reqScope.hostId === scope.hostId && reqScope.domainId === scope.domainId && id === nextRunId) return intent;
    throw Object.assign(new Error("Not found"), { status: 404, code: "NOT_FOUND" });
  });
  runtime.deleteSession = vi.fn(async () => {});
  runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [context.agent.providerId] }];
  Object.assign(runtime, { channel: port });
  const server = createRuntimeHttp(runtime).listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { authorization: "Bearer fixture-host-token", "x-domain-id": scope.domainId, "x-correlation-id": "fixture" };
    const found = await fetch(`${base}/v1/channel/intents/${nextRunId}`, { headers });
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({ id: nextRunId, status: "starting" });

    const del = await fetch(`${base}/v1/sessions/${sessionId}`, { method: "DELETE", headers });
    expect(del.status).toBe(204);
    expect(runtime.deleteSession).toHaveBeenCalledWith(scope, sessionId);
    expect(() => port.credential(intent.channel)).toThrow("initiating credential is no longer available");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

it("RuntimeStore.deleteSession rejects a preparing session and purges unclaimed starting intents and queued messages when idle", async () => {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  let sessionRow: Record<string, unknown> = { id: sessionId, active_run_id: null, preparing_run_id: nextRunId };
  const fakeStore = Object.create(RuntimeStore.prototype) as RuntimeStore;
  Object.assign(fakeStore, {
    table: (name: string) => `"agent_runtime".${name}`,
    transaction: async <T>(fn: (c: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<T>) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          executed.push({ sql, params });
          if (sql.startsWith("SELECT * FROM")) return { rows: [sessionRow] };
          return { rows: [] };
        },
      }),
  });

  await expect(fakeStore.deleteSession(scope, sessionId)).rejects.toMatchObject({ status: 409, code: "SESSION_BUSY" });
  expect(executed).toHaveLength(1);

  executed.length = 0;
  sessionRow = { id: sessionId, active_run_id: null, preparing_run_id: null };
  await fakeStore.deleteSession(scope, sessionId);
  expect(executed.some(q => q.sql.includes("UPDATE") && q.sql.includes("admissions") && q.sql.includes("deleted=true, intent=NULL"))).toBe(true);
  expect(executed.some(q => q.sql.includes("DELETE FROM") && q.sql.includes("messages"))).toBe(true);
  expect(executed.some(q => q.sql.includes("DELETE FROM") && q.sql.includes("sessions"))).toBe(true);
});

describe("delegation target narrowing", () => {
  const delegatedRun = (delegationTargets: ReadonlyArray<{ providerId: string; agentId: string }> | null | undefined) => ({
    ...run,
    definition: { systemPrompt: "", modelId: null, skills: [], externalMcp: [], delegationTargets, sandbox: { limits: codeLimitsSchema.parse({ memoryBytes: 1_000_000_000, wallTimeMs: 60_000, cpuSeconds: 60 }) } },
  } as RuntimeRun);
  const directories = {
    "registered-custom": [
      { ref: { providerId: "registered-custom", agentId: "reviewer" }, name: "Reviewer", description: "" },
      { ref: { providerId: "registered-custom", agentId: "other" }, name: "Other", description: "" },
    ],
    ontology: [
      { ref: { providerId: "ontology", agentId: "dd3b91b9-9214-4aa6-9937-fb07fd37b232" }, name: "Data retrieval", description: "" },
    ],
  };
  const allAgents = [...directories["registered-custom"], ...directories.ontology];
  const crossProviderTargets = [
    { providerId: "registered-custom", agentId: "reviewer" },
    { providerId: "ontology", agentId: "dd3b91b9-9214-4aa6-9937-fb07fd37b232" },
  ];

  it.each([
    ["unconfigured", undefined, allAgents],
    ["unrestricted", null, allAgents],
    ["empty", [], []],
    ["configured across providers", crossProviderTargets, [directories["registered-custom"][0], directories.ontology[0]]],
  ] as const)("filters list only when %s", async (_label, delegationTargets, agents) => {
    const { runtime, channel: port } = channel();
    runtime.options.agentProviders = [
      ...(runtime.options.agentProviders ?? []),
      { id: "ontology", hostId: scope.hostId, url: "http://ontology.test/channel", token: "service" },
    ];
    vi.stubGlobal("fetch", async (_url: unknown, init: { body?: string }) => {
      const providerId = JSON.parse(init.body!).providerId as keyof typeof directories;
      return Response.json({ agents: directories[providerId] });
    });
    const result = await port.execute(scope, delegatedRun(delegationTargets), { op: "list" });
    expect(result).toEqual({ agents });
  });

  it("rejects start before creating a session when the target is outside the configured list", async () => {
    const { channel: port } = channel();
    const targetRun = delegatedRun([{ providerId: "registered-custom", agentId: "other" }]);
    const reserve = vi.spyOn(port.facts, "reserve");
    await expect(port.execute(scope, targetRun, { op: "start", agent: { providerId: "registered-custom", agentId: "reviewer" }, message: "Go" }))
      .rejects.toMatchObject({ status: 403, code: "AGENT_NOT_DELEGATABLE" });
    expect(reserve).not.toHaveBeenCalled();
  });

  it("rejects the same target through the model-facing agent tool wrapper", async () => {
    const { channel: port } = channel();
    const targetRun = delegatedRun([{ providerId: "registered-custom", agentId: "other" }]);
    const tool = port.tool(scope, targetRun);
    await expect(tool.execute({
      toolCallId: inputId,
      toolName: "agent",
      args: { op: "start", agent: { providerId: "registered-custom", agentId: "reviewer" }, message: "Go" },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ status: 403, code: "AGENT_NOT_DELEGATABLE" });
  });

  it("documents that the direct /v1/channel/commands gateway carries an external caller, not a run definition", async () => {
    const { runtime, channel: port } = channel();
    runtime.options.hosts = [{ id: scope.hostId, token: "fixture-host-token", providers: [context.agent.providerId], channelGateway: true }];
    Object.assign(runtime, { channel: port });
    const execute = vi.spyOn(port, "execute").mockResolvedValue({ taskId: runId, sessionRef: source.session, status: "starting" });
    const server = createRuntimeHttp(runtime).listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/channel/commands`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer fixture-host-token", "x-domain-id": scope.domainId, "x-correlation-id": inputId },
        body: JSON.stringify({
          actor: context.actor,
          authority: context.authority,
          language: "en",
          credential: initiatingCredential,
          command: { op: "start", agent: { providerId: "registered-custom", agentId: "reviewer" }, message: "Go" },
        }),
      });
      expect(response.status).toBe(200);
      expect(execute.mock.calls[0]?.[1]).toMatchObject({ kind: "external", actor: { id: runId } });
      expect(execute.mock.calls[0]?.[1]).not.toHaveProperty("definition");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });


  it("uses the current delegated run's own list rather than its parent's list", async () => {
    const { channel: port } = channel();
    vi.stubGlobal("fetch", async () => Response.json({ agents: directories["registered-custom"] }));
    const parentRun = delegatedRun([{ providerId: "registered-custom", agentId: "reviewer" }]);
    const childRun = {
      ...delegatedRun([{ providerId: "registered-custom", agentId: "other" }]),
      channel: { ...context, requestedBy: { session: source.session, runId: parentRun.id } },
    };
    await expect(port.execute(scope, parentRun, { op: "list" })).resolves.toEqual({ agents: [directories["registered-custom"][0]] });
    await expect(port.execute(scope, childRun, { op: "list" })).resolves.toEqual({ agents: [directories["registered-custom"][1]] });
  });

  it("lets an empty-listed delegated run send its result to its parent", async () => {
    const { channel: port } = channel();
    const childSession = { providerId: "registered-custom", sessionId: "child-session" };
    const childRun = { ...delegatedRun([]), id: "child-run", sessionId: childSession.sessionId };
    vi.spyOn(port.facts, "binding").mockImplementation(async (_scope, session) => session === childSession.sessionId
      ? { agent: context.agent, actor: context.actor, parent: { session: source.session, runId: "parent-run" } }
      : { agent: context.agent, actor: context.actor, parent: null });
    const delivered = { taskId: "parent-run", accepted: true };
    const deliver = vi.spyOn(port as unknown as { deliver: (...args: unknown[]) => Promise<unknown> }, "deliver").mockResolvedValue(delivered);
    await expect(port.execute(scope, childRun, { op: "send", session: "parent", message: "Result" })).resolves.toEqual(delivered);
    expect(deliver.mock.calls[0]?.[0]).toEqual(source.session);
  });

  it("does not apply the configured list to send, read, wait, or cancel", async () => {
    const { channel: port } = channel();
    const targetRun = delegatedRun([]);
    vi.spyOn(port.facts, "binding").mockResolvedValue({ agent: context.agent, actor: context.actor, parent: null });
    await expect(port.execute(scope, targetRun, { op: "send", session: "parent", message: "Result" })).rejects.not.toMatchObject({ code: "AGENT_NOT_DELEGATABLE" });
    for (const command of [
      { op: "read", taskId: runId },
      { op: "wait", taskId: runId },
      { op: "cancel", taskId: runId },
    ] as const) {
      await expect(port.execute(scope, targetRun, command)).rejects.not.toMatchObject({ code: "AGENT_NOT_DELEGATABLE" });
    }
  });
});
