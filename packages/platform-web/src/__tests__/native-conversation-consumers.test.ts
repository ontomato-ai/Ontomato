import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { componentFor } from "../../../apps-sdk/src/catalogue-components";
import { flushPromises, mount } from "@vue/test-utils";
import ElementPlus from "element-plus";
import { afterEach, expect, it, vi } from "vitest";
import { defineComponent, h, onBeforeUnmount, onMounted, shallowRef, type Component, type PropType } from "vue";
import { createMemoryHistory, createRouter, RouterView, type LocationQueryRaw } from "vue-router";
import { AGENT_DEFINITION, AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import type { AgentHostSession } from "@ontomato/contracts/agent-host";
import type { AssistantAgentList } from "@ontomato/contracts/assistant-chat";
import { encodeAgentSessionRunPosition, type AgentSessionHistoryValue } from "@ontomato/contracts/agent-session-read-values";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { PanelHumanOperationPreparation } from "@ontomato/contracts/panel-agent";
import { productPanelLiveReadsRequestSchema, productPanelNestedReadRequestSchema, productPanelReadBatchRequestSchema, productPanelReadRequestSchema } from "@ontomato/contracts/panel-host";
import { productPanelResponseSchema, type ApplicationOpenResponse, type ApplicationPanelUse } from "@ontomato/contracts/product-panels";
import { PanelHost, pilotPageKey, platformPageAccessKey } from "@ontomato/platform-shell";
import { servePageComposerKey, useConversationDisplay, type DisplayPageController, type PageContext } from "@ontomato/agent-shell-ui";
import type { PageSkillContext } from "@ontomato/contracts/page-context";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../workbench-ui/src/app/ontology-service";
import { BusinessWorkbench } from "@ontomato/workbench-ui/features/workbench";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { installPlatform, nothingAt } from "../../../../apps/workbench/web/src/__tests__/panel-frame";
import { resetApplicationCatalog } from "../catalog";
import { workbenchPages } from "../workbench-routes";
import NativeConversationPanel from "../pages/NativeConversationPanel.vue";
import { expandDeclaredComposer, servePageComposer } from "../app-host";

const disposals = new Set<() => void>();
const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
afterEach(() => {
  for (const dispose of disposals) dispose();
  disposals.clear();
  resetApplicationCatalog();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
  else Reflect.deleteProperty(document, "visibilityState");
  document.dispatchEvent(new Event("visibilitychange"));
});

const date = "2026-11-30T00:00:00.000Z";
const agentId = randomUUID();
const peerAgentId = randomUUID();
const known = randomUUID();
const unseen = randomUUID();
const foreign = randomUUID();
const denied = randomUUID();
const broken = randomUUID();
const created = randomUUID();
const reportFile: RuntimeArtifact = { id: randomUUID(), sessionId: known, runId: randomUUID(), toolCallId: null,
  path: "outputs/council-report.md", createdAt: date, seq: 1, mediaType: "text/markdown", sha256: "f".repeat(64), size: 30 };
const reportMessageId = randomUUID();

function row(id: string, title: string, agent = agentId, applicationId = "agents"): AgentHostSession {
  return { id, agentId: agent, applicationId, title, origin: "user", createdAt: date, updatedAt: date, latestRun: null };
}

const earlier = row(known, "Earlier chat");
const unlisted = row(unseen, "Unlisted home chat", peerAgentId);
const otherApp = row(foreign, "Private other app", peerAgentId, "other-app");
const newSession = row(created, "");
const agents = [
  { id: agentId, name: "Council adviser", description: "Review council records", icon: JSON.stringify({ key: "Users", color: "#EEF7FF" }), enabled: true, applicationId: "agents", kind: "regular" },
  { id: peerAgentId, name: "Budget analyst", description: "Review the budget", icon: JSON.stringify({ key: "Wallet", color: "#EFFFF8" }), enabled: true, applicationId: "agents", kind: "budget-analyst" },
];
const outsidePageAgent = { id: randomUUID(), name: "Other authorized agent", description: "", icon: null, enabled: true, applicationId: "agents" };
const pageSkill = (entryKey: string): PageSkillContext => ({
  applicationId: "dashboards", entryKey, pageKey: entryKey, useId: entryKey, panelId: "panel-dashboards", path: "/dashboards", memberPath: [],
});
const use: ApplicationPanelUse = {
  id: "agents", pageKey: "agents", names: { en: "Agent platform" }, path: platformRoutes.chat.path,
  panelId: "builtin-product-agents-conversation", pageComposer: "none",
};

function registeredContent(name = "agents-conversation") {
  const directory = join(__dirname, "../../../workbench-ui/resources/builtin-panels", name);
  const read = (name: string) => readFileSync(join(directory, name), "utf8");
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const { id, input } = JSON.parse(read("registration.json")).panels[0];
  const panel = { ...input, ...JSON.parse(read("panel.json")), ...metadata,
    id, visibility: "platform", content: { html: read("panel.html"), module: read("panel.mjs") } };
  const projections = Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
    .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }]));
  return productPanelResponseSchema.parse({ panel, projections });
}

function sse(setup: (emit: (frame: unknown) => void) => void) {
  return new Response(new ReadableStream({ start(controller) {
    setup(frame => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)));
  } }), { headers: { "content-type": "text/event-stream" } });
}

async function mountConsumer(query: LocationQueryRaw = {}, layout?: Component, options: {
  report?: boolean;
  conversationPanel?: Component;
  pickerRowsWait?: Promise<void>;
  pickerRead?: () => "ready" | "forbidden" | "without-selected" | Promise<"ready" | "forbidden" | "without-selected">;
  emptyChatCandidates?: () => boolean;
  pageCandidates?: (entryKey: string) => AssistantAgentList | Promise<AssistantAgentList>;
  activeRun?: boolean;
} = {}) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  const content = registeredContent();
  const picker = registeredContent("agents-picker");
  const { id: pickerId, content: pickerContent, manifest: pickerManifest, revision: pickerRevision } = picker.panel;
  const opened: ApplicationOpenResponse = { applicationId: "agents", use, content, frame: null, allowStandalone: false,
    menu: { names: use.names, singleEntry: true, groups: [], panelUses: [use] } };
  const routes = workbenchPages(BusinessWorkbench);
  const chatRoute = routes.find(route => route.path === use.path);
  if (options.conversationPanel && chatRoute?.component) chatRoute.props = { conversationPanel: options.conversationPanel };
  const router = createRouter({ history: createMemoryHistory(), routes });
  router.beforeEach(to => { to.meta.openedPanelEntry = opened; });
  await router.push({ path: use.path, query });
  const chat = content.projections?.["builtin-product-agents-conversation-chat"];
  if (chat?.status !== "ready") throw new Error("The real chat projection is unavailable");
  const descriptors = Object.fromEntries(Object.entries(chat.projection.operations ?? {}).map(([name, binding]) => [name, {
    kind: "action", effect: "write", batch: false, label: name, handlerRef: binding.operation.id,
    target: { source: "input", input: binding.target && "input" in binding.target ? binding.target.input : "" },
    inputSchema: { type: "object" }, resultSchema: { type: "object" },
  }]));
  const prepared = new Map<string, { descriptor: PanelHumanOperationPreparation; target: string; input: { message?: string; replyTo?: string; selectedOption?: number; pageSkillContext?: PageSkillContext } }>();
  const history = new Map<string, AgentSessionHistoryValue["messages"]>();
  const questions = new Map<string, AgentSessionHistoryValue["pendingQuestions"]>();
  const records = new Map([earlier, unlisted, otherApp, newSession].map(session => [session.id, session]));
  const page = { rows: [earlier], refusal: false, wait: Promise.resolve(), ownerAdmits: false };
  const historyRead = new Map<string, Promise<void>>();
  const questionId = randomUUID();
  const pageIntent = randomUUID();
  const inspect = vi.fn(async () => ({ ok: true as const, intentId: pageIntent, outcome: { kind: "success", data: {} }, summary: "Inspected" }));
  const cancel = vi.fn(async () => {});
  const executeAction: NonNullable<DisplayPageController["executeAction"]> = async request => ({
    ok: true, kind: "awaiting_confirmation", operation: request.operation, intentId: pageIntent, questionId, label: "Inspect report",
    confirmation: { intentId: pageIntent, questionId, operationId: request.operation, label: "Inspect report",
      isStillValid: () => ({ ok: true }), dispatch: inspect, cancel },
  });
  const taskFrames = new Map<string, () => void>();
  const runId = randomUUID();
  const running: AgentSessionHistoryValue["latestRun"] = options.activeRun ? {
    run: { id: runId, status: "running", stopReason: null, answerMessageId: null, errorMessage: null, workspaceCommit: null, createdAt: date, finishedAt: null, process: [] },
    cursor: { runId, streamId: randomUUID(), seq: 1 }, messages: [], pendingMessages: [], pendingQuestions: [], artifacts: [],
  } : null;
  const directory = options.pageCandidates ? [...agents, outsidePageAgent] : agents;
  const sent = installPlatform(async request => {
    if (request.path === "/api/workbench-appearance") return Response.json({ brand: { name: "Agents" } });
    if (request.path === "/api/assistant/agents") {
      const entryKey = new URLSearchParams(request.search).get("entryKey");
      return Response.json(entryKey && options.pageCandidates ? await options.pageCandidates(entryKey) : { agents: directory });
    }
    if (request.path === "/api/assistant/sessions") return Response.json({ sessions: page.rows, nextCursor: null });
    if (request.path === "/api/assistant/sessions/status") return Response.json({ sessions: [] });
    if (request.path === "/api/assistant/sessions/run-events") return sse(emit => emit({ type: "ready", connectionId: randomUUID() }));
    if (request.path.startsWith("/api/panel-operation-settings/")) return Response.json({
      rootSession: { providerId: "workbench", sessionId: request.path.split("/").at(-1) }, confirmBeforeExecute: true,
    });
    if (request.path.endsWith("/feedback")) return Response.json({ feedback: [] });
    if (request.path.endsWith("/dataset-source")) return Response.json({ retrievalId: randomUUID(), sourceArtifactId: randomUUID() });
    if (request.path.endsWith("/analysis-scope")) return Response.json({ question: "Which orders closed?", assumptions: [], filters: [] });
    if (request.path === `/api/assistant/sessions/${known}/runs/${reportFile.runId}/artifacts/resolve`
      && new URLSearchParams(request.search).get("path") === reportFile.path) return Response.json({ artifact: reportFile });
    if (request.path === `/api/assistant/sessions/${known}/artifacts/${reportFile.id}/content`) return new Response("Council report text");
    if (request.path.endsWith("/content") && request.path.includes("/artifacts/")) return new Response("id,total\n1,70");
    if (request.path.startsWith("/api/product-projections/")) {
      const id = request.path.split("/").at(-1)!;
      const projection = content.projections?.[id] ?? picker.projections?.[id];
      if (projection?.status === "ready") return Response.json({ projection: projection.projection });
    }
    if (request.path === "/api/product-panels/nested") {
      expect(productPanelNestedReadRequestSchema.parse(request.body)).toEqual({
        source: { kind: "registered", applicationId: "agents", useId: "agents" }, memberPath: [{ member: "agentPicker" }],
      });
      return Response.json({ panel: { id: pickerId, content: pickerContent, manifest: pickerManifest, revision: pickerRevision }, projections: picker.projections });
    }
    if (request.path === "/api/product-panels/read") {
      const payload = request.body as { dataName?: string; operations?: boolean; inputs?: { sessionTarget?: { primaryKey: string } } };
      const ready = (value: unknown) => Response.json({ status: "ready", value });
      const sessionId = payload.inputs?.sessionTarget?.primaryKey;
      if (payload.operations) return ready(descriptors);
      if (payload.dataName === "candidates" || payload.dataName === "rows") {
        let rows = directory;
        if (payload.dataName === "rows") {
          if (options.pickerRowsWait) await options.pickerRowsWait;
          const result = await options.pickerRead?.();
          if (result === "forbidden") return Response.json({ status: "forbidden", reason: "Reader cannot see the agent choices" });
          if (result === "without-selected") rows = directory.filter(agent => agent.id !== agentId);
        } else if (options.emptyChatCandidates?.()) {
          rows = [];
        }
        return ready(rows.map(agent => ({
          className: AGENT_DEFINITION, primaryKey: agent.id, label: agent.name, subtitle: agent.description, fields: { icon: agent.icon ?? "" },
          outputs: { applicationId: agent.applicationId, ...("kind" in agent && { kind: agent.kind }) },
        })));
      }
      if (payload.dataName === "taskSnapshot") return ready({ sessionId, tasks: [], queuedRuns: [], preparationFailures: [] });
      if (payload.dataName === "history" && sessionId) {
        await historyRead.get(sessionId);
        if (sessionId === denied) return Response.json({ status: "forbidden", reason: "Reader cannot open this conversation" });
        if (sessionId === broken) return Response.json({ status: "error", message: "Owner history unavailable" });
        const data = records.get(sessionId);
        if (!data) return nothingAt(request);
        const latestRun = sessionId === known ? running : null;
        const report = options.report && sessionId === known;
        const messages = report ? [{ id: reportMessageId, runId: reportFile.runId, messageSeq: 1, contextSeq: 1,
          message: { role: "assistant", content: [{ type: "text", text: `Read [Council report](${reportFile.path})` }], timestamp: 1, stopReason: "stop" },
        }] : history.get(sessionId) ?? (sessionId === unseen || sessionId === foreign
          ? [{ id: randomUUID(), runId: null, messageSeq: 1, contextSeq: 1,
              message: { role: "user" as const, content: data.title, timestamp: 1 } }] : []);
        return ready({
          session: { ...data, origin: "user", ...(latestRun && { latestRun: { id: latestRun.run.id, status: latestRun.run.status, stopReason: latestRun.run.stopReason } }) },
          messages, runs: report ? [{ id: reportFile.runId, status: "stopped", stopReason: "stop",
            answerMessageId: reportMessageId, errorMessage: null, workspaceCommit: null, createdAt: date, finishedAt: date, process: [] }] : [],
          pendingQuestions: questions.get(sessionId) ?? [], latestRun,
          replyPosition: latestRun ? encodeAgentSessionRunPosition(latestRun.cursor) : null,
          page: { olderCursor: null, nextCursor: null, throughCursor: sessionId + ":" + messages.length, messageSeq: messages.length },
        });
      }
    }
    if (request.path === "/api/product-panels/live-reads") return sse(emit => {
      productPanelLiveReadsRequestSchema.parse(request.body).reads.forEach((read, index) => {
        const target = read.inputs?.sessionTarget as { primaryKey: string } | undefined;
        if (read.dataName !== "taskSnapshot" || !target) return;
        const value = { sessionId: target.primaryKey, tasks: [], queuedRuns: [], preparationFailures: [] };
        taskFrames.set(target.primaryKey, () => emit({ kind: "value", index, response: { status: "ready", value } }));
      });
    });
    if (request.path === "/api/panel-operations/intents") {
      const payload = request.body as { operationId: string; call: { target: { primaryKey: string }; input: { message?: string } } };
      const intentId = randomUUID();
      const descriptor: PanelHumanOperationPreparation = { intentId, operationId: payload.operationId,
        label: payload.operationId, confirmation: { kind: "none" } };
      prepared.set(intentId, { descriptor, target: payload.call.target.primaryKey, input: payload.call.input });
      return Response.json(descriptor);
    }
    if (request.path.endsWith("/dispatch")) {
      const intentId = request.path.split("/").at(-2)!;
      const requestInfo = prepared.get(intentId)!;
      const { operationId } = requestInfo.descriptor;
      if (operationId === "chat.createSession") {
        const createdSession = { ...newSession, agentId: requestInfo.target };
        records.set(created, createdSession);
        page.rows = [...page.rows, createdSession];
        return Response.json({ kind: "dispatched", intentId, outcome: { kind: "success", data: { sessionId: created } } });
      }
      if (operationId === "chat.send") {
        await page.wait;
        if (page.refusal) return Response.json({ kind: "dispatched", intentId,
          outcome: { kind: "refusal", code: "FORBIDDEN", message: "Workspace busy" } });
        const messageId = randomUUID();
        const runId = randomUUID();
        const sessionId = requestInfo.target;
        const message = requestInfo.input.message!;
        const previous = history.get(sessionId) ?? [];
        history.set(sessionId, [...previous, { id: messageId, runId, messageSeq: previous.length + 1, contextSeq: previous.length + 1,
          message: { role: "user", content: message, timestamp: previous.length + 1 } }]);
        if (page.ownerAdmits) {
          const recent = { ...records.get(sessionId)!, title: message, updatedAt: "2026-11-30T00:01:00.000Z" };
          records.set(sessionId, recent);
          page.rows = [recent, ...page.rows.filter(row => row.id !== sessionId)];
        }
        return Response.json({ kind: "dispatched", intentId, outcome: { kind: "success", data: {
          sessionId, delivery: { messageId, runId, delivery: "run", status: "completed" },
        }, ...(page.ownerAdmits ? { affected: { objectTypes: [AGENT_SESSION], objects: [{ objectType: AGENT_SESSION, primaryKey: sessionId }] } } : {}) } });
      }
      if (operationId === "chat.answer") {
        questions.delete(requestInfo.target);
        return Response.json({ kind: "dispatched", intentId, outcome: { kind: "success", data: {
          sessionId: requestInfo.target, delivery: { messageId: randomUUID(), runId: randomUUID(), delivery: "receipt", status: "completed" },
        } } });
      }
    }
    if (request.path.startsWith("/api/panel-operation-intents/"))
      return Response.json(prepared.get(request.path.split("/").at(-1)!)?.descriptor);
    return nothingAt(request);
  }, router);

  const paired = defineComponent({
    props: { registerPageController: { type: Function as PropType<(controller: DisplayPageController) => () => void>, required: true } },
    emits: { context: (_context: PageContext) => true },
    setup(props, { emit }) {
      let unregister: (() => void) | undefined;
      onMounted(() => {
        unregister = props.registerPageController({ applyState() {}, executeAction });
        emit("context", { url: "/dashboards", label: "Sales report", selection: [{ kind: "chart", id: "sales", label: "Sales" }] });
      });
      onBeforeUnmount(() => unregister?.());
      return () => h("div", "Mounted sales report");
    },
  });
  const app = mount(layout ?? defineComponent({ setup: () => () => h(RouterView, {}, {
    default: ({ Component: view }: { Component: Component }) => view && h(view, { defaultLogo: "", defaultBrandName: "Agents" }),
  }) }), { attachTo: document.body, global: { plugins: [router, workbenchI18n(), ElementPlus],
    provide: { [platformPageAccessKey as symbol]: () => true, [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
      [servePageComposerKey as symbol]: servePageComposer,
      [pilotPageKey as symbol]: () => (address: string) => address.split("?")[0] === "/dashboards"
        ? { id: "panel-application", instance: address, component: paired, props: {} } : null,
    } } });
  disposals.add(() => app.unmount());
  const input = () => app.get<HTMLTextAreaElement>(".native-conversation-panel textarea");
  const center = () => app.get(".native-conversation-panel");
  const list = () => app.findAll(".session-list .session-title");
  const dispatches = (op: string) => sent.filter(request => request.path.endsWith("/dispatch")
    && prepared.get(request.path.split("/").at(-2)!)?.descriptor.operationId === op);
  const reads = (name: string) => sent.flatMap(request => {
    if (request.path === "/api/product-panels/read-batch") return productPanelReadBatchRequestSchema.parse(request.body).reads;
    return request.path === "/api/product-panels/read" ? [productPanelReadRequestSchema.parse(request.body)] : [];
  }).filter(request => "dataName" in request && request.dataName === name);
  const type = async (text: string) => { await input().setValue(text); };
  const submit = () => center().get(".composer-button:not(.stop)").trigger("click");
  async function fullPage() {
    const { page: open, ...query } = router.currentRoute.value.query;
    if (open) {
      await router.replace({ path: use.path, query });
      await vi.waitFor(() => expect(app.find(".page-pane").exists()).toBe(false));
    }
    await router.push({ path: use.path, query: { ...query, page: "/dashboards" } });
    await vi.waitFor(() => expect(app.get(".page-pane.full .pane-body").text()).toContain("Mounted sales report"));
  }
  return { app, router, sent, page, historyRead, dispatches, reads, list, center, input, type, submit,
    fullPage, questions, questionId, pageIntent, inspect, cancel, actions: () => [...prepared.values()],
    running,
    display: () => app.getComponent(NativeConversationPanel).props("display"),
    async refreshTasks(sessionId: string) {
      await vi.waitFor(() => expect(taskFrames.has(sessionId)).toBe(true));
      taskFrames.get(sessionId)!();
    },
  };
}

function independentConversationMounts() {
  return ["first", "second"].map(key => ({
    key,
    display: useConversationDisplay({
      features: () => [],
      context: page => ({ url: page.address, label: page.featureId, selection: [] }),
      leave: { leaves: () => false, confirm: async () => true },
    }),
    feed: { stream: null, notices: shallowRef(null) },
    chat: {},
  }));
}

it("keeps unplaced pickers out of an unrelated column shared by two registered mounts", async () => {
  const layout = defineComponent({
    setup() {
      const mounts = independentConversationMounts();
      return () => h("div", { class: "agent-shell" }, [
        h("div", { "data-agent-picker-placement": "unrelated" }),
        ...mounts.map(props => h(NativeConversationPanel, props)),
      ]);
    },
  });
  const { app, reads } = await mountConsumer({}, layout);
  await vi.waitFor(() => {
    expect(reads("rows")).toHaveLength(2);
    expect(app.findAll(".native-conversation-panel textarea")).toHaveLength(2);
  });
  expect(app.get("[data-agent-picker-placement='unrelated']").findAll(".agent-switch.head")).toHaveLength(0);
  expect(app.findAll(".native-conversation-panel .agent-switch.head")).toHaveLength(0);
});

it("draws two registered picker boxes in their own columns and keeps the peer in place when one column changes", async () => {
  const firstBox = shallowRef<string | null>("first");
  const layout = defineComponent({
    setup() {
      const mounts = independentConversationMounts();
      const first = shallowRef<InstanceType<typeof NativeConversationPanel> | null>(null);
      const second = shallowRef<InstanceType<typeof NativeConversationPanel> | null>(null);
      return () => h("div", { class: "agent-shell" }, [
        firstBox.value && h("aside", { key: firstBox.value, "data-owned-picker": firstBox.value }, [first.value?.renderAgentPicker()]),
        h("aside", { "data-owned-picker": "second" }, [second.value?.renderAgentPicker()]),
        h(NativeConversationPanel, { ...mounts[0]!, ref: first }),
        h(NativeConversationPanel, { ...mounts[1]!, ref: second }),
      ]);
    },
  });
  const { app, reads } = await mountConsumer({}, layout);
  const picker = (owner: string) => app.get(`[data-owned-picker='${owner}'] .agent-switch.head .switch-trigger:not(:disabled)`).element;
  const first = await vi.waitFor(() => picker("first"));
  const second = await vi.waitFor(() => picker("second"));
  expect(first).not.toBe(second);

  const before = app.get("[data-owned-picker='first']").element;
  firstBox.value = "replacement";
  await vi.waitFor(() => expect(picker("replacement")).toBe(first));
  expect(before.contains(first)).toBe(false);
  expect(picker("second")).toBe(second);

  firstBox.value = null;
  await vi.waitFor(() => expect(first.isConnected).toBe(false));
  expect(picker("second")).toBe(second);
  expect(reads("rows")).toHaveLength(2);
});

it("keeps the props-driven AgentPicker label, currentAgent, variant and select event", async () => {
  const picker = mount(await componentFor("AgentPicker"), {
    props: { agents: [agents[1]!], agentId, currentAgent: agents[0], label: "Choose assistant", variant: "pill" },
    global: { plugins: [workbenchI18n()] },
  });
  try {
    const trigger = picker.get(".agent-switch.pill .switch-trigger");
    expect(trigger.attributes("aria-label")).toBe("Choose assistant: Council adviser");
    await trigger.trigger("click");
    await picker.get('[role=option] button').trigger("click");
    expect(picker.emitted("select")).toEqual([[peerAgentId]]);
  } finally {
    picker.unmount();
  }
});

it("shows the picker label until the selected agent's authorized row arrives", async () => {
  let release!: () => void;
  const pickerRowsWait = new Promise<void>(resolve => { release = resolve; });
  const suite = await mountConsumer({ agentId: peerAgentId }, undefined, { pickerRowsWait });
  try {
    const trigger = await vi.waitFor(() => suite.app.get<HTMLButtonElement>("[data-agent-picker-placement] .switch-trigger"));
    await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ agentTarget: { primaryKey: peerAgentId } }));
    expect(trigger.element.disabled).toBe(true);
    expect(trigger.text()).toBe(workbenchI18n().global.t("assistant.agent"));
    release();
    await vi.waitFor(() => expect(trigger.text()).toBe("Budget analyst"));
    expect(trigger.element.disabled).toBe(false);
    expect(trigger.find(".agent-avatar").exists()).toBe(false);
    expect(trigger.find(".switch-chevron").exists()).toBe(true);
    await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({
      selectedAgentDisplay: { id: peerAgentId, name: agents[1]!.name, icon: agents[1]!.icon },
    }));
    expect(suite.reads("rows")).toHaveLength(1);
  } finally {
    release();
  }
});

it("uses the registered left picker and one selected conversation for the embedded entry", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  const picker = await vi.waitFor(() => suite.app.get("[data-agent-picker-placement] .agent-switch.head .switch-trigger"));
  await vi.waitFor(() => expect(picker.text()).toBe("Council adviser"));
  expect(picker.find(".agent-avatar").exists()).toBe(false);
  expect(picker.find(".switch-chevron").exists()).toBe(true);
  expect(suite.reads("candidates")).toHaveLength(1);
  expect(suite.reads("rows")).toHaveLength(1);
  expect(suite.reads("rows")[0]).toMatchObject({
    source: { kind: "registered", applicationId: "agents", useId: "agents" },
    memberPath: [{ member: "agentPicker" }, { member: "picker" }],
  });
  expect(suite.sent.filter(request => request.path === "/api/assistant/agents")).toHaveLength(0);
  expect(suite.sent.filter(request => request.path === "/api/assistant/sessions")).toHaveLength(1);
  expect(suite.app.findAll(".native-conversation-panel")).toHaveLength(1);
  expect(suite.app.findAll(".shell-main .composer")).toHaveLength(1);
  expect(suite.app.find(".shell-main .composer.floating").exists()).toBe(false);
  expect(suite.app.find(".pane-dock .composer").exists()).toBe(false);
  await expandDeclaredComposer({ target: { kind: "id", id: agentId }, prefill: "Continue in the central composer" });
  await vi.waitFor(() => expect(suite.input().element.value).toBe("Continue in the central composer"));
  expect(suite.dispatches("chat.send")).toEqual([]);
  await picker.trigger("click");
  const box = suite.app.get("[data-agent-picker-placement] [role=listbox]");
  const current = box.get('[role=option][aria-selected=true]');
  expect(current.find(".option-check").exists()).toBe(true);
  expect(current.get(".agent-avatar svg").classes()).toContain("lucide-users");
  const peer = box.findAll('[role=option] button').find(item => item.text().includes("Budget analyst"))!;
  expect(peer.get(".option-description").text()).toBe("Review the budget");
  expect(peer.get(".agent-avatar svg").classes()).toContain("lucide-wallet");
  expect(peer.get<HTMLElement>(".agent-avatar").element.style.height).toBe("28px");
  await box.trigger("keydown.escape");
  await vi.waitFor(() => expect(picker.attributes("aria-expanded")).toBe("false"));
  await picker.trigger("click");
  await suite.app.get("[data-agent-picker-placement] [role=listbox]").findAll('[role=option] button')
    .find(item => item.text().includes("Budget analyst"))!.trigger("click");
  await vi.waitFor(() => expect(picker.text()).toBe("Budget analyst"));
  await vi.waitFor(() => {
    expect(suite.center().text()).toContain("Budget analyst");
    expect(suite.sent.some(request => request.path === "/api/assistant/sessions"
      && new URLSearchParams(request.search).get("agentId") === peerAgentId)).toBe(true);
  });
});

type Consumer = Awaited<ReturnType<typeof mountConsumer>>;

function registeredState(suite: Consumer) {
  return suite.app.getComponent(NativeConversationPanel).emitted("state")?.at(-1)?.[0];
}

async function pairedPage(suite: Consumer) {
  await suite.fullPage();
  await suite.display().setView("side");
  return suite.app.get(".page-pane.side .pane-body").element;
}

async function choosePageAgent(suite: Consumer, labels: string[], select?: string) {
  const trigger = await vi.waitFor(() => {
    const button = suite.app.get<HTMLButtonElement>(".shell-nav-body .switch-trigger");
    expect(button.element.disabled).toBe(false);
    return button;
  });
  await trigger.trigger("click");
  const options = () => [...document.querySelectorAll<HTMLButtonElement>(".agent-menu .agent-option")];
  await vi.waitFor(() => expect(options().map(option => option.querySelector(".option-name")?.textContent)).toEqual(labels));
  if (select) options().find(option => option.querySelector(".option-name")?.textContent === select)!.click();
  else await trigger.trigger("click");
}

function pagePickerDisplay(suite: Consumer) {
  const trigger = suite.app.get(".shell-nav-body .switch-trigger");
  return {
    name: trigger.get(".switch-name").text(),
    avatar: trigger.find(".agent-avatar").exists(),
    chevron: trigger.find(".switch-chevron").exists(),
  };
}

const councilDisplay = { id: agentId, name: "Council adviser", icon: agents[0]!.icon };
const councilHead = { name: councilDisplay.name, avatar: false, chevron: true };

async function mountWithExcludingPage(options: Parameters<typeof mountConsumer>[2] = {}) {
  const suite = await mountConsumer({ sessionId: known }, undefined, {
    report: true, pageCandidates: () => ({ agents: [agents[1]!], defaultAgentId: peerAgentId }), ...options,
  });
  const ordinary = () => suite.app.get("[data-agent-picker-placement]");
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ sessionId: known, agentTarget: { primaryKey: agentId } }));
  await vi.waitFor(() => expect(ordinary().get(".switch-name").text()).toBe(councilDisplay.name));
  const reply = suite.center().get(".response").element;
  await pairedPage(suite);
  const skill = pageSkill("first-page-excludes-current-agent");
  suite.display().skill(skill);
  await vi.waitFor(() => {
    expect(ordinary().isVisible()).toBe(false);
    expect(suite.sent.some(request => request.path === "/api/assistant/agents"
      && new URLSearchParams(request.search).get("entryKey") === skill.entryKey)).toBe(true);
  });
  await choosePageAgent(suite, ["Budget analyst"]);
  return { suite, ordinary, reply };
}

it("preserves the authorized agent name on the first excluding paired page", async () => {
  const { suite, ordinary, reply } = await mountWithExcludingPage();
  expect(ordinary().isVisible()).toBe(false);
  expect.soft(pagePickerDisplay(suite)).toEqual(councilHead);
  expect.soft(registeredState(suite)).toMatchObject({ sessionId: known, selectedAgentDisplay: councilDisplay });
  expect(suite.center().get(".response").element).toBe(reply);
  await suite.display().close();
  await vi.waitFor(() => {
    expect(ordinary().isVisible()).toBe(true);
    const trigger = ordinary().get(".switch-trigger");
    expect(trigger.get(".switch-name").text()).toBe(councilDisplay.name);
    expect(trigger.find(".agent-avatar").exists()).toBe(false);
    expect(trigger.find(".switch-chevron").exists()).toBe(true);
  });
  expect(suite.center().get(".response").element).toBe(reply);
  expect(registeredState(suite)).toMatchObject({ sessionId: known, agentTarget: { primaryKey: agentId } });
  expect(suite.sent.filter(request => request.path === "/api/assistant/agents"
    && !new URLSearchParams(request.search).get("entryKey"))).toEqual([]);
});

it.each(["forbidden", "without-selected"] as const)("retains the displayed agent while refreshing and clears on %s", async outcome => {
  type Answer = "ready" | "forbidden" | "without-selected";
  let answer = Promise.resolve<Answer>("ready");
  const { suite, ordinary, reply } = await mountWithExcludingPage({ pickerRead: () => answer });
  expect.soft(pagePickerDisplay(suite)).toEqual(councilHead);
  expect.soft(registeredState(suite)).toMatchObject({ selectedAgentDisplay: councilDisplay });
  const host = suite.app.getComponent(NativeConversationPanel).getComponent(PanelHost);
  const count = suite.reads("rows").length;
  let release!: (value: Answer) => void;
  answer = new Promise(resolve => { release = resolve; });
  try {
    host.vm.refresh(null);
    await vi.waitFor(() => expect(suite.reads("rows").length).toBeGreaterThan(count));
    expect.soft(pagePickerDisplay(suite)).toEqual(councilHead);
    expect.soft(registeredState(suite)).toMatchObject({ selectedAgentDisplay: councilDisplay });
  } finally {
    release(outcome);
  }
  await vi.waitFor(() => expect(ordinary().get(".switch-name").text()).toBe("Agent"));
  expect.soft(registeredState(suite)).toMatchObject({ selectedAgentDisplay: null });
  expect(pagePickerDisplay(suite)).toEqual({ name: "Agent", avatar: false, chevron: true });
  expect(suite.center().get(".response").element).toBe(reply);
  expect(registeredState(suite)).toMatchObject({ sessionId: known, agentTarget: { primaryKey: agentId } });
  await choosePageAgent(suite, ["Budget analyst"]);
  answer = Promise.resolve("ready");
  host.vm.refresh(null);
  await vi.waitFor(() => expect(ordinary().get(".switch-name").text()).toBe(councilDisplay.name));
  expect.soft(pagePickerDisplay(suite)).toEqual(councilHead);
  expect.soft(registeredState(suite)).toMatchObject({ selectedAgentDisplay: councilDisplay });
});

it("uses the new agent display when another admitted conversation is selected", async () => {
  let candidate = agents[1]!;
  const { suite } = await mountWithExcludingPage({
    pageCandidates: () => ({ agents: [candidate], defaultAgentId: candidate.id }),
  });
  expect.soft(pagePickerDisplay(suite)).toEqual(councilHead);
  await suite.display().close();
  candidate = agents[0]!;
  await suite.router.replace({ path: use.path, query: { sessionId: unseen } });
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({
    sessionId: unseen, agentTarget: { primaryKey: peerAgentId },
  }));
  const ordinary = suite.app.get("[data-agent-picker-placement]");
  await vi.waitFor(() => expect(ordinary.get(".switch-name").text()).toBe(agents[1]!.name));
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({
    selectedAgentDisplay: { id: peerAgentId, name: agents[1]!.name, icon: agents[1]!.icon },
  }));
  await pairedPage(suite);
  const skill = pageSkill("second-page-excludes-current-agent");
  suite.display().skill(skill);
  await vi.waitFor(() => {
    expect(ordinary.isVisible()).toBe(false);
    expect(suite.sent.some(request => request.path === "/api/assistant/agents"
      && new URLSearchParams(request.search).get("entryKey") === skill.entryKey)).toBe(true);
  });
  await choosePageAgent(suite, [candidate.name]);
  expect.soft(pagePickerDisplay(suite)).toEqual({ name: agents[1]!.name, avatar: false, chevron: true });
  expect(registeredState(suite)).toMatchObject({ sessionId: unseen, agentTarget: { primaryKey: peerAgentId } });
});

it("clears the registered agent display when the selected object is cleared", async () => {
  let empty = false;
  const suite = await mountConsumer({ sessionId: known }, undefined, { emptyChatCandidates: () => empty });
  await vi.waitFor(() => expect(suite.app.get("[data-agent-picker-placement] .switch-name").text()).toBe(councilDisplay.name));
  expect.soft(registeredState(suite)).toMatchObject({ selectedAgentDisplay: councilDisplay });
  const conversation = suite.app.getComponent(NativeConversationPanel);
  const previousReads = suite.reads("candidates").length;
  empty = true;
  conversation.getComponent(PanelHost).vm.refresh(null);
  await vi.waitFor(() => expect(suite.reads("candidates").length).toBeGreaterThan(previousReads));
  await flushPromises();
  await suite.app.get(".shell-nav-body .nav-item.primary").trigger("click");
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ sessionId: null }));
  conversation.vm.applyState({ agentTarget: null });
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ agentTarget: null }));
  expect.soft(registeredState(suite)).toMatchObject({ selectedAgentDisplay: null });
  expect(suite.app.get("[data-agent-picker-placement] .switch-name").text()).toBe("Agent");
  expect(suite.app.find("[data-agent-picker-placement] .agent-avatar").exists()).toBe(false);
});

it("keeps a registered running reply on its agent when page skill excludes it and lets the reader switch", async () => {
  const home = pageSkill("report-home");
  const detail = { ...pageSkill("report-detail"), memberPath: [{ member: "detail" }] };
  const suite = await mountConsumer({ sessionId: known }, undefined, {
    activeRun: true,
    pageCandidates: entryKey => entryKey === home.entryKey
      ? { agents: [agents[0]!], defaultAgentId: agentId }
      : { agents: [agents[1]!], defaultAgentId: peerAgentId },
  });
  const initial = { sessionId: known, agentTarget: { primaryKey: agentId }, cancelRunId: suite.running!.run.id };
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject(initial));
  await vi.waitFor(() => {
    const reads = suite.sent.filter(request => request.path === "/api/product-panels/live-reads")
      .flatMap(request => productPanelLiveReadsRequestSchema.parse(request.body).reads);
    expect(reads).toContainEqual(expect.objectContaining({
      dataName: "reply", inputs: expect.objectContaining({ sessionTarget: { className: AGENT_SESSION, primaryKey: known } }),
      runtimeParams: { position: encodeAgentSessionRunPosition(suite.running!.cursor) },
    }));
  });
  const originalPage = await pairedPage(suite);
  suite.display().skill(home);
  await vi.waitFor(() => expect(suite.app.get(".switch-name").text()).toBe("Council adviser"));
  await choosePageAgent(suite, ["Council adviser"]);

  suite.display().skill(detail);
  await vi.waitFor(() => expect(suite.sent.some(request => request.path === "/api/assistant/agents" && new URLSearchParams(request.search).get("entryKey") === detail.entryKey)).toBe(true));
  await choosePageAgent(suite, ["Budget analyst"]);
  expect(suite.app.get(".switch-name").text()).toBe("Council adviser");
  expect(registeredState(suite)).toMatchObject(initial);
  expect(suite.app.get(".page-pane.side .pane-body").element).toBe(originalPage);
  expect(suite.input().element.disabled).toBe(false);
  await suite.type("Explain these figures");
  await suite.submit();
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(1));
  expect(suite.actions().filter(action => action.descriptor.operationId === "chat.send")).toMatchObject([{
    target: known,
    input: { message: "Explain these figures\n\nCurrent page: Sales report (/dashboards)；Selected: Sales", pageSkillContext: detail },
  }]);
  expect(suite.dispatches("chat.createSession")).toEqual([]);

  await suite.display().navigate("/dashboards?board=next", { view: "side", history: "push" });
  const next = pageSkill("dashboard-next");
  suite.display().skill(next);
  await vi.waitFor(() => expect(suite.sent.some(request => request.path === "/api/assistant/agents" && new URLSearchParams(request.search).get("entryKey") === next.entryKey)).toBe(true));
  expect(registeredState(suite)).toMatchObject(initial);
  expect(suite.display().page.value?.address).toBe("/dashboards?board=next");
  expect(suite.input().element.disabled).toBe(false);
  await choosePageAgent(suite, ["Budget analyst"]);
  expect(suite.app.get(".switch-name").text()).toBe("Council adviser");
  await choosePageAgent(suite, ["Budget analyst"], "Budget analyst");
  await vi.waitFor(() => {
    expect(registeredState(suite)).toMatchObject({ sessionId: null, agentTarget: { primaryKey: peerAgentId }, cancelRunId: null });
    expect(suite.display().page.value).toBeNull();
    expect(suite.app.get("[data-agent-picker-placement]").text()).toContain("Budget analyst");
  });
  expect(suite.dispatches("chat.cancel")).toEqual([]);
  await expandDeclaredComposer({ target: { kind: "id", id: peerAgentId }, prefill: "Continue after closing the page" });
  await vi.waitFor(() => expect(suite.input().element.value).toBe("Continue after closing the page"));
  expect(suite.dispatches("chat.send")).toHaveLength(1);
});

const entryCandidates = () => ({ agents: [...agents], defaultAgentId: peerAgentId, presetAgentIds: { regular: agentId } });

it("prefills the registered held conversation and then the page's default agent without moving the page", async () => {
  let release!: (value: AssistantAgentList) => void;
  const candidates = new Promise<AssistantAgentList>(resolve => { release = resolve; });
  const suite = await mountConsumer({ sessionId: known }, undefined, { pageCandidates: () => candidates });
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ sessionId: known, agentTarget: { primaryKey: agentId } }));
  const originalPage = await pairedPage(suite);
  suite.display().skill(pageSkill("report-detail"));
  await vi.waitFor(() => expect(suite.sent.some(request => request.path === "/api/assistant/agents" && new URLSearchParams(request.search).get("entryKey") === "report-detail")).toBe(true));
  const firstPrefill = "About these figures";
  try {
    void expandDeclaredComposer({ target: { kind: "preset", agentKind: "regular" }, prefill: firstPrefill });
    await flushPromises();
    expect(suite.input().element.value).toBe("");
  } finally {
    release(entryCandidates());
  }
  await vi.waitFor(() => expect(suite.input().element.value).toBe(firstPrefill));
  expect(registeredState(suite)).toMatchObject({ sessionId: known, agentTarget: { primaryKey: agentId } });
  await expandDeclaredComposer({ target: { kind: "page-default" }, prefill: "Review this as the page's default" });
  await vi.waitFor(() => {
    expect(suite.input().element.value).toBe("Review this as the page's default");
    expect(registeredState(suite)).toMatchObject({ sessionId: null, agentTarget: { primaryKey: peerAgentId } });
  });
  expect(suite.app.get(".page-pane.side .pane-body").element).toBe(originalPage);
  expect(suite.dispatches("chat.createSession")).toEqual([]);
  expect(suite.dispatches("chat.send")).toEqual([]);
  await expandDeclaredComposer({ target: { kind: "preset", agentKind: "regular" }, prefill: "Back to the adviser" });
  await vi.waitFor(() => {
    expect(suite.input().element.value).toBe("Back to the adviser");
    expect(registeredState(suite)).toMatchObject({ sessionId: null, agentTarget: { primaryKey: agentId } });
  });
  expect(suite.app.get(".page-pane.side .pane-body").element).toBe(originalPage);
});

it("submits an explicit registered page entry to its own newly created session and refuses an agent excluded by that page", async () => {
  const suite = await mountConsumer({ sessionId: known }, undefined, { pageCandidates: entryCandidates });
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ sessionId: known, agentTarget: { primaryKey: agentId } }));
  const originalPage = await pairedPage(suite);
  const skill = pageSkill("report-detail");
  suite.display().skill(skill);
  await vi.waitFor(() => expect(suite.app.get(".shell-nav-body .switch-trigger").attributes("disabled")).toBeUndefined());
  await expandDeclaredComposer({ target: { kind: "id", id: peerAgentId }, prefill: "Send this page to the analyst", submit: true });
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(1));
  expect(suite.dispatches("chat.createSession")).toHaveLength(1);
  expect(suite.actions()).toMatchObject([
    { descriptor: { operationId: "chat.createSession" }, target: peerAgentId },
    { descriptor: { operationId: "chat.send" }, target: created, input: { pageSkillContext: skill, message: expect.stringContaining("Send this page to the analyst") } },
  ]);
  await vi.waitFor(() => expect(registeredState(suite)).toMatchObject({ sessionId: created, agentTarget: { primaryKey: peerAgentId } }));
  expect(suite.app.get(".page-pane.side .pane-body").element).toBe(originalPage);
  await suite.type("Keep this draft");
  await expandDeclaredComposer({ target: { kind: "id", id: outsidePageAgent.id }, prefill: "Not for this page", submit: true });
  await vi.waitFor(() => expect(document.body.textContent).toContain("This page's agent is unavailable"));
  expect(suite.input().element.value).toBe("Keep this draft");
  expect(registeredState(suite)).toMatchObject({ sessionId: created, agentTarget: { primaryKey: peerAgentId } });
  expect(suite.dispatches("chat.createSession")).toHaveLength(1);
  expect(suite.dispatches("chat.send")).toHaveLength(1);
  expect(suite.app.get(".page-pane.side .pane-body").element).toBe(originalPage);
});

it("reopens the same registered artifact twice and clears its selected card on every close", async () => {
  const suite = await mountConsumer({ sessionId: known }, undefined, { report: true });
  const card = await vi.waitFor(() => {
    const button = suite.center().get<HTMLButtonElement>("button.artifact-card");
    expect(button.element.disabled).toBe(false);
    return button;
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    expect.soft(card.attributes("aria-pressed")).toBe("false");
    await card.trigger("click");
    await vi.waitFor(() => {
      expect(suite.app.get(".side-panel").text()).toContain("Council report");
      expect(card.attributes("aria-pressed")).toBe("true");
      expect(suite.display().target.value).toMatchObject({ kind: "artifact", open: { artifact: reportFile } });
    });
    await suite.app.get('.side-panel button[aria-label="Close"]').trigger("click");
    await vi.waitFor(() => expect(suite.display().target.value).toBeNull());
    await flushPromises();
    expect.soft(card.attributes("aria-pressed")).toBe("false");
    expect.soft(suite.app.getComponent(NativeConversationPanel).emitted("state")?.at(-1)?.[0]).toMatchObject({ artifact: null });
  }
});

it.each(["initial", "same page"] as const)("resolves an agentKind link from registered candidates on %s", async variant => {
  const query = { agentKind: "budget-analyst", prefill: "Review this budget" };
  const suite = await mountConsumer(variant === "initial" ? query : {});
  const pickerLabel = () => suite.app.get("[data-agent-picker-placement]").text();
  if (variant === "same page") {
    await vi.waitFor(() => expect(pickerLabel()).toContain("Council adviser"));
    await suite.router.push({ path: use.path, query });
  }
  await vi.waitFor(() => {
    expect(suite.input().element.value).toBe(query.prefill);
    expect(pickerLabel()).toContain("Budget analyst");
  });
  expect(suite.reads("candidates")).toMatchObject([{ source: { kind: "registered", applicationId: "agents", useId: "agents" } }]);
  expect(suite.sent.filter(request => request.path === "/api/assistant/agents")).toEqual([]);
  expect(suite.dispatches("chat.send")).toEqual([]);
  expect(suite.router.currentRoute.value.query).toEqual({});
});

it.each([
  { title: "unavailable kind", query: { agentKind: "removed-kind", prompt: "Restore the message" }, choice: "Council adviser", accepted: false },
  { title: "valid ID wins", query: { agentId: peerAgentId, agentKind: "regular", prefill: "Use the ID" }, choice: "Budget analyst", accepted: true },
  { title: "unavailable ID still wins", query: { agentId: randomUUID(), agentKind: "budget-analyst", prompt: "Keep my request" }, choice: "Council adviser", accepted: false },
])("handles the registered URL agent choice when the $title", async ({ query, choice, accepted }) => {
  const suite = await mountConsumer();
  const pickerLabel = () => suite.app.get("[data-agent-picker-placement]").text();
  await vi.waitFor(() => expect(pickerLabel()).toContain("Council adviser"));
  await suite.router.push({ path: use.path, query });
  await vi.waitFor(() => {
    expect(suite.input().element.value).toBe(query.prefill ?? query.prompt);
    expect(pickerLabel()).toContain(choice);
  });
  if (!accepted) expect(document.body.textContent).toContain("This agent is not available");
  expect(suite.sent.filter(request => request.path === "/api/assistant/agents")).toEqual([]);
  expect(suite.dispatches("chat.createSession")).toEqual([]);
  expect(suite.dispatches("chat.send")).toEqual([]);
  expect(suite.router.currentRoute.value.query).toEqual({});
});

it("keeps a refused first session and refreshes its admitted title even after selecting another row", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  const directoryReads = () => suite.sent.filter(request => request.path === "/api/assistant/sessions").length;
  const before = directoryReads();
  suite.page.refusal = true;
  await suite.type("How many orders last month?");
  await suite.submit();
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(1));
  await vi.waitFor(() => {
    expect(suite.input().element.value).toBe("How many orders last month?");
    expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat", "New chat"]);
  });
  expect(suite.center().text()).toContain("Workspace busy");
  expect(directoryReads() - before).toBe(1);

  suite.page.refusal = false;
  suite.page.ownerAdmits = true;
  let accept!: () => void;
  suite.page.wait = new Promise<void>(resolve => { accept = resolve; });
  await suite.submit();
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(2));
  await suite.app.get(".session-open").trigger("click");
  accept();

  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["How many orders last month?", "Earlier chat"]));
  expect(suite.app.get(".session-item.active .session-title").text()).toBe("Earlier chat");
  expect(suite.app.findAll(".session-item .running")).toHaveLength(0);
  expect(suite.dispatches("chat.createSession")).toHaveLength(1);
});

it("lists a created first session after its late admission without changing the reader's selection", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  suite.page.ownerAdmits = true;
  let accept!: () => void;
  suite.page.wait = new Promise<void>(resolve => { accept = resolve; });
  await suite.type("First message completes in the background");
  await suite.submit();
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(1));
  await suite.app.get(".session-open").trigger("click");
  accept();
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual([
    "First message completes in the background", "Earlier chat",
  ]));
  expect(suite.app.get(".session-item.active .session-title").text()).toBe("Earlier chat");
  expect(suite.app.findAll(".session-item .running")).toHaveLength(0);
  expect(suite.dispatches("chat.createSession")).toHaveLength(1);
});

it("shares the carried page between full and central sends in the same selected session", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  await suite.app.get(".session-open").trigger("click");
  await vi.waitFor(() => expect(suite.reads("history")).toHaveLength(1));
  await suite.fullPage();
  await suite.app.get(".pane-dock textarea").setValue("Look at the report");
  await suite.app.get(".pane-dock .composer-button:not(.stop)").trigger("click");
  await vi.waitFor(() => expect(suite.actions().filter(action => action.descriptor.operationId === "chat.send")).toMatchObject([
    { target: known, input: { message: "Look at the report\n\nCurrent page: Sales report (/dashboards)；Selected: Sales" } },
  ]));
  await vi.waitFor(() => expect(suite.app.get(".page-pane").classes()).toContain("side"));
  await suite.type("Check this selection too");
  await suite.submit();
  await vi.waitFor(() => expect(suite.actions().filter(action => action.descriptor.operationId === "chat.send")).toHaveLength(2));
  expect(suite.actions().at(-1)).toMatchObject({ target: known, input: { message: "Check this selection too\n\nSelected: Sales" } });
  await suite.fullPage();
  await suite.app.get(".pane-dock textarea").setValue("Keep the same selection");
  await suite.app.get(".pane-dock .composer-button:not(.stop)").trigger("click");
  await vi.waitFor(() => expect(suite.actions().filter(action => action.descriptor.operationId === "chat.send")).toHaveLength(3));
  expect(suite.actions().at(-1)).toMatchObject({ target: known, input: { message: "Keep the same selection\n\nSelected: Sales" } });
  expect(suite.dispatches("chat.createSession")).toEqual([]);
});

it("keeps the same pending question and edited answer when entering and leaving the host dock", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  suite.questions.set(known, [{ requestId: suite.questionId,
    source: { session: { providerId: "workbench", sessionId: known }, runId: randomUUID() },
    message: "Which figures should I use?", defaultAssumption: "All figures" }]);
  await suite.app.get(".session-open").trigger("click");
  const center = suite.center();
  await vi.waitFor(() => expect(center.find(".questions-toggle").exists()).toBe(true));
  if (!center.find(".questions-body").exists()) await center.get(".questions-toggle").trigger("click");
  const selector = ".question-option.other input";
  const editor = center.get<HTMLInputElement>(selector);
  const answer = "Only include the revised figures";
  await editor.setValue(answer);

  await suite.fullPage();
  await vi.waitFor(() => expect(suite.app.get(".pane-dock").get(selector).element).toBe(editor.element));
  expect(editor.element.value).toBe(answer);
  await suite.app.get(".pane-layout").trigger("click");
  await vi.waitFor(() => expect(center.get(selector).element).toBe(editor.element));
  expect(editor.element.value).toBe(answer);
  expect(suite.app.findAll(".questions-body")).toHaveLength(1);
  expect(suite.dispatches("chat.answer")).toEqual([]);
});

it.each(["Inspect", "Decline"] as const)("answers a live prepared page action from the full page (%s)", async choice => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  await suite.app.get(".session-open").trigger("click");
  await vi.waitFor(() => expect(suite.reads("history")).toHaveLength(1));
  await suite.fullPage();
  const runId = randomUUID();
  await suite.refreshTasks(known);
  await flushPromises();
  await expect(suite.display().present({ type: "presentation", sessionId: known, runId, toolCallId: "inspect-tool",
    target: { kind: "page_action", operation: "report.inspect" } })).resolves.toMatchObject({ status: "awaiting_confirmation", questionId: suite.questionId });
  suite.questions.set(known, [{ requestId: suite.questionId, source: { session: { providerId: "workbench", sessionId: known }, runId },
    message: "Inspect this report?", defaultAssumption: "Decline", options: [{ label: "Decline", isDefault: true }, { label: "Inspect" }] }]);
  await suite.refreshTasks(known);
  const dock = suite.app.get(".pane-dock");
  await vi.waitFor(() => expect(dock.find(".questions-toggle").exists()).toBe(true));
  if (!dock.find(".questions-body").exists()) await dock.get(".questions-toggle").trigger("click");
  const form = dock.get(".questions-body").element;
  await dock.findAll(".question-option").find(option => option.text().includes(choice))!.trigger("click");

  let finishInspection!: () => void;
  if (choice === "Inspect") {
    const pending = new Promise<void>(resolve => { finishInspection = resolve; });
    const inspect = suite.inspect.getMockImplementation()!;
    suite.inspect.mockImplementationOnce(async () => { await pending; return inspect(); });
  }
  await dock.get(".questions-body").trigger("submit");
  if (choice === "Inspect") {
    try {
      await vi.waitFor(() => expect(suite.inspect).toHaveBeenCalledTimes(1));
      await suite.display().setView("side");
      await vi.waitFor(() => expect(suite.center().get(".questions-body").element).toBe(form));
      expect(suite.actions().filter(action => action.descriptor.operationId === "chat.answer")).toHaveLength(0);
    } finally {
      finishInspection();
    }
  }
  const expected = choice === "Inspect" ? { message: `Inspect [intent=${suite.pageIntent}: executed - Inspected]`, selectedOption: 1 }
    : { message: "Decline", selectedOption: 0 };
  await vi.waitFor(() => expect(suite.actions().filter(action => action.descriptor.operationId === "chat.answer")).toMatchObject([
    { target: known, input: { replyTo: suite.questionId, ...expected } },
  ]));
  expect(suite.inspect).toHaveBeenCalledTimes(choice === "Inspect" ? 1 : 0);
  expect(suite.cancel).toHaveBeenCalledTimes(choice === "Decline" ? 1 : 0);
  if (choice === "Decline") expect(suite.cancel).toHaveBeenCalledWith(expect.objectContaining({ code: "USER_CANCELLED" }));
  await vi.waitFor(() => expect(suite.app.find(".questions-toggle").exists()).toBe(false));
  expect(suite.dispatches("chat.send")).toEqual([]);
});

it("returns a refused continuation to the report action and keeps the source visible until retry", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  await suite.app.get(".session-open").trigger("click");
  await vi.waitFor(() => expect(suite.reads("history")).toHaveLength(1));
  const path = "outputs/sales.csv";
  await suite.display().openArtifact({ key: "sales-file", title: "Sales", artifact: {
    id: randomUUID(), runId: randomUUID(), sessionId: known, toolCallId: null,
    path, sha256: "f".repeat(64), size: 13, mediaType: "text/csv", seq: 1, createdAt: date,
  } });
  const adjust = await vi.waitFor(() => suite.app.get('button[aria-label="Adjust scope"]'));
  await adjust.trigger("click");
  const dialog = () => document.querySelector<HTMLElement>(".analysis-scope-dialog")!;
  const textarea = await vi.waitFor(() => {
    const input = dialog()?.querySelector<HTMLTextAreaElement>("textarea");
    expect(input).toBeTruthy();
    return input!;
  });
  textarea.value = "Use last quarter";
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
  const confirm = () => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Run new query")!;
  suite.page.refusal = true;
  confirm().click();
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(1));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Workspace busy"));
  expect(suite.display().target.value).toMatchObject({ kind: "artifact", open: { key: "sales-file" } });
  suite.page.refusal = false;
  confirm().click();
  await vi.waitFor(() => expect(suite.dispatches("chat.send")).toHaveLength(2));
  for (const action of suite.actions().filter(entry => entry.descriptor.operationId === "chat.send")) {
    expect(action.target).toBe(known);
    expect(action.input.message).toContain(`For the data file "Sales" (${path}), change the query scope: Use last quarter`);
  }
  expect(suite.dispatches("chat.createSession")).toEqual([]);
});

it("opens a session-only bookmark outside the loaded list through one authorized history tail", async () => {
  const suite = await mountConsumer({ sessionId: unseen });
  await vi.waitFor(() => expect(suite.center().text()).toContain("Unlisted home chat"));
  await vi.waitFor(() => expect(suite.app.get("[data-agent-picker-placement]").text()).toContain("Budget analyst"));
  expect(suite.reads("history")).toHaveLength(1);
  expect(suite.dispatches("chat.send")).toEqual([]);
});

it("settles a refused registered bookmark from its final context when host notifications are coalesced", async () => {
  type Native = InstanceType<typeof NativeConversationPanel>;
  type NativeProps = Native["$props"];
  type State = Readonly<Record<string, RuntimeJsonValue>>;
  const forwarded: State[] = [];
  const pending: State[] = [];
  const placement = defineComponent({
    inheritAttrs: false,
    props: {
      display: { type: Object as PropType<NativeProps["display"]>, required: true },
      feed: { type: Object as PropType<NativeProps["feed"]>, required: true },
      chat: { type: Object as PropType<NativeProps["chat"]>, required: true },
    },
    setup(props, { attrs, expose }) {
      const native = shallowRef<Native | null>(null);
      expose({
        applyState: (patch: State) => native.value!.applyState(patch),
        invoke: (id: string, input?: Readonly<Record<string, unknown>>) => native.value!.invoke(id, input),
        renderAgentPicker: () => native.value?.renderAgentPicker(),
      });
      return () => h(NativeConversationPanel, {
        ...attrs, ...props, ref: native,
        onState(state: State) {
          if (state.requestedSessionId === foreign && state.status === "loading") {
            pending.push(state);
            return;
          }
          forwarded.push(state);
          (attrs.onState as ((value: State) => void) | undefined)?.(state);
        },
      });
    },
  });
  const suite = await mountConsumer({ sessionId: foreign }, undefined, { conversationPanel: placement });
  await vi.waitFor(() => expect(forwarded).toEqual(expect.arrayContaining([
    expect.objectContaining({ requestedSessionId: foreign, status: "other-application" }),
  ])));
  expect(pending).not.toHaveLength(0);
  await vi.waitFor(() => expect(forwarded.at(-1)?.requestedSessionId).toBeNull());
  expect(suite.center().text()).not.toContain(otherApp.title);
  expect(suite.reads("history")).toHaveLength(1);
  expect(suite.reads("taskSnapshot")).toEqual([]);
});

it("keeps a selected conversation while a bookmark is pending and ignores its stale receipt", async () => {
  const suite = await mountConsumer();
  await vi.waitFor(() => expect(suite.input().element.disabled).toBe(false));
  await vi.waitFor(() => expect(suite.list().map(entry => entry.text())).toEqual(["Earlier chat"]));
  await suite.app.get(".session-open").trigger("click");
  await vi.waitFor(() => expect(suite.reads("history")).toHaveLength(1));
  expect(suite.app.get(".session-item.active .session-title").text()).toBe("Earlier chat");
  let release!: () => void;
  suite.historyRead.set(unseen, new Promise<void>(resolve => { release = resolve; }));
  await suite.router.push({ path: use.path, query: { sessionId: unseen } });
  await vi.waitFor(() => expect(suite.reads("history")).toHaveLength(2));
  expect(suite.app.get(".session-item.active .session-title").text()).toBe("Earlier chat");
  expect(suite.center().text()).not.toContain("Unlisted home chat");
  await suite.router.push({ path: use.path, query: { sessionId: denied } });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Reader cannot open this conversation"));
  release();
  await flushPromises();
  expect(suite.app.get(".session-item.active .session-title").text()).toBe("Earlier chat");
  expect(suite.center().text()).not.toContain("Unlisted home chat");
  expect(suite.reads("history")).toHaveLength(3);
  expect(suite.dispatches("chat.send")).toEqual([]);
});

it.each([
  { id: foreign, unseenTitle: "Private other app", message: /another application/i },
  { id: denied, unseenTitle: null, message: /Reader cannot open this conversation/ },
  { id: broken, unseenTitle: null, message: /Owner history unavailable/ },
])("does not bind or show an unadmitted session-only bookmark ($id)", async ({ id, unseenTitle, message }) => {
  // Element Plus groups repeated notifications, including ones left visible by the preceding mount.
  const previousMessages = new Map(Array.from(document.querySelectorAll(".el-message"), node => [node, node.textContent]));
  const suite = await mountConsumer({ sessionId: id });
  await vi.waitFor(() => expect(suite.reads("history")).toMatchObject([
    { inputs: { sessionTarget: { primaryKey: id } } },
  ]));
  await vi.waitFor(() => {
    const updated = Array.from(document.querySelectorAll(".el-message"))
      .filter(node => previousMessages.get(node) !== node.textContent);
    expect(updated.map(node => node.textContent).join(" ")).toMatch(message);
  });
  if (unseenTitle) expect(suite.center().text()).not.toContain(unseenTitle);
  await flushPromises();
  expect(suite.reads("history")).toHaveLength(1);
  expect(suite.reads("taskSnapshot")).toEqual([]);
  expect(suite.dispatches("chat.send")).toEqual([]);
});
