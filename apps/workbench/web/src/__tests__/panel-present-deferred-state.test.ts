import { afterEach, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { PresentationFrame } from "@ontomato/contracts/agent-presentation";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import { useConversationDisplay, type DisplayPage, type DisplayView } from "../../../../../packages/agent-shell-ui/src/conversation-display";
import PanelApplicationRoute from "../../../../../packages/platform-web/src/pages/PanelApplicationRoute.vue";
import {
  installPlatform,
  leaveFrame,
  mountPlatformPage,
  nothingAt,
  panelAnswer,
  panelRecord,
  panelSnapshot,
  panelUse,
  projections,
  type Sent,
} from "./panel-frame";

const SESSION = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const APP_ID = "app-deferred";
const ENTRY_PATH = `/applications/${APP_ID}/entries`;

const panel = panelRecord("panel-deferred-entries", "Entries", definePanel({
  state: {
    tab: { type: { kind: "scalar", type: "string" }, deepLink: true, default: "overview" },
    creating: { type: { kind: "scalar", type: "boolean" } },
    selectedClass: { type: { kind: "object", objectType: "platform:ObjectType" }, deepLink: true },
    chosen: { type: { kind: "object-union", objectTypes: ["platform:ObjectType", "platform:Action"] }, deepLink: true },
    dashboardId: { type: { kind: "object", objectType: "platform:Dashboard" }, deepLink: true },
    cardId: { type: { kind: "object", objectType: "platform:DashboardCard" }, deepLink: true },
  },
  members: {},
}));
panel.content = {
  ...panel.content,
  html: `<div id="app"><span class="tab">{{ tab }}</span><span class="creating">{{ creating ? "yes" : "no" }}</span><span class="selected-class">{{ selectedClass }}</span><span class="chosen">{{ chosen }}</span><span class="dashboard-id">{{ dashboardId }}</span><span class="card-id">{{ cardId }}</span></div>`,
  module: `import { computed } from "vue";
import { mountPanel, usePanelContext } from "@ontomato/sdk/panel";
await mountPanel({ setup() {
  const { instance } = usePanelContext();
  return {
    tab: computed(() => instance.state.values.value.tab ?? ""),
    creating: computed(() => instance.state.values.value.creating === true),
    selectedClass: computed(() => instance.state.values.value.selectedClass?.primaryKey ?? ""),
    chosen: computed(() => instance.state.values.value.chosen?.primaryKey ?? ""),
    dashboardId: computed(() => instance.state.values.value.dashboardId?.primaryKey ?? ""),
    cardId: computed(() => instance.state.values.value.cardId?.primaryKey ?? ""),
  };
} });
`,
};
const uses = [panelUse("use-entries", "deferred-entries", panel.id, ENTRY_PATH)];

async function answer(request: Sent) {
  if (request.path === `/api/data-query/platform/applications/${APP_ID}/panel-uses`) {
    return Response.json({
      data: {
        applicationId: APP_ID,
        entry: { path: `/applications/${APP_ID}`, renderer: "panels" },
        panelUses: uses,
      },
    });
  }
  if (request.path === `/api/product-panels/${panel.id}`) return panelAnswer(panel, request);
  if (request.path === `/api/product-panels/${panel.id}/snapshot`) return panelSnapshot(panel, projections, request);
  return nothingAt(request);
}

function presentFrame(address: string, state: Record<string, unknown>): PresentationFrame {
  return {
    type: "presentation",
    sessionId: SESSION,
    runId: RUN,
    toolCallId: `call-${Math.random()}`,
    target: { kind: "page", address, state: state as PresentationFrame["target"] extends { state?: infer S } ? S : never },
  };
}

afterEach(() => leaveFrame());

it("applies both deepLink and non-deepLink state once a panel mounts while keeping non-deepLink fields out of the URL", async () => {
  installPlatform(answer);
  const serialized: { page: DisplayPage | null; view: DisplayView; history: string }[] = [];
  const display = useConversationDisplay({
    features: () => [{ id: "panel", label: "Panel", icon: "pages", availability: "page", withConversation: true }],
    resolve: (address) => {
      const path = address.split("?")[0]!;
      return path === ENTRY_PATH ? { featureId: "panel", address, instance: path } : null;
    },
    serialize: async (page, view, history) => {
      serialized.push({ page, view, history });
      return true;
    },
    context: (page, reported) => ({
      url: page.address,
      label: reported?.label || "Entries",
      selection: reported?.selection ?? [],
      ...(reported?.state ? { state: reported.state } : {}),
    }),
    leave: { leaves: () => false, confirm: async () => true },
    readinessTimeoutMs: 30,
  });
  display.placed(() => "side");

  // Present same-instance state BEFORE PanelApplicationRoute has mounted and registered its controller. The first
  // package is invalid as a whole; it must not take the later valid package down with it.
  await display.present({ type: "presentation", sessionId: SESSION, runId: RUN, toolCallId: "open-1", target: { kind: "page", address: ENTRY_PATH } });
  await display.present(presentFrame(ENTRY_PATH, { tab: "details", creating: "not-a-boolean" }));
  await display.present(presentFrame(ENTRY_PATH, { tab: "entries", creating: "true" }));

  // URL must never contain the non-deepLink field `creating`.
  expect(display.page.value?.address).toBe(ENTRY_PATH);
  expect(serialized.every((entry) => !entry.page?.address.includes("creating"))).toBe(true);

  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/chat", component: { template: "<div />" } }] });
  await router.push("/chat");

  const Host = defineComponent({
    setup() {
      return () =>
        display.page.value
          ? h(PanelApplicationRoute, {
              applicationId: APP_ID,
              address: display.page.value.address,
              navigate: (address: string) => void display.navigate(address, { view: "side", history: "push" }),
              liveState: display.liveState.value,
              registerPageController: (controller) => display.registerPageController(display.page.value!.instance, controller),
              onDisplayAddress: display.address,
              onDisplayLoaded: display.loaded,
              onContext: display.context,
            })
          : null;
    },
  });

  const mounted = mountPlatformPage(() => h(Host), router);
  try {
    // Once mounted, both `tab: "entries"` and non-deepLink `creating: true` take effect on the live panel.
    await vi.waitFor(() => expect(mounted.element.querySelector(".tab")?.textContent).toBe("entries"));
    await vi.waitFor(() => expect(mounted.element.querySelector(".creating")?.textContent).toBe("yes"));
    // Only the deepLink field (`tab=entries`) is synced back into the address; `creating` never appears in the URL.
    await vi.waitFor(() => expect(display.page.value?.address).toBe(`${ENTRY_PATH}?tab=entries`));
    expect(serialized.every((entry) => !entry.page?.address.includes("creating"))).toBe(true);
  } finally {
    mounted.app.unmount();
  }
});

it("reports a timed-out deferred patch as loading and later opens by defaults when that patch is invalid", async () => {
  installPlatform(answer);
  const serialized: { page: DisplayPage | null; view: DisplayView; history: string }[] = [];
  const display = useConversationDisplay({
    features: () => [{ id: "panel", label: "Panel", icon: "pages", availability: "page", withConversation: true }],
    resolve: (address) => {
      const path = address.split("?")[0]!;
      return path === ENTRY_PATH ? { featureId: "panel", address, instance: path } : null;
    },
    serialize: async (page, view, history) => {
      serialized.push({ page, view, history });
      return true;
    },
    context: (page, reported) => ({
      url: page.address,
      label: reported?.label || "Entries",
      selection: reported?.selection ?? [],
      ...(reported?.state ? { state: reported.state } : {}),
    }),
    leave: { leaves: () => false, confirm: async () => true },
    readinessTimeoutMs: 30,
  });
  display.placed(() => "side");

  await display.present({ type: "presentation", sessionId: SESSION, runId: RUN, toolCallId: "open-timeout", target: { kind: "page", address: ENTRY_PATH } });
  display.loaded({ status: "loading" });
  const timedOut = await display.present(presentFrame(ENTRY_PATH, { tab: "details", creating: "not-a-boolean" }));
  expect(timedOut).toMatchObject({
    status: "opened",
    reason: "target_selected",
    current: { load: { status: "loading" } },
  });
  if (timedOut.status !== "opened") throw new Error("expected the page request to remain open pending load");
  expect(timedOut.error).toBeUndefined();
  expect(display.liveState.value?.patches).toEqual([{ tab: "details", creating: "not-a-boolean" }]);

  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/chat", component: { template: "<div />" } }] });
  await router.push("/chat");
  const Host = defineComponent({
    setup() {
      return () =>
        display.page.value
          ? h(PanelApplicationRoute, {
              applicationId: APP_ID,
              address: display.page.value.address,
              navigate: (address: string) => void display.navigate(address, { view: "side", history: "push" }),
              liveState: display.liveState.value,
              registerPageController: (controller) => display.registerPageController(display.page.value!.instance, controller),
              onDisplayAddress: display.address,
              onDisplayLoaded: display.loaded,
              onContext: display.context,
            })
          : null;
    },
  });

  const mounted = mountPlatformPage(() => h(Host), router);
  try {
    await vi.waitFor(() => expect(display.load.value.status).toBe("ready"));
    await vi.waitFor(() => expect(mounted.element.querySelector(".tab")?.textContent).toBe("overview"));
    expect(mounted.element.querySelector(".creating")?.textContent).toBe("no");
    expect(display.page.value?.address).toBe(ENTRY_PATH);
  } finally {
    mounted.app.unmount();
  }
});

it("applies state cleanly on a fresh present() open without writing non-deepLink fields into the URL", async () => {
  installPlatform(answer);
  const serialized: { page: DisplayPage | null; view: DisplayView; history: string }[] = [];
  const display = useConversationDisplay({
    features: () => [{ id: "panel", label: "Panel", icon: "pages", availability: "page", withConversation: true }],
    resolve: (address) => {
      const path = address.split("?")[0]!;
      return path === ENTRY_PATH ? { featureId: "panel", address, instance: path } : null;
    },
    serialize: async (page, view, history) => {
      serialized.push({ page, view, history });
      return true;
    },
    context: (page, reported) => ({
      url: page.address,
      label: reported?.label || "Entries",
      selection: reported?.selection ?? [],
      ...(reported?.state ? { state: reported.state } : {}),
    }),
    leave: { leaves: () => false, confirm: async () => true },
  });
  display.placed(() => "side");

  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/chat", component: { template: "<div />" } }] });
  await router.push("/chat");

  const Host = defineComponent({
    setup() {
      return () =>
        display.page.value
          ? h(PanelApplicationRoute, {
              applicationId: APP_ID,
              address: display.page.value.address,
              navigate: (address: string) => void display.navigate(address, { view: "side", history: "push" }),
              liveState: display.liveState.value,
              registerPageController: (controller) => display.registerPageController(display.page.value!.instance, controller),
              onDisplayAddress: display.address,
              onDisplayLoaded: display.loaded,
              onContext: display.context,
            })
          : null;
    },
  });

  const mounted = mountPlatformPage(() => h(Host), router);
  try {
    const receipt = await display.present(presentFrame(ENTRY_PATH, { tab: "entries", creating: true }));
    expect(receipt).toMatchObject({ status: "opened", reason: "target_selected" });
    await vi.waitFor(() => expect(mounted.element.querySelector(".tab")?.textContent).toBe("entries"));
    await vi.waitFor(() => expect(mounted.element.querySelector(".creating")?.textContent).toBe("yes"));
    await vi.waitFor(() => expect(display.page.value?.address).toBe(`${ENTRY_PATH}?tab=entries`));
    expect(serialized.every((entry) => !entry.page?.address.includes("creating"))).toBe(true);
  } finally {
    mounted.app.unmount();
  }
});

it("normalizes flat object and object-union strings from present state into object references", async () => {
  installPlatform(answer);
  const display = useConversationDisplay({
    features: () => [{ id: "panel", label: "Panel", icon: "pages", availability: "page", withConversation: true }],
    resolve: (address) => {
      const path = address.split("?")[0]!;
      return path === ENTRY_PATH ? { featureId: "panel", address, instance: path } : null;
    },
    serialize: async () => true,
    context: (page, reported) => ({
      url: page.address,
      label: reported?.label || "Entries",
      selection: reported?.selection ?? [],
      ...(reported?.state ? { state: reported.state } : {}),
    }),
    leave: { leaves: () => false, confirm: async () => true },
  });
  display.placed(() => "side");

  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/chat", component: { template: "<div />" } }] });
  await router.push("/chat");
  const Host = defineComponent({
    setup() {
      return () =>
        display.page.value
          ? h(PanelApplicationRoute, {
              applicationId: APP_ID,
              address: display.page.value.address,
              navigate: (address: string) => void display.navigate(address, { view: "side", history: "push" }),
              liveState: display.liveState.value,
              registerPageController: (controller) => display.registerPageController(display.page.value!.instance, controller),
              onDisplayAddress: display.address,
              onDisplayLoaded: display.loaded,
              onContext: display.context,
            })
          : null;
    },
  });
  const mounted = mountPlatformPage(() => h(Host), router);
  try {
    const receipt = await display.present(presentFrame(ENTRY_PATH, {
      selectedClass: "platform:ObjectType~celestial_body",
      chosen: "platform:Action~act-1",
    }));
    expect(receipt).toMatchObject({ status: "opened", reason: "target_selected" });
    await vi.waitFor(() => expect(mounted.element.querySelector(".selected-class")?.textContent).toBe("celestial_body"));
    await vi.waitFor(() => expect(mounted.element.querySelector(".chosen")?.textContent).toBe("act-1"));
    expect(display.page.value?.address).toContain("selectedClass=celestial_body");
    expect(display.page.value?.address).toContain("chosen=platform:Action~act-1");

    const scoped = await display.present(presentFrame(`${ENTRY_PATH}?dashboardId=dash-2`, { cardId: "card-2" }));
    expect(scoped).toMatchObject({ status: "opened", reason: "target_selected" });
    if (scoped.status !== "opened") throw new Error("expected the page to open");
    expect(scoped.error).toBeUndefined();
    await vi.waitFor(() => expect(mounted.element.querySelector(".dashboard-id")?.textContent).toBe("dash-2"));
    await vi.waitFor(() => expect(mounted.element.querySelector(".card-id")?.textContent).toBe("dash-2/card-2"));
    expect(display.page.value?.address).toContain("dashboardId=dash-2");
    expect(display.page.value?.address).toContain("cardId=card-2");
  } finally {
    mounted.app.unmount();
  }
});

it("keeps a fresh page ready when pre-mount state is invalid, drops the whole patch, and applies a later valid patch", async () => {
  installPlatform(answer);
  const display = useConversationDisplay({
    features: () => [{ id: "panel", label: "Panel", icon: "pages", availability: "page", withConversation: true }],
    resolve: (address) => {
      const path = address.split("?")[0]!;
      return path === ENTRY_PATH ? { featureId: "panel", address, instance: path } : null;
    },
    serialize: async () => true,
    context: (page, reported) => ({
      url: page.address,
      label: reported?.label || "Entries",
      selection: reported?.selection ?? [],
      ...(reported?.state ? { state: reported.state } : {}),
    }),
    leave: { leaves: () => false, confirm: async () => true },
  });
  display.placed(() => "side");

  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/chat", component: { template: "<div />" } }] });
  await router.push("/chat");
  const Host = defineComponent({
    setup() {
      return () =>
        display.page.value
          ? h(PanelApplicationRoute, {
              applicationId: APP_ID,
              address: display.page.value.address,
              navigate: (address: string) => void display.navigate(address, { view: "side", history: "push" }),
              liveState: display.liveState.value,
              registerPageController: (controller) => display.registerPageController(display.page.value!.instance, controller),
              onDisplayAddress: display.address,
              onDisplayLoaded: display.loaded,
              onContext: display.context,
            })
          : null;
    },
  });
  const mounted = mountPlatformPage(() => h(Host), router);
  try {
    const rejected = await display.present(presentFrame(ENTRY_PATH, { tab: "entries", creating: "not-a-boolean" }));
    expect(rejected).toMatchObject({
      status: "opened",
      reason: "target_selected",
      current: { load: { status: "ready" } },
      error: { code: "invalid_state" },
    });
    if (rejected.status !== "opened") throw new Error("expected the page to open");
    expect(rejected.error?.message).toContain("creating");
    expect(rejected.error?.message).toContain("true");
    expect(rejected.error?.message).not.toMatch(/\n/);
    await vi.waitFor(() => expect(mounted.element.querySelector(".tab")?.textContent).toBe("overview"));
    expect(mounted.element.querySelector(".creating")?.textContent).toBe("no");
    expect(display.page.value?.address).toBe(ENTRY_PATH);

    const applied = await display.present(presentFrame(ENTRY_PATH, { tab: "entries", creating: true }));
    expect(applied).toMatchObject({ status: "opened", reason: "target_selected" });
    if (applied.status !== "opened") throw new Error("expected the page to open");
    expect(applied.error).toBeUndefined();
    await vi.waitFor(() => expect(mounted.element.querySelector(".tab")?.textContent).toBe("entries"));
    await vi.waitFor(() => expect(mounted.element.querySelector(".creating")?.textContent).toBe("yes"));

    const rejectedInPlace = await display.present(presentFrame(ENTRY_PATH, { tab: "details", creating: "still-not-a-boolean" }));
    expect(rejectedInPlace).toMatchObject({
      status: "opened",
      reason: "target_selected",
      current: { load: { status: "ready" } },
      error: { code: "invalid_state" },
    });
    expect(mounted.element.querySelector(".tab")?.textContent).toBe("entries");
    expect(mounted.element.querySelector(".creating")?.textContent).toBe("yes");
    expect(display.page.value?.address).toBe(`${ENTRY_PATH}?tab=entries`);
  } finally {
    mounted.app.unmount();
  }
});
