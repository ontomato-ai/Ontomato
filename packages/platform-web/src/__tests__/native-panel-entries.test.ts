import { expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { defineComponent, h, shallowRef, type Component, type PropType } from "vue";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { useConversationDisplay } from "@ontomato/agent-shell-ui";
import { PanelHost } from "@ontomato/platform-shell";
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
