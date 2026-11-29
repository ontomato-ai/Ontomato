import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mount } from "@vue/test-utils";
import ElementPlus from "element-plus";
import { afterEach, expect, vi } from "vitest";
import { defineComponent, h, onMounted, onUnmounted, type Component } from "vue";
import { createMemoryHistory, createRouter, RouterView, type LocationQueryRaw } from "vue-router";
import type { AgentHostAgent, AgentHostSession } from "@ontomato/contracts/agent-host";
import type { AgentSessionHistoryValue } from "@ontomato/contracts/agent-session-read-values";
import { AGENT_DEFINITION, AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import type { PanelHumanOperationPreparation } from "@ontomato/contracts/panel-agent";
import { productPanelReadRequestSchema, type ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import { isApplicationPanelUse, productPanelResponseSchema, type ApplicationOpenResponse, type ApplicationPanelUse } from "@ontomato/contracts/product-panels";
import { pilotPageKey, platformPageAccessKey } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { installPlatform, nothingAt } from "../../../../../../apps/workbench/web/src/__tests__/panel-frame";
import { resetApplicationCatalog } from "../../../../../platform-web/src/catalog";
import NativeConversationPanel from "../../../../../platform-web/src/pages/NativeConversationPanel.vue";
import { workbenchPages } from "../../../../../platform-web/src/workbench-routes";
import { workbenchApplications } from "../../../../../workbench-server/src/services/applications/builtins";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../app/ontology-service";
import { workbenchI18n } from "../../../i18n";
import BusinessWorkbench from "../components/BusinessWorkbench.vue";

const date = "2026-11-30T00:00:00.000Z";
const path = platformRoutes.chat.path;
const declaredUse = workbenchApplications.find(app => app.id === "agents")?.declaration.panelUses?.find(entry => entry.id === "agents");
if (!declaredUse || !isApplicationPanelUse(declaredUse)) throw new Error("The native agents entry has no registered conversation use");
const use: ApplicationPanelUse = declaredUse;

export const sales: AgentHostAgent = { id: "11111111-1111-4111-8111-111111111111",
  name: "Sales", description: "", icon: null, enabled: true, applicationId: "agents", kind: "regular" };
export const retired: AgentHostAgent = { ...sales, id: "22222222-2222-4222-8222-222222222222", enabled: false, name: "Retired", kind: undefined };
export const analyst: AgentHostAgent = { ...sales, id: "55555555-5555-4555-8555-555555555555", name: "Analyst", kind: "test-agent" };
export const dashboard = "/dashboards?dashboardId=board-a";
export const otherBoard = "/dashboards?dashboardId=board-b";

export function sessionRow(agentId = sales.id, title = "Held conversation", applicationId = "agents", id = randomUUID()): AgentHostSession {
  return { id, agentId, applicationId, title, origin: "user", createdAt: date, updatedAt: date, latestRun: null };
}

export function remember(row: AgentHostSession) {
  sessionStorage.setItem("ontomato.workbench.conversation", JSON.stringify({ agentId: row.agentId, sessionId: row.id }));
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export function directoryValue(agents: readonly AgentHostAgent[]): ProductPanelReadResponse {
  return { status: "ready", value: agents.filter(agent => agent.enabled).map(agent => ({
    className: AGENT_DEFINITION, primaryKey: agent.id, label: agent.name, fields: {},
    outputs: { applicationId: agent.applicationId ?? "agents", ...(agent.kind && { kind: agent.kind }) },
  })) };
}

function registeredContent(name = "agents-conversation") {
  const directory = join(__dirname, "../../../../resources/builtin-panels", name);
  const read = (name: string) => readFileSync(join(directory, name), "utf8");
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const { id, input } = JSON.parse(read("registration.json")).panels[0];
  const panel = { ...input, ...JSON.parse(read("panel.json")), ...metadata,
    id, visibility: "platform", content: { html: read("panel.html"), module: read("panel.mjs") } };
  const projections = Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
    .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }]));
  return productPanelResponseSchema.parse({ panel, projections });
}

function eventStream(first?: unknown) {
  return new Response(new ReadableStream({ start(controller) {
    if (first) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(first)}\n\n`));
  } }), { headers: { "content-type": "text/event-stream" } });
}

const disposals = new Set<() => void>();
afterEach(() => {
  for (const dispose of disposals) dispose();
  disposals.clear();
  resetApplicationCatalog();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

type OperationCall = { operationId: string; call: { target: { objectType: string; primaryKey: string }; input: { message?: string } } };
type Options = {
  query?: LocationQueryRaw;
  sessions?: AgentHostSession[];
  visibleRows?: AgentHostSession[];
  historyWait?: Map<string, Promise<void>>;
  directory?: () => ProductPanelReadResponse | Promise<ProductPanelReadResponse>;
  listWait?: Promise<void>;
  fromDashboard?: boolean;
};

export async function mountRegisteredConsumer(options: Options = {}) {
  const content = registeredContent();
  const picker = registeredContent("agents-picker");
  const opened: ApplicationOpenResponse = { applicationId: "agents", use, content, frame: null, allowStandalone: false,
    menu: { names: use.names, singleEntry: true, groups: [], panelUses: [use] } };
  const entry = { render: () => null };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    ...workbenchPages(BusinessWorkbench), { ...platformRoutes.dashboards, component: entry },
  ] });
  router.beforeEach(to => { if (to.path === path) to.meta.openedPanelEntry = opened; });
  const arrive = (query: LocationQueryRaw) => router.push({ path, query });
  if (options.fromDashboard) await router.push(dashboard);
  else await arrive(options.query ?? {});
  const chat = content.projections?.["builtin-product-agents-conversation-chat"];
  if (chat?.status !== "ready") throw new Error("The registered conversation projection is unavailable");
  const descriptors = Object.fromEntries(Object.entries(chat.projection.operations ?? {}).map(([name, binding]) => [name, {
    kind: "action", effect: "write", batch: false, label: name, handlerRef: binding.operation.id,
    target: { source: "input", input: binding.target && "input" in binding.target ? binding.target.input : "" },
    inputSchema: { type: "object" }, resultSchema: { type: "object" },
  }]));
  const sessions = new Map((options.sessions ?? []).map(session => [session.id, session]));
  const recent = [...(options.visibleRows ?? options.sessions ?? [])];
  const messages = new Map<string, AgentSessionHistoryValue["messages"]>();
  for (const session of sessions.values()) messages.set(session.id, [{
    id: randomUUID(), runId: null, messageSeq: 1, contextSeq: null,
    message: { role: "user", content: session.title, timestamp: 1 },
  }]);
  const intentMap = new Map<string, OperationCall>();
  const created: AgentHostSession[] = [];
  type MemberDatum = Extract<ReturnType<typeof productPanelReadRequestSchema.parse>, { dataName: string }>;
  const panelReads: MemberDatum[] = [];
  const directory = () => options.directory?.() ?? directoryValue([sales, retired, analyst]);
  const sent = installPlatform(async request => {
    const value = (data: unknown) => Response.json({ status: "ready", value: data });
    if (request.path === "/api/workbench-appearance") return Response.json({ brand: { name: "Agents" } });
    if (request.path === "/api/assistant/agents") {
      const result = await directory();
      if (result.status === "error") return Response.json({ error: { code: "UNAVAILABLE", message: result.message } }, { status: 503 });
      const ids = result.status === "ready" && Array.isArray(result.value)
        ? new Set(result.value.map(item => (item as { primaryKey: string }).primaryKey)) : new Set();
      return Response.json({ agents: [sales, retired, analyst].filter(agent => ids.has(agent.id)) });
    }
    if (request.path === "/api/assistant/sessions") {
      await options.listWait;
      const agentId = new URLSearchParams(request.search).get("agentId");
      return Response.json({ sessions: recent.filter(row => !agentId || row.agentId === agentId), nextCursor: null });
    }
    if (request.path === "/api/assistant/sessions/status") return Response.json({ sessions: [] });
    if (request.path === "/api/assistant/sessions/run-events") return eventStream({ type: "ready", connectionId: randomUUID() });
    if (request.path.startsWith("/api/panel-operation-settings/") || request.path.endsWith("/feedback")) return Response.json({ feedback: [] });
    if (request.path.startsWith("/api/product-projections/")) {
      const id = request.path.split("/").at(-1)!;
      const projection = content.projections?.[id] ?? picker.projections?.[id];
      if (projection?.status === "ready") return Response.json({ projection: projection.projection });
    }
    if (request.path === "/api/product-panels/nested") {
      expect(request.body).toEqual({ source: { kind: "registered", applicationId: "agents", useId: "agents" }, memberPath: [{ member: "agentPicker" }] });
      const { id, revision, content, manifest } = picker.panel;
      return Response.json({ panel: { id, revision, content, manifest }, projections: picker.projections });
    }
    if (request.path === "/api/product-panels/read") {
      const body = productPanelReadRequestSchema.parse(request.body);
      if ("operations" in body && body.operations) return value(descriptors);
      if (!("dataName" in body)) return nothingAt(request);
      panelReads.push(body);
      const sessionId = (body.inputs?.sessionTarget as { primaryKey?: string } | undefined)?.primaryKey;
      if (body.dataName === "candidates" || body.dataName === "rows") return Response.json(await directory());
      if (body.dataName === "taskSnapshot") return value({ sessionId, tasks: [], queuedRuns: [], preparationFailures: [] });
      if (body.dataName === "history" && sessionId) {
        await options.historyWait?.get(sessionId);
        const session = sessions.get(sessionId);
        if (!session) return Response.json({ status: "forbidden", reason: "Reader cannot open this conversation" });
        const rows = messages.get(sessionId) ?? [];
        return value({
          session, messages: rows, runs: [], pendingQuestions: [], latestRun: null,
          replyPosition: null,
          page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:${rows.length}`, messageSeq: rows.length },
        });
      }
    }
    if (request.path === "/api/product-panels/live-reads") return eventStream();
    if (request.path === "/api/panel-operations/intents") {
      const call = request.body as OperationCall;
      const intentId = randomUUID();
      intentMap.set(intentId, call);
      const prepared: PanelHumanOperationPreparation = { intentId, operationId: call.operationId,
        label: call.operationId, confirmation: { kind: "none" } };
      return Response.json(prepared);
    }
    if (request.path.endsWith("/dispatch")) {
      const intentId = request.path.split("/").at(-2)!;
      const { operationId, call } = intentMap.get(intentId)!;
      if (operationId === "chat.createSession") {
        const row = sessionRow(call.target.primaryKey, "");
        sessions.set(row.id, row);
        recent.push(row);
        created.push(row);
        return Response.json({ kind: "dispatched", intentId, outcome: { kind: "success", data: { sessionId: row.id } } });
      }
      if (operationId === "chat.send") {
        const sessionId = call.target.primaryKey;
        const row = sessions.get(sessionId)!;
        const messageId = randomUUID(), runId = randomUUID();
        const content = call.input.message!;
        const prior = messages.get(sessionId) ?? [];
        messages.set(row.id, [...prior, { id: messageId, runId, messageSeq: prior.length + 1, contextSeq: prior.length + 1,
          message: { role: "user", content, timestamp: prior.length + 1 } }]);
        return Response.json({ kind: "dispatched", intentId, outcome: { kind: "success", data: {
          sessionId, delivery: { messageId, runId, delivery: "run", status: "completed" },
        } } });
      }
    }
    if (request.path.startsWith("/api/panel-operation-intents/")) {
      const intentId = request.path.split("/").at(-1)!;
      const requestInput = intentMap.get(intentId);
      if (requestInput) return Response.json({ intentId, operationId: requestInput.operationId, label: requestInput.operationId,
        confirmation: { kind: "none" } });
    }
    return nothingAt(request);
  }, router);
  const pageMounts: string[] = [];
  const pageUnmounts: string[] = [];
  const board = defineComponent({
    props: { address: { type: String, required: true } },
    emits: ["context"],
    setup(props, { emit }) {
      onMounted(() => {
        pageMounts.push(props.address);
        emit("context", { url: props.address, label: "Sales dashboard", selection: [] });
      });
      onUnmounted(() => { pageUnmounts.push(props.address); });
      return () => h("div", { "data-paired-dashboard": props.address }, "Mounted sales dashboard");
    },
  });
  const app = mount(defineComponent({
    setup: () => () => h(RouterView, {}, {
      default: ({ Component: view }: { Component: Component }) => view && h(view, { defaultLogo: "", defaultBrandName: "Agents" }),
    }),
  }), { attachTo: document.body, global: {
    plugins: [router, workbenchI18n(), ElementPlus],
    provide: {
      [platformPageAccessKey as symbol]: () => true,
      [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
      [pilotPageKey as symbol]: () => (address: string) => address.split("?")[0] === platformRoutes.dashboards.path
        ? { id: "panel-application", instance: platformRoutes.dashboards.path, component: board, props: { address } } : null,
    },
  } });
  disposals.add(() => app.unmount());
  if (options.fromDashboard && options.query) await arrive(options.query);
  const center = () => app.get(".native-conversation-panel");
  const input = () => center().get<HTMLTextAreaElement>("textarea");
  const operations = (name: string) => [...intentMap.values()].filter(action => action.operationId === "chat." + name);
  const reads = (name: string) => panelReads.filter(read => read.dataName === name || name === "candidates" && read.dataName === "rows");
  const directoryReads = () => reads("candidates").length + sent.filter(req => req.path === "/api/assistant/agents").length;
  const publicState = () => app.getComponent(NativeConversationPanel)
    .emitted<{ agentTarget?: { primaryKey: string }; status?: string; draft?: string; sessionId?: string }[]>("state")?.at(-1)?.[0];
  const selectedAgent = () => publicState()?.agentTarget?.primaryKey;
  function trace() {
    return JSON.stringify({ state: publicState(), query: router.currentRoute.value.query,
      mutations: [...intentMap.values()].map(value => value.operationId), data: panelReads.map(value => value.dataName) });
  }
  return { publicState, trace, directoryReads, selectedAgent, app, router, arrive, sent, created, operations, reads, center, input, pageMounts, pageUnmounts };
}
