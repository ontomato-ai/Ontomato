import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { shallowRef } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { useConversationDisplay, type ShellFeedbackPort } from "@ontomato/agent-shell-ui";
import { AGENT_DEFINITION, AGENT_SESSION, DIAGNOSE_AGENT_SESSION_TURN } from "@ontomato/contracts/platform-object-identifiers";
import { applicationPanelUseSchema, productPanelResponseSchema, type ApplicationOpenResponse } from "@ontomato/contracts/product-panels";
import { workbenchApplications } from "../../../workbench-server/src/services/applications/builtins";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { installPlatform, nothingAt } from "../../../../apps/workbench/web/src/__tests__/panel-frame";
import { resetApplicationCatalog } from "../catalog";
import NativeConversationPanel from "../pages/NativeConversationPanel.vue";

const date = "2026-11-30T00:00:00.000Z";
const title = "Diagnose this Turn";
const refusal = "Run is not available for diagnosis";
const responseText = "The answer from the original run.";
const disposals = new Set<() => void>();
afterEach(() => {
  for (const dispose of disposals) dispose();
  disposals.clear();
  resetApplicationCatalog();
  vi.restoreAllMocks();
});

async function mountDiagnosis(mode: "success" | "unavailable" | "refusal") {
  const directory = join(__dirname, "../../../workbench-ui/resources/builtin-panels/agents-conversation");
  const read = (name: string) => readFileSync(join(directory, name), "utf8");
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const panel = { ...JSON.parse(read("registration.json")).panels[0].input, ...JSON.parse(read("panel.json")),
    ...metadata, id: "builtin-product-agents-conversation", visibility: "platform",
    content: { html: read("panel.html"), module: read("panel.mjs") } };
  const projections = Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
    .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }]));
  const content = productPanelResponseSchema.parse({ panel, projections });
  const chat = content.projections?.["builtin-product-agents-conversation-chat"];
  if (chat?.status !== "ready") throw new Error("Missing registered conversation");
  expect(chat.projection.operations?.diagnoseTurn).toEqual({
    operation: { kind: "PlatformOperation", id: DIAGNOSE_AGENT_SESSION_TURN }, target: { input: "sessionTarget" },
  });
  const usesOf = (appId: string) => workbenchApplications.find(app => app.id === appId)!.declaration.panelUses!;
  const use = applicationPanelUseSchema.parse(usesOf("agents").find(entry => entry.id === "agents"));
  const path = use.path;
  const diagnosisPath = usesOf("operations").find(entry => entry.id === "ops-diagnosis")!.path;
  const opened: ApplicationOpenResponse = { applicationId: "agents", use, content, frame: null, allowStandalone: false,
    menu: { names: use.names, singleEntry: true, groups: [], panelUses: [use] } };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path, component: { render: () => null } }, { path: diagnosisPath, component: { render: () => null } },
  ] });
  router.beforeEach((route) => { if (route.path === path) route.meta.openedPanelEntry = opened; });
  await router.push(path);

  const [agentId, sessionId, runId, messageId, diagnosisId, intentId] = Array.from({ length: 6 }, () => randomUUID());
  const session = { id: sessionId, agentId, applicationId: "agents", title: "Original conversation",
    createdAt: date, updatedAt: date, latestRun: { id: runId, status: "stopped", stopReason: "stop" } };
  const run = { id: runId, status: "stopped", stopReason: "stop", createdAt: date, finishedAt: date,
    errorMessage: null, answerMessageId: messageId, workspaceCommit: null, process: [] };
  const preparation = { intentId, operationId: "chat.diagnoseTurn", label: title, confirmation: { kind: "none" } };
  const descriptor = { kind: "action", effect: "write", batch: false, label: title, handlerRef: DIAGNOSE_AGENT_SESSION_TURN,
    target: { source: "input", input: "sessionTarget" },
    inputSchema: { type: "object", properties: { runId: { type: "string", format: "uuid" } }, required: ["runId"] },
    resultSchema: { type: "object", properties: { sessionId: { type: "string", format: "uuid" } }, required: ["sessionId"] },
    ...(mode === "unavailable" && { unavailable: { code: "FORBIDDEN", reason: refusal } }) };
  let finish!: () => void;
  const dispatchWait = new Promise<void>(resolve => { finish = resolve; });
  const sent = installPlatform(async request => {
    const value = (data: unknown) => Response.json({ status: "ready", value: data });
    if (request.path.startsWith("/api/product-projections/")) return Response.json({ projection: chat.projection });
    if (request.path === "/api/product-panels/read") {
      const body = request.body as { operations?: boolean; dataName?: string };
      if (body.operations) return value({ diagnoseTurn: descriptor });
      if (body.dataName === "candidates") return value([
        { className: AGENT_DEFINITION, primaryKey: agentId, label: "Assistant", fields: {}, outputs: { applicationId: "agents", kind: "regular" } },
      ]);
      if (body.dataName === "taskSnapshot") return value({ sessionId, tasks: [], queuedRuns: [], preparationFailures: [] });
      if (body.dataName === "history") return value({
        session, runs: [run], latestRun: null, pendingQuestions: [],
        messages: [{ id: messageId, runId, messageSeq: 1, contextSeq: 1, message: {
          role: "assistant", content: [{ type: "text", text: responseText }], stopReason: "stop", timestamp: 1,
        } }],
        replyPosition: null,
        page: { olderCursor: null, nextCursor: null, throughCursor: sessionId + ":1", messageSeq: 1 },
      });
    }
    if (request.path === "/api/product-panels/live-reads")
      return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    if (request.path === "/api/panel-operations/intents" || request.path === `/api/panel-operation-intents/${intentId}`)
      return Response.json(preparation);
    if (request.path.endsWith("/dispatch")) {
      await dispatchWait;
      return Response.json({ kind: "dispatched", intentId, outcome: mode === "refusal"
        ? { kind: "refusal", code: "FORBIDDEN", message: refusal }
        : { kind: "success", data: { sessionId: diagnosisId }, created: { objectType: AGENT_SESSION, primaryKey: diagnosisId } } });
    }
    return nothingAt(request);
  }, router);
  const display = useConversationDisplay({ features: () => [], context: page => ({ url: page.address, label: "", selection: [] }),
    leave: { leaves: () => false, confirm: async () => true } });
  const ready = vi.fn();
  const feedback: ShellFeedbackPort = { read: async () => null, submit: async (_target, value) => value, remove: async () => {} };
  const app = mount(NativeConversationPanel, { attachTo: document.body,
    global: { plugins: [router, workbenchI18n()] },
    props: { display, feed: { stream: null, notices: shallowRef(null) }, chat: { feedback }, onReady: ready },
  });
  disposals.add(() => { finish(); app.unmount(); });

  await vi.waitFor(() => expect(ready).toHaveBeenLastCalledWith(true));
  await app.vm.applyState({ agentTarget: { className: AGENT_DEFINITION, primaryKey: agentId },
    sessionTarget: { className: AGENT_SESSION, primaryKey: sessionId } });
  await vi.waitFor(() => expect(app.text()).toContain(responseText));
  const button = () => app.find<HTMLButtonElement>(`button[aria-label="${title}"]`);
  const intents = () => sent.filter(request => request.path === "/api/panel-operations/intents");
  return { app, button, intents, sent, router, path, diagnosisPath, diagnosisId, sessionId, runId, finish };
}

it("dispatches the registered diagnosis for this reply once and navigates with only the new session ID", async () => {
  const chat = await mountDiagnosis("success");
  await vi.waitFor(() => expect(chat.button().exists()).toBe(true));
  expect(chat.button().attributes("title")).toBe(title);
  await chat.button().trigger("click");
  await vi.waitFor(() => expect(chat.sent.filter(call => call.path.endsWith("/dispatch"))).toHaveLength(1));
  expect(chat.button().element.disabled).toBe(true);
  expect(chat.router.currentRoute.value.path).toBe(chat.path);
  expect(chat.intents()).toHaveLength(1);
  expect(chat.intents()[0]?.body).toMatchObject({
    applicationId: "agents", useId: "agents", operationId: "chat.diagnoseTurn",
    call: { target: { kind: "object", objectType: AGENT_SESSION, primaryKey: chat.sessionId } },
  });
  expect((chat.intents()[0]?.body as { call: { input: unknown } }).call.input).toEqual({ runId: chat.runId });
  chat.finish();
  await vi.waitFor(() => expect(chat.router.currentRoute.value.path).toBe(chat.diagnosisPath));
  expect(chat.router.currentRoute.value.query).toEqual({ "frame.sessionId": chat.diagnosisId });
  expect(chat.sent.some(request => request.method === "POST" && request.path.startsWith("/api/assistant/sessions"))).toBe(false);
});

it("keeps the answer, copy and feedback available when the owner denies diagnosis", async () => {
  const chat = await mountDiagnosis("unavailable");
  expect(chat.button().exists()).toBe(false);
  expect(chat.app.find('button[aria-label="Copy"]').exists()).toBe(true);
  expect(chat.app.find('button[aria-label="Helpful"]').exists()).toBe(true);
  expect(chat.app.find('button[aria-label="Not helpful"]').exists()).toBe(true);
  expect(chat.intents()).toEqual([]);
  expect(chat.router.currentRoute.value.path).toBe(chat.path);
});

it("shows the registered refusal and leaves the reader on the original reply", async () => {
  const chat = await mountDiagnosis("refusal");
  await vi.waitFor(() => expect(chat.button().exists()).toBe(true));
  await chat.button().trigger("click");
  chat.finish();
  await vi.waitFor(() => expect(chat.app.text()).toContain(refusal));
  expect(chat.router.currentRoute.value.path).toBe(chat.path);
  expect(chat.app.text()).toContain(responseText);
});
