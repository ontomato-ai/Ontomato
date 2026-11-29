import { afterEach, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import type { PageSkillContext } from "@ontomato/contracts/page-context";
import AgentShell from "../components/AgentShell.vue";
import { testDisplay } from "./display";
import { useAgentNav } from "../useAgentNav";
import { createAgentHostClient, type AgentHostClient } from "../host";
import type { ShellFeatureDeclaration, ShellLabels, ShellWorkbenchDeclaration } from "../types";

/*
 * The column's head of an application that runs on several agents is its agent chooser, always: it says which agent
 * the conversation runs on. A page open beside the conversation narrows what the chooser lists to the page's candidates
 * — one candidate is still a chooser, showing that agent — and closing the page lists every agent again. Opening the
 * address with the page already beside the conversation and opening the page later end the same way. An application
 * that runs on one agent heads its column with its own name.
 */
const labels = {
  placeholder: "Message",
  send: "Send",
  stop: "Stop",
  agent: "Agent",
  newConversation: "New chat",
  pageAgentUnavailable: "This page's agent is unavailable",
  pageContext: (page: { label: string; url: string }) => `Current page: ${page.label} (${page.url})`,
  pageContextAddress: (url: string) => `Current page: ${url}`,
  selectionContext: (selection: string) => `Selected: ${selection}`,
  fileContext: (file: { label: string; path: string }) => `Current file: ${file.label} (${file.path})`,
  pageContextClosed: "Current page: closed",
} as unknown as ShellLabels;
const assistant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const analyst = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const governance = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const every = [
  { id: assistant, name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents" },
  { id: analyst, name: "Analyst", description: "", icon: null, enabled: true, applicationId: "agents" },
  { id: governance, name: "Knowledge governance", description: "", icon: null, enabled: true, applicationId: "agents" },
];
const pageContext = (applicationId: string, entryKey: string, pageKey: string, memberPath: PageSkillContext["memberPath"] = []): PageSkillContext => ({
  applicationId, entryKey, pageKey, useId: entryKey, panelId: `panel-${entryKey}`,
  path: `/applications/${applicationId}/${entryKey}`, memberPath,
});
const board: ShellFeatureDeclaration = {
  id: "dashboards", label: "Dashboards", icon: "dashboard", availability: "page", listed: false, withConversation: true,
  pageSkill: pageContext("dashboards", "dashboards-main", "dashboard"),
};
const panel: ShellFeatureDeclaration = {
  id: "panel-application", label: "Panel", icon: "dashboard", availability: "page", listed: false, withConversation: true,
};
const workbench: ShellWorkbenchDeclaration = { id: "agents", label: "OntoPlato", features: [board, panel] };

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function client(): AgentHostClient {
  return {
    listAgents: vi.fn().mockResolvedValue(every),
    // The board's own candidates: the assistant alone, which is also its registered default.
    listPageAgents: vi.fn().mockResolvedValue({ agents: [every[0]], defaultAgentId: assistant }),
    listSessions: vi.fn().mockResolvedValue({ sessions: [], nextCursor: null }),
    sessionRuns: { read: vi.fn().mockResolvedValue({ sessions: [] }), subscribe: () => () => {} },
  } as unknown as AgentHostClient;
}

/** The agent platform's shell, opened at an address that may already carry a page beside the conversation. */
function render(options: { page: string | null; agentPicker?: boolean; title?: string; historyPageSelected?: boolean }) {
  const display = testDisplay(workbench, {
    initial: options.page ? { page: { featureId: options.page, address: `/${options.page}`, instance: options.page }, view: "side" } : undefined,
  });
  const agentId = ref<string | null>(analyst);
  const host = client();
  const Host = defineComponent({
    setup() {
      const nav = useAgentNav({
        client: () => host,
        agentId: () => agentId.value,
        setAgentId: (id) => (agentId.value = id),
        sessionId: () => null,
        setSessionId: () => {},
        onLeaveConversation: () => void display.close(),
      });
      // The application loads its agents once it is mounted, as the agent platform does.
      void nav.loadAgents();
      return () =>
        h(AgentShell, {
          workbench: { ...workbench, label: options.title ?? workbench.label }, client: host, labels, nav,
          agentPicker: options.agentPicker ?? true, title: options.title ?? workbench.label,
          historyPageSelected: options.historyPageSelected,
          agentId: agentId.value, "onUpdate:agentId": (id: string | null) => (agentId.value = id),
          display,
        });
    },
  });
  app = createApp(Host);
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  return { root, display, agentId };
}

/** What the column's head shows, and the agents its chooser lists when opened. */
/** The entrance query a candidates request carried. */
function queryOf(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url, "http://host.test").searchParams);
}

async function head(root: HTMLElement) {
  const trigger = root.querySelector<HTMLButtonElement>(".shell-nav-body .switch-trigger");
  if (!trigger) return { chooser: false, title: root.querySelector(".shell-nav-body .column-head")?.textContent ?? "", shown: "", listed: [] };
  trigger.click();
  await settle();
  const listed = [...document.querySelectorAll(".agent-menu .option-name")].map((option) => option.textContent);
  trigger.click();
  await settle();
  return { chooser: true, title: "", shown: trigger.querySelector(".switch-name")?.textContent ?? "", listed };
}

it("opened with the page beside the conversation, lists the page's candidates and shows the agent in use", async () => {
  const { root, agentId } = render({ page: "dashboards" });
  await settle();

  const shown = await head(root);
  expect(shown.chooser).toBe(true);
  expect(shown.listed).toEqual(["Assistant"]);
  // The page's registered default takes over from an agent the page does not offer, and the head says so.
  expect(agentId.value).toBe(assistant);
  expect(shown.shown).toBe("Assistant");
});

it("opening the page later ends the same way, and closing it lists every agent again", async () => {
  const { root, display } = render({ page: null });
  await settle();
  expect((await head(root)).listed).toEqual(["Assistant", "Analyst", "Knowledge governance"]);

  await display.openFeature("dashboards", "side");
  await settle();
  // Switching to the native page's default candidate before any conversation starts must not close the page.
  expect(display.page.value?.featureId).toBe("dashboards");
  const beside = await head(root);
  expect(beside.chooser).toBe(true);
  expect(beside.listed).toEqual(["Assistant"]);
  expect(beside.shown).toBe("Assistant");

  await display.close();
  await settle();
  const closed = await head(root);
  expect(closed.chooser).toBe(true);
  expect(closed.listed).toEqual(["Assistant", "Analyst", "Knowledge governance"]);
});

it("heads an application that runs on one agent with its own name", async () => {
  const { root } = render({ page: null, agentPicker: false, title: "Operations diagnosis" });
  await settle();

  const shown = await head(root);
  expect(shown.chooser).toBe(false);
  expect(shown.title).toBe("Operations diagnosis");
});

it("keeps the current agent and allows switching agents when a history page replaces the conversation", async () => {
  const { root, agentId } = render({ page: "dashboards", historyPageSelected: true });
  await settle();

  const shown = await head(root);
  expect(agentId.value).toBe(analyst);
  expect(shown.shown).toBe("Analyst");
  expect(shown.listed).toContain("Knowledge governance");
});

it("floats the composer over a page open full beside the conversation, in the page's shape", async () => {
  // Full, the page fills the workspace and the conversation's composer floats over it: the page's shape, not a third one.
  const host = client();
  const Host = defineComponent({
    setup() {
      const nav = useAgentNav({ client: () => host, agentId: () => assistant, setAgentId: () => {}, sessionId: () => null, setSessionId: () => {} });
      void nav.loadAgents();
      const display = testDisplay(workbench, {
        initial: { page: { featureId: "dashboards", address: "/dashboards", instance: "dashboards" }, view: "full" },
      });
      return () => h(AgentShell, { workbench, display, client: host, labels, nav, agentPicker: true, agentId: assistant });
    },
  });
  app = createApp(Host);
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  await settle();

  expect(root.querySelector(".pane-dock .composer.floating")).not.toBeNull();
  expect(root.querySelector(".pane-dock .composer-fold")).not.toBeNull();
});

// Registered composer, active-session and page-entry behavior is exercised by the platform-web native conversation mount.

it("narrows candidates from display-skill, re-queries on entry switch, widens when the report clears, and clears on close or instance switch", async () => {
  const requests: string[] = [];
  const homeSkill = pageContext("home", "home", "home");
  const drawerSkill = pageContext("home", "drawer", "drawer", [{ member: "detail", itemKey: { className: "Order", primaryKey: "1" } }]);
  const request = vi.fn(async (path: string) => {
    requests.push(path);
    const url = new URL(path, "http://host.test");
    if (url.pathname.endsWith("/sessions")) {
      return new Response(JSON.stringify({ sessions: [], nextCursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const entryKey = url.searchParams.get("entryKey");
    if (entryKey === "home") {
      return new Response(JSON.stringify({ agents: [every[0]], defaultAgentId: assistant }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (entryKey === "drawer") {
      return new Response(JSON.stringify({ agents: [every[2]], defaultAgentId: governance }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.searchParams.get("pageKey") === "dashboard") {
      return new Response(JSON.stringify({ agents: [every[0]], defaultAgentId: assistant }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ agents: every }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const host = createAgentHostClient({ request });
  const display = testDisplay(workbench, {
    resolve: (address) =>
      address.startsWith("/applications/")
        ? { featureId: "panel-application", address, instance: address.split("?")[0]! }
        : address === "/dashboards"
          ? { featureId: "dashboards", address, instance: "dashboards" }
          : null,
    initial: { page: { featureId: "panel-application", address: "/applications/app/home", instance: "/applications/app/home" }, view: "side" },
  });
  const agentId = ref<string | null>(analyst);
  const leftConversation = vi.fn();
  const Host = defineComponent({
    setup() {
      const nav = useAgentNav({
        client: () => host,
        agentId: () => agentId.value,
        setAgentId: (id) => (agentId.value = id),
        sessionId: () => null,
        setSessionId: () => {},
        onLeaveConversation: leftConversation,
      });
      void nav.loadAgents();
      return () =>
        h(AgentShell, {
          workbench, client: host, labels, nav, agentPicker: true, title: workbench.label,
          agentId: agentId.value, "onUpdate:agentId": (id: string | null) => (agentId.value = id),
          display,
        });
    },
  });
  app = createApp(Host);
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  await settle();

  // Panel reports its home member skill: candidates narrow to the home member's agents.
  display.skill(homeSkill);
  await settle();
  expect((await head(root)).listed).toEqual(["Assistant"]);
  expect(agentId.value).toBe(assistant);
  expect(requests.map(queryOf)).toContainEqual({ applicationId: "home", entryKey: "home", pageKey: "home" });
  expect(leftConversation).not.toHaveBeenCalled();

  // Switching to an object drawer re-emits display-skill with the drawer member and re-queries.
  display.skill(drawerSkill);
  await settle();
  expect((await head(root)).listed).toEqual(["Knowledge governance"]);
  expect(agentId.value).toBe(governance);
  expect(requests.map(queryOf)).toContainEqual({ applicationId: "home", entryKey: "drawer", pageKey: "drawer" });
  expect(leftConversation).not.toHaveBeenCalled();

  // Clearing the panel's report leaves no current page declaration, so the chooser widens to every agent
  // without moving the conversation's already selected agent.
  display.skill(null);
  await settle();
  expect((await head(root)).listed).toEqual(["Assistant", "Analyst", "Knowledge governance"]);
  expect(agentId.value).toBe(governance);
  expect(display.page.value?.address).toBe("/applications/app/home");
  expect(leftConversation).not.toHaveBeenCalled();

  // Navigating to a different instance (native dashboards) clears display.pageSkill and falls back to the feature's public pageSkill.
  await display.navigate("/dashboards", { view: "side", history: "push" });
  await settle();
  expect(display.pageSkill.value).toBeNull();
  expect((await head(root)).listed).toEqual(["Assistant"]);
  expect(requests.map(url => Object.fromEntries(new URL(url, "http://host.test").searchParams))).toContainEqual({
    applicationId: "dashboards", entryKey: "dashboards-main", pageKey: "dashboard",
  });

  // Closing the page lists every agent again.
  await display.close();
  await settle();
  expect((await head(root)).listed).toEqual(["Assistant", "Analyst", "Knowledge governance"]);
});
