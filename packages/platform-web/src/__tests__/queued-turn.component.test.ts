import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registeredContent } from "./builtin-panel-fixture";
import { createI18n } from "vue-i18n";
import en from "../../../workbench-ui/src/locales/en";
import { computed, createApp, defineComponent, h, onScopeDispose, shallowRef, type App } from "vue";
import type { AgentSessionHistoryValue, AgentSessionMessageRecord, AgentSessionReplyItem, AgentSessionRunValue } from "@ontomato/contracts/agent-session-read-values";
import { encodeAgentSessionRunPosition } from "@ontomato/contracts/agent-session-read-values";
import type { AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import { AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import { randomId } from "@ontomato/contracts/random-id";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { usePanelAgentConversation } from "../../../apps-sdk/src/chat/usePanelAgentConversation";
import { panelContextKey, type PanelContext } from "../../../apps-sdk/src/panel/context";
import type { MemberData, MemberDataAppendConsume } from "../../../apps-sdk/src/panel/direct";
import { panelMemberKey, type PanelMemberContext } from "../../../apps-sdk/src/panel/member";
import type { MemberDataState } from "../../../apps-sdk/src/panel/member-data-state";
import AgentChat from "../../../agent-shell-ui/src/components/AgentChat.vue";
import type { RegisteredConversationActions, ShellLabels } from "../../../agent-shell-ui/src/types";

const sessionId = "11111111-1111-4111-8111-111111111111";
const queuedRunId = "22222222-2222-4222-8222-222222222222";
const firstInputId = "33333333-3333-4333-8333-333333333333";
const secondInputId = "44444444-4444-4444-8444-444444444444";

const labels = {
  placeholder: "Message",
  send: "Send",
  stop: "Stop",
  greeting: "Hello",
  scrollToBottom: "Latest",
  working: "Working",
  queuedWaiting: "Received — waiting for the previous turn to finish",
  elapsed: (time: string) => time,
  worked: (time: string) => `Worked ${time}`,
  thinking: "Thinking",
  preparing: "Preparing",
  steps: (count: number) => `${count} steps`,
  answered: (text: string) => text,
  pageContext: (page: { label: string; url: string }) => `${page.label} (${page.url})`,
  pageContextAddress: (url: string) => url,
  selectionContext: (s: string) => s,
  fileContext: (file: { label: string; path: string }) => `${file.label} (${file.path})`,
  pageContextClosed: "Closed",
};

let app: App | null = null;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const time = new Date(0).toISOString();
const agentId = "55555555-5555-4555-8555-555555555555";
const streamId = "66666666-6666-4666-8666-666666666666";

const queued = (...inputIds: string[]): AgentSessionTaskSnapshot => ({
  sessionId, tasks: [], preparationFailures: [],
  queuedRuns: inputIds.length ? [{ runId: queuedRunId, inputIds }] : [],
});
const input = (id: string, text: string, messageSeq: number): AgentSessionMessageRecord => ({
  id, runId: null, messageSeq, contextSeq: null, message: { role: "user", content: text, timestamp: messageSeq },
});
const running: AgentSessionRunValue = {
  id: queuedRunId, status: "running",
  stopReason: null, errorMessage: null, answerMessageId: null, workspaceCommit: null,
  createdAt: time, finishedAt: null, process: [],
};
const position = (seq: number) => ({ runId: queuedRunId, streamId, seq });

function page(messages: AgentSessionMessageRecord[], run?: AgentSessionRunValue, seq = 1): AgentSessionHistoryValue {
  const messageSeq = messages.at(-1)?.messageSeq ?? 0;
  return {
    session: {
      id: sessionId, agentId, applicationId: "agents", title: "Scheduled",
      createdAt: time, updatedAt: time, latestRun: run ? { id: run.id, status: run.status, stopReason: run.stopReason } : null,
    },
    messages, runs: run ? [run] : [], pendingQuestions: [],
    latestRun: run ? { run, cursor: position(seq), messages, pendingQuestions: [], pendingMessages: [], artifacts: [] } : null,
    replyPosition: run?.status === "running" ? encodeAgentSessionRunPosition(position(seq)) : null,
    page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:${messageSeq}`, messageSeq },
  };
}

const delivery = (messageId: string, mode: "run" | "steer", status: "starting" | "running") => ({
  sessionId, delivery: { messageId, delivery: mode, runId: queuedRunId, status },
});

function mountMember(initial: AgentSessionHistoryValue) {
  const history = shallowRef(initial);
  const taskState = shallowRef<MemberDataState>({ status: "ready", value: queued() });
  const activeTaskReads = new Set<symbol>();
  const observed = new Map<string, MemberDataAppendConsume>();
  const send = vi.fn<[string], Promise<RuntimeJsonValue>>();
  const data: MemberData = {
    use(name) {
      expect(name).toBe("taskSnapshot");
      const token = Symbol();
      activeTaskReads.add(token);
      onScopeDispose(() => { activeTaskReads.delete(token); });
      return computed(() => taskState.value);
    },
    async read(name) {
      if (name === "history") return { status: "ready", value: history.value };
      expect(name).toBe("runArtifacts");
      return { status: "ready", value: [] };
    },
    observe(name, consume) {
      observed.set(name, consume);
      return () => { if (observed.get(name) === consume) observed.delete(name); };
    },
  };
  const entry = registeredContent("agents-conversation").projections?.["builtin-product-agents-conversation-chat"];
  if (entry?.status !== "ready") throw new Error("The registered chat projection is unavailable");
  const member = {
    key: "chat", projection: entry.projection, data,
    inputs: computed(() => ({ sessionTarget: { className: AGENT_SESSION, primaryKey: sessionId } })),
    param: () => ({ value: computed(() => null), set: () => true }),
  } as unknown as PanelMemberContext;
  const panel = {
    instance: {
      operationIdOf: (_member: string, name: string) => name,
      memberPathOf: () => [{ member: "chat" }],
      async writeOperation(name: string, request: { call: { input: { message: string } } }) {
        expect(name).toBe("send");
        return { decision: "confirm", named: [], response: {
          kind: "dispatched", intentId: randomId(), outcome: { kind: "success", data: await send(request.call.input.message) },
        } };
      },
    },
  } as unknown as PanelContext;
  let chat!: ReturnType<typeof usePanelAgentConversation>;
  const errors = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  app = createApp(defineComponent({
    setup() {
      chat = usePanelAgentConversation({
        agentId: () => agentId, createInput: () => ({}), display: () => null, loadFailed: () => "Read failed",
        error: errors, complete() {}, sessionChanged() {}, sessionRevoked() {},
      });
      const actions: RegisteredConversationActions = {
        send: async (text) => await chat.deliver(text) ? sessionId : null,
        cancel: chat.cancel, retry: chat.retry, loadOlder: chat.loadOlder, observeTaskProcess: chat.observeTaskProcess,
        answerQuestion: async () => false,
      };
      return () => h(AgentChat, {
        conversation: chat.conversation.value, actions, agent: null, labels: labels as ShellLabels,
        artifacts: { resolveArtifact: async () => null, readArtifact: async () => new Blob() },
      });
    },
  }));
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.provide(panelContextKey, panel);
  app.provide(panelMemberKey, () => member);
  app.mount(root);
  return {
    root, chat, errors, history, send, activeTaskReads, observed,
    updateTasks: (value: AgentSessionTaskSnapshot) => { taskState.value = { status: "ready", value }; },
  };
}

it("shows a queued waiting indicator on delivery status 'starting' and transitions cleanly through running to completed", async () => {
  const member = mountMember(page([]));
  const first = input(firstInputId, "Check monthly revenue", 2);
  const second = input(secondInputId, "Include refunds too", 3);
  await vi.waitFor(() => expect(member.chat.conversation.value.session?.id).toBe(sessionId));
  member.send
    .mockImplementationOnce(async () => {
      member.history.value = page([first]);
      member.updateTasks(queued(firstInputId));
      return delivery(firstInputId, "run", "starting");
    })
    .mockImplementationOnce(async () => {
      member.history.value = page([first, second]);
      member.updateTasks(queued(firstInputId, secondInputId));
      return delivery(secondInputId, "steer", "starting");
    });
  await member.chat.deliver("Check monthly revenue");
  await vi.waitFor(() => expect(member.root.querySelector(".user-queued")?.textContent).toContain(labels.queuedWaiting));
  expect(member.chat.conversation.value.busy).toBe(true);
  await member.chat.deliver("Include refunds too");
  await vi.waitFor(() => expect(member.root.querySelectorAll(".user-queued")).toHaveLength(2));

  const consumed = [first, second].map(row => ({ ...row, runId: queuedRunId, contextSeq: row.messageSeq }));
  member.history.value = page(consumed, running, 3);
  member.updateTasks(queued());
  await vi.waitFor(() => expect(member.observed.has("reply")).toBe(true));
  await vi.waitFor(() => expect(member.root.querySelectorAll(".user-queued")).toHaveLength(0));
  expect(member.chat.conversation.value.busy).toBe(true);

  member.history.value = page(consumed, { ...running, status: "stopped", stopReason: "stop", finishedAt: time }, 4);
  const end: AgentSessionReplyItem = {
    type: "event", envelope: { sessionId, cursor: position(4), timestamp: time, event: {
      type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: null, workspaceCommit: null,
    } },
  };
  member.observed.get("reply")!([end], { position: encodeAgentSessionRunPosition(position(4)) });
  await vi.waitFor(() => expect(member.chat.conversation.value.busy).toBe(false));
  expect(member.errors).not.toHaveBeenCalled();
});

it("keeps registered task updates connected throughout an in-flight steer operation", async () => {
  const member = mountMember(page([], running));
  await vi.waitFor(() => expect(member.observed.has("reply")).toBe(true));
  const taskReads = [...member.activeTaskReads];
  expect(taskReads).toHaveLength(1);
  const steer = delivery(secondInputId, "steer", "running");
  let finishSend!: (result: RuntimeJsonValue) => void;
  member.send.mockImplementationOnce(() => new Promise(resolve => { finishSend = resolve; }));

  const sending = member.chat.deliver("Use ultramarine");
  await vi.waitFor(() => expect(member.send).toHaveBeenCalledWith("Use ultramarine"));
  expect([...member.activeTaskReads]).toEqual(taskReads);
  const next = queued(firstInputId);
  member.updateTasks(next);
  await vi.waitFor(() => expect(member.chat.conversation.value.tasks).toEqual(next));
  expect([...member.activeTaskReads]).toEqual(taskReads);
  finishSend(steer);
  expect(await sending).toEqual(steer.delivery);
  expect([...member.activeTaskReads]).toEqual(taskReads);
  expect(member.errors).not.toHaveBeenCalled();
});

it("projects server-reported queuedRuns on session open and clears when the registered task snapshot removes them", async () => {
  const member = mountMember(page([input(firstInputId, "Waiting after reload", 2)]));
  member.updateTasks(queued(firstInputId));
  await vi.waitFor(() => expect(member.root.querySelector(".user-queued")?.textContent).toContain(labels.queuedWaiting));
  expect(member.chat.conversation.value.busy).toBe(true);
  member.updateTasks(queued());
  await vi.waitFor(() => expect(member.root.querySelector(".user-queued")).toBeNull());
  expect(member.chat.conversation.value.busy).toBe(false);
  expect(member.errors).not.toHaveBeenCalled();
});
