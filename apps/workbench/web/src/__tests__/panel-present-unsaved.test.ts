import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import ElementPlus from "element-plus";
import { createApp, defineComponent, h, type Component } from "vue";
import { createPinia } from "pinia";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { pageAdmissionKey, pilotPageKey, platformPageAccessKey } from "@ontomato/platform-shell";
import { AGENT_DEFINITION, AGENT_SESSION, TRIGGER } from "@ontomato/contracts/platform-object-types";
import { productPanelReadRequestSchema } from "@ontomato/contracts/panel-host";
import { isApplicationPanelUse, productPanelResponseSchema } from "@ontomato/contracts/product-panels";
import { agentSessionHistoryValueSchema } from "@ontomato/contracts/agent-session-read-values";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { BusinessWorkbench } from "@ontomato/workbench-ui/features/workbench";
import { installCatalogueEntryGuard } from "../../../../../packages/platform-web/src/entry-access";
import { resolveApplicationEntry } from "../../../../../packages/platform-web/src/panel-host";
import { pilotPageResolver } from "../../../../../packages/platform-web/src/pilot-pages";
import { workbenchPages } from "../../../../../packages/platform-web/src/workbench-routes";
import { workbenchApplications } from "../../../../../packages/workbench-server/src/services/applications/builtins";
import { APPLICATION_ENTRY_PATH, installPlatform, leaveFrame, liveFormScenario, panelUse, type Sent } from "./panel-frame";
import { presentationReceiptSchema, type PresentationFrame, type PresentationReceipt } from "@ontomato/contracts/agent-presentation";

const SESSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CONNECTION = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const date = "2026-11-30T00:00:00.000Z";
const agent = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents" };
vi.mock("../../../../../packages/workbench-ui/src/features/workbench/api", () => ({ getWorkbenchAppearance: async () => null }));
// The test browser has no SharedWorker. Keep the real client and SSE handling over the fixture's network.
vi.mock("../../../../../packages/workbench-ui/src/utils/browser-events", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../../packages/workbench-ui/src/utils/browser-events")>();
  const fetchWorkbench: typeof actual.fetchWorkbench = (base, path, init) =>
    path.startsWith("/assistant/sessions/run-events?")
      ? fetch(`${base}${path}`, init)
      : actual.fetchWorkbench(base, path, init);
  return { ...actual, fetchWorkbench };
});
vi.mock("@ontomato/foundation-ui/code", () => ({
  CodeEditor: defineComponent({
    props: { modelValue: String },
    emits: ["update:modelValue"],
    setup: (props, { emit }) => () => h("textarea", {
      value: props.modelValue,
      onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLTextAreaElement).value),
    }),
  }),
}));
const declaredChatUse = workbenchApplications.find(app => app.id === "agents")?.declaration.panelUses?.find(entry => entry.id === "agents");
if (!declaredChatUse || !isApplicationPanelUse(declaredChatUse)) throw new Error("The native chat route must have its registered use");
const chatUse = declaredChatUse;

function registeredContent(name: "agents-conversation" | "agents-picker") {
  const directory = join(__dirname, "../../../../../packages/workbench-ui/resources/builtin-panels", name);
  const read = (file: string) => readFileSync(join(directory, file), "utf8");
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const { id, input } = JSON.parse(read("registration.json")).panels[0];
  return productPanelResponseSchema.parse({
    panel: { ...input, ...JSON.parse(read("panel.json")), ...metadata, id, visibility: "platform",
      content: { html: read("panel.html"), module: read("panel.mjs") } },
    projections: Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
      .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }])),
  });
}

function nativeChatFixture(scenario: ReturnType<typeof liveFormScenario>) {
  const content = registeredContent("agents-conversation");
  const picker = registeredContent("agents-picker");
  const session = { id: SESSION, agentId: agent.id, applicationId: "agents", title: "Unsaved-form conversation",
    origin: "user", createdAt: date, updatedAt: date, latestRun: null };
  const ready = (value: unknown) => Response.json({ status: "ready", value });
  const receipts: PresentationReceipt[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const notify = (frame: unknown) => stream!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
  const other = panelUse("other-overview", "overview", scenario.panel.id, "/applications/other-app/overview");
  const opened = (applicationId: string, entry: typeof scenario.use, bundle: typeof content | null) =>
    Response.json({ applicationId, use: entry, content: bundle, frame: null, allowStandalone: false,
      menu: { names: entry.names, singleEntry: true, groups: [], panelUses: [entry] } });
  const answer = (request: Sent) => {
    if (request.path === APPLICATION_ENTRY_PATH) {
      const path = new URLSearchParams(request.search).get("path");
      if (path === chatUse.path) return opened("agents", chatUse, content);
      if (path === scenario.use.path) return opened("app-panels-trial-a", scenario.use, null);
      if (path === other.path) return opened("other-app", other, null);
    }
    if (request.path === "/api/assistant/agents") return Response.json({ agents: [agent] });
    if (request.path === "/api/assistant/sessions") return Response.json({ sessions: [session], nextCursor: null });
    if (request.path === "/api/assistant/sessions/status") return Response.json({ sessions: [] });
    if (request.path === "/api/assistant/sessions/run-events") {
      expect(new URLSearchParams(request.search).get("viewId")).toBeTruthy();
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller;
        notify({ type: "ready", connectionId: CONNECTION });
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }
    if (request.path === `/api/assistant/sessions/${SESSION}/runs/${RUN}/presentation-result`) {
      const receipt = presentationReceiptSchema.parse(request.body);
      expect(receipt.connectionId).toBe(CONNECTION);
      receipts.push(receipt);
      return Response.json({ ok: true });
    }
    if (request.path.endsWith("/feedback")) return Response.json({ feedback: [] });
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
    if (request.path === "/api/product-panels/live-reads") {
      return new Response(new ReadableStream<Uint8Array>(), { headers: { "Content-Type": "text/event-stream" } });
    }
    if (request.path === "/api/product-panels/read") {
      const read = productPanelReadRequestSchema.parse(request.body);
      if (read.source.kind === "registered" && read.source.applicationId === "agents") {
        expect(read.source.useId).toBe("agents");
        if ("operations" in read) return ready({});
        if (read.dataName === "candidates" || read.dataName === "rows") return ready([{
          className: AGENT_DEFINITION, primaryKey: agent.id, label: agent.name, fields: {}, outputs: { applicationId: "agents" },
        }]);
        expect(read.memberPath).toEqual([{ member: "chat" }]);
        expect(read.inputs.sessionTarget).toEqual({ className: AGENT_SESSION, primaryKey: SESSION });
        if (read.dataName === "history") return ready(agentSessionHistoryValueSchema.parse({
          session, messages: [{
            id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", runId: null, messageSeq: 1, contextSeq: null,
            message: { role: "user", content: "Open the task form beside this conversation", timestamp: 1 },
          }], runs: [], pendingQuestions: [], latestRun: null, replyPosition: null,
          page: { olderCursor: null, nextCursor: null, throughCursor: `${SESSION}:1`, messageSeq: 1 },
        }));
        if (read.dataName === "taskSnapshot") return ready({ sessionId: SESSION, tasks: [], queuedRuns: [], preparationFailures: [] });
      } else {
        expect(read.source).toEqual({ kind: "registered", applicationId: "app-panels-trial-a", useId: scenario.use.id });
        expect(read.memberPath).toEqual([{ member: "form" }]);
      }
    }
    return scenario.answer(request);
  };
  return { answer, receipts, notify, connected: () => Boolean(stream), close: () => stream?.close() };
}

let unmount: (() => void) | undefined;
let chat: ReturnType<typeof nativeChatFixture>;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  leaveFrame();
});

async function openDirtyForm(fixedScope = false) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  window.dispatchEvent(new Event("pageshow"));
  const scenario = liveFormScenario(fixedScope);
  chat = nativeChatFixture(scenario);
  // The conversation the reader is in, by its address, with the panel beside it.
  const router = createRouter({ history: createMemoryHistory(), routes: workbenchPages(BusinessWorkbench) });
  const sent = installPlatform(chat.answer, router);
  installCatalogueEntryGuard(router);
  await router.push({ path: platformRoutes.chat.path, query: { sessionId: SESSION, page: scenario.address } });
  await router.isReady();
  const onDisplayDirty = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({
    render: () => h(RouterView, {}, {
      default: ({ Component: view }: { Component: Component }) => view && h(view, { defaultLogo: "", defaultBrandName: "Ontomato" }),
    }),
  }).use(router).use(workbenchI18n()).use(ElementPlus).use(createPinia())
    .provide(pilotPageKey, navigate => {
      const resolve = pilotPageResolver(navigate);
      return address => {
        const page = resolve(address);
        return page && { ...page, props: { ...page.props, onDisplayDirty } };
      };
    })
    .provide(platformPageAccessKey, path => path === platformRoutes.chat.path || path === scenario.use.path)
    .provide(pageAdmissionKey, async address => ({
      ok: true, openedEntry: await resolveApplicationEntry({ path: address.split("?")[0]! }),
    }));
  app.mount(root);
  unmount = () => { app.unmount(); chat.close(); };

  const edit = await vi.waitFor(() => {
    const button = root.querySelector<HTMLButtonElement>("[data-edit]");
    expect(button).not.toBeNull();
    return button!;
  });
  edit.click();

  // Wait for the panel's form to mount and register its live controller.
  await vi.waitFor(() => expect(root.querySelector('[data-field="/caseSetId"]')).not.toBeNull());

  // The page view's stream is ready; the agent fills the form live, leaving it unsaved and marked changed.
  await vi.waitFor(() => {
    expect(chat.connected(), sent.filter(request => request.path.includes("/assistant")).map(request => request.path).join(", ")).toBe(true);
    expect(root.querySelector(".native-conversation-panel")?.textContent).toContain("Open the task form beside this conversation");
  });
  chat.notify({
    type: "presentation", sessionId: SESSION, runId: RUN, toolCallId: "call-fill",
    target: { kind: "fill_form", member: "form", values: { "/caseSetId": "set-smoke" } },
  });
  await vi.waitFor(() => expect(chat.receipts).toHaveLength(1));
  expect(chat.receipts[0]!.result).toMatchObject({
    status: "filled",
    member: "form",
    filledFields: ["/caseSetId"],
  });
  await vi.waitFor(() => expect(onDisplayDirty).toHaveBeenLastCalledWith(true));

  const form = () => root.querySelector('[data-field="/caseSetId"]');
  const assertDirty = () => {
    expect(form()?.textContent).toContain("Smoke (8)");
    expect(root.querySelector(".sdk-owner-form-changed")).not.toBeNull();
    expect(onDisplayDirty).toHaveBeenLastCalledWith(true);
  };
  return { router, root, scenario, form, assertDirty };
}

async function present(target: Omit<Extract<PresentationFrame["target"], { kind: "page" }>, "kind">) {
  const toolCallId = `call-present-${chat.receipts.length}`;
  chat.notify({
    type: "presentation", sessionId: SESSION, runId: RUN, toolCallId,
    target: { kind: "page", ...target },
  });
  return vi.waitFor(() => {
    const receipt = chat.receipts.find(receipt => receipt.toolCallId === toolCallId);
    expect(receipt).toBeDefined();
    return receipt!.result;
  });
}

const blockedUnsaved = { status: "not_opened", reason: "blocked_unsaved", error: { code: "UNSAVED_CHANGES" } };

describe("an agent's presentation over a panel's unsaved form", () => {
  it("returns blocked_unsaved when a state patch would change a fixed field", async () => {
    const { scenario, assertDirty } = await openDirtyForm(true);
    const reads = scenario.formReads();
    expect(await present({ address: scenario.address, state: { scope: "local" } })).toMatchObject(blockedUnsaved);
    expect(scenario.formReads()).toBe(reads);
    assertDirty();
    expect(document.querySelector(".el-message-box")).toBeNull();
  });

  it("blocks address and state target changes before unmounting or reading the form", async () => {
    const { router, scenario, form, assertDirty } = await openDirtyForm();
    const address = router.currentRoute.value.fullPath;
    const original = form();
    const reads = scenario.formReads();
    const { pathname, searchParams } = new URL(scenario.address, "https://page.invalid");
    const selectedTask = searchParams.get("selectedTask")!;
    const otherTask = "another-task";
    const cases = [
      { address: `${pathname}?selectedTask=${otherTask}`, status: "not_opened" },
      { address: pathname, state: { selectedTask: { className: TRIGGER, primaryKey: otherTask } }, status: "not_opened" },
      { address: pathname, status: "not_opened" },
      { address: pathname, state: {}, status: "not_opened" },
      { address: scenario.address, status: "opened" },
      { address: scenario.address, state: { mode: "edit" }, status: "opened" },
      { address: pathname, state: { selectedTask: { className: TRIGGER, primaryKey: selectedTask } }, status: "opened" },
      { address: `${pathname}?selectedTask=${otherTask}`, state: { selectedTask: { className: TRIGGER, primaryKey: selectedTask } }, status: "opened" },
      { address: "/applications/other-app/overview", status: "not_opened" },
    ] as const;
    for (const { status, ...target } of cases) {
      expect(await present(target)).toMatchObject(status === "not_opened" ? blockedUnsaved : { status });
      expect(form()).toBe(original);
      assertDirty();
      expect(router.currentRoute.value.fullPath).toBe(address);
      expect(scenario.formReads()).toBe(reads);
    }
  });

  it("keeps edits when switching a v-show tab, filtering a list, and opening a sibling dialog", async () => {
    const { root, scenario, form, assertDirty } = await openDirtyForm();
    const original = form();
    const address = new URL(scenario.address, "https://page.invalid").pathname;
    expect(await present({ address, state: { tab: "effects" } })).toMatchObject({ status: "opened" });
    expect(root.querySelector('[data-tab="effects"]')).not.toBeNull();
    expect(form()).toBe(original);
    assertDirty();

    const list = {
      search: "smoke",
      status: "pending",
      checked: [{ className: TRIGGER, primaryKey: "another-task" }],
    };
    expect(await present({ address, state: list })).toMatchObject({ status: "opened" });
    expect(JSON.parse(root.querySelector("[data-list]")!.textContent!)).toEqual(list);
    expect(form()).toBe(original);
    assertDirty();

    expect(await present({ address, state: { grantDialog: true } })).toMatchObject({ status: "opened" });
    expect(root.querySelector("[data-grant]")).not.toBeNull();
    expect(form()).toBe(original);
    assertDirty();
  });

  it("rolls back a v-if unmount with the draft and invalid JSON text intact before reporting the refusal", async () => {
    const { router, root, scenario, form, assertDirty } = await openDirtyForm();
    const original = form();
    const jsonInput = () => root.querySelector<HTMLTextAreaElement>('[data-field="/settings"] textarea');
    await vi.waitFor(() => expect(jsonInput()).not.toBeNull());
    const invalid = '{ "still typing": ';
    jsonInput()!.value = invalid;
    jsonInput()!.dispatchEvent(new Event("input", { bubbles: true }));
    const reads = scenario.formReads();
    const address = router.currentRoute.value.fullPath;
    const addresses: string[] = [];
    router.afterEach((to) => addresses.push(to.fullPath));

    expect(await present({ address: `${scenario.address}&tab=effects`, state: { mode: "view" } })).toMatchObject({
      ...blockedUnsaved,
      current: { target: { url: scenario.address } },
    });
    expect(form()).toBe(original);
    assertDirty();
    await vi.waitFor(() => {
      expect(jsonInput()?.value).toBe(invalid);
      expect(root.querySelector('[data-field="/settings"] .el-form-item__error')).not.toBeNull();
    });
    expect(root.querySelector("[data-tab]")).toBeNull();
    expect(router.currentRoute.value.fullPath).toBe(address);
    expect(addresses).toEqual([]);
    expect(scenario.formReads()).toBe(reads);
    expect(document.querySelector(".el-message-box")).toBeNull();
  });
});
