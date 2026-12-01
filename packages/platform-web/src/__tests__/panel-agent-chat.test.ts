import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, ref, type PropType } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  panelChatHostKey,
  pageSessionStream,
  sessionRunNotices,
  createAgentHostClient,
  useSessionRunFeed,
  type SessionRunPort,
  servePageComposerKey,
  useConversationDisplay,
  type PageComposerExpand,
  type ConversationDisplay,
  type AgentHostAgent,
  type PanelChatHost,
  type ShellFeedbackPort,
} from "@ontomato/agent-shell-ui";
import { createPanelChatHost, previewPanelChatHost } from "../panel-host";
import { observePlatformPanelLiveRead } from "../panel-live-reads";
import * as workbenchHost from "@ontomato/workbench-ui";
import type { AgentArtifactTarget } from "@ontomato/contracts/agent-host";
import type { SessionStreamShell } from "../../../agent-shell-ui/src/session-run-notices";
import type { PanelConversationEntry } from "@ontomato/contracts/panel-conversation-entry";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import {
  agentSessionHistoryValueSchema, agentSessionReplyItemSchema, agentSessionTaskProcessItemSchema, encodeAgentSessionRunPosition,
  type AgentSessionHistoryValue, type AgentSessionPublicEvent, type AgentSessionRunValue,
} from "@ontomato/contracts/agent-session-read-values";
import { PANEL_LIVE_READS_PATH, productPanelLiveReadsRequestSchema, type ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import type { PanelOperationOutcome } from "@ontomato/contracts/panel-agent";
import { AGENT_DEFINITION, AGENT_SESSION, ANSWER_AGENT_SESSION, CANCEL_AGENT_SESSION, CREATE_AGENT_SESSION, SEND_AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import en from "../../../workbench-ui/src/locales/en";
import ConversationEntry from "../../../apps-sdk/src/base/ConversationEntry.vue";
import AgentArtifactPreview from "../../../apps-sdk/src/chat/AgentArtifactPreview.vue";
import AgentChat from "../../../apps-sdk/src/chat/AgentChat.vue";
import { panelContextKey, projectionKey, type PanelContext } from "../../../apps-sdk/src/panel/context";
import type { DirectPanelMount } from "../../../apps-sdk/src/panel/direct-mount";
import { panelModuleFor } from "../../../apps-sdk/src/panel/direct-run";
import { panelMemberKey, type PanelMemberContext } from "../../../apps-sdk/src/panel/member";
import type { PanelMemberLiveReadRequest, PanelMemberReadRequest, PanelObserveHandlers, PanelObservePort } from "../../../apps-sdk/src/panel/direct";

const i18n = createI18n({ legacy: false, locale: "en", messages: { en } });

const REGULAR_AGENT: AgentHostAgent = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "General Assistant",
  description: "General",
  icon: null,
  enabled: true,
  applicationId: "agents",
  kind: "regular",
};

const DEPT_AGENT: AgentHostAgent = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Department Helper",
  description: "Department Q&A",
  icon: null,
  enabled: true,
  applicationId: "agents",
};

function makeProjection(target: PanelConversationEntry["target"]): ProductProjection {
  return {
    id: "proj-chat-1",
    domainId: "domain-1",
    ownerId: "user-1",
    name: "Department Chat",
    description: "",
    visibility: "domain",
    revision: 1,
    editable: true,
    createdAt: "2026-11-25T00:00:00Z",
    updatedAt: "2026-11-25T00:00:00Z",
    componentId: "@ontomato/sdk:AgentChat",
    inputs: { sessionId: { kind: "scalar", type: "string" } },
    outputs: { sessionId: { kind: "scalar", type: "string" } },
    data: {},
    config: {},
    conversationEntry: { target },
  };
}

describe("AgentArtifactPreview projection member", () => {
  it("mounts AgentArtifactPreview in projection mode using panelChatHostKey and writes artifact state on close", async () => {
    const artifacts = makeArtifactPort();
    const stateOutputs = new Map<string, unknown>();
    const projection: ProductProjection = {
      ...makeProjection({ kind: "id", id: DEPT_AGENT.id }),
      componentId: "@ontomato/sdk:AgentArtifactPreview",
      inputs: { artifact: { kind: "json" } },
      outputs: { artifact: { kind: "json" } },
      conversationEntry: undefined,
    };
    const member = {
      key: "preview",
      scoped: false,
      projection,
      data: { get: () => ({ status: "ready", value: {} }) },
      inputs: { get: () => undefined },
      operations: {},
    } as unknown as PanelMemberContext;
    const panelContext = {
      t: (key: string) => key,
      instance: {
        output(_member: string, name: string, value: unknown) {
          stateOutputs.set(name, value);
        },
      },
    } as unknown as PanelContext;

    const target: AgentArtifactTarget = {
      sessionId: "sess-1",
      runId: "run-1",
      path: "outputs/summary.md",
      title: "Summary",
    };
    const wrapper = mount(AgentArtifactPreview, {
      props: { artifact: target, inline: true },
      global: {
        plugins: [i18n],
        provide: {
          [panelContextKey as symbol]: panelContext,
          [projectionKey as symbol]: { slot: "preview", projection },
          [panelMemberKey as symbol]: () => member,
          [panelChatHostKey as symbol]: { artifacts },
        },
      },
    });
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.find(".panel-title").text()).toBe("Summary"));
    expect(artifacts.resolveArtifact).toHaveBeenCalledWith("sess-1", "run-1", "outputs/summary.md");
    expect(wrapper.find(".panel-download-button").exists()).toBe(true);

    await wrapper.get('button[aria-label="Close"]').trigger("click");
    expect(wrapper.emitted("update:artifact")?.at(-1)).toEqual([null]);
    expect(stateOutputs.get("artifact")).toBeNull();
    wrapper.unmount();
  });
});

const chatId = (value: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(value).padStart(12, "0")}`;
const registeredSession = chatId(1), registeredPeer = chatId(2), oldRun = chatId(3), liveRun = chatId(4), streamId = chatId(5);
const oldMessage = chatId(6), newMessage = chatId(7), questionId = chatId(8);
const date = "2026-11-29T00:00:00.000Z";
const operationIds = { createSession: CREATE_AGENT_SESSION, send: SEND_AGENT_SESSION, answer: ANSWER_AGENT_SESSION, cancel: CANCEL_AGENT_SESSION };
const objectRef = (className: string, primaryKey: string) => ({ className, primaryKey });
const selectedAgent = objectRef(AGENT_DEFINITION, DEPT_AGENT.id);
const objectInput = (objectType: string) => ({ kind: "object" as const, objectType });
const position = (seq: number, runId = liveRun) => ({ runId, streamId, seq });
const makeRun = (id: string, status: "running" | "stopped" = "running", answerMessageId: string | null = null): AgentSessionRunValue => ({
  id, status, stopReason: status === "stopped" ? "stop" : null, answerMessageId, errorMessage: null,
  workspaceCommit: null, createdAt: date, finishedAt: status === "stopped" ? date : null, process: [],
});
const assistantMessage = (id: string, runId: string, messageSeq: number, text: string): AgentSessionHistoryValue["messages"][number] => ({
  id, runId, messageSeq, contextSeq: messageSeq,
  message: { role: "assistant", content: [{ type: "text", text }], timestamp: messageSeq, stopReason: "stop" },
});
const tail = (sessionId: string, options: Partial<AgentSessionHistoryValue> = {}): AgentSessionHistoryValue => {
  const run = options.latestRun?.run;
  return agentSessionHistoryValueSchema.parse({
    session: { id: sessionId, agentId: DEPT_AGENT.id, applicationId: "agents", title: "Registered conversation", origin: "user",
      createdAt: date, updatedAt: date, latestRun: run ? { id: run.id, status: run.status, stopReason: run.stopReason } : null },
    messages: [], runs: [], pendingQuestions: [], latestRun: null,
    replyPosition: run?.status === "running" ? encodeAgentSessionRunPosition(options.latestRun!.cursor) : null,
    page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:3`, messageSeq: 3 }, ...options,
  });
};

type OperationKey = keyof typeof operationIds;
type RegisteredCall = { target: { kind: "object"; objectType: string; primaryKey: string }; input: Record<string, unknown> };
type ChatObserve = { request: PanelMemberLiveReadRequest; handlers: PanelObserveHandlers; stop: ReturnType<typeof vi.fn> };
const detached = new Set<() => void>();
afterEach(() => { for (const dispose of detached) dispose(); detached.clear(); });

function makeArtifactPort() {
  return {
    resolveArtifact: vi.fn(async (sessionId: string, runId: string, path: string): Promise<RuntimeArtifact> => ({
      id: chatId(99), sessionId, runId, path, toolCallId: null, seq: 1,
      createdAt: date, size: 64, sha256: "a".repeat(64), mediaType: "text/markdown",
    })),
    readArtifact: vi.fn(async () => new Blob(["# Report body"], { type: "text/markdown" })),
  };
}

function registeredProjection(target: PanelConversationEntry["target"]): ProductProjection {
  const forSession = (read: string) => ({ source: { object: { input: "sessionTarget" } }, read, params: {} });
  return {
    ...makeProjection(target),
    inputs: { agentTarget: objectInput(AGENT_DEFINITION), sessionTarget: objectInput(AGENT_SESSION) },
    outputs: { agentTarget: objectInput(AGENT_DEFINITION), sessionTarget: objectInput(AGENT_SESSION),
      sessionId: { kind: "scalar", type: "string" }, agentId: { kind: "scalar", type: "string" } },
    data: { candidates: { source: { type: { kind: "PlatformObjectType", id: AGENT_DEFINITION } }, read: "conversationCandidates", params: {} },
      history: forSession("history"), reply: forSession("reply"), taskSnapshot: forSession("taskSnapshot"),
      taskProcess: forSession("taskProcess"), runArtifacts: forSession("runArtifacts") },
    operations: Object.fromEntries(Object.entries(operationIds).map(([key, id]) => [key, {
      operation: { kind: "PlatformOperation" as const, id }, target: { input: key === "createSession" ? "agentTarget" : "sessionTarget" },
    }])),
  };
}

function emptyTaskSnapshot(sessionId: string): AgentSessionTaskSnapshot {
  return { sessionId, tasks: [], queuedRuns: [], preparationFailures: [] };
}

async function mountRegisteredChat(options: {
  messageActions?: boolean;
  sessionId?: string; peer?: boolean; agentId?: string | null; agents?: AgentHostAgent[]; props?: Record<string, unknown>;
  target?: PanelConversationEntry["target"]; defaultAgent?: PanelChatHost["defaultAgent"];
  display?: () => ConversationDisplay;
  provided?: Record<symbol, unknown>;
  observe?: PanelObservePort;
  noticePort?: SessionRunPort;
  historyDenied?: (sessionId: string) => string | undefined;
  history?: (sessionId: string, before?: unknown) => AgentSessionHistoryValue | Promise<AgentSessionHistoryValue>;
  tasks?: (sessionId: string) => AgentSessionTaskSnapshot;
  invoke?: (name: OperationKey, call: RegisteredCall) => PanelOperationOutcome | Promise<PanelOperationOutcome>;
  cancelConfirmation?: (name: OperationKey) => boolean;
  artifacts?: (runId: unknown) => ProductPanelReadResponse | Promise<ProductPanelReadResponse>;
  explicitFeedback?: ShellFeedbackPort;
  feedback?: ShellFeedbackPort;
  artifactActions?: PanelChatHost["artifactActions"];
} = {}) {
  const projection = registeredProjection(options.target ?? { kind: "id", id: DEPT_AGENT.id });
  const reads: PanelMemberReadRequest[] = [];
  const observed: ChatObserve[] = [];
  const calls: Array<{ name: OperationKey; call: RegisteredCall }> = [];
  const intents = new Map<string, (typeof calls)[number]>();
  const complete = vi.fn(), errors = vi.fn(), sessionChanged = vi.fn(), claimComposer = vi.fn(() => vi.fn());
  const expanded = vi.fn(), entryTriggered = vi.fn(), artifactChanged = vi.fn(), agentChanged = vi.fn();
  const artifactPort = makeArtifactPort();
  const viewProps = ref<Record<string, unknown>>({ ...options.props, feedback: options.explicitFeedback });
  const projectionRef = ref<{ component: InstanceType<typeof AgentChat> | null } | null>(null);
  let expandComposer: PageComposerExpand;
  const element = document.createElement("div");
  document.body.append(element);
  let directMount!: DirectPanelMount;
  const cleanup = () => { directMount?.dispose(); element.remove(); };
  detached.add(cleanup);
  const absent = () => { throw new Error("Unexpected panel port request"); };
  const target = (sid: string) => objectRef(AGENT_SESSION, sid);
  const sdk = panelModuleFor({
    element,
    template: `<projection slot="chat" ref="projectionRef" :values="viewProps" @run-complete="complete" @error="errors"
      @update:sessionId="sessionChanged" @update:agentId="agentChanged" @update:artifact="artifactChanged" @expand="expanded" @entry-triggered="entryTriggered">
      <template #composer-context><span data-registered-composer-context /></template>
      <template #header-actions="scope"><span data-registered-header>{{scope.sessionId}}|{{scope.agentId}}|{{scope.title}}|{{scope.hasInitialInstruction}}</span></template>
      ${options.messageActions === false ? "" : '<template #message-actions="scope"><button type="button" class="shell-message-action" :data-reply-id="scope.messageId">{{scope.runId}}|{{scope.text}}</button></template>'}
      </projection>${options.peer ? '<projection slot="peer" />' : ''}`,
    manifest: { state: {
      agent: { type: objectInput(AGENT_DEFINITION), personal: false, deepLink: true, external: false },
      session: { type: objectInput(AGENT_SESSION), personal: false, deepLink: true, external: false },
      ...(options.peer && { peer: { type: objectInput(AGENT_SESSION), personal: false, deepLink: true, external: false } }),
    }, members: {
      chat: { target: { projectionId: projection.id }, inputs: { agentTarget: { state: "agent" }, sessionTarget: { state: "session" } } },
      ...(options.peer && { peer: { target: { projectionId: projection.id }, inputs: { agentTarget: { state: "agent" }, sessionTarget: { state: "peer" } } } }),
    } },
    run: { pageKey: "registered-chat", url: () => "/registered-chat", label: () => "Chat",
      initial: { agent: options.agentId === null ? null : options.agentId ? objectRef(AGENT_DEFINITION, options.agentId) : selectedAgent,
        session: options.sessionId ? target(options.sessionId) : null,
        ...(options.peer && { peer: target(registeredPeer) }) },
      state: () => {}, context: () => {}, operations: () => {}, dirty: () => {}, failed: (error) => { throw error; } },
    install(app) {
      app.use(i18n);
      const host = { claimComposer, artifacts: artifactPort, feedback: options.feedback, defaultAgent: options.defaultAgent, display: options.display,
        artifactActions: options.artifactActions,
        client: () => { throw new Error("A registered AgentChat must use member data and operations"); },
      };
      app.provide(panelChatHostKey, host);
      app.provide(servePageComposerKey, (handler: PageComposerExpand) => { expandComposer = handler; return () => {}; });
      for (const key of Object.getOwnPropertySymbols(options.provided ?? {})) app.provide(key, options.provided![key]);
    },
    mounted: (mount) => { directMount = mount; },
    readProjection: async () => ({ projection }),
    requests: { request: async (path, init) => {
      expect(path).toBe("/panel-operations/intents");
      const payload = JSON.parse(String(init?.body)) as { operationId: string; call: RegisteredCall };
      const name = payload.operationId.split(".").at(-1) as OperationKey;
      if (!(name in operationIds)) return absent();
      const attempt = { name, call: payload.call };
      const intentId = chatId(100 + calls.length);
      calls.push(attempt);
      intents.set(intentId, attempt);
      const confirmation = options.cancelConfirmation
        ? { kind: "impact", impact: { summary: "Confirm this send", total: 1, objects: [] } }
        : { kind: "none" };
      return Response.json({ intentId, operationId: payload.operationId, label: name, confirmation });
    } },
    confirmOperation: async ({ intentId }) => {
      const { name, call } = intents.get(intentId)!;
      if (options.cancelConfirmation?.(name)) return { decision: "cancel" };
      const outcome = await options.invoke?.(name, call) ?? { kind: "success", data: {} };
      return { decision: "confirm", response: { kind: "dispatched", intentId, outcome } };
    },
    read: async (request): Promise<ProductPanelReadResponse> => {
      reads.push(request);
      const sid = (request.inputs?.sessionTarget as ReturnType<typeof target> | undefined)?.primaryKey;
      if (request.operations) return { status: "ready", value: Object.fromEntries(Object.entries(operationIds).map(([name, handlerRef]) => [name, {
        kind: "action", effect: "write", batch: false, handlerRef, label: name,
        target: { source: "input", input: name === "createSession" ? "agentTarget" : "sessionTarget" },
        inputSchema: { type: "object" }, resultSchema: { type: "object" },
      }])) };
      switch (request.dataName) {
        case "candidates": return { status: "ready", value: (options.agents ?? [DEPT_AGENT]).map(agent => ({
          className: AGENT_DEFINITION, primaryKey: agent.id, label: agent.name, subtitle: agent.description,
          fields: {}, outputs: { applicationId: "agents", ...(agent.kind && { kind: agent.kind }) },
        })) };
        case "history": {
          if (!sid) return absent();
          const reason = options.historyDenied?.(sid);
          if (reason) return { status: "forbidden", reason };
          return { status: "ready", value: await options.history?.(sid, request.runtimeParams?.before) ?? tail(sid) };
        }
        case "taskSnapshot":
          if (!sid) return absent();
          return { status: "ready", value: options.tasks?.(sid) ?? emptyTaskSnapshot(sid) };
        case "runArtifacts": return await options.artifacts?.(request.runtimeParams?.runId) ?? { status: "ready", value: [] };
        default: return absent();
      }
    },
    observe(request, handlers) {
      if (options.observe) return options.observe(request, handlers);
      const stop = vi.fn(); observed.push({ request, handlers, stop });
      if (request.dataName === "taskSnapshot") {
        const sid = (request.inputs.sessionTarget as ReturnType<typeof target>)?.primaryKey;
        queueMicrotask(() => handlers.value?.({ status: "ready", value: options.tasks?.(sid) ?? emptyTaskSnapshot(sid) }));
      }
      return stop;
    },
    expandPageComposer: absent, navigate: absent, nested: absent,
    use: { applicationId: "fixture-chat", useId: "fixture-chat-use" }, messages: {}, locale: ref("en"), defaultLocale: "en",
  });
  await sdk.mountPanel({ setup() {
    if (options.noticePort) useSessionRunFeed({ port: options.noticePort, sessions: () => [], onError: errors });
    return { complete, errors, sessionChanged, agentChanged, artifactChanged, viewProps, projectionRef, expanded, entryTriggered };
  } });
  const member = (name = "chat") => element.querySelector<HTMLElement>(`[data-member="${name}"]`)!;
  const composer = () => member().querySelector<HTMLTextAreaElement>("textarea")!;
  async function send(text?: string) {
    const textarea = composer();
    expect(textarea).toBeTruthy();
    if (text !== undefined) {
      textarea.value = text;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
    }
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushPromises();
  }
  const trigger = (request: Parameters<PageComposerExpand>[0]) => expandComposer(request);
  return { reads, calls, observed, complete, errors, sessionChanged, agentChanged, artifactChanged, claimComposer, member, composer, send,
    directMount, artifactPort, projectionRef, trigger, viewProps, expanded, entryTriggered, cleanup };
}

function appendReply(observation: ChatObserve, seq: number, event: AgentSessionPublicEvent, sessionId = registeredSession, runId = liveRun) {
  const cursor = position(seq, runId);
  const item = agentSessionReplyItemSchema.parse({ type: "event", envelope: { sessionId, cursor, timestamp: date, event } });
  observation.handlers.append([item], encodeAgentSessionRunPosition(cursor));
}

const sent = (delivery: "receipt" | "run" = "run"): PanelOperationOutcome => ({ kind: "success", data: {
  sessionId: registeredSession, delivery: { messageId: chatId(30), runId: liveRun, delivery, status: delivery === "run" ? "running" : "completed" }, replayed: false,
} });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("AgentChat registered member", () => {
  it("renders result delivery actions for a report in historical member data", async () => {
    const report = { id: chatId(90), sessionId: registeredSession, runId: oldRun, toolCallId: null,
      path: "outputs/summary.md", size: 1, sha256: "a".repeat(64), mediaType: "text/markdown", seq: 1, createdAt: date };
    const chat = await mountRegisteredChat({ sessionId: registeredSession, messageActions: false, props: { resultActions: true },
      history: () => tail(registeredSession, { runs: [makeRun(oldRun, "stopped", oldMessage)],
        messages: [assistantMessage(oldMessage, oldRun, 1, "[Summary](outputs/summary.md)")] }),
      artifacts: () => ({ status: "ready", value: [report] }),
    });
    await vi.waitFor(() => expect(chat.member().querySelector('[role="group"]')).not.toBeNull());
    expect(chat.artifactPort.resolveArtifact).toHaveBeenCalledWith(registeredSession, oldRun, "outputs/summary.md");
  });
  it("carries the host's artifact actions on a dataset card rendered by the panel member", async () => {
    const HostActions = defineComponent({
      props: {
        artifact: { type: Object as PropType<RuntimeArtifact>, required: true },
        title: { type: String, required: true },
        caption: { type: String, default: undefined },
      },
      setup(props) {
        return () => h("button", { class: "host-dataset-action", type: "button" }, `Host action: ${props.title}`);
      },
    });
    const text = "The dataset is ready.\n\n![Order data](outputs/result.dataset.json)";
    const message = assistantMessage(newMessage, liveRun, 1, text);
    const run = makeRun(liveRun, "stopped", newMessage);
    const chat = await mountRegisteredChat({
      sessionId: registeredSession,
      artifactActions: HostActions,
      history: sid => tail(sid, {
        messages: [message], runs: [run],
        latestRun: { run, cursor: position(6), messages: [message], pendingMessages: [], pendingQuestions: [], artifacts: [] },
      }),
    });

    await vi.waitFor(() => {
      expect(chat.member().querySelector(".inline-artifact .host-dataset-action")?.textContent).toBe("Host action: Order data");
    });
  });

  it("keeps the created session after a refusal and sends a retry to that same session", async () => {
    let sends = 0;
    const newHistory = deferred<AgentSessionHistoryValue>();
    const firstSend = deferred<PanelOperationOutcome>();
    const chat = await mountRegisteredChat({ history: () => newHistory.promise, invoke(name) {
      if (name === "createSession") return { kind: "success", data: { sessionId: registeredSession } };
      return sends++ === 0 ? firstSend.promise : sent();
    } });
    await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
    expect(chat.reads.some(read => read.dataName === "candidates")).toBe(true);
    await chat.send("Retry this question");
    await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]));
    expect.soft(chat.member().querySelector(".thread-loading"), "create followed by send must keep the composer out of history loading").toBeNull();
    firstSend.resolve({ kind: "refusal", code: "SEND_REFUSED", message: "The reader cannot send that message yet" });
    await vi.waitFor(() => expect(chat.member().textContent).toContain("The reader cannot send that message yet"));
    expect(chat.composer().value).toBe("Retry this question");
    newHistory.resolve(tail(registeredSession));
    await flushPromises();
    await chat.send();
    await vi.waitFor(() => expect(chat.calls.map(({ name, call }) => [name, call.target.primaryKey, call.input.message])).toEqual([
      ["createSession", DEPT_AGENT.id, undefined], ["send", registeredSession, "Retry this question"], ["send", registeredSession, "Retry this question"],
    ]));
    expect(chat.directMount.instance.state.values.value.session).toEqual(objectRef(AGENT_SESSION, registeredSession));
    expect(chat.sessionChanged).toHaveBeenCalledWith(registeredSession);
  });

  it.each(["equal", "different", "selected other session"] as const)("guards the first send when creation sees %s context or selection", async change => {
    const creation = deferred<PanelOperationOutcome>();
    const chat = await mountRegisteredChat({ props: { sessionContext: { source: "same", values: [1, 2] } },
      invoke: name => name === "createSession" ? creation.promise : sent(),
    });
    await vi.waitFor(() => expect(chat.composer()).toBeTruthy());
    await chat.send("First context-bound message");
    await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession"]));
    chat.viewProps.value = { ...chat.viewProps.value,
      sessionContext: { values: [1, 2], source: change === "different" ? "changed" : "same" },
      ...(change === "selected other session" && { sessionId: registeredPeer }),
    };
    await flushPromises();
    creation.resolve({ kind: "success", data: { sessionId: registeredSession } });
    if (change === "equal") {
      await vi.waitFor(() => expect(chat.calls).toMatchObject([{ name: "createSession" }, { name: "send", call: {
        target: { primaryKey: registeredSession }, input: { message: "First context-bound message" },
      } }]));
    } else {
      await flushPromises();
      expect(chat.calls.map(({ name }) => name)).toEqual(["createSession"]);
      expect(chat.directMount.instance.state.values.value.session).toEqual(change === "selected other session"
        ? objectRef(AGENT_SESSION, registeredPeer) : null);
    }
  });

  it("keeps a draft when the reader cancels the prepared send", async () => {
    const invoke = vi.fn((): PanelOperationOutcome => sent());
    const chat = await mountRegisteredChat({ sessionId: registeredSession, cancelConfirmation: name => name === "send", invoke });
    await vi.waitFor(() => expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredSession));
    await chat.send("Keep this draft");
    expect(chat.calls).toMatchObject([{ name: "send", call: { input: { message: "Keep this draft" } } }]);
    expect(invoke).not.toHaveBeenCalled();
    expect(chat.composer().value).toBe("Keep this draft");
  });

  it.each(["event", "stopped snapshot", "same-stream history cut"] as const)("consumes a terminal %s before releasing only that reply", async terminal => {
    const nextRun = chatId(71), peerRun = chatId(72);
    const makeCut = (run: AgentSessionRunValue, seq: number, messages: AgentSessionHistoryValue["messages"] = []) => ({
      run, cursor: position(seq, run.id), messages, pendingMessages: [], pendingQuestions: [], artifacts: [],
    });
    const peer = makeCut(makeRun(peerRun), 1);
    const artifactReceipt = deferred<ProductPanelReadResponse>();
    let current = makeCut(makeRun(liveRun), 6);
    const chat = await mountRegisteredChat({ sessionId: registeredSession, peer: true,
      history: sid => {
        const cut = sid === registeredPeer ? peer : current;
        return tail(sid, { latestRun: cut, messages: cut.messages, runs: [cut.run] });
      },
      invoke(name) {
        expect(name).toBe("send");
        current = makeCut(makeRun(nextRun), 1);
        return { kind: "success", data: { sessionId: registeredSession,
          delivery: { messageId: chatId(73), runId: nextRun, delivery: "run", status: "running" }, replayed: false } };
      },
      artifacts: () => artifactReceipt.promise,
    });
    const reply = (cursor: ReturnType<typeof position>) => chat.observed.find(item => item.request.dataName === "reply"
      && item.request.runtimeParams?.position === encodeAgentSessionRunPosition(cursor));
    const { first, other } = await vi.waitFor(() => {
      const first = reply(position(6)), other = reply(peer.cursor);
      expect(first).toBeDefined();
      expect(other).toBeDefined();
      return { first: first!, other: other! };
    });
    expect(chat.projectionRef.value?.component?.busy).toBe(true);
    const busyAtRelease: Array<boolean | undefined> = [];
    first.stop.mockImplementation(() => { busyAtRelease.push(chat.projectionRef.value?.component?.busy); });
    const message = assistantMessage(newMessage, liveRun, 1, "Final answer is retained");
    current = makeCut(makeRun(liveRun, "stopped", newMessage), 8, [message]);
    if (terminal === "event") {
      appendReply(first, 7, { type: "message_end", messageId: newMessage, messageSeq: 1, contextSeq: 1, message: message.message });
      appendReply(first, 8, { type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: newMessage, workspaceCommit: null });
    } else if (terminal === "stopped snapshot") {
      const item = agentSessionReplyItemSchema.parse({ type: "snapshot", snapshot: current });
      first.handlers.append([item], encodeAgentSessionRunPosition(current.cursor));
    } else {
      const tasks = chat.observed.find(item => item.request.dataName === "taskSnapshot" && item.request.memberPath[0]?.member === "chat")!;
      tasks.handlers.value?.({ status: "ready", value: { sessionId: registeredSession, tasks: [], queuedRuns: [], preparationFailures: [] } });
    }
    expect(first.stop).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(chat.member().textContent).toContain("Final answer is retained");
      expect(first.stop).toHaveBeenCalledOnce();
    });
    expect(busyAtRelease).toEqual([false]);
    expect(chat.complete).not.toHaveBeenCalled();
    expect(other.stop).not.toHaveBeenCalled();
    const peerMessage = chatId(75);
    appendReply(other, 2, { type: "message_end", messageId: peerMessage, messageSeq: 1, contextSeq: 1,
      message: assistantMessage(peerMessage, peerRun, 1, "Peer reply can still advance").message }, registeredPeer, peerRun);
    await vi.waitFor(() => expect(chat.member("peer").textContent).toContain("Peer reply can still advance"));
    await chat.send("A new run still has its own reply");
    const next = await vi.waitFor(() => {
      const observer = reply(position(1, nextRun));
      expect(observer).toBeDefined();
      return observer!;
    });
    const nextMessage = chatId(76);
    appendReply(next, 2, { type: "message_end", messageId: nextMessage, messageSeq: 2, contextSeq: 2,
      message: assistantMessage(nextMessage, nextRun, 2, "Next reply can still advance").message }, registeredSession, nextRun);
    await vi.waitFor(() => expect(chat.member().textContent).toContain("Next reply can still advance"));
    expect(next.stop).not.toHaveBeenCalled();
    expect(other.stop).not.toHaveBeenCalled();
    artifactReceipt.resolve({ status: "ready", value: [] });
    await vi.waitFor(() => expect(chat.complete).toHaveBeenCalledTimes(1));
    expect(chat.complete).toHaveBeenCalledWith({ sessionId: registeredSession, runId: liveRun, ok: true, artifacts: [] });
  });

  it("retries a denied task snapshot through the registered task value read", async () => {
    const taskId = chatId(74);
    let admitted = false;
    const chat = await mountRegisteredChat({ sessionId: registeredSession,
      history: sid => tail(sid, { runs: [makeRun(oldRun, "stopped", oldMessage)],
        messages: [assistantMessage(oldMessage, oldRun, 1, "Recorded reply")] }),
      tasks: sessionId => ({ sessionId, queuedRuns: [], preparationFailures: [], tasks: admitted ? [{
        kind: "agent", id: taskId, root: { sessionId, runId: oldRun }, title: "Task restored after retry", createdAt: date,
        agentName: "Task reader", status: "completed", error: null, parentTaskId: null, process: { mode: "none" },
      }] : [] }),
    });
    const taskReads = () => chat.observed.filter(item => item.request.dataName === "taskSnapshot");
    await vi.waitFor(() => expect(chat.member().textContent).toContain("Recorded reply"));
    const first = taskReads()[0]!;
    first.handlers.end({ status: "forbidden", reason: "Tasks are currently denied" });
    await vi.waitFor(() => expect(chat.member().textContent).toContain("Tasks are currently denied"));
    expect(first.stop).toHaveBeenCalled();
    admitted = true;
    const retry = [...chat.member().querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent?.trim() === en.assistant.retry);
    expect(retry).toBeDefined();
    retry!.click();
    await vi.waitFor(() => expect(taskReads()).toHaveLength(2));
    const process = await vi.waitFor(() => {
      const button = chat.member().querySelector<HTMLButtonElement>(".process-toggle");
      expect(button).toBeTruthy();
      return button!;
    });
    if (process.getAttribute("aria-expanded") === "false") process.click();
    await vi.waitFor(() => expect(chat.member().textContent).toContain("Task restored after retry"));
    expect(taskReads()[1]!.request.inputs?.sessionTarget).toEqual(objectRef(AGENT_SESSION, registeredSession));
  });

  it("resolves authorized candidates and keeps a declared missing agent unavailable", async () => {
    for (const [target, fallback] of [
      [{ kind: "preset", agentKind: "regular" }, undefined],
      [{ kind: "page-default" }, { kind: "id", id: REGULAR_AGENT.id }],
    ] as const) {
      const chat = await mountRegisteredChat({ agentId: null, agents: [DEPT_AGENT, REGULAR_AGENT], target, defaultAgent: fallback });
      await vi.waitFor(() => expect(chat.member().querySelector(".sdk-agent-chat-title")?.textContent).toBe(REGULAR_AGENT.name));
      expect(chat.claimComposer).toHaveBeenCalledOnce();
      const release = chat.claimComposer.mock.results[0]!.value;
      chat.cleanup();
      detached.delete(chat.cleanup);
      expect(release).toHaveBeenCalledOnce();
    }
    const blocked = await mountRegisteredChat({ agentId: DEPT_AGENT.id, agents: [REGULAR_AGENT] });
    await vi.waitFor(() => expect(blocked.member().textContent).toContain(en.assistant.agentUnavailable));
    expect(blocked.member().querySelector("textarea")).toBeNull();
    expect(blocked.calls).toEqual([]);
  });

  it("uses the registered conversation for an artifact action, the header, and the selected artifact", async () => {
    const instruction: AgentSessionHistoryValue["messages"][number] = { id: chatId(67), runId: oldRun, messageSeq: 1, contextSeq: 1,
      message: { role: "user", content: "Initial prompt", timestamp: 1 } };
    const answer = assistantMessage(oldMessage, oldRun, 2, "See [Summary](outputs/summary.md)");
    const history = (sid: string) => tail(sid, { messages: [instruction, answer], runs: [makeRun(oldRun, "stopped", oldMessage)] });
    const chat = await mountRegisteredChat({ sessionId: registeredSession, agentId: REGULAR_AGENT.id, agents: [REGULAR_AGENT, DEPT_AGENT],
      props: { agentId: REGULAR_AGENT.id },
      history, invoke: () => sent() });
    await vi.waitFor(() => expect(chat.member().querySelector("[data-registered-header]")?.textContent)
      .toBe(`${registeredSession}|${DEPT_AGENT.id}|Registered conversation|true`));
    expect(chat.member().querySelector(`[data-reply-id="${oldMessage}"]`)?.textContent).toContain(oldRun);
    expect(await chat.projectionRef.value!.component!.initialInstruction()).toBe("Initial prompt");
    await vi.waitFor(() => expect(chat.member().querySelector<HTMLButtonElement>(".artifact-card")?.disabled).toBe(false));
    chat.member().querySelector<HTMLButtonElement>(".artifact-card")!.click();
    expect(chat.artifactChanged).toHaveBeenCalledWith({ sessionId: registeredSession, runId: oldRun, path: "outputs/summary.md", title: "Summary" });
    expect(chat.agentChanged).toHaveBeenCalledWith(DEPT_AGENT.id);
    const view = chat.member().querySelector(".conversation");
    chat.viewProps.value = { ...chat.viewProps.value, sessionId: registeredPeer };
    await vi.waitFor(() => expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredPeer));
    expect(chat.member().querySelector(".conversation")).toBe(view);
    await chat.projectionRef.value!.component!.requestArtifactAction("Generate PPT from outputs/summary.md");
    expect(chat.calls).toMatchObject([{ name: "send", call: { target: { primaryKey: registeredPeer }, input: { message: "Generate PPT from outputs/summary.md" } } }]);
  });

  it("rejects an artifact action without a session or without admission of a new run", async () => {
    const action = "Generate PPT from outputs/summary.md";
    const empty = await mountRegisteredChat();
    const emptyApi = await vi.waitFor(() => {
      const api = empty.projectionRef.value?.component;
      expect(api).toBeTruthy();
      return api!;
    });
    await expect(emptyApi.requestArtifactAction(action)).rejects.toThrow();
    expect(empty.calls).toEqual([]);

    const display = useConversationDisplay({
      features: () => [], context: page => ({ url: page.address, label: page.featureId, selection: [] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    const report = await makeArtifactPort().resolveArtifact(registeredSession, liveRun, "outputs/summary.md");
    await display.openArtifact({ key: "report", artifact: report, title: "Summary" });
    let attempts = 0;
    const selected = await mountRegisteredChat({ sessionId: registeredSession, display: () => display, invoke: () => ++attempts === 1
      ? { kind: "refusal", code: "SEND_REFUSED", message: "This artifact action is not allowed" } : sent("receipt") });
    const api = await vi.waitFor(() => {
      const exposed = selected.projectionRef.value?.component;
      expect(exposed?.session?.id).toBe(registeredSession);
      return exposed!;
    });
    await expect(api.requestArtifactAction(action)).rejects.toThrow("This artifact action is not allowed");
    expect(display.target.value).toMatchObject({ kind: "artifact", open: { key: "report" } });
    await expect(api.requestArtifactAction(action)).rejects.toThrow();
    expect(selected.calls).toEqual(["send", "send"].map(name => ({ name,
      call: { target: { kind: "object", objectType: AGENT_SESSION, primaryKey: registeredSession }, input: { message: action } },
    })));
    expect(selected.observed.some(item => item.request.dataName === "reply")).toBe(false);
  });

  it("keeps the composer through collapse, expands a panel entry, and passes creation context", async () => {
    const sessionContext = { token: ["a", 2] };
    let accepted = false;
    const settled = { run: makeRun(liveRun, "stopped", newMessage), cursor: position(8),
      messages: [assistantMessage(newMessage, liveRun, 1, "Entry answer")], pendingMessages: [], pendingQuestions: [], artifacts: [] };
    const chat = await mountRegisteredChat({ props: { greeting: "Welcome", description: "Details", sessionContext },
      history: sid => tail(sid, accepted ? { latestRun: settled, runs: [settled.run], messages: settled.messages } : {}),
      invoke: name => {
        if (name === "createSession") return { kind: "success", data: { sessionId: registeredSession } };
        accepted = true;
        return sent();
      },
    });
    await vi.waitFor(() => expect(chat.member().querySelector(".greeting")?.textContent).toBe("Welcome"));
    expect(chat.member().querySelector(".agent-description")?.textContent).toBe("Details");
    const view = chat.member().querySelector(".conversation");
    chat.viewProps.value = { ...chat.viewProps.value, collapsed: true };
    await flushPromises();
    chat.composer().click();
    await vi.waitFor(() => expect(chat.expanded).toHaveBeenCalledTimes(1));
    const buttonProjection = { ...makeProjection({ kind: "id", id: DEPT_AGENT.id }),
      conversationEntry: { target: { kind: "id" as const, id: DEPT_AGENT.id }, submit: true, newSession: true } };
    const entry = mount(ConversationEntry, { props: { prefill: "Hello" }, global: { plugins: [i18n], provide: {
      [panelContextKey as symbol]: { expandPageComposer: chat.trigger },
      [projectionKey as symbol]: { slot: "start", projection: buttonProjection },
    } } });
    try {
      await entry.get("button").trigger("click");
      await vi.waitFor(() => expect(chat.entryTriggered).toHaveBeenCalled());
    } finally { entry.unmount(); }
    expect(chat.calls).toMatchObject([{ name: "createSession", call: { input: { context: sessionContext } } },
      { name: "send", call: { target: { primaryKey: registeredSession }, input: { message: "Hello" } } }]);
    expect(chat.entryTriggered).toHaveBeenCalledWith({ slot: "start", submit: true, newSession: true, sessionId: registeredSession });
    chat.viewProps.value = { ...chat.viewProps.value, collapsed: false };
    await flushPromises();
    expect(chat.member().querySelector(".conversation")).toBe(view);
    const reset = await vi.waitFor(() => {
      const button = chat.member().querySelector<HTMLButtonElement>(".sdk-agent-chat-btn");
      expect(button?.disabled).toBe(false);
      return button!;
    });
    reset.click();
    await vi.waitFor(() => expect(chat.directMount.instance.state.values.value.session).toBeNull());
    expect(chat.sessionChanged).toHaveBeenLastCalledWith(null);
  });

  it("uses the enclosing view binding and refuses presentation outside that view", async () => {
    const display = useConversationDisplay({ features: () => [], embedded: true,
      initial: { page: { featureId: "panel", instance: "/current", address: "/current" }, view: "full" },
      admit: async () => ({ ok: false, reason: "outside_embedded_host" }),
      context: page => ({ url: page.address, label: "Panel", selection: [] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    display.registerPageController("/current", { applyState: vi.fn() });
    const attach = vi.fn((_shell: Parameters<import("../../../agent-shell-ui/src/session-run-notices").PageSessionStream["attach"]>[0]) => vi.fn());
    const chat = await mountRegisteredChat({ sessionId: registeredSession, display: () => display,
      provided: { [pageSessionStream as symbol]: { binding: { viewId: "current-view" }, attach } }, invoke: () => sent() });
    await vi.waitFor(() => expect(attach).toHaveBeenCalled());
    await chat.send("Present this");
    expect(chat.calls).toMatchObject([{ name: "send", call: { input: { presentationBinding: { viewId: "current-view", initialPage: { url: "/current" } } } } }]);
    const shell = attach.mock.calls[0]![0];
    const result = await shell.present({ type: "presentation", sessionId: registeredSession, runId: liveRun, toolCallId: "call-1",
      target: { kind: "page", address: "/elsewhere" } });
    expect(result).toMatchObject({ status: "not_opened", reason: "outside_embedded_host", current: { target: { url: "/current" } } });
  });

  it.each(["nonempty", "empty", "refused"] as const)("only reads artifacts for the newly completed run, with a %s result", async kind => {
    const older = makeRun(oldRun, "stopped", oldMessage);
    const old = assistantMessage(oldMessage, oldRun, 1, "A previous completed answer");
    const produced: RuntimeArtifact[] = [7, 8].map(seq => ({ id: chatId(40 + seq), sessionId: registeredSession, runId: liveRun,
      path: "outputs/report.md", seq, createdAt: date, mediaType: "text/markdown", sha256: "a".repeat(64), size: seq, toolCallId: null }));
    let admitted = false;
    const chat = await mountRegisteredChat({ sessionId: registeredSession,
      history: sid => tail(sid, { messages: [old], runs: [older], latestRun: admitted ? {
        run: makeRun(liveRun), cursor: position(6), messages: [], pendingMessages: [], pendingQuestions: [], artifacts: [],
      } : null }),
      invoke(name) { expect(name).toBe("send"); admitted = true; return sent(); },
      artifacts: runId => {
        expect(runId).toBe(liveRun);
        return kind === "refused" ? { status: "forbidden", reason: "Artifact read revoked" }
          : { status: "ready", value: kind === "empty" ? [] : produced };
      },
    });
    await vi.waitFor(() => expect(chat.member().textContent).toContain("A previous completed answer"));
    expect(chat.complete).not.toHaveBeenCalled();
    expect(chat.reads.some(read => read.dataName === "runArtifacts")).toBe(false);
    await chat.send("Produce a report");
    const link = await vi.waitFor(() => {
      const reply = chat.observed.find(item => item.request.dataName === "reply");
      expect(reply?.request.runtimeParams?.position).toBe(encodeAgentSessionRunPosition(position(6)));
      return reply!;
    });
    appendReply(link, 7, { type: "message_end", messageId: newMessage, messageSeq: 2, contextSeq: 2,
      message: assistantMessage(newMessage, liveRun, 2, "The new answer is ready").message });
    const stopped = { type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: newMessage, workspaceCommit: null } as const;
    appendReply(link, 8, stopped);
    appendReply(link, 8, stopped);
    await vi.waitFor(() => expect(chat.complete).toHaveBeenCalledTimes(1));
    expect(chat.member().textContent).toContain("The new answer is ready");
    const args = chat.complete.mock.calls[0]![0];
    expect(args).toMatchObject({ sessionId: registeredSession, runId: liveRun, ok: true });
    if (kind === "refused") {
      expect(args).not.toHaveProperty("artifacts");
      expect(chat.errors).toHaveBeenCalledWith("Artifact read revoked");
    } else expect(args.artifacts).toEqual(kind === "empty" ? [] : produced);
    expect(chat.reads.filter(read => read.dataName === "runArtifacts").map(read => read.runtimeParams?.runId)).toEqual([liveRun]);
  });

  it("accepts a receipt-only answer to a displayed question without opening or completing a run", async () => {
    const question = { requestId: questionId, source: { session: { providerId: "workbench", sessionId: registeredSession }, runId: oldRun },
      message: "Which shape do you prefer?", defaultAssumption: "Round",
      options: [{ label: "Round", isDefault: true }, { label: "Square" }],
    };
    let answered = false;
    const chat = await mountRegisteredChat({ sessionId: registeredSession,
      history: sid => tail(sid, { pendingQuestions: answered ? [] : [question],
        messages: answered ? [{ id: chatId(30), runId: null, messageSeq: 1, contextSeq: null,
          message: { role: "notification", kind: "agent-answer", content: "Square", replyTo: questionId, source: { kind: "user" }, timestamp: 1 } }] : [],
      }),
      invoke(name) { expect(name).toBe("answer"); answered = true; return sent("receipt"); },
    });
    await vi.waitFor(() => expect(chat.member().querySelector(".questions-toggle")).toBeTruthy());
    if (!chat.member().querySelector(".questions-body")) chat.member().querySelector<HTMLButtonElement>(".questions-toggle")!.click();
    await vi.waitFor(() => expect(chat.member().textContent).toContain(question.message));
    const option = [...chat.member().querySelectorAll<HTMLButtonElement>("button.question-option")]
      .find(button => button.textContent?.includes("Square"))!;
    option.click();
    await flushPromises();
    chat.member().querySelector(".questions-body")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(chat.calls).toMatchObject([{ name: "answer", call: {
      target: { primaryKey: registeredSession }, input: { message: "Square", replyTo: questionId, selectedOption: 1 },
    } }]));
    await vi.waitFor(() => expect(chat.member().querySelector(".questions-toggle")).toBeNull());
    expect(chat.observed.some(item => item.request.dataName === "reply")).toBe(false);
    expect(chat.complete).not.toHaveBeenCalled();
  });

  it.each([
    { pick: "Run", selectedOption: 1, own: false, late: true },
    { pick: "Do not run", selectedOption: 0, own: false, late: false },
    { pick: "Run", selectedOption: undefined, own: true, late: false },
  ])("answers an operation confirmation through the registered member ($pick, own=$own, late=$late)", async ({ pick, selectedOption, own, late }) => {
    const question = {
      requestId: questionId, source: { session: { providerId: "workbench", sessionId: registeredSession }, runId: oldRun },
      message: "Run **Inspect now** on e2e task as Alice?", defaultAssumption: "Do not run",
      options: [{ label: "Do not run", isDefault: true }, { label: "Run" }],
    };
    const questionRecord: AgentSessionHistoryValue["messages"][number] = {
      id: questionId, runId: oldRun, messageSeq: 2, contextSeq: null,
      message: { role: "notification", kind: "agent-question", source: question.source, content: question.message,
        defaultAssumption: question.defaultAssumption, options: question.options, timestamp: 2 },
    };
    let asked = !late;
    let answer: RegisteredCall["input"] | null = null;
    const chat = await mountRegisteredChat({
      sessionId: registeredSession,
      history: sid => tail(sid, {
        runs: [makeRun(oldRun, "stopped", oldMessage)],
        pendingQuestions: asked && !answer ? [question] : [],
        messages: [
          assistantMessage(oldMessage, oldRun, 1, "The previous reply finished."),
          ...(asked ? [questionRecord] : []),
          ...(answer ? [{
            id: chatId(31), runId: null, messageSeq: 3, contextSeq: null,
            message: { role: "notification" as const, kind: "agent-answer" as const, content: String(answer.message),
              replyTo: questionId, source: { kind: "user" as const }, timestamp: 3 },
          }] : []),
        ],
      }),
      invoke(name, call) {
        expect(name).toBe("answer");
        answer = call.input;
        return sent("receipt");
      },
    });
    await vi.waitFor(() => expect(chat.member().textContent).toContain("The previous reply finished."));
    if (late) {
      expect(chat.member().querySelector(".questions-toggle")).toBeNull();
      const taskRead = chat.observed.find(observer => observer.request.dataName === "taskSnapshot")!;
      expect(taskRead.request.inputs.sessionTarget).toEqual(objectRef(AGENT_SESSION, registeredSession));
      asked = true;
      taskRead.handlers.value?.({ status: "ready", value: { sessionId: registeredSession, tasks: [], queuedRuns: [], preparationFailures: [] } });
    }
    const toggle = await vi.waitFor(() => {
      const button = chat.member().querySelector<HTMLButtonElement>(".questions-toggle");
      expect(button).toBeTruthy();
      return button!;
    });
    if (!chat.member().querySelector(".questions-body")) toggle.click();
    await vi.waitFor(() => expect(chat.member().querySelector(".question-text strong")?.textContent).toBe("Inspect now"));
    const responses = chat.member().querySelectorAll(".response").length;
    const option = [...chat.member().querySelectorAll<HTMLButtonElement>("button.question-option")]
      .find(button => button.querySelector(".option-label")?.textContent?.trim().startsWith(pick))!;
    option.click();
    await flushPromises();
    if (own) {
      const field = chat.member().querySelector<HTMLInputElement>(".question-option input")!;
      field.value = pick;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await flushPromises();
    }
    chat.member().querySelector(".questions-body")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(chat.calls).toMatchObject([{ name: "answer", call: {
      target: { objectType: AGENT_SESSION, primaryKey: registeredSession }, input: { message: pick, replyTo: questionId },
    } }]));
    const call = chat.calls[0]!.call.input;
    if (selectedOption === undefined) expect(call).not.toHaveProperty("selectedOption");
    else expect(call.selectedOption).toBe(selectedOption);
    await vi.waitFor(() => expect(chat.member().querySelector(".answer-text")?.textContent).toBe(en.assistant.answered.replace("{text}", pick)));
    expect(chat.member().querySelector(".answer-question")?.textContent).toBe(question.message);
    expect(chat.member().querySelector(".questions-toggle")).toBeNull();
    expect(chat.member().querySelector(".waiting")).toBeNull();
    expect(chat.member().querySelectorAll(".response")).toHaveLength(responses);
    expect(chat.observed.some(item => item.request.dataName === "reply")).toBe(false);
    expect(chat.reads.some(item => item.dataName === "runArtifacts")).toBe(false);
    expect(chat.complete).not.toHaveBeenCalled();
    expect(chat.directMount.instance.state.values.value.session).toEqual(objectRef(AGENT_SESSION, registeredSession));
  });

  it("replaces the live history cut, cancels the selected run and clears only the revoked member", async () => {
    const privateNote = "This member's live detail";
    const peerNote = "The other member's answer remains visible";
    const olderText = "An earlier turn in this member";
    const olderCursor = "older-registered-page";
    const note = assistantMessage(newMessage, liveRun, 2, privateNote);
    const run = { ...makeRun(liveRun), process: [{ kind: "note" as const, key: "main-note", runId: liveRun,
      messageId: newMessage, text: privateNote, final: true, order: 1 }] };
    const cut = { run, cursor: position(6), pendingMessages: [], pendingQuestions: [], messages: [note], artifacts: [] };
    let finishRead!: (state: ProductPanelReadResponse) => void;
    let revoked = false;
    const pendingArtifacts = new Promise<ProductPanelReadResponse>(resolve => { finishRead = resolve; });
    const taskId = chatId(61), childRun = chatId(62);
    const chat = await mountRegisteredChat({ sessionId: registeredSession, peer: true,
      history: (sid, before) => {
        const earlier = { messages: [assistantMessage(oldMessage, oldRun, 1, sid === registeredPeer ? peerNote : olderText)],
          runs: [makeRun(oldRun, "stopped", oldMessage)] };
        if (sid === registeredPeer || before === olderCursor) return tail(sid, earlier);
        return tail(sid, { messages: [note], runs: [run], latestRun: cut,
          page: { messageSeq: 2, olderCursor, nextCursor: null, throughCursor: `${sid}:2` } });
      },
      historyDenied: sid => revoked && sid === registeredSession ? "Conversation access revoked" : undefined,
      invoke(name) { expect(name).toBe("cancel"); return { kind: "success", data: { sessionId: registeredSession, runId: liveRun, accepted: true } }; },
      artifacts: () => pendingArtifacts,
      tasks: sid => ({ sessionId: sid, queuedRuns: [], preparationFailures: [], tasks: sid === registeredSession ? [{
        kind: "agent", id: taskId, root: { sessionId: sid, runId: liveRun }, title: "Read the report", createdAt: date,
        status: "running", error: null, agentName: "Task reader", parentTaskId: null, process: { mode: "inline" },
      }] : [] }),
    });
    const child = await vi.waitFor(() => {
      const observer = chat.observed.find(item => item.request.dataName === "taskProcess");
      expect(observer?.request.runtimeParams?.taskId).toBe(taskId);
      return observer!;
    });
    const childCursor = position(2, childRun);
    const childSnapshot = agentSessionTaskProcessItemSchema.parse({ type: "snapshot", snapshot: {
      cursor: childCursor, run: { id: childRun, status: "running", stopReason: null, answerMessageId: null,
        process: [{ kind: "note", key: "child-note", runId: childRun, messageId: chatId(63), text: "Task reader is working", final: false, order: 1 }] },
      messages: [], pendingMessages: [],
    } });
    child.handlers.append([childSnapshot], encodeAgentSessionRunPosition(childCursor));
    await vi.waitFor(() => expect(chat.member().textContent).toContain("Task reader is working"));
    const link = await vi.waitFor(() => {
      expect(chat.member().textContent).toContain(privateNote);
      expect(chat.member("peer").textContent).toContain(peerNote);
      const item = chat.observed.find(record => record.request.dataName === "reply");
      expect(item?.request.runtimeParams?.position).toBe(encodeAgentSessionRunPosition(position(6)));
      return item!;
    });
    chat.member().querySelector<HTMLButtonElement>(".history-more button")!.click();
    await vi.waitFor(() => expect(chat.member().textContent).toContain(olderText));
    expect(chat.reads.some(read => read.dataName === "history" && read.runtimeParams?.before === olderCursor)).toBe(true);
    expect(chat.complete).not.toHaveBeenCalled();
    const restored = { ...cut, cursor: position(7), run: { ...run, process: [{ ...run.process[0]!, text: "Restored child of the same run" }] },
      messages: [assistantMessage(newMessage, liveRun, 2, "Restored child of the same run")] };
    link.handlers.append([agentSessionReplyItemSchema.parse({ type: "snapshot", snapshot: restored })], encodeAgentSessionRunPosition(restored.cursor));
    await vi.waitFor(() => expect(chat.member().textContent).toContain("Restored child of the same run"));
    expect(chat.member().textContent).not.toContain(privateNote);
    expect(chat.member().textContent).toContain(olderText);
    chat.member().querySelector<HTMLButtonElement>(`button[aria-label="${en.assistant.stop}"]`)!.click();
    await vi.waitFor(() => expect(chat.calls).toMatchObject([{ name: "cancel", call: { target: { primaryKey: registeredSession }, input: { runId: liveRun } } }]));
    appendReply(link, 8, { type: "agent_end", status: "stopped", stopReason: "aborted", errorMessage: null, answerMessageId: newMessage, workspaceCommit: null });
    await vi.waitFor(() => expect(chat.reads.some(read => read.dataName === "runArtifacts")).toBe(true));
    revoked = true;
    // The task value stays live after the reply's own terminal batch releases its observation.
    const taskSource = chat.observed.find(item => item.request.dataName === "taskSnapshot" && item.request.memberPath[0]?.member === "chat")!;
    taskSource.handlers.end({ status: "forbidden", reason: "Conversation access revoked" });
    finishRead({ status: "ready", value: [{ id: chatId(60), runId: liveRun, sessionId: registeredSession, path: "outputs/private.md",
      seq: 8, createdAt: date, mediaType: "text/markdown", sha256: "a".repeat(64), size: 8, toolCallId: null }] });
    await vi.waitFor(() => {
      expect(chat.member().textContent).toContain("Conversation access revoked");
      expect(chat.member().textContent).not.toContain("Restored child of the same run");
      expect(chat.member().textContent).not.toContain(olderText);
      expect(chat.member("peer").textContent).toContain(peerNote);
    });
    expect(link.stop).toHaveBeenCalled();
    expect(child.stop).toHaveBeenCalled();
    expect(chat.observed.find(item => item.request.dataName === "taskSnapshot" && item.request.memberPath[0]?.member === "peer")?.stop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(chat.complete).toHaveBeenCalledTimes(1));
    const payload = chat.complete.mock.calls[0]![0];
    expect(payload).toMatchObject({ sessionId: registeredSession, runId: liveRun, ok: false });
    expect(payload).not.toHaveProperty("artifacts");
  });

  it("carries host artifact actions through the panel chat host", () => {
    const artifactActions = defineComponent({
      props: {
        artifact: { type: Object as PropType<RuntimeArtifact>, required: true },
        title: { type: String, required: true },
        caption: { type: String, default: undefined },
      },
      setup: () => () => null,
    });
    expect(createPanelChatHost("app-1", undefined, { artifactActions }, undefined, null).artifactActions).toBe(artifactActions);
  });

  it("uses authenticated host feedback, prefers the explicit port, and keeps preview without feedback", async () => {
    const makeFeedback = (): ShellFeedbackPort => ({
      read: vi.fn(async () => null),
      submit: vi.fn(async (_target, next) => ({ rating: next.rating, reason: next.reason })),
      remove: vi.fn(async () => undefined),
    });
    const history = (sid: string) => tail(sid, { messages: [assistantMessage(oldMessage, oldRun, 1, "A feedback answer")],
      runs: [makeRun(oldRun, "stopped", oldMessage)] });
    const selector = `button[aria-label="${en.assistant.like}"]`;
    for (const explicit of [false, true]) {
      const host = makeFeedback(), prop = makeFeedback();
      const chat = await mountRegisteredChat({ sessionId: registeredSession, history, feedback: host, ...(explicit && { explicitFeedback: prop }) });
      const row = await vi.waitFor(() => {
        const actions = chat.member().querySelector(".response-footer .actions");
        expect(actions?.querySelectorAll("button.shell-message-action")).toHaveLength(4);
        return actions!;
      });
      expect(row.closest(".agent-shell")).toBeNull();
      expect(row.querySelector(`button.shell-message-action[data-reply-id="${oldMessage}"]`)).not.toBeNull();
      const like = row.querySelector<HTMLButtonElement>(selector)!;
      like.click();
      await vi.waitFor(() => expect((explicit ? prop : host).submit).toHaveBeenCalledWith(
        { sessionId: registeredSession, runId: oldRun, messageId: oldMessage }, { rating: "like", reason: "" },
      ));
      await vi.waitFor(() => {
        expect(like.classList.contains("on")).toBe(true);
        expect(like.getAttribute("aria-pressed")).toBe("true");
      });
      if (explicit) expect(host.submit).not.toHaveBeenCalled();
    }
    const authHost = createPanelChatHost("app-1");
    expect(authHost.feedback).toBeDefined();
    expect(typeof authHost.feedback?.read).toBe("function");
    expect(typeof authHost.feedback?.submit).toBe("function");
    expect(typeof authHost.feedback?.remove).toBe("function");
    const preview = previewPanelChatHost();
    expect(preview.feedback).toBeUndefined();
    const chat = await mountRegisteredChat({ sessionId: registeredSession, history, feedback: preview.feedback });
    await vi.waitFor(() => expect(chat.member().textContent).toContain("A feedback answer"));
    expect(chat.member().querySelector(selector)).toBeNull();
  });
});

describe("registered conversation consumers", () => {
  const cut = (runId = liveRun, status: "running" | "stopped" = "running") => ({
    run: makeRun(runId, status), cursor: position(6, runId),
    messages: [], pendingMessages: [], pendingQuestions: [], artifacts: [],
  });
  const replies = (chat: Awaited<ReturnType<typeof mountRegisteredChat>>) =>
    chat.observed.filter(item => item.request.dataName === "reply");

  it("refreshes the selected member after a registered external answer without starting a run", async () => {
    const question = { requestId: questionId, source: { session: { providerId: "workbench", sessionId: registeredSession }, runId: oldRun },
      message: "Approve this page action?", defaultAssumption: "Decline",
      options: [{ label: "Decline", isDefault: true }, { label: "Approve" }],
    };
    let answered = false;
    const chat = await mountRegisteredChat({ sessionId: registeredSession,
      history: sid => tail(sid, { pendingQuestions: answered ? [] : [question] }),
      invoke: name => {
        expect(name).toBe("answer");
        answered = true;
        return sent("receipt");
      },
    });
    await vi.waitFor(() => expect(chat.member().querySelector(".questions-toggle")).toBeTruthy());
    await chat.directMount.instance.invoke("chat.answer", { replyTo: questionId, message: "Approve", selectedOption: 1 });
    await vi.waitFor(() => expect(chat.member().querySelector(".questions-toggle")).toBeNull());
    expect(chat.calls).toMatchObject([{ name: "answer", call: { target: { primaryKey: registeredSession } } }]);
    expect(replies(chat)).toEqual([]);
    expect(chat.complete).not.toHaveBeenCalled();
  });

  it("leaves a running reply on its own session when the selected agent changes", async () => {
    const chat = await mountRegisteredChat({ sessionId: registeredSession, agents: [DEPT_AGENT, REGULAR_AGENT],
      history: sid => tail(sid, { latestRun: cut() }) });
    await vi.waitFor(() => expect(replies(chat)).toHaveLength(1));
    const before = replies(chat)[0]!;
    chat.directMount.setState!({ agent: objectRef(AGENT_DEFINITION, REGULAR_AGENT.id), session: null });
    await vi.waitFor(() => {
      expect(chat.member().textContent).toContain(REGULAR_AGENT.name);
      expect(chat.directMount.instance.state.values.value.session).toBeNull();
      expect(before.stop).toHaveBeenCalledTimes(1);
    });
    expect(chat.calls).toEqual([]);
    chat.directMount.setState!({ agent: objectRef(AGENT_DEFINITION, DEPT_AGENT.id), session: objectRef(AGENT_SESSION, registeredSession) });
    await vi.waitFor(() => expect(replies(chat)).toHaveLength(2));
    expect(replies(chat)[1]!.request.inputs.sessionTarget).toEqual(objectRef(AGENT_SESSION, registeredSession));
    expect(chat.errors).not.toHaveBeenCalled();
  });

  it.each(["new conversation", "agent round trip"] as const)(
    "abandons a first creation that has not reached send after a %s", async change => {
      const creation = deferred<PanelOperationOutcome>();
      const chat = await mountRegisteredChat({
        agents: [DEPT_AGENT, REGULAR_AGENT],
        invoke: name => name === "createSession" ? creation.promise : sent(),
      });
      await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
      await chat.send("The abandoned first question");
      await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession"]));

      if (change === "new conversation") {
        await chat.trigger({ target: { kind: "id", id: DEPT_AGENT.id }, newSession: true, prefill: "Fresh draft" });
      } else {
        chat.directMount.setState!({ agent: objectRef(AGENT_DEFINITION, REGULAR_AGENT.id), session: null });
        await vi.waitFor(() => expect(chat.member().textContent).toContain(REGULAR_AGENT.name));
        chat.directMount.setState!({ agent: objectRef(AGENT_DEFINITION, DEPT_AGENT.id), session: null });
        await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
      }
      creation.resolve({ kind: "success", data: { sessionId: registeredSession } });
      await flushPromises();

      expect(chat.directMount.instance.state.values.value.session).toBeNull();
      expect(chat.sessionChanged).not.toHaveBeenCalled();
      expect(chat.calls.map(({ name }) => name)).toEqual(["createSession"]);
      expect(chat.composer().value).toBe(change === "new conversation" ? "Fresh draft" : "");
    },
  );

  it("lets an already dispatched first reply finish without replacing the newly selected session", async () => {
    const admission = deferred<PanelOperationOutcome>();
    let accepted = false;
    const user = { id: chatId(60), runId: liveRun, messageSeq: 1, contextSeq: 1,
      message: { role: "user" as const, content: "The original question", timestamp: 1 } };
    const answer = assistantMessage(newMessage, liveRun, 2, "Answer in the original session");
    const finished = makeRun(liveRun, "stopped", answer.id);
    const chat = await mountRegisteredChat({ agents: [DEPT_AGENT, REGULAR_AGENT],
      history: sid => tail(sid, sid === registeredSession && accepted
        ? { messages: [user, answer], runs: [finished] }
        : {}),
      invoke: async name => {
        if (name === "createSession") return { kind: "success", data: { sessionId: registeredSession } };
        const result = await admission.promise;
        accepted = true;
        return result;
      },
    });
    await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
    await chat.send("The original question");
    await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]));
    chat.directMount.setState!({ session: objectRef(AGENT_SESSION, registeredPeer) });
    await vi.waitFor(() => expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredPeer));
    admission.resolve(sent());
    await flushPromises();

    expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredPeer);
    expect(chat.member().textContent).not.toContain("The original question");
    expect(chat.calls[1]!.call.target.primaryKey).toBe(registeredSession);
    chat.directMount.setState!({ session: objectRef(AGENT_SESSION, registeredSession) });
    await vi.waitFor(() => {
      expect(chat.member().textContent).toContain("The original question");
      expect(chat.member().textContent).toContain("Answer in the original session");
    });
    expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]);
  });

  it("leaves the new workspace view blank after an already-dispatched first message returns", async () => {
    const admission = deferred<PanelOperationOutcome>();
    const chat = await mountRegisteredChat({
      props: { sessionContext: { appId: "workspace-a" } },
      history: sid => tail(sid),
      invoke: name => name === "createSession"
        ? { kind: "success", data: { sessionId: registeredSession } } : admission.promise,
    });
    await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
    await chat.send("Message for workspace A");
    await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]));
    expect(chat.calls[0]!.call.input.context).toEqual({ appId: "workspace-a" });

    chat.viewProps.value = { ...chat.viewProps.value, sessionContext: { appId: "workspace-b" } };
    chat.directMount.setState!({ session: null });
    await vi.waitFor(() => {
      expect(chat.directMount.instance.state.values.value.session).toBeNull();
      expect(chat.member().textContent).not.toContain("Message for workspace A");
    });
    admission.resolve(sent());
    await flushPromises();

    expect(chat.directMount.instance.state.values.value.session).toBeNull();
    expect(chat.member().textContent).not.toContain("Message for workspace A");
    expect(chat.calls[1]!.call.target.primaryKey).toBe(registeredSession);
    expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]);
  });

  it.each(["already selected", "during first send"] as const)(
    "observes a noticed run once when the conversation is %s", async timing => {
      const notice = ref<import("@ontomato/contracts/agent-runtime-events").RuntimeSessionRunFrame | null>(null);
      const admission = deferred<PanelOperationOutcome>();
      let latest: ReturnType<typeof cut> | null = null;
      const chat = await mountRegisteredChat({
        ...(timing === "already selected" ? { sessionId: registeredSession } : {}),
        provided: { [sessionRunNotices as symbol]: notice },
        history: sid => tail(sid, { latestRun: latest }),
        invoke: name => name === "createSession"
          ? { kind: "success", data: { sessionId: registeredSession } } : admission.promise,
      });
      await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
      if (timing === "during first send") {
        await chat.send("Start before the notice");
        await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]));
      }
      expect(replies(chat)).toHaveLength(0);
      latest = cut();
      notice.value = { type: "run_started", runId: liveRun, sessionId: registeredSession };
      await vi.waitFor(() => expect(replies(chat)).toHaveLength(1));
      if (timing === "during first send") admission.resolve(sent());
      notice.value = { type: "run_started", runId: liveRun, sessionId: registeredSession };
      await flushPromises();
      expect(replies(chat)).toHaveLength(1);
      expect(replies(chat)[0]!.request.runtimeParams?.position).toBe(encodeAgentSessionRunPosition(position(6)));
      expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredSession);
    },
  );

  it.each(["page", "file", "no display"] as const)(
    "keeps the display submitted before the first create when it starts beside a %s", async shown => {
      const page = { featureId: "report", instance: "initial", address: "/report" };
      const later = { featureId: "other", instance: "later", address: "/later" };
      const selection = [{ kind: "chart", id: "card-1", label: "Order volume" }];
      const forms = [{ member: "contact", formInstanceId: "edit-contact", dirty: true, values: { phone: "123" },
        target: { kind: "object" as const, objectType: "crm:Contact", primaryKey: "alice" } }];
      const pageState = { tab: "contact" };
      const meta = { panelInstanceId: "contacts", memberInstances: { detail: "contact-details" },
        entryInstances: { "contact.save": "contact-save" }, checkedKeys: { checked: ["crm:Contact:alice"] },
        dashboardId: "board-a", cardId: "card-1" };
      const display = useConversationDisplay({
        features: () => [],
        ...(shown === "page" ? { initial: { page, view: "side" as const } } : {}),
        resolve: address => address === "/later" ? later : null,
        context: selected => ({ url: selected.address, label: selected.featureId, selection, forms, state: pageState }),
        leave: { leaves: () => false, confirm: async () => true },
      });
      display.registerPageController(page.instance, { applyState: () => {}, snapshotMeta: () => ({ ...meta, mountId: "mounted" }) });
      const pageInstanceId = display.pageInstanceId.value;
      if (shown === "file") {
        const artifact = await makeArtifactPort().resolveArtifact(registeredSession, liveRun, "outputs/report.md");
        await display.openArtifact({ key: "report", artifact, title: "Report" });
      }
      const creation = deferred<PanelOperationOutcome>();
      const chat = await mountRegisteredChat({
        display: () => display,
        provided: { [pageSessionStream as symbol]: { binding: { viewId: "submitted-view" }, attach: vi.fn(() => () => {}) } },
        invoke: name => name === "createSession" ? creation.promise : sent(),
      });
      await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
      await chat.send("What is visible?");
      await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession"]));

      await display.navigate("/later", { view: "side", history: "replace" });
      creation.resolve({ kind: "success", data: { sessionId: registeredSession } });
      await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]));

      const binding = chat.calls[1]!.call.input.presentationBinding;
      expect(binding).toMatchObject({ viewId: "submitted-view" });
      if (shown === "page") {
        expect(binding).toEqual({ viewId: "submitted-view", initialPage: { kind: "page", url: "/report",
          label: "report", pageInstanceId, selection, forms, state: pageState, ...meta } });
      } else expect(binding).not.toHaveProperty("initialPage");
      expect(chat.calls[1]!.call.target.primaryKey).toBe(registeredSession);
      expect(display.page.value?.address).toBe("/later");

      if (shown === "page") {
        const artifact = await makeArtifactPort().resolveArtifact(registeredSession, liveRun, "outputs/report.md");
        await display.openArtifact({ key: "report", artifact, title: "Report" });
        await chat.send("Read the file now");
        await vi.waitFor(() => expect(chat.calls).toHaveLength(3));
        await display.close();
        await chat.send("Nothing is open now");
        await vi.waitFor(() => expect(chat.calls).toHaveLength(4));
        expect(chat.calls.slice(2).map(({ call }) => [call.target.primaryKey, call.input.presentationBinding])).toEqual([
          [registeredSession, { viewId: "submitted-view" }],
          [registeredSession, { viewId: "submitted-view" }],
        ]);
      }
    },
  );

  it("does not replay a presentation recorded in registered history or a replacement cut", async () => {
    const display = useConversationDisplay({
      features: () => [], context: page => ({ url: page.address, label: "Page", selection: [] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    const attach = vi.fn(() => () => {});
    const record = assistantMessage(newMessage, liveRun, 2, "Presentation was handled");
    const run: AgentSessionRunValue = {
      ...makeRun(liveRun),
      process: [{ kind: "tool", key: "present-entry", runId: liveRun, order: 1,
        toolCallId: "present-call", toolName: "present", activity: "other", text: "Presentation was handled",
        skill: null, status: "completed", input: '{"target":"outputs/result.dataset.json"}', output: '{"status":"opened"}' }],
    };
    const initial = { ...cut(), run, messages: [record] };
    const chat = await mountRegisteredChat({
      sessionId: registeredSession,
      history: sid => tail(sid, { messages: [record], latestRun: initial, runs: [run] }),
      display: () => display,
      provided: { [pageSessionStream as symbol]: { binding: { viewId: "recording-view" }, attach } },
    });
    await vi.waitFor(() => expect(replies(chat)).toHaveLength(1));
    expect(display.target.value).toBeNull();
    const updated = { ...initial, cursor: position(8) };
    replies(chat)[0]!.handlers.append([agentSessionReplyItemSchema.parse({ type: "snapshot", snapshot: updated })],
      encodeAgentSessionRunPosition(updated.cursor));
    await flushPromises();
    expect(display.target.value).toBeNull();
    expect(chat.member().querySelector(".side-panel")).toBeNull();
    expect(chat.calls).toEqual([]);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("carries the current page selection, renamed target, and close through the selected member", async () => {
    const firstPage = { featureId: "report", instance: "first", address: "/first" };
    const secondPage = { featureId: "report", instance: "second", address: "/second" };
    const display = useConversationDisplay({
      features: () => [{ id: "report", label: "Report", icon: "dashboard", availability: "page", withConversation: true }],
      initial: { page: firstPage, view: "side" },
      resolve: address => address === secondPage.address ? secondPage : null,
      context: page => ({ url: page.address, label: "Report", selection: [{ kind: "chart", id: "chart", label: "Order volume" }] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    const past: AgentSessionHistoryValue["messages"][number] = {
      id: chatId(63), runId: oldRun, messageSeq: 1, contextSeq: 1,
      message: { role: "user", content: "Earlier\n\nCurrent page: Report (/first)", timestamp: 1 },
    };
    let refused = true;
    const chat = await mountRegisteredChat({ sessionId: registeredSession, display: () => display,
      history: sid => tail(sid, { messages: [past], runs: [makeRun(oldRun, "stopped")] }),
      invoke: () => refused ? { kind: "refusal", code: "SEND_REFUSED", message: "Try again" } : sent("receipt"),
    });
    await vi.waitFor(() => expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredSession));
    await chat.send("First selection");
    await vi.waitFor(() => expect(chat.calls[0]?.call.input.message).toBe("First selection\n\nSelected: Order volume"));
    await display.navigate(secondPage.address, { view: "side", history: "replace" });
    await chat.send("New address");
    await vi.waitFor(() => expect(chat.calls).toHaveLength(2));
    expect(chat.calls[1]!.call.input.message).toMatch(/^New address\n\nCurrent page: Report \(\/second\)/);

    refused = false;
    await chat.send("New address");
    await vi.waitFor(() => expect(chat.calls).toHaveLength(3));
    expect(chat.calls[2]!.call.input.message).toBe(chat.calls[1]!.call.input.message);
    await chat.send("Next selection");
    await vi.waitFor(() => expect(chat.calls[3]?.call.input.message).toBe("Next selection\n\nSelected: Order volume"));

    const artifact = await makeArtifactPort().resolveArtifact(registeredSession, oldRun, "outputs/report.md");
    await display.openArtifact({ key: "report", artifact, title: "Report" });
    await chat.send("Check file");
    await vi.waitFor(() => expect(chat.calls[4]?.call.input.message).toBe("Check file\n\nCurrent file: Report (outputs/report.md)"));
    await chat.send("Check file again");
    await vi.waitFor(() => expect(chat.calls[5]?.call.input.message).toBe("Check file again"));
    await display.close();
    await chat.send("Continue here");
    await vi.waitFor(() => expect(chat.calls[6]?.call.input.message).toBe("Continue here\n\nCurrent page: closed"));
    await chat.send("Once more");
    await vi.waitFor(() => expect(chat.calls[7]?.call.input.message).toBe("Once more"));
    await display.navigate(secondPage.address, { view: "side", history: "replace" });
    await chat.send("Back on the report");
    await vi.waitFor(() => expect(chat.calls[8]?.call.input.message)
      .toBe("Back on the report\n\nCurrent page: Report (/second)；Selected: Order volume"));
    expect(chat.calls.every(({ name, call }) => name === "send" && call.target.primaryKey === registeredSession)).toBe(true);
  });

  it("names a newly opened page without inventing a selection, and names it again for another session", async () => {
    const page = { featureId: "report", instance: "report", address: "/report" };
    const display = useConversationDisplay({
      features: () => [{ id: "report", label: "Report", icon: "dashboard", availability: "page", withConversation: true }],
      initial: { page, view: "side" },
      context: shown => ({ url: shown.address, label: "Report", selection: [] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    const chat = await mountRegisteredChat({ agents: [REGULAR_AGENT, DEPT_AGENT], agentId: REGULAR_AGENT.id, display: () => display,
      history: sid => {
        const page = tail(sid);
        return { ...page, session: { ...page.session, agentId: sid === registeredPeer ? DEPT_AGENT.id : REGULAR_AGENT.id } };
      },
      invoke: name => name === "createSession" ? { kind: "success", data: { sessionId: registeredSession } } : sent("receipt"),
    });
    await vi.waitFor(() => expect(chat.member().textContent).toContain(REGULAR_AGENT.name));
    await chat.send("What is open?");
    await vi.waitFor(() => expect(chat.calls.map(({ name }) => name)).toEqual(["createSession", "send"]));
    expect(chat.calls[1]!.call.input.message).toBe("What is open?\n\nCurrent page: Report (/report)");
    await chat.send("Look again");
    await vi.waitFor(() => expect(chat.calls[2]?.call.input.message).toBe("Look again"));

    chat.directMount.setState!({ session: objectRef(AGENT_SESSION, registeredPeer) });
    await vi.waitFor(() => {
      expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredPeer);
      expect(chat.directMount.instance.state.values.value.agent).toEqual(objectRef(AGENT_DEFINITION, DEPT_AGENT.id));
      expect(chat.agentChanged).toHaveBeenCalledWith(DEPT_AGENT.id);
      expect(chat.member().textContent).toContain(DEPT_AGENT.name);
    });
    await chat.send("What is open here?");
    await vi.waitFor(() => expect(chat.calls[3]).toMatchObject({ name: "send", call: {
      input: { message: "What is open here?\n\nCurrent page: Report (/report)" }, target: { primaryKey: registeredPeer },
    } }));
  });

  it("carries the page on the first created message, a file presented by the run, then the page again", async () => {
    const work = { featureId: "report", instance: "report", address: "/report" };
    const display = useConversationDisplay({
      features: () => [{ id: "report", label: "Report", icon: "dashboard", availability: "page", withConversation: true }],
      initial: { page: work, view: "side" }, resolve: address => address === work.address ? work : null,
      context: shown => ({ url: shown.address, label: "Report", selection: [{ kind: "chart", id: "chart", label: "Sales" }] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    let shell: SessionStreamShell | undefined;
    const chat = await mountRegisteredChat({ display: () => display,
      provided: { [pageSessionStream as symbol]: { binding: { viewId: "live-view" },
        attach(value: SessionStreamShell) { shell = value; return () => { shell = undefined; }; } } },
      invoke: name => name === "createSession" ? { kind: "success", data: { sessionId: registeredSession } } : sent("receipt"),
    });
    await vi.waitFor(() => expect(chat.member().textContent).toContain(DEPT_AGENT.name));
    await chat.send("First question");
    await vi.waitFor(() => expect(chat.calls[1]?.call.input.message).toBe("First question\n\nCurrent page: Report (/report)；Selected: Sales"));
    await chat.send("On the same board");
    await vi.waitFor(() => expect(chat.calls[2]?.call.input.message).toBe("On the same board\n\nSelected: Sales"));
    const artifact = await makeArtifactPort().resolveArtifact(registeredSession, oldRun, "outputs/result.dataset.json");
    expect(await shell!.present({ type: "presentation", sessionId: registeredSession, runId: oldRun, toolCallId: "present-artifact",
      target: { kind: "artifact", artifact } })).toMatchObject({ status: "opened", current: { target: { kind: "artifact", path: artifact.path } } });
    await chat.send("What did you present?");
    await vi.waitFor(() => expect(chat.calls[3]?.call.input.message)
      .toBe("What did you present?\n\nCurrent file: result.dataset.json (outputs/result.dataset.json)"));
    await display.navigate(work.address, { view: "side", history: "replace" });
    await chat.send("Back to the board");
    await vi.waitFor(() => expect(chat.calls[4]?.call.input.message)
      .toBe("Back to the board\n\nCurrent page: Report (/report)；Selected: Sales"));
    expect(chat.calls.slice(1).map(({ call }) => call.target.primaryKey)).toEqual(Array(4).fill(registeredSession));
  });

  it.each(["file", "closed"] as const)("does not repeat the %s footer from reopened history", async previous => {
    const display = useConversationDisplay({
      features: () => [], context: page => ({ url: page.address, label: page.featureId, selection: [] }),
      leave: { leaves: () => false, confirm: async () => true },
    });
    const path = "outputs/report.md";
    if (previous === "file") {
      const artifact = await makeArtifactPort().resolveArtifact(registeredSession, oldRun, path);
      await display.openArtifact({ key: "report", artifact, title: "Report" });
    }
    const footer = previous === "file" ? `Current file: Report (${path})` : "Current page: closed";
    const past: AgentSessionHistoryValue["messages"][number] = {
      id: chatId(63), runId: oldRun, messageSeq: 1, contextSeq: 1,
      message: { role: "user", content: `Earlier\n\n${footer}`, timestamp: 1 },
    };
    const chat = await mountRegisteredChat({ sessionId: registeredSession, display: () => display,
      history: sid => tail(sid, { messages: [past], runs: [makeRun(oldRun, "stopped")] }), invoke: () => sent("receipt"),
    });
    await vi.waitFor(() => expect(chat.projectionRef.value?.component?.session?.id).toBe(registeredSession));
    await chat.send("Pick up where we left off");
    await vi.waitFor(() => expect(chat.calls[0]?.call.input.message).toBe("Pick up where we left off"));
    if (previous === "file") {
      await display.close();
      await chat.send("Without the report");
      await vi.waitFor(() => expect(chat.calls[1]?.call.input.message).toBe("Without the report\n\nCurrent page: closed"));
    }
  });

  it.each(["running", "stopped"] as const)(
    "releases the live transport while hidden and follows the new run after a %s cut", async status => {
      const streams: { signal?: AbortSignal | null; closeWithError(): void }[] = [];
      function stream(signal?: AbortSignal | null, ready = false) {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
        streams.push({ signal, closeWithError: () => controller.error(new Error("Disconnected")) });
        if (ready) controller.enqueue(new TextEncoder().encode('data: {"type":"ready"}\n\n'));
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      }
      const noticeRequests = vi.fn(async (path: string, init: RequestInit) => {
        expect(path).toBe("/sessions/run-events");
        return stream(init.signal, true);
      });
      const host = createAgentHostClient({ request: noticeRequests });
      const requests: { signal?: AbortSignal | null; reads: ReturnType<typeof productPanelLiveReadsRequestSchema.parse>["reads"] }[] = [];
      const fetch = vi.spyOn(workbenchHost, "nodeApiRequest").mockImplementation(async (path, init) => {
        expect(path).toBe(`/api${PANEL_LIVE_READS_PATH}`);
        requests.push({ signal: init?.signal, reads: productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init?.body))).reads });
        return stream(init?.signal);
      });
      const report = (visibility: "visible" | "hidden") => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: visibility });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      const latestRead = () => requests.filter(({ signal }) => !signal?.aborted).at(-1);
      let latest = cut(liveRun, status);
      let chat: Awaited<ReturnType<typeof mountRegisteredChat>> | undefined;
      report("visible");
      try {
        chat = await mountRegisteredChat({
          sessionId: registeredSession,
          history: sid => tail(sid, { latestRun: latest }),
          noticePort: host.sessionRuns,
          observe: (request, handlers) => observePlatformPanelLiveRead({
            ...request,
            source: { kind: "registered", applicationId: "fixture-chat", useId: "fixture-chat-use" },
          }, handlers),
        });
        await vi.waitFor(() => {
          expect(noticeRequests).toHaveBeenCalledTimes(1);
          expect(latestRead()?.reads.map(read => read.dataName).sort()).toEqual(
            status === "running" ? ["reply", "taskSnapshot"] : ["taskSnapshot"]);
        });

        report("hidden");
        await vi.waitFor(() => expect(streams.every(item => item.signal?.aborted)).toBe(true));
        const opened = streams.length;
        vi.useFakeTimers();
        for (const item of streams) item.closeWithError();
        await vi.runAllTimersAsync();
        vi.useRealTimers();
        await flushPromises();
        expect(streams).toHaveLength(opened);
        expect(chat.calls).toEqual([]);

        const second = chatId(76);
        latest = cut(second);
        report("visible");
        await vi.waitFor(() => {
          expect(noticeRequests).toHaveBeenCalledTimes(2);
          expect(latestRead()?.reads).toEqual(expect.arrayContaining([
            expect.objectContaining({ dataName: "taskSnapshot" }),
            expect.objectContaining({
              dataName: "reply", runtimeParams: { position: encodeAgentSessionRunPosition(position(6, second)) },
            }),
          ]));
        });
        expect(chat.calls).toEqual([]);
      } finally {
        vi.useRealTimers();
        chat?.cleanup();
        if (chat) detached.delete(chat.cleanup);
        fetch.mockRestore();
        report("visible");
      }
    },
  );
});
