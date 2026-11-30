import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { shallowRef } from "vue";
import { PanelHost } from "@ontomato/platform-shell";
import type { AgentHostSessionRunFrame } from "@ontomato/contracts/agent-host";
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

async function mountDiagnosis(mode: "success" | "unavailable" | "refusal", options: {
  twoReplies?: boolean; duplicateButton?: boolean; confirmPageAction?: boolean;
} = {}) {
  const directory = join(__dirname, "../../../workbench-ui/resources/builtin-panels/agents-conversation");
  const read = (name: string) => readFileSync(join(directory, name), "utf8");
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const panel = { ...JSON.parse(read("registration.json")).panels[0].input, ...JSON.parse(read("panel.json")),
    ...metadata, id: "builtin-product-agents-conversation", visibility: "platform",
    content: { html: read("panel.html"), module: read("panel.mjs") } };
  if (options.duplicateButton) {
    panel.content.html = panel.content.html.replace(/<OperationButton\b[^>]*\/>/, "$&\n$&");
  }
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

  const [agentId, sessionId, runId, messageId, diagnosisId] = Array.from({ length: 5 }, () => randomUUID());
  const secondRun = randomUUID(), secondMessage = randomUUID();
  const session = { id: sessionId, agentId, applicationId: "agents", title: "Original conversation",
    createdAt: date, updatedAt: date, latestRun: { id: options.twoReplies ? secondRun : runId, status: "stopped", stopReason: "stop" } };
  const run = { id: runId, status: "stopped", stopReason: "stop", createdAt: date, finishedAt: date,
    errorMessage: null, answerMessageId: messageId, workspaceCommit: null, process: [] };
  const notices = shallowRef<AgentHostSessionRunFrame | null>(null);
  let showFirst = true;
  const preparation = { operationId: "chat.diagnoseTurn", label: title, confirmation: { kind: "none" } };
  const descriptor = { kind: "action", effect: "write", batch: false, label: title, handlerRef: DIAGNOSE_AGENT_SESSION_TURN,
    target: { source: "input", input: "sessionTarget" },
    inputSchema: { type: "object", properties: { runId: { type: "string", format: "uuid" } }, required: ["runId"] },
    resultSchema: { type: "object", properties: { sessionId: { type: "string", format: "uuid" } }, required: ["sessionId"] },
    ...(mode === "unavailable" && { unavailable: { code: "FORBIDDEN", reason: refusal } }) };
  const preparations = new Map<string, typeof preparation>();
  const requestedRuns = new Map<string, string>();
  let ownerReason = refusal;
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
        session, runs: [{ ...run, answerMessageId: showFirst ? messageId : null },
          ...(options.twoReplies ? [{ ...run, id: secondRun, answerMessageId: secondMessage }] : [])], latestRun: null, pendingQuestions: [],
        messages: [{ id: messageId, runId, messageSeq: 1, contextSeq: 1, message: {
          role: "assistant", content: [{ type: "text", text: showFirst ? responseText : "" }], stopReason: "stop", timestamp: 1,
        } }, ...(options.twoReplies ? [{ id: secondMessage, runId: secondRun, messageSeq: 2, contextSeq: 2, message: {
          role: "assistant", content: [{ type: "text", text: "Second answer" }], stopReason: "stop", timestamp: 2,
        } }] : [])],
        replyPosition: null,
        page: { olderCursor: null, nextCursor: null, throughCursor: sessionId + (showFirst ? ":1" : ":2"), messageSeq: options.twoReplies ? 2 : 1 },
      });
    }
    if (request.path === "/api/product-panels/live-reads")
      return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    if (request.path === "/api/panel-operations/intents") {
      const agent = (request.body as { agentRun?: unknown }).agentRun;
      const item = { ...preparation, intentId: randomUUID(), ...(agent ? (options.confirmPageAction
        ? { autoMode: false, questionId: randomUUID() } : { autoMode: true }) : {}) };
      requestedRuns.set(item.intentId, (request.body as { call: { input: { runId: string } } }).call.input.runId);
      preparations.set(item.intentId, item);
      return Response.json(item);
    }
    if (request.path.startsWith("/api/panel-operation-intents/"))
      return Response.json(preparations.get(request.path.split("/").at(-1)!));
    if (request.path.endsWith("/dispatch")) {
      await dispatchWait;
      const dispatchedId = request.path.split("/").at(-2)!;
      const requested = requestedRuns.get(dispatchedId);
      return Response.json({ kind: "dispatched", intentId: dispatchedId, outcome: requested !== runId && requested !== secondRun
        ? { kind: "refusal", code: "NOT_FOUND", message: "Run not found" } : mode === "refusal"
        ? { kind: "refusal", code: "FORBIDDEN", message: ownerReason }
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
    props: { display, feed: { stream: null, notices }, chat: { feedback }, onReady: ready },
  });
  disposals.add(() => { finish(); app.unmount(); });

  await vi.waitFor(() => expect(ready).toHaveBeenLastCalledWith(true));
  await app.vm.applyState({ agentTarget: { className: AGENT_DEFINITION, primaryKey: agentId },
    sessionTarget: { className: AGENT_SESSION, primaryKey: sessionId } });
  await vi.waitFor(() => expect(app.text()).toContain(responseText));
  const button = () => app.find<HTMLButtonElement>(`button[aria-label="${title}"]`);
  const intents = () => sent.filter(request => request.path === "/api/panel-operations/intents");
  return { app, button, intents, sent, router, path, diagnosisPath, diagnosisId, sessionId, runId, secondRun, finish,
    refuse(message: string) { ownerReason = message; },
    removeFirstAction() {
      showFirst = false;
      notices.value = { type: "run_stopped", sessionId, runId: secondRun };
    },
  };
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

it.each([
  ["unique", true], ["absent", false], ["ambiguous", false],
] as const)("routes the page action receipt with %s reply-button matching", async (match, inline) => {
  const chat = await mountDiagnosis("refusal", { twoReplies: true, duplicateButton: match === "ambiguous", confirmPageAction: true });
  const host = chat.app.getComponent(PanelHost).vm;
  const buttons = () => chat.app.findAll<HTMLButtonElement>(`button[aria-label="${title}"]`);
  const alerts = () => chat.app.findAll('[role="alert"]').map(alert => alert.text());
  const count = match === "ambiguous" ? 4 : 2;
  await vi.waitFor(() => expect(buttons()).toHaveLength(count));
  expect(host.operations.filter(operation => operation.id === "chat.diagnoseTurn")).toHaveLength(1);
  const [a, b] = buttons();
  const agentRun = { sessionId: randomUUID(), runId: randomUUID(), toolCallId: "diagnosis-test" };
  const target = { kind: "object" as const, objectType: AGENT_SESSION, primaryKey: chat.sessionId };
  const observed = () => host.snapshotMeta().entryInstances?.["chat.diagnoseTurn"];
  const act = (input: Record<string, string>, expectedEntryInstanceId = observed(), expectedTarget = target) =>
    host.executeAction({ operation: "chat.diagnoseTurn", agentRun, input, expectedEntryInstanceId, expectedTarget });
  const sentCalls = () => chat.intents().map(r => (r.body as { call: unknown }).call);
  const id = match === "absent" ? randomUUID() : chat.secondRun;
  const reason = match === "absent" ? "Run not found" : "Owner refused " + id;
  chat.finish();
  if (inline) {
    for (const [button, runId] of [[a!, chat.runId], [b!, chat.secondRun]] as const) {
      await button.trigger("click");
      await vi.waitFor(() => expect(button.element.closest(".sdk-operation-button")?.textContent).toContain(refusal));
      expect(sentCalls().at(-1)).toEqual({ target, input: { runId } });
    }
    expect(await act({})).toMatchObject({ ok: false, reason: "input_required" });
    expect(await act({ runId: id }, observed(), { ...target, primaryKey: randomUUID() })).toMatchObject({ ok: false, reason: "stale" });
    expect(sentCalls()).toHaveLength(2);
  }
  chat.refuse(reason);
  const before = observed();
  const result = await act({ runId: id });
  expect(sentCalls().at(-1)).toEqual({ target, input: { runId: id } });
  expect(result).toMatchObject({ ok: true, kind: "awaiting_confirmation" });
  if (!result.ok || result.kind !== "awaiting_confirmation") throw new Error("Expected owner confirmation");
  expect(alerts()).not.toContain(reason);
  const reply = await result.confirmation.dispatch();
  expect(reply).toMatchObject({ ok: false, message: reason, code: match === "absent" ? "NOT_FOUND" : "FORBIDDEN" });
  if (!inline) {
    expect(alerts()).not.toContain(reason);
    return;
  }
  expect(b!.element.closest(".sdk-operation-button")?.textContent).toContain(reason);
  expect(a!.element.closest(".sdk-operation-button")?.textContent).not.toContain(reason);
  chat.removeFirstAction();
  await vi.waitFor(() => expect(buttons()).toHaveLength(1));
  expect(buttons()[0]!.element).toBe(b!.element);
  expect(await act({ runId: id }, before)).toMatchObject({ ok: false, reason: "stale" });
  expect(sentCalls()).toHaveLength(3);
  await b!.trigger("click");
  await vi.waitFor(() => expect(sentCalls()).toHaveLength(4));
  expect(sentCalls().at(-1)).toEqual({ target, input: { runId: chat.secondRun } });
});

it.each(["unique", "absent", "ambiguous"] as const)("delivers confirmed success to the caller with %s reply-button matching", async match => {
  const chat = await mountDiagnosis("success", { twoReplies: true, duplicateButton: match === "ambiguous", confirmPageAction: true });
  const host = chat.app.getComponent(PanelHost).vm;
  const buttons = () => chat.app.findAll<HTMLButtonElement>(`button[aria-label="${title}"]`);
  await vi.waitFor(() => expect(buttons()).toHaveLength(match === "ambiguous" ? 4 : 2));
  const secondButton = buttons()[1]!.element;
  const runId = match === "absent" ? chat.runId : chat.secondRun;
  if (match === "absent") {
    chat.removeFirstAction();
    await vi.waitFor(() => expect(buttons()).toHaveLength(1));
  }
  const result = await host.executeAction({
    operation: "chat.diagnoseTurn", input: { runId },
    expectedTarget: { kind: "object", objectType: AGENT_SESSION, primaryKey: chat.sessionId },
    expectedEntryInstanceId: host.snapshotMeta().entryInstances?.["chat.diagnoseTurn"],
    agentRun: { sessionId: randomUUID(), runId: randomUUID(), toolCallId: "confirm-diagnosis" },
  });
  expect(result).toMatchObject({ ok: true, kind: "awaiting_confirmation" });
  if (!result.ok || result.kind !== "awaiting_confirmation") throw new Error("Expected owner confirmation");
  expect(chat.sent.filter(r => r.path.endsWith("/dispatch"))).toHaveLength(0);
  if (match === "unique") {
    // A disappears while B's own confirmation is open. The same B control still owns that confirmation.
    chat.removeFirstAction();
    await vi.waitFor(() => expect(buttons()).toHaveLength(1));
    expect(buttons()[0]!.element).toBe(secondButton);
    // Editing the composer changes another input of this member, but not the submitted operation, session or run.
    await chat.app.vm.applyState({ draft: "An unrelated unsent question" });
    await vi.waitFor(() => expect(chat.app.get("textarea").element.value).toBe("An unrelated unsent question"));
  }
  chat.finish();
  const receipt = await result.confirmation.dispatch();
  expect(receipt).toMatchObject({ ok: true, outcome: { kind: "success", data: { sessionId: chat.diagnosisId } } });
  expect(chat.sent.filter(r => r.path.endsWith("/dispatch"))).toHaveLength(1);
  if (match === "unique") await vi.waitFor(() => expect(chat.router.currentRoute.value.path).toBe(chat.diagnosisPath));
  else expect(chat.router.currentRoute.value.path).toBe(chat.path);
});
