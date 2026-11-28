import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import ElementPlus from "element-plus";
import { defineComponent, h, ref, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { pageCounterKey } from "@ontomato/agent-shell-ui";
import { pilotPageKey, platformPageAccessKey, provideUnsavedChanges, useUnsavedChanges, type PilotPage } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { installWorkbenchI18n, workbenchI18n } from "@ontomato/workbench-ui/i18n";
import en from "@ontomato/workbench-ui/locales/en";
import { BusinessWorkbench } from "@ontomato/workbench-ui/features/workbench";
import elementEn from "element-plus/es/locale/lang/en";
import type { AgentHostSendRequest } from "@ontomato/contracts/agent-host";
import type { PresentationFrame } from "@ontomato/contracts/agent-presentation";
import { AgentShell, type DisplayObjectRefresh } from "@ontomato/agent-shell-ui";
import { displayOf, openLink, paneButton } from "../../../workbench-ui/src/features/workbench/__tests__/shell";
import { noticeStreamDouble } from "../../../workbench-ui/src/features/workbench/__tests__/host-double";

/*
 * What sits beside the agent platform's conversation has one controller. The address is its input and the reader's
 * navigation its result: a page the reader opened is in the address and comes back with a reload, a page that would drop
 * unsaved changes keeps the reader — page and address both — until they agree, and a page tells its own state apart
 * from the reader navigating.
 */
vi.mock("../../../workbench-ui/src/features/workbench/api", () => ({ getWorkbenchAppearance: async () => null }));
vi.mock("../../../workbench-ui/src/features/workbench/assistant-host", async (importOriginal) => {
  const { assistantHostDouble } = await import("../../../workbench-ui/src/features/workbench/__tests__/host-double");
  return {
    ...(await importOriginal<object>()),
    createAssistantClient: () => assistantHostDouble({ agents: [agent], sessionRuns: host.stream.port, inputs: host.inputs }),
    createAssistantFeedback: () => undefined,
    createPanelOperationSettings: () => undefined,
  };
});

installWorkbenchI18n({
  supported: ["en"], defaultLocale: "en", initialLocale: "en", switchEnabled: false, save: null,
  messages: { en }, elementLocale: () => elementEn,
});

/** What the pages report to their display, and what the reader answers when asked to drop unsaved changes. */
const reports = vi.hoisted(() => ({ dirty: false, nativeDirty: false, leave: false, asked: 0 }));
/** The host's notice stream this page's feed reads, and every message the conversation sent. */
const host = vi.hoisted(() => ({ stream: null as unknown as ReturnType<typeof noticeStreamDouble>, inputs: [] as AgentHostSendRequest[] }));
const agent = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents" };

/**
 * A page beside the conversation that reports to its display: unsaved changes (as a panel does), its own state, and a
 * move the reader asked for. Its address is what it shows.
 */
const ReportingPage = defineComponent({
  props: {
    address: { type: String, required: true },
    /** When to read its objects again, as the display tells it. */
    objectRefresh: { type: Object as PropType<DisplayObjectRefresh | null>, default: null },
  },
  emits: ["display-address", "display-dirty"],
  setup(props, { emit }) {
    emit("display-dirty", reports.dirty);
    return () =>
      h("div", { class: "reporting-page" }, [
        h("span", { class: "shown" }, props.address),
        h("span", { class: "refresh" }, JSON.stringify(props.objectRefresh)),
        h("button", {
          class: "state",
          onClick: () => emit("display-address", { kind: "state", address: `${props.address.split("?")[0]}?selected=row-2` }),
        }),
        h("button", { class: "navigate", onClick: () => emit("display-address", { kind: "navigate", address: "/second" }) }),
      ]);
  },
});

/** A native page whose draft the platform's leave guard knows: dirty, and edited only at its own address. */
const DraftPage = defineComponent({
  props: { address: { type: String, required: true } },
  setup(props) {
    useUnsavedChanges({ dirty: () => reports.nativeDirty, paths: () => [props.address.split("?")[0]!] });
    return () => h("div", { class: "draft-page" }, props.address);
  },
});

/** The assembly's registry: the two pages under the ids of pages this application sits beside its conversation. */
const registry = () => (address: string): PilotPage | null => {
  const path = address.split("?")[0]!;
  if (path === "/first" || path === "/second") return { id: "panel-application", component: ReportingPage, instance: path, props: { address } };
  if (path === "/draft") return { id: "agents", component: DraftPage, props: { address } };
  return null;
};

/** The platform frame around the application: it asks before a dirty draft is left, here answered as the test says. */
const Frame = defineComponent({
  setup() {
    const unsaved = provideUnsavedChanges(async () => {
      reports.asked += 1;
      return reports.leave;
    });
    router.beforeEach((to) => unsaved.allows(to.path, to.fullPath));
    return () => h(BusinessWorkbench, { defaultLogo: "", defaultBrandName: "Ontomato" });
  },
});

let router: Router;
const wrappers: VueWrapper[] = [];
beforeEach(async () => {
  setActivePinia(createPinia());
  Object.assign(reports, { dirty: false, nativeDirty: false, leave: false, asked: 0 });
  host.stream = noticeStreamDouble();
  host.inputs = [];
  vi.stubGlobal("fetch", async () => Response.json({ data: null }));
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/",
        name: platformRoutes.layout.name,
        redirect: platformRoutes.chat.path,
        component: { template: "<router-view />" },
        children: [{ ...platformRoutes.chat, component: { template: "<div />" } }],
      },
      { path: "/:unknown(.*)*", redirect: platformRoutes.chat.path },
    ],
  });
  await router.push(platformRoutes.chat.path);
  await router.isReady();
});
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function workbench() {
  const wrapper = mount(Frame, {
    global: {
      plugins: [workbenchI18n(), ElementPlus, router],
      provide: {
        [pilotPageKey as symbol]: registry,
        [platformPageAccessKey as symbol]: () => true,
        [pageCounterKey as symbol]: { agents: async () => [], preferredAgentId: ref<string | null>(null), ask: () => {} },
      },
    },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

const pageParameter = () => router.currentRoute.value.query.page;

describe("the reader's navigation", () => {
  it("is written to the address and comes back with a reload", async () => {
    const wrapper = await workbench();
    await openLink(wrapper, "/first");
    expect(pageParameter()).toBe("/first");
    expect(displayOf(wrapper).restorable.value).toBe(true);

    wrappers.splice(0).forEach((shown) => shown.unmount());
    const reloaded = await workbench();
    expect(displayOf(reloaded).page.value?.address).toBe("/first");
    expect(reloaded.find(".reporting-page .shown").text()).toBe("/first");
  });

  it("takes a card's place out of the address, so a reload does not bring the replaced page back", async () => {
    const wrapper = await workbench();
    await openLink(wrapper, "/first");

    await displayOf(wrapper).openArtifact({
      key: "run:outputs/result.dataset.json",
      artifact: { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", runId: "run", path: "outputs/result.dataset.json" } as never,
      title: "Result",
    });
    await flushPromises();
    expect(displayOf(wrapper).target.value?.kind).toBe("artifact");
    expect(pageParameter()).toBeUndefined();
  });

  // A link or a bookmark may carry the page encoded or not; the address bar keeps it as written.
  it.each(["%2Ffirst", "/first"])("moves a page opened from `?page=%s` beside the conversation", async (written) => {
    await router.push(`${platformRoutes.chat.path}?page=${written}`);
    const wrapper = await workbench();
    expect(displayOf(wrapper).view.value).toBe("full");

    await paneButton(wrapper, "collapse").trigger("click");
    await flushPromises();
    expect(displayOf(wrapper).view.value).toBe("side");
    expect(pageParameter()).toBe("/first");
  });
});

describe("a page's own reports", () => {
  it("moves the address with the page's state, and keeps the same page mounted", async () => {
    const wrapper = await workbench();
    await openLink(wrapper, "/first");
    const page = wrapper.find(".reporting-page").element;

    await wrapper.find(".reporting-page .state").trigger("click");
    await flushPromises();
    expect(pageParameter()).toBe("/first?selected=row-2");
    expect(displayOf(wrapper).pageContext.value?.url).toBe("/first?selected=row-2");
    expect(wrapper.find(".reporting-page").element).toBe(page);
  });

  it("opens what the reader asked the page for, as the reader's own navigation", async () => {
    const wrapper = await workbench();
    await openLink(wrapper, "/first");

    await wrapper.find(".reporting-page .navigate").trigger("click");
    await flushPromises();
    expect(pageParameter()).toBe("/second");
    expect(wrapper.find(".reporting-page .shown").text()).toBe("/second");
  });
});

describe("leaving a page with unsaved changes", () => {
  it("asks once to close a dirty panel and still guards navigation outside the display", async () => {
    reports.dirty = true;
    const wrapper = await workbench();
    await openLink(wrapper, "/first");

    await router.push({ query: { page: "/second" } });
    expect(pageParameter()).toBe("/first");
    expect(reports.asked).toBe(1);

    reports.leave = true;
    expect(await displayOf(wrapper).close()).toBe(true);
    expect(pageParameter()).toBeUndefined();
    expect(reports.asked).toBe(2);
  });

  it("keeps the page and the address when the reader stays on a panel that reported them", async () => {
    reports.dirty = true;
    const wrapper = await workbench();
    await openLink(wrapper, "/first");

    expect(await displayOf(wrapper).navigate("/second", { view: "side", history: "push" })).toBe(false);
    await paneButton(wrapper, "close").trigger("click");
    await flushPromises();
    expect(pageParameter()).toBe("/first");
    expect(wrapper.find(".reporting-page .shown").text()).toBe("/first");
  });

  it("keeps the page and the address when the reader stays on a native page's draft", async () => {
    const wrapper = await workbench();
    await openLink(wrapper, "/draft");
    reports.nativeDirty = true;

    await openLink(wrapper, "/first");
    expect(pageParameter()).toBe("/draft");
    expect(wrapper.find(".draft-page").exists()).toBe(true);

    reports.leave = true;
    await openLink(wrapper, "/first");
    expect(pageParameter()).toBe("/first");
    expect(wrapper.find(".reporting-page").exists()).toBe(true);
  });
});

describe("what an agent presents", () => {
  const SESSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const RUN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const BINDING = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
  const artifact = { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", sessionId: SESSION, runId: RUN, path: "outputs/result.dataset.json" };
  const frame = (target: PresentationFrame["target"], sessionId = SESSION): PresentationFrame =>
    ({ type: "presentation", sessionId, runId: RUN, toolCallId: `call-${Math.random()}`, target });

  /** The platform with its notice stream ready and a conversation started in it, as a run that presents has. */
  async function started() {
    const wrapper = await workbench();
    await host.stream.current().frame({ type: "ready", connectionId: BINDING });
    await (wrapper.findComponent(AgentShell).vm as unknown as { send(text: string): Promise<void> }).send("show me");
    await flushPromises();
    return wrapper;
  }
  async function present(target: PresentationFrame["target"], sessionId = SESSION) {
    const request = frame(target, sessionId);
    host.stream.current().view!.frame(request);
    await flushPromises();
    return host.stream.receipts.find((entry) => entry.receipt.toolCallId === request.toolCallId)!;
  }

  it("opens the stream for its view and starts the conversation's runs with that view", async () => {
    await started();
    expect(host.stream.opened).toHaveLength(1);
    const view = host.stream.current().view!.id;
    expect(host.inputs.at(-1)).toMatchObject({ presentationBinding: { viewId: view } });
    // No page is shown, so the run starts without a current page context.
    expect(host.inputs.at(-1)).not.toHaveProperty("pageSkillContext");
  });

  it("shows an artifact beside the conversation and answers once with what is shown, leaving the address alone", async () => {
    const wrapper = await started();
    const answer = await present({ kind: "artifact", artifact: artifact as never });

    expect(displayOf(wrapper).target.value).toMatchObject({ kind: "artifact", open: { artifact: { path: artifact.path } } });
    expect(answer).toMatchObject({
      sessionId: SESSION,
      runId: RUN,
      receipt: {
        connectionId: BINDING,
        result: { status: "opened", reason: "target_selected", current: { known: true, target: { kind: "artifact", path: artifact.path }, load: { status: "ready" } } },
      },
    });
    expect(host.stream.receipts).toHaveLength(1);
    expect(router.currentRoute.value.query.page).toBeUndefined();
  });

  it("writes a presented page into the address as a real navigation so a reload restores it, while keeping layout unchanged", async () => {
    const wrapper = await started();
    await openLink(wrapper, "/first");
    expect(router.currentRoute.value.query.page).toBe("/first");
    expect(displayOf(wrapper).view.value).toBe("side");

    const answer = await present({ kind: "page", address: "/second" });
    expect(answer.receipt.result).toMatchObject({ status: "opened", current: { target: { kind: "page", url: "/second" } } });
    expect(wrapper.find(".reporting-page .shown").text()).toBe("/second");
    expect(displayOf(wrapper).view.value).toBe("side");
    expect(router.currentRoute.value.query.page).toBe("/second");

    // The presented page's own state updates the address in place too.
    await wrapper.find(".reporting-page .state").trigger("click");
    await flushPromises();
    expect(displayOf(wrapper).page.value?.address).toBe("/second?selected=row-2");
    expect(router.currentRoute.value.query.page).toBe("/second?selected=row-2");

    wrappers.splice(0).forEach((shown) => shown.unmount());
    const reloaded = await workbench();
    expect(displayOf(reloaded).page.value?.address).toBe("/second?selected=row-2");
  });

  it("keeps the page and the address over unsaved changes, without asking the reader", async () => {
    reports.dirty = true;
    const wrapper = await started();
    await openLink(wrapper, "/first");

    const answer = await present({ kind: "artifact", artifact: artifact as never });
    expect(answer.receipt.result).toMatchObject({
      status: "not_opened", reason: "blocked_unsaved", current: { target: { kind: "page", url: "/first" } },
    });
    expect(reports.asked).toBe(0);
    expect(router.currentRoute.value.query.page).toBe("/first");
    expect(wrapper.find(".reporting-page .shown").text()).toBe("/first");
  });

  it("does not open anything for a conversation the reader has left, or a page no display shows", async () => {
    const wrapper = await started();
    const elsewhere = await present({ kind: "artifact", artifact: artifact as never }, "ffffffff-ffff-4fff-8fff-ffffffffffff");
    expect(elsewhere.receipt.result).toMatchObject({ status: "not_opened", reason: "not_viewing_session" });

    const unknown = await present({ kind: "page", address: "/nowhere" });
    expect(unknown.receipt.result).toMatchObject({ status: "not_opened", reason: "unsupported_target" });
    expect(displayOf(wrapper).target.value).toBeNull();
  });

  it("serves the same view on its next connection: a later request is answered there, the old connection's is not", async () => {
    const wrapper = await started();
    const view = host.stream.current().view!.id;
    const old = host.stream.current();

    report("hidden");
    await flushPromises();
    report("visible");
    await flushPromises();
    expect(host.stream.opened).toHaveLength(2);
    expect(host.stream.current().view!.id).toBe(view);
    await host.stream.current().frame({ type: "ready", connectionId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd2" });

    // A request arriving on the closed connection opens nothing and is answered nowhere.
    old.view!.frame(frame({ kind: "artifact", artifact: artifact as never }));
    await flushPromises();
    expect(host.stream.receipts).toHaveLength(0);
    expect(displayOf(wrapper).target.value).toBeNull();

    const answer = await present({ kind: "artifact", artifact: artifact as never });
    expect(answer.receipt).toMatchObject({ connectionId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd2", result: { status: "opened" } });
    await (wrapper.findComponent(AgentShell).vm as unknown as { send(text: string): Promise<void> }).send("again");
    await flushPromises();
    expect(host.inputs.at(-1)).toMatchObject({ presentationBinding: { viewId: view } });

    // A reload is another view: it never takes over the old one's runs.
    wrappers.splice(0).forEach((shown) => shown.unmount());
    await workbench();
    expect(host.stream.current().view!.id).not.toBe(view);
  });
});

describe("the objects an agent changes", () => {
  const SESSION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const task = { objectType: "platform:Trigger", primaryKey: "task-1" };
  const refresh = (wrapper: VueWrapper) => JSON.parse(wrapper.find(".reporting-page .refresh").text()) as DisplayObjectRefresh;

  it("are read again by the page shown beside this conversation, and everything is read when the stream is ready", async () => {
    const wrapper = await workbench();
    await host.stream.current().frame({ type: "ready", connectionId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1" });
    await (wrapper.findComponent(AgentShell).vm as unknown as { send(text: string): Promise<void> }).send("change it");
    await openLink(wrapper, "/first");
    // A page just opened reads all it shows.
    const opened = refresh(wrapper);
    expect(opened.target).toBeNull();

    host.stream.current().view!.frame({ type: "object-changed", session: { providerId: "workbench", sessionId: SESSION }, target: task });
    await flushPromises();
    expect(refresh(wrapper)).toEqual({ seq: opened.seq + 1, target: task });

    // Another conversation's object is not this page's concern.
    host.stream.current().view!.frame({
      type: "object-changed", session: { providerId: "workbench", sessionId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }, target: task,
    });
    await flushPromises();
    expect(refresh(wrapper).seq).toBe(opened.seq + 1);

    // Back from the background, nothing tells what changed meanwhile: the page reads everything once the stream is ready.
    report("hidden");
    await flushPromises();
    report("visible");
    await flushPromises();
    await host.stream.current().frame({ type: "ready", connectionId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd2" });
    await flushPromises();
    expect(refresh(wrapper)).toEqual({ seq: opened.seq + 2, target: null });
  });

  it("carry the owner's affected objects and types to the page, a batch with no single object included", async () => {
    const wrapper = await workbench();
    await host.stream.current().frame({ type: "ready", connectionId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd3" });
    await (wrapper.findComponent(AgentShell).vm as unknown as { send(text: string): Promise<void> }).send("change them");
    await openLink(wrapper, "/first");
    const opened = refresh(wrapper);
    const session = { providerId: "workbench", sessionId: SESSION };

    const one = { objects: [task], objectTypes: [task.objectType] };
    host.stream.current().view!.frame({ type: "object-changed", session, target: task, affected: one });
    await flushPromises();
    expect(refresh(wrapper)).toEqual({ seq: opened.seq + 1, target: task, affected: one });

    // A batch names no single object: the page reads everything it shows, and the host has the owner's account.
    const batch = { objects: [task, { ...task, primaryKey: "task-2" }], objectTypes: [task.objectType] };
    host.stream.current().view!.frame({ type: "object-changed", session, target: null, affected: batch });
    await flushPromises();
    expect(refresh(wrapper)).toEqual({ seq: opened.seq + 2, target: null, affected: batch });
  });
});

/** The browser reports the tab hidden or shown again. */
function report(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}
