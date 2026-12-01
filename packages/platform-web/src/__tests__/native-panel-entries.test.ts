import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { productPanelResponseSchema } from "@ontomato/contracts/product-panels";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { installPlatform, nothingAt } from "../../../../apps/workbench/web/src/__tests__/panel-frame";
import NativeConversationPanel from "../pages/NativeConversationPanel.vue";
import { expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { defineComponent, h, shallowRef, type Component, type PropType } from "vue";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { useConversationDisplay } from "@ontomato/agent-shell-ui";
import { PanelHost, pilotPageKey, platformPageAccessKey } from "@ontomato/platform-shell";
import { BusinessWorkbench } from "@ontomato/workbench-ui/features/workbench";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../workbench-ui/src/app/ontology-service";
import type { PanelHumanOperationPreparation } from "@ontomato/contracts/panel-agent";
import type { ProductPanelLiveReadItem } from "@ontomato/contracts/panel-host";
import ElementPlus, { ElMessageBox } from "element-plus";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import type { ApplicationOpenResponse, ApplicationPanelUse } from "@ontomato/contracts/product-panels";
import { resetApplicationCatalog, useApplicationCatalog } from "../catalog";
import { serveOpenedEntry, servePanelEntries } from "../panel-entries";
import { pilotPageResolver } from "../pilot-pages";
import { workbenchPages } from "../workbench-routes";
import { BookOpen, Network } from "lucide-vue-next";
import { appDeclarations } from "../partition";
import { catalogPartition } from "../native-layouts";
import { catalogFixture, closedAccess, generatedNavigation } from "./fixtures";

/*
 * A native built-in application's panel entry in its own menu (big main's ruling, 2026-11-21): its native menu table
 * still places it, and where the table lists an address the application declares an entry at, the entry stands there —
 * named by its use relation, as a panel application's page is — instead of the native page it replaces. The rest of the
 * menu is the application's native pages, as before.
 *
 * What this rules out: a built-in application's entry that never reaches its menu because only panel applications'
 * entries are drawn, and an entry that moves its page to another place in the menu.
 */

const t = (key: string) => key;
const access = closedAccess(["ontology-modeling", "business-knowledge"]);
const legacyRenderers = {
  ontology: {
    sections: [
      { key: "ontology:facts", titleKey: "platform.layers.facts", paths: ["/ontology/playground", "/ontology/objects", "/ontology/knowledge"] },
    ],
  },
};

function legacyOntologyPages(catalog: ReturnType<typeof catalogFixture>) {
  const apps = appDeclarations(generatedNavigation(), access, catalogPartition(catalog, "en", legacyRenderers), t);
  return apps.find((app) => app.id === "ontology")!.groups!.flatMap((group) => group.pages.map((page) => ({ id: page.id, label: page.label })));
}

it("stands a built-in application's named entry where its menu table lists the address, by the entry's name", () => {
  const before = legacyOntologyPages(catalogFixture());
  const knowledgeAt = before.findIndex((page) => page.id === "/ontology/knowledge");
  expect(knowledgeAt).toBeGreaterThanOrEqual(0);

  const catalog = catalogFixture().map((app) => app.id !== "ontology" ? app : {
    ...app,
    panelUses: [
      ...(app.panelUses ?? []).filter((use) => use.path !== "/ontology/knowledge"),
      {
        id: "use-knowledge", pageKey: "ontology-knowledge", panelId: "builtin-knowledge", path: "/ontology/knowledge",
        names: { en: "Custom knowledge" },
      },
    ],
  });
  const after = legacyOntologyPages(catalog);
  // The same place, the entry's own name; every other page as it was.
  expect(after.map((page) => page.id)).toEqual(before.map((page) => page.id));
  expect(after[knowledgeAt]).toEqual({ id: "/ontology/knowledge", label: "Custom knowledge" });
  expect(after.filter((_, index) => index !== knowledgeAt)).toEqual(before.filter((_, index) => index !== knowledgeAt));
});

it("draws an entry's row with the look of the native page it replaced: the listed page's, else its navigation row's", () => {
  const catalog = catalogFixture().map((app) => app.id !== "ontology" ? app : {
    ...app,
    panelUses: [
      ...(app.panelUses ?? []).filter((use) => use.path !== "/ontology/knowledge"),
      {
        id: "use-knowledge", pageKey: "ontology-knowledge", panelId: "builtin-knowledge", path: "/ontology/knowledge",
        names: { en: "Business knowledge" },
      },
    ],
  });
  const row = (navigation: ReturnType<typeof generatedNavigation>) => appDeclarations(navigation, access, catalogPartition(catalog, "en", legacyRenderers), t)
    .find((app) => app.id === "ontology")!.groups!.flatMap((group) => group.pages).find((page) => page.id === "/ontology/knowledge")!;
  const navigation = generatedNavigation();
  const pageGone = { ...navigation, pages: navigation.pages.filter((page) => page.path !== "/ontology/knowledge") };

  // The navigation still lists the page there: its icon stays on the row.
  expect(row(navigation)).toMatchObject({ label: "Business knowledge", icon: BookOpen });
  // The page is gone: the row the navigation declares for the entry.
  expect(row({ ...pageGone, entries: [{ path: "/ontology/knowledge", icon: Network }] }))
    .toMatchObject({ icon: Network });
  expect(row(pageGone)).toMatchObject({ icon: "pages" });
});

it("drives ontology manager from its own catalog entries without a native-layouts table", () => {
  const catalog = catalogFixture().map((app) => app.id !== "ontology" ? app : {
    ...app,
    panelUses: [{
      id: "ontology-members", pageKey: "ontology-members", panelId: "builtin-product-governance-members",
      path: "/ontology/members", icon: "users", groupKey: "governance",
      names: { en: "Members" },
    }],
  });
  const ontology = appDeclarations(generatedNavigation(), closedAccess([]), catalogPartition(catalog, "en"), t)
    .find((app) => app.id === "ontology")!;
  expect(ontology.framePanelId).toBe("builtin-product-ontology-frame");
  expect(ontology.groups).toEqual([]);
  expect(ontology.home).toBe("/ontology/members");
});

const chatUse: ApplicationPanelUse = {
  id: "agents", pageKey: "agents", names: { en: "Agent platform" },
  path: platformRoutes.chat.path, panelId: "builtin-product-agents-conversation", pageComposer: "none",
};

it("binds the existing agents home to conversation content without changing the reader's entry", () => {
  const app = catalogFixture().find(app => app.id === "agents")!;
  const home = app.panelUses!.filter(use => use.path === platformRoutes.chat.path || use.id === "agents");
  expect(home).toHaveLength(1);
  expect(home[0]).toMatchObject(chatUse);
});

it("keeps the native chat route when its admitted panel entry or the warm catalogue is served", () => {
  const component = { render: () => null };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { ...platformRoutes.layout, component, children: workbenchPages(component) },
  ] });
  const address = platformRoutes.chat.path + "?prefill=draft";
  const native = router.resolve(address).matched.at(-1);
  const opened = { applicationId: "agents", use: chatUse, allowStandalone: false,
    menu: { singleEntry: true, names: chatUse.names, groups: [], panelUses: [chatUse] }, content: null, frame: null };
  serveOpenedEntry(router, opened);
  expect(router.getRoutes().filter(record => record.path === chatUse.path)).toEqual([native]);
  expect(router.resolve(address).name).toBe(platformRoutes.chat.name);
  try {
    useApplicationCatalog().applications.value = catalogFixture().map(app => app.id === "agents" ? { ...app, panelUses: [chatUse] } : app);
    servePanelEntries(router);
    expect(router.getRoutes().filter(record => record.path === chatUse.path)).toEqual([native]);
  } finally {
    resetApplicationCatalog();
  }
});

it("does not open chat as its own paired page when the agents catalogue exposes its panel", () => {
  try {
    useApplicationCatalog().applications.value = catalogFixture().map(app => app.id === "agents" ? { ...app, panelUses: [chatUse] } : app);
    expect(pilotPageResolver(vi.fn())(chatUse.path + "?sessionId=example")).toBeNull();
  } finally {
    resetApplicationCatalog();
  }
});

it("mounts the chat panel from the navigation's admitted content without reopening the entry", async () => {
  const native = defineComponent({
    props: { conversationPanel: { type: Object as PropType<Component>, required: true } },
    setup(props) {
      const display = useConversationDisplay({
        features: () => [], context: page => ({ url: page.address, label: "", selection: [] }),
        leave: { leaves: () => false, confirm: async () => true },
      });
      const feed = { notices: shallowRef(null), stream: null };
      return () => h(props.conversationPanel, { display, feed, chat: {} });
    },
  });
  const router = createRouter({ history: createMemoryHistory(), routes: workbenchPages(native) });
  const panel = {
    id: chatUse.panelId, name: "Chat", description: "", revision: 1, visibility: "platform" as const, editable: false as const,
    domainId: null, ownerId: null, createdAt: "", updatedAt: "",
    manifest: { state: {}, members: {} }, content: { html: '<div id="app"></div>', module: "" },
  };
  const opened: ApplicationOpenResponse = {
    applicationId: "agents", use: chatUse, menu: { singleEntry: true, names: chatUse.names, groups: [], panelUses: [chatUse] },
    allowStandalone: false, content: { panel }, frame: null,
  };
  router.beforeEach(to => { to.meta.openedPanelEntry = opened; });
  await router.push("/agents/chat?prefill=hello");
  const app = mount(RouterView, { global: {
    plugins: [router, createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false })],
    stubs: { PanelHost: true },
  } });
  try {
    const host = await vi.waitFor(() => app.getComponent(PanelHost));
    const source = await host.props("port").source();
    expect(source).toMatchObject({ kind: "registered", applicationId: "agents", use: chatUse, panel });
    expect(host.props("shown")).toBe(true);
    host.vm.$emit("withdrawn");
    await vi.waitFor(() => expect(app.findComponent(PanelHost).exists()).toBe(false));
  } finally {
    app.unmount();
  }
});

async function conversationFixture(wholeWorkbench = false) {
  const date = "2026-11-30T00:00:00Z";
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  function readContent(name: string) {
    const directory = join(__dirname, "../../../workbench-ui/resources/builtin-panels", name);
    const read = (file: string) => readFileSync(join(directory, file), "utf8");
    const { id, input } = JSON.parse(read("registration.json")).panels[0];
    const panel = { ...input, ...JSON.parse(read("panel.json")), ...metadata,
      id, visibility: "platform", content: { html: read("panel.html"), module: read("panel.mjs") } };
    const projections = Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
      .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }]));
    return productPanelResponseSchema.parse({ panel, projections });
  }
  const content = readContent("agents-conversation");
  const picker = readContent("agents-picker");
  const chat = content.projections?.["builtin-product-agents-conversation-chat"];
  if (chat?.status !== "ready") throw new Error("Missing registered conversation projection");
  const opened: ApplicationOpenResponse = { applicationId: "agents", use: chatUse, content, frame: null, allowStandalone: false,
    menu: { names: chatUse.names, groups: [], singleEntry: true, panelUses: [chatUse] } };
  const agent = { className: "platform:AgentDefinition", primaryKey: randomUUID() };
  const session = { className: "platform:AgentSession", primaryKey: randomUUID() };
  const queuedRunId = randomUUID();
  const prefill = "Review these figures";
  const router = createRouter({ history: createMemoryHistory(), routes: workbenchPages(BusinessWorkbench) });
  router.beforeEach(to => { to.meta.openedPanelEntry = opened; });
  await router.push({ path: chatUse.path, query: wholeWorkbench ? { agentId: agent.primaryKey, prefill } : {} });
  const acceptedInputs: { id: string; runId: string; messageSeq: number; contextSeq: number;
    message: { role: "user"; content: string; timestamp: number } }[] = [];
  let queued = !wholeWorkbench;
  const tasks = () => ({ sessionId: session.primaryKey, tasks: [],
    queuedRuns: queued ? [{ runId: queuedRunId, inputIds: [] }] : [], preparationFailures: [] });
  let publishTasks: (() => void) | undefined;
  const send = { confirmation: false, refusal: false, wait: Promise.resolve() };
  const descriptors = Object.fromEntries(Object.entries(chat.projection.operations as Record<string, {
    operation: { id: string }; target: { input: string };
  }>).map(([name, binding]) => [name, { kind: "action", effect: "write", batch: false,
    label: name, handlerRef: binding.operation.id, target: { source: "input", input: binding.target.input },
    inputSchema: { type: "object" }, resultSchema: { type: "object" } }]));
  const preparations = new Map<string, PanelHumanOperationPreparation>();
  const messages = new Map<string, string>();
  const sent = installPlatform(async request => {
    if (request.path === "/api/workbench-appearance") return Response.json({ brand: { name: "Agents" } });
    if (request.path === "/api/assistant/agents") return Response.json({ agents: [
      { id: agent.primaryKey, name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents", kind: "regular" },
    ] });
    if (request.path === "/api/assistant/sessions") return Response.json({ sessions: [], nextCursor: null });
    if (request.path === "/api/assistant/sessions/status") return Response.json({ sessions: [] });
    if (request.path.startsWith("/api/panel-operation-settings/"))
      return Response.json({ rootSession: { providerId: "workbench", sessionId: session.primaryKey }, confirmBeforeExecute: true });
    if (request.path.endsWith("/feedback")) return Response.json({ feedback: [] });
    if (request.path === "/api/product-panels/read") {
      const body = request.body as { dataName?: string; operations?: boolean };
      const ready = (value: unknown) => Response.json({ status: "ready", value });
      if (body.operations) return ready(descriptors);
      if (body.dataName === "candidates" || body.dataName === "rows") return ready([{ ...agent, label: "Assistant", fields: {}, outputs: { kind: "regular", applicationId: "agents" } }]);
      if (body.dataName === "taskSnapshot") return ready(tasks());
      const runs = acceptedInputs.map(({ runId }) => ({ id: runId, status: "stopped", stopReason: "stop",
        createdAt: date, finishedAt: date, errorMessage: null, answerMessageId: null, workspaceCommit: null, process: [] }));
      const last = runs.at(-1);
      if (body.dataName === "history") return ready({
        session: { id: session.primaryKey, agentId: agent.primaryKey, applicationId: "agents", title: "Conversation",
          origin: "user", createdAt: date, updatedAt: date, latestRun: last ? { id: last.id, status: last.status, stopReason: last.stopReason } : null },
        messages: acceptedInputs, runs, pendingQuestions: [], latestRun: null,
        replyPosition: null,
        page: { olderCursor: null, nextCursor: null, throughCursor: session.primaryKey + ":" + acceptedInputs.length, messageSeq: acceptedInputs.length },
      });
    }
    if (request.path.startsWith("/api/product-projections/")) {
      const id = request.path.split("/").at(-1)!;
      const selected = content.projections?.[id] ?? picker.projections?.[id];
      if (selected?.status === "ready") return Response.json({ projection: selected.projection });
    }
    if (request.path === "/api/product-panels/nested") {
      expect(request.body).toEqual({ source: { kind: "registered", applicationId: "agents", useId: "agents" }, memberPath: [{ member: "agentPicker" }] });
      const { id, revision, content, manifest } = picker.panel;
      return Response.json({ panel: { id, revision, content, manifest }, projections: picker.projections });
    }
    if (request.path === "/api/product-panels/live-reads") {
      const { reads } = request.body as { reads: ProductPanelLiveReadItem[] };
      return new Response(new ReadableStream({ start(controller) {
        const index = reads.findIndex(read => read.dataName === "taskSnapshot");
        if (index < 0) return;
        expect(reads[index]!.inputs?.sessionTarget).toEqual(session);
        publishTasks = () => {
          const frame = { kind: "value", index, response: { status: "ready", value: tasks() } };
          controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n"));
        };
        publishTasks();
      } }), { headers: { "content-type": "text/event-stream" } });
    }
    if (request.path === "/api/panel-operations/intents") {
      const { operationId } = request.body as { operationId: string };
      const intentId = randomUUID();
      const prepared: PanelHumanOperationPreparation = { intentId, operationId, label: operationId,
        confirmation: operationId === "chat.send" && send.confirmation
          ? { kind: "impact", impact: { summary: "Send this message?", total: 1,
            objects: [{ target: { objectType: session.className, primaryKey: session.primaryKey }, label: "Conversation" }] } }
          : { kind: "none" } };
      preparations.set(intentId, prepared);
      if (operationId === "chat.send") messages.set(intentId, (request.body as { call: { input: { message: string } } }).call.input.message);
      return Response.json(prepared);
    }
    if (request.path.startsWith("/api/panel-operation-intents/")) return Response.json(preparations.get(request.path.split("/").at(-1)!));
    if (request.path.endsWith("/dispatch")) {
      const intentId = request.path.split("/").at(-2)!;
      const op = preparations.get(intentId)!.operationId;
      if (op === "chat.send") await send.wait;
      const messageId = randomUUID();
      const runId = randomUUID();
      if (op === "chat.send" && !send.refusal) {
        const seq = acceptedInputs.length + 1;
        acceptedInputs.push({ id: messageId, runId, messageSeq: seq, contextSeq: seq,
          message: { role: "user", content: messages.get(intentId)!, timestamp: seq } });
      }
      const data = op === "chat.createSession" ? { sessionId: session.primaryKey }
        : op === "chat.send" ? { sessionId: session.primaryKey, delivery: {
          messageId, runId, delivery: "run", status: "completed",
        } } : {};
      return Response.json({ kind: "dispatched", intentId, outcome: op === "chat.send" && send.refusal
        ? { kind: "refusal", code: "FORBIDDEN", message: "Message refused" }
        : { kind: "success", data } });
    }
    return nothingAt(request);
  }, router);
  return { router, content, agent, session, queuedRunId, sent, send, prefill, preparations,
    publishQueued(active: boolean) {
      if (!publishTasks) throw new Error("No mounted session task observer");
      queued = active;
      publishTasks();
    },
  };
}

it("invokes the four published operations on the mounted chat and reports its non-address state until release", async () => {
  const { router, content, agent, session, queuedRunId, sent } = await conversationFixture();
  const display = useConversationDisplay({ features: () => [], context: page => ({ url: page.address, label: "", selection: [] }),
    leave: { leaves: () => false, confirm: async () => true } });
  const ready = vi.fn();
  const state = vi.fn();
  const app = mount(NativeConversationPanel, {
    attachTo: document.body,
    props: { display, feed: { stream: null, notices: shallowRef(null) }, chat: {}, onReady: ready, onState: state },
    global: { plugins: [router, workbenchI18n()] },
  });
  let disposed = false;
  try {
    await vi.waitFor(() => expect(ready).toHaveBeenLastCalledWith(true));
    await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ busy: false, cancelRunId: null })));
    app.vm.applyState({ agentTarget: agent, sessionTarget: session });
    await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith(expect.objectContaining({
      status: "ready", busy: true, cancelRunId: queuedRunId, sessionId: session.primaryKey, sessionTarget: session, agentTarget: agent,
    })));
    const draft = "Please check these figures before sending.";
    expect(content.panel.manifest.state.draft).toMatchObject({ type: { kind: "scalar", type: "string" }, personal: false, deepLink: false });
    expect(content.panel.manifest.members.chat).toMatchObject({
      inputs: { draft: { state: "draft" } }, outputs: { draft: { state: "draft" } },
    });
    app.vm.applyState({ draft });
    await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ draft })));
    expect(router.currentRoute.value.fullPath).toBe(chatUse.path);
    expect(sent.filter(r => r.path === "/api/panel-operations/intents")).toEqual([]);

    const calls = [
      { name: "createSession", target: agent, input: {} },
      { name: "send", target: session, input: { message: "hello", presentationBinding: { viewId: randomUUID() } } },
      { name: "cancel", target: session, input: { runId: state.mock.lastCall![0].cancelRunId } },
      { name: "answer", target: session, input: { message: "yes", replyTo: randomUUID(), selectedOption: 1 } },
    ];
    const mountedHost = app.getComponent(PanelHost);
    await vi.waitFor(() => expect(mountedHost.vm.operations.map(operation => operation.id)).toEqual(
        expect.arrayContaining(calls.map(call => "chat." + call.name))));
    for (const { name, target, input } of calls) {
      await app.vm.invoke("chat." + name, input);
      expect(sent.filter(r => r.path === "/api/panel-operations/intents").at(-1)?.body).toMatchObject({
        applicationId: "agents", useId: "agents", operationId: "chat." + name,
        call: { target: { kind: "object", objectType: target.className, primaryKey: target.primaryKey }, input },
      });
    }
    expect(sent.filter(r => r.path.endsWith("/dispatch"))).toHaveLength(4);
    app.vm.applyState({ sessionTarget: null });
    await vi.waitFor(() => expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ busy: false, cancelRunId: null })));
    expect(router.currentRoute.value.fullPath).toBe(chatUse.path);
    app.unmount();
    disposed = true;
    expect(ready.mock.calls.flat()).toEqual([false, true, false]);
  } finally {
    if (!disposed) app.unmount();
    vi.restoreAllMocks();
    resetApplicationCatalog();
  }
});

async function openConversationWorkbench() {
  const fixture = await conversationFixture(true);
  const { router, sent, preparations, prefill } = fixture;
  const sidePage = defineComponent({ render: () => h("div", "Paired page") });
  const app = mount(defineComponent({
    setup: () => () => h(RouterView, {}, { default: ({ Component: page }: { Component: Component }) =>
      page && h(page, { defaultLogo: "", defaultBrandName: "Agents" }) }),
  }), { attachTo: document.body, global: {
    plugins: [router, workbenchI18n(), ElementPlus],
    provide: {
      [platformPageAccessKey as symbol]: () => true,
      [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
      [pilotPageKey as symbol]: () => (address: string) => address === "/dashboards"
        ? { id: "panel-application", instance: address, component: sidePage, props: {} } : null,
    },
  } });
  const prepared = (op: string) => sent.filter(r => r.path === "/api/panel-operations/intents"
    && (r.body as { operationId: string }).operationId === op);
  const dispatched = (op: string) => sent.filter(r => r.path.endsWith("/dispatch")
    && preparations.get(r.path.split("/").at(-2)!)?.operationId === op);
  await vi.waitFor(() => {
    expect(router.currentRoute.value.query.prefill).toBeUndefined();
    const box = app.get<HTMLTextAreaElement>(".native-conversation-panel textarea");
    expect(box.element.value).toBe(prefill);
  });
  const mounted = app.getComponent(NativeConversationPanel);
  expect(Object.keys(mounted.props("chat")).sort()).toEqual(["artifactActions", "artifactRenderers", "feedback", "pageLinks", "panelOperations"]);
  expect(prepared("chat.send")).toHaveLength(0);
  expect(router.currentRoute.value.fullPath).toBe(chatUse.path);
  const sendCentral = () => app.get(".native-conversation-panel .composer-button:not(.stop)").trigger("click");
  const close = () => {
    ElMessageBox.close();
    app.unmount();
    vi.restoreAllMocks();
    resetApplicationCatalog();
  };
  return { ...fixture, app, mounted, prepared, dispatched, sendCentral, close };
}

it("retains the new session and restores the prefill to the visible composer if its first send is refused", async () => {
  const { app, mounted, dispatched, prepared, prefill, sendCentral, send, session, close } = await openConversationWorkbench();
  let release!: () => void;
  try {
    send.refusal = true;
    send.wait = new Promise(resolve => { release = resolve; });
    await sendCentral();
    const box = () => app.get<HTMLTextAreaElement>(".native-conversation-panel textarea").element;
    await vi.waitFor(() => {
      expect(dispatched("chat.send")).toHaveLength(1);
      expect(box().value).toBe("");
    });
    release();
    await vi.waitFor(() => {
      expect(mounted.emitted("state")?.at(-1)?.[0]).toMatchObject({ draft: prefill, sessionId: session.primaryKey });
      expect(box().value).toBe(prefill);
    });
    expect(prepared("chat.createSession")).toHaveLength(1);
    expect(dispatched("chat.send")).toHaveLength(1);
  } finally {
    release?.();
    close();
  }
});

it.each([
  ["central", "refusal"], ["central", "decline"], ["floating", "refusal"], ["floating", "decline"],
] as const)("restores the draft in the same %s session textarea after %s", async (surface, mode) => {
  const { app, mounted, dispatched, prepared, sendCentral, send, close, router, prefill } = await openConversationWorkbench();
  let release!: () => void;
  try {
    await sendCentral();
    await vi.waitFor(() => expect(dispatched("chat.send")).toHaveLength(1));
    await vi.waitFor(() => expect(app.get(".native-conversation-panel .user-bubble:not(.pending)").text()).toBe(prefill));
    if (surface === "floating") await router.push({ path: chatUse.path, query: { page: "/dashboards" } });
    const region = surface === "floating" ? ".page-pane.paired.full .pane-dock" : ".native-conversation-panel";
    const box = await vi.waitFor(() => app.get<HTMLTextAreaElement>(region + " textarea"));
    const text = "Keep the edited draft here.";
    await box.setValue(text);
    await vi.waitFor(() => expect(mounted.emitted("state")?.at(-1)?.[0]).toMatchObject({ draft: text }));
    send.refusal = mode === "refusal";
    send.confirmation = mode === "decline";
    if (send.refusal) send.wait = new Promise(resolve => { release = resolve; });
    await app.get(region + " button[type=submit]").trigger("click");
    if (mode === "refusal") {
      await vi.waitFor(() => expect(dispatched("chat.send")).toHaveLength(2));
      expect(box.element.value).toBe("");
      release();
    } else {
      const decline = await vi.waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>(".el-message-box__btns button:not(.el-button--danger)");
        expect(button).not.toBeNull();
        return button!;
      });
      expect(box.element.value).toBe("");
      decline.click();
    }
    await vi.waitFor(() => {
      expect(mounted.emitted("state")?.at(-1)?.[0]).toMatchObject({ draft: text });
      expect(box.element.value).toBe(text);
    });
    expect(app.get(region + " textarea").element === box.element).toBe(true);
    expect(prepared("chat.createSession")).toHaveLength(1);
    expect(prepared("chat.send")).toHaveLength(2);
    expect(dispatched("chat.send")).toHaveLength(mode === "refusal" ? 2 : 1);
  } finally {
    release?.();
    close();
  }
});

it("stops exactly the selected run from the full paired page and removes Stop when the owner clears it", async () => {
  const { router, session, queuedRunId, sent, prepared, dispatched, publishQueued, sendCentral, app, mounted, close } = await openConversationWorkbench();
  try {
    await sendCentral();
    await vi.waitFor(() => expect(dispatched("chat.send")).toHaveLength(1));
    await router.push({ path: chatUse.path, query: { page: "/dashboards" } });
    const pane = await vi.waitFor(() => app.get(".page-pane.paired.full .pane-dock"));
    expect(app.getComponent(NativeConversationPanel).element === mounted.element).toBe(true);
    expect(mounted.isVisible()).toBe(false);
    expect(pane.find("button.stop").exists()).toBe(false);
    const state = () => mounted.emitted("state")?.at(-1)?.[0];
    await vi.waitFor(() => expect(state()).toMatchObject({ sessionId: session.primaryKey, cancelRunId: null, busy: false }));
    publishQueued(true);
    await vi.waitFor(() => {
      expect(state()).toMatchObject({ sessionId: session.primaryKey, cancelRunId: queuedRunId, busy: true });
      expect(pane.get("button.stop").isVisible()).toBe(true);
      expect(mounted.get("button.stop").isVisible()).toBe(false);
    });
    await pane.get("button.stop").trigger("click");
    await vi.waitFor(() => expect(dispatched("chat.cancel")).toHaveLength(1));
    expect(prepared("chat.cancel")).toHaveLength(1);
    expect(prepared("chat.cancel")[0]!.body).toMatchObject({
      applicationId: "agents", useId: "agents", operationId: "chat.cancel",
      call: { target: { kind: "object", objectType: session.className, primaryKey: session.primaryKey }, input: { runId: queuedRunId } },
    });
    publishQueued(false);
    await vi.waitFor(() => {
      expect(pane.find("button.stop").exists()).toBe(false);
      expect(state()).toMatchObject({ cancelRunId: null, busy: false });
    });
    const host = mounted.getComponent(PanelHost);
    expect(host.emitted("context")?.some(([context]) =>
      (context as { state?: { cancelRunId?: string } }).state?.cancelRunId === queuedRunId)).toBe(true);
    const addressStates = host.emitted("display-state")!;
    expect(addressStates.length).toBeGreaterThan(0);
    for (const [addressState] of addressStates) {
      for (const field of ["busy", "sessionTarget", "draft", "cancelRunId"]) expect(addressState).not.toHaveProperty(field);
    }
    expect(sent.filter(r => /^\/api\/assistant\/sessions\/[^/]+\/(history|tasks|runs)(?:\/|$)/.test(r.path))).toEqual([]);
    expect(mounted.emitted("ready")).toEqual([[false], [true]]);
    expect(router.currentRoute.value.query).toEqual({ page: "/dashboards" });
    expect(dispatched("chat.cancel")).toHaveLength(1);
  } finally {
    close();
  }
});
