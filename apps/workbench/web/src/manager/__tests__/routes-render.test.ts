import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "vue";
import type { Router } from "vue-router";
import { agentHostAgentListSchema, agentHostSessionPageSchema } from "@ontomato/contracts/agent-host";
import { registeredContent } from "../../../../../../packages/platform-web/src/__tests__/builtin-panel-fixture";
import { productPanelReadRequestSchema } from "@ontomato/contracts/panel-host";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-identifiers";
import { homeStateSchema } from "@ontomato/contracts/platform-home";
import type { WorkbenchAppearance } from "@ontomato/contracts/workbench-appearance";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import {
  builtinApplications, catalogEntryFixture, catalogFixture, catalogPartitionFixture as appPartition, nativeEntryConflicts,
} from "../../../../../../packages/platform-web/src/__tests__/fixtures";

/*
 * What this guards: every address an application owns draws that page into the platform's main area, and the rail
 * switches between applications. A page that throws while rendering leaves the main area empty without failing any
 * page's own test, and a rail row that cannot be reached leaves the account stuck on one application; both are shell
 * defects, so they are checked here against the edition's real assembly.
 */

// Nothing here exercises a page's own behaviour: the heavy pages are doubled and the network answers only what a page
// needs to draw, so a failure means the shell did not mount the page or the page broke while drawing.
vi.hoisted(() => { window.__APP_CONFIG__ = { API_BASE: "/custom-base/api" }; });
// The governance page pulls in the graph libraries (an ES module inside a CommonJS package); it is
// doubled so the shell is exercised without them. Its own tests cover the page.
vi.mock("../../../../../../packages/platform-admin/src/pages/SystemMonitorPage.vue", () => ({
  __esModule: true,
  default: { name: "SystemMonitorDouble", template: '<p class="page-double">system monitor</p>' },
}));

const { isolateShellPerTest } = await import("./isolation");
const { startPlatform } = await import("../../platform");

const resetShell = isolateShellPerTest();

/**
 * The network as the pages see it. The Node API answers in its own shapes, checked against the contracts so the doubles
 * cannot drift from them: one enabled agent without sessions for the agent platform and for the diagnosis, the
 * workbench's appearance, and the app builder's agent without any workspace. Every other address answers the data
 * engine's envelope with nothing in it.
 */
const AGENT = { id: "6a1f3c52-2d0e-4c1b-9a57-0f0e7c2a9b11", name: "analysis", kind: "regular", description: "", icon: null, enabled: true, applicationId: "agents" };
const NODE_ANSWERS: Readonly<Record<string, unknown>> = {
  "GET /assistant/agents": agentHostAgentListSchema.parse({ agents: [AGENT] }),
  "GET /assistant/sessions": agentHostSessionPageSchema.parse({ sessions: [], nextCursor: null }),
  "GET /observe/agent/agents": agentHostAgentListSchema.parse({ agents: [AGENT] }),
  "GET /observe/agent/sessions": agentHostSessionPageSchema.parse({ sessions: [], nextCursor: null }),
  "GET /platform/home": homeStateSchema.parse({
    favorites: [], dashboardIds: [], recentApplications: [], recentConversations: [],
  }),
  "GET /workbench-appearance": { brand: { name: "Ontomato", subtitle: "", logo: "" } } satisfies WorkbenchAppearance,
  "GET /workspaces": { items: [] },
};
/** The data engine's answers a page needs in its own shape to draw: the domain's configuration and its adapters. */
const DATA_ENGINE_ANSWERS: Readonly<Record<string, unknown>> = {
  "GET /data-query/businessConfig/getConfig": { knowledgeMaxResult: 10, dslCookerTimeout: 300000, lang: "en", dataAdapter: "", dataAdapterConnections: {} },
  "GET /data-query/businessConfig/dataAdapters": { adapters: [], currentType: "" },
};

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

const chatPanel = registeredContent("agents-conversation");
const pickerPanel = registeredContent("agents-picker");
const candidate = { className: AGENT_DEFINITION, primaryKey: AGENT.id, label: AGENT.name, fields: {},
  outputs: { applicationId: AGENT.applicationId, kind: AGENT.kind } };

async function answer(input: FetchInput, init?: FetchInit): Promise<Response> {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : String(input), window.location.origin);
  const key = `${init?.method ?? request?.method ?? "GET"} ${url.pathname.replace(/^\/custom-base\/api/, "")}`;
  if (key === "GET /product-panels/application-entry") {
    const response = catalogEntryFixture(url);
    if (url.searchParams.get("path") !== platformRoutes.chat.path) return response;
    return Response.json({ ...await response.json(), content: chatPanel });
  }
  if (key === "POST /product-panels/nested") {
    const { source, memberPath } = JSON.parse(String(init?.body));
    if (source.useId === "agents" && memberPath.length === 1 && memberPath[0].member === "agentPicker") {
      const { id, content, manifest, revision } = pickerPanel.panel;
      return Response.json({ panel: { id, content, manifest, revision }, projections: pickerPanel.projections });
    }
  }
  if (key === "POST /product-panels/read") {
    const read = productPanelReadRequestSchema.parse(JSON.parse(String(init?.body)));
    if (read.source.kind === "registered" && read.source.applicationId === "agents" && read.source.useId === "agents") {
      if ("operations" in read) return Response.json({ status: "ready", value: {} });
      if ("dataName" in read && (read.dataName === "candidates" || read.dataName === "rows")) {
        return Response.json({ status: "ready", value: [candidate] });
      }
    }
  }
  // An application's entries, as Java answers them for a page the panel route opens: the ones its declaration holds.
  const entriesOf = /\/platform\/applications\/([^/]+)\/panel-uses$/.exec(url.pathname)?.[1];
  const declared = entriesOf && catalogFixture().find((app) => app.id === decodeURIComponent(entriesOf));
  const body = declared ? { success: true, data: { applicationId: declared.id, entry: declared.entry, panelUses: declared.panelUses ?? [] } }
    : url.pathname.endsWith("/platform/applications") ? { success: true, data: catalogFixture() }
    : key in NODE_ANSWERS ? NODE_ANSWERS[key]
      : { success: true, data: key in DATA_ENGINE_ANSWERS ? DATA_ENGINE_ANSWERS[key] : [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/**
 * What broke while the shell drew the current page: a component's setup, render or update (Vue hands those to the app's
 * error handler) or an error thrown to the window. Every test ends with none.
 */
let drawErrors: unknown[] = [];
window.addEventListener("error", (event) => drawErrors.push(event.error ?? event.message));

/** Every address the running router serves, read after each start. */
let served = new Set<string>();

async function settle() {
  for (let index = 0; index < 10; index += 1) {
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function open(path: string) {
  resetShell();
  drawErrors = [];
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState({}, "", new URL(`/#${path}`, window.location.origin));
  startPlatform();
  // The app mounts synchronously and its first navigation resolves afterwards, so every page the router draws reports
  // its errors here instead of to the console.
  const app = (document.querySelector("#app") as (Element & { __vue_app__?: App }) | null)?.__vue_app__;
  app!.config.errorHandler = (error) => drawErrors.push(error);
  await settle();
  served = servedNow();
}

/**
 * Every address the running router serves at this moment. A route pattern carries parameters (`/browser/data/:className?`);
 * a rail row opens the address with them absent, so each pattern is recorded up to its first parameter. A built-in
 * application's panel entries join the routes the first time one of them is opened.
 */
function servedNow() {
  const app = (document.querySelector("#app") as (Element & { __vue_app__?: App }) | null)?.__vue_app__;
  type Router = { getRoutes(): { path: string }[] };
  const router = app?.config.globalProperties.$router as Router | undefined;
  // A route serves its static address when what follows it is only optional parameters (\`/browser/data/:className?\`);
  // a screen under a page (\`/ontology/objects/:className/view\`) does not serve that page's address.
  return new Set((router?.getRoutes() ?? []).map((route) => route.path.replace(/(\/:[^/]+\?)+$/, ""))
    .filter((path) => path && !path.includes("/:")));
}

/** The address in the bar, without the query: that is what a rail row navigates to. */
const landedAt = () => window.location.hash.replace(/^#/, "").split("?")[0]!;

/** Every page address the applications own in this edition, deduplicated in rail order, their columns' feet included. */
const pagePaths = [
  ...new Set(
    appPartition()
      .flatMap((app) => [...app.sections.flatMap((section) => "paths" in section ? section.paths : section.pages.map(page => page.id)), ...(app.foot ? [app.foot] : [])])
      // The addresses are route patterns; the ones with parameters are covered by their own page tests.
      .filter((path) => !path.includes(":"))
      // The licence is the enterprise edition's page: this edition's navigation holds no such page, so no column lists it.
      .filter((path) => path !== platformRoutes.license.path)
      // Shared layouts may reference enterprise administration pages; OSS does not register those routes.
      .filter((path) => !path.startsWith("/permissions/"))
  ),
];

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  window.__APP_CONFIG__ = { API_BASE: "/custom-base/api/", INITIAL_ROUTE: "" };
  vi.stubGlobal("fetch", async (input: FetchInput, init?: FetchInit) => answer(input, init));
});

afterEach(() => {
  expect(drawErrors, "a page broke while the shell drew it").toEqual([]);
});

describe.each(pagePaths)("the open-source platform at %s", (path) => {
  it("draws the page into the main area", async () => {
    await open(path);

    // Either the page's own content or a page that draws no text but does draw its region: both mean the route filled
    // the main area. An empty main area is the failure this test exists for.
    const body = document.querySelector(".platform-page-body");
    expect(body, `no main area at ${path}`).not.toBeNull();
    expect(body!.innerHTML.trim(), `empty main area at ${path}`).not.toBe("");
    expect(drawErrors, `a page broke while drawing ${path}`).toEqual([]);
  });

  /*
   * An address no route serves falls through to the conversation, which also fills the main area: only the address
   * shows that the page itself was drawn (the enterprise edition lost its dashboards route this way, 2026-11-06). The page
   * stays at its address or at one of its own screens under it.
   */
  it("stays at its own address", async () => {
    await open(path);
    const landed = landedAt();
    expect(landed === path || landed.startsWith(`${path}/`), `${path} landed on ${landed}`).toBe(true);
  });
});

describe("retired object view legacy links", () => {
  it("redirects legacy object view and view editor routes to the new panel addresses", async () => {
    await open("/browser/views/Order?key=order-1");
    expect(window.location.hash.replace(/^#/, "")).toBe("/browser/views?selected=Order~order-1");
    const app = (document.querySelector("#app") as Element & { __vue_app__: App }).__vue_app__;
    const router = app.config.globalProperties.$router as Router;
    await router.push("/ontology/objects/Order/view");
    await settle();
    expect(window.location.hash.replace(/^#/, "")).toBe("/ontology/objects?selected=Order");
    await router.push("/views/Person?edit=true");
    await settle();
    expect(window.location.hash.replace(/^#/, "")).toBe("/ontology/objects?selected=Person");
    await router.push("/views/Person?key=person-1&from=workspace");
    await settle();
    expect(window.location.hash.replace(/^#/, "")).toBe("/browser/views?selected=Person~person-1&returnTo=workspace");
    await router.push("/browser/data/Order");
    await settle();
    expect(window.location.hash.replace(/^#/, "")).toBe("/browser/data?selectedClass=platform:ObjectType~Order&viewMode=table");
    expect(drawErrors).toEqual([]);
  });
});

describe("the open-source platform's old capability library links", () => {
  /*
   * The capability library's addresses, from the agents page's `?tab=capabilities` to the settings' own skill and MCP
   * screens, outlive it in bookmarks: skills are the ontology manager's now, external MCP services the system settings'.
   */
  it.each([
    ["/agents?tab=capabilities", platformRoutes.ontologySkills.path],
    ["/agents/settings?tab=capabilities", platformRoutes.ontologySkills.path],
    ["/agents/settings/capabilities", platformRoutes.ontologySkills.path],
    ["/agents/settings/skills", platformRoutes.ontologySkills.path],
    ["/agents/settings/mcp", platformRoutes.externalMcp.path],
  ])("%s lands on %s", async (path, target) => {
    await open(path);
    expect(window.location.hash).toBe(`#${target}`);
  });
});

describe("the open-source platform's conversations", () => {
  // The acceptance run found the agent platform drawing its shell but no conversation to type into.
  it("/agents/chat draws a conversation one can type into", async () => {
    await open("/agents/chat");
    await vi.waitFor(() => expect(
      document.querySelector(".platform-page-body form.composer textarea:not([disabled])"),
      "no composer at /agents/chat"
    ).not.toBeNull());
  });

  // Operations diagnosis is a conversation application: its registered conversation entry is hosted by the platform shell.
  it("/ops/diagnosis is declared as a frame-conversation entry without an ops frame panel", () => {
    const operations = catalogFixture().find((app) => app.id === "operations");
    expect(operations?.framePanelId).toBeUndefined();
    const diagnosisUse = operations?.panelUses?.find((use) => use.path === "/ops/diagnosis");
    expect(diagnosisUse && "kind" in diagnosisUse ? diagnosisUse.kind : undefined).toBe("frame-conversation");
    expect(diagnosisUse && "defaultAgent" in diagnosisUse ? diagnosisUse.defaultAgent : undefined)
      .toEqual({ kind: "preset", agentKind: "ops-diagnosis" });
    expect(operations?.groups?.map((group) => group.key)).toContain("autotest");
  });
});

describe("the open-source platform's former settings addresses", () => {
  it("forwards the former parent pages' addresses to their first page", async () => {
    await open("/settings/model-config");
    expect(landedAt()).toBe("/settings/model-config/usage");
    await open("/settings/system-config");
    expect(landedAt()).toBe("/settings/system-config/general");
    await open("/settings/records");
    expect(landedAt()).toBe("/settings/records/audit-log");
  });

  it.each([
    ["/ontology/models", "#/settings/model-config/usage"],
    ["/settings/model-config/ontology", "#/settings/model-config/usage"],
    ["/agents/settings/models", "#/settings/model-config/usage"],
    ["/settings/model-config/agents", "#/settings/model-config/usage"],
    ["/settings/model-config/app-builder", "#/settings/model-config/usage"],
  ])("forwards the retired model direct link %s to %s", async (path, expectedHash) => {
    await open(path);
    expect(window.location.hash).toBe(expectedHash);
  });

});

describe("the open-source platform's rail", () => {
  it("opens a page this edition serves for every application", async () => {
    await open("/ontology/objects");
    // Every row on the rail that switches the shell opens somewhere. The personal workspace keeps its address while
    // its rail entry is hidden for now.
    const rows = [...document.querySelectorAll<HTMLButtonElement>("nav.platform-rail .rail-item > button.rail-row")];
    expect(rows.length).toBeGreaterThan(1);

    let previous = landedAt();
    for (const row of rows) {
      const before = previous;
      row.click();
      await settle();
      const landed = landedAt();
      const name = row.textContent?.trim();
      // Which address an application opens is its own decision; what must hold is that the row leaves the current page
      // and lands on one this edition serves. A row aimed at an address with no route falls through to the catch-all and
      // stays where it was, which is how clicking 智能体平台 and 运维诊断 once did nothing.
      expect(landed, `the rail row ${name} did not leave ${before}`).not.toBe(before);
      expect(servedNow().has(landed), `the rail row ${name} opened ${landed}, which this edition does not serve`).toBe(true);
      const main = document.querySelector(".platform-page-body, .agent-shell");
      expect(main?.innerHTML.trim(), `empty main area after ${name}`).not.toBe("");
      previous = landed;
    }
  });
});

/*
 * The built-in applications' panel entries against their native menu tables (big main's ruling, 2026-11-21): while a
 * native application's pages are replaced one by one, its menu table still places them. An entry with a menu name must
 * have a place in it, and every address the table lists is either a native page this edition serves or a declared
 * entry — never both, which would leave two pages at one address, and never neither, which would list a page nothing
 * opens. Checked here, where the edition's own router says which native pages it serves.
 */
describe("the built-in applications' panel entries", () => {
  it("stand where the native menu tables list them, and no listed address is both a native page and an entry, or neither", async () => {
    await open(platformRoutes.home.path);
    // As above: the enterprise edition's own pages are its run's to check, this edition registers none of them.
    const own = (path: string) => path !== platformRoutes.license.path && !path.startsWith("/permissions/");
    expect(nativeEntryConflicts(served, builtinApplications(), own)).toEqual([]);
  });
});
