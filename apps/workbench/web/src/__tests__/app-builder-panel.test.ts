import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { agentSessionHistoryValueSchema } from "@ontomato/contracts/agent-session-read-values";
import { appsSdkComponentCatalogEntrySchema } from "@ontomato/contracts/apps-sdk";
import { expandPanelAuthoringMember } from "@ontomato/contracts/panel-authoring-expansion";
import { panelAuthoringManifestSchema } from "@ontomato/contracts/panel-authoring";
import { panelAddress, type ProductPanelReadRequest } from "@ontomato/contracts/panel-host";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import {
  AGENT_DEFINITION,
  AGENT_SESSION,
  APPLICATION,
  APPLICATION_CREATE_DRAFT,
  APPLICATION_DELETE_DRAFT,
  APPLICATION_PUBLISH_BUILDER_SOURCE,
  APPLICATION_RESTORE_SOURCE_COMMIT,
  APPLICATION_ROLLBACK_BUILDER_RELEASE,
  APPLICATION_SYNC_BUILDER_SOURCE,
  APPLICATION_UPDATE_BUILDER_META,
  platformObjectTypes,
} from "@ontomato/contracts/platform-object-types";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import { builtinProductProjectionInputSchema, type ProductProjection } from "@ontomato/contracts/product-panels";
import { components } from "../../../../../packages/apps-sdk/src/catalogue";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import PanelApplicationRoute from "../../../../../packages/platform-web/src/pages/PanelApplicationRoute.vue";
import source from "../../../../../packages/workbench-ui/resources/builtin-panels/app-builder/panel.json";
import html from "../../../../../packages/workbench-ui/resources/builtin-panels/app-builder/panel.html?raw";
import module from "../../../../../packages/workbench-ui/resources/builtin-panels/app-builder/panel.mjs?raw";
import projectionSources from "../../../../../packages/workbench-ui/resources/builtin-panels/app-builder/projections.json";
import {
  frameDatum,
  installPlatform,
  leaveFrame,
  mountPlatformPage,
  nothingAt,
  panelAnswer,
  panelRecord,
  panelSnapshot,
  panelUse,
  type Sent,
} from "./panel-frame";

const APP_ID = "app-builder";
const ENTRY_PATH = "/app-builder";
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_COMMIT = "a".repeat(40);
const TIMESTAMP = "2026-11-25T00:00:00Z";

const use = panelUse(
  "app-builder-main",
  "app-builder",
  "builtin-product-app-builder",
  ENTRY_PATH,
);

const applicationTypeEntry = platformTypeTableEntrySchema.parse({
  ...platformObjectTypes[APPLICATION],
  operations: [
    { id: APPLICATION_DELETE_DRAFT, kind: "action", effect: "write", batch: false, inputSchema: { type: "object" }, target: { source: "input", input: "target" } },
    { id: "applications.delete", kind: "action", effect: "write", batch: false, inputSchema: { type: "object" }, target: { source: "input", input: "target" } },
    { id: APPLICATION_SYNC_BUILDER_SOURCE, kind: "action", effect: "write", batch: false, inputSchema: { type: "object" }, target: { source: "input", input: "target" } },
    { id: APPLICATION_RESTORE_SOURCE_COMMIT, kind: "action", effect: "write", batch: false, inputSchema: { type: "object", properties: { commit: { type: "string" } } }, target: { source: "input", input: "target" } },
    { id: APPLICATION_CREATE_DRAFT, kind: "action", effect: "write", batch: false, inputSchema: { type: "object" }, target: { source: "none" } },
    { id: APPLICATION_UPDATE_BUILDER_META, kind: "action", effect: "write", batch: false, inputSchema: { type: "object" }, target: { source: "input", input: "target" } },
    { id: APPLICATION_PUBLISH_BUILDER_SOURCE, kind: "action", effect: "write", batch: false, inputSchema: { type: "object" }, target: { source: "input", input: "target" } },
    { id: APPLICATION_ROLLBACK_BUILDER_RELEASE, kind: "action", effect: "write", batch: false, inputSchema: { type: "object", properties: { releaseId: { type: "string" } } }, target: { source: "input", input: "target" } },
  ],
});

const { members: authoring, ...manifest } = panelAuthoringManifestSchema.parse(source.manifest);
const catalogue = components.map((component) =>
  appsSdkComponentCatalogEntrySchema.parse({
    ...component,
    ports: { props: [], events: [], slots: [] },
  }),
);
function platformProjection(
  id: string,
  input: ReturnType<typeof builtinProductProjectionInputSchema.parse>,
): ProductProjection {
  return {
    ...input,
    id,
    domainId: null,
    ownerId: null,
    editable: false,
    revision: 1,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };
}

const projections = new Map(projectionSources.map(({ id, input }) =>
  [id, platformProjection(id, builtinProductProjectionInputSchema.parse(input))] as const,
));
const members = Object.fromEntries(
  Object.entries(authoring).map(([name, definition]) => {
    if (!("component" in definition)) return [name, definition];
    const { projection, placement } = expandPanelAuthoringMember(name, definition, {
      state: manifest.state,
      typeTable: {
        objectTypes: {
          [APPLICATION]: applicationTypeEntry,
          [AGENT_SESSION]: platformTypeTableEntrySchema.parse({ ...platformObjectTypes[AGENT_SESSION], operations: [] }),
          [AGENT_DEFINITION]: platformTypeTableEntrySchema.parse({ ...platformObjectTypes[AGENT_DEFINITION], operations: [] }),
        },
      },
      components: catalogue,
    });
    projections.set(definition.id!, platformProjection(definition.id!, {
      ...projection,
      name,
      description: name,
      visibility: "platform",
    }));
    return [name, { ...placement, target: { projectionId: definition.id! } }];
  }),
);

const chatProjection = projections.get("builtin-product-app-builder-chat")!;

function readBuilderChat(request: Sent) {
  const read = frameDatum(request, "chat", chatProjection);
  if (!read) return;
  if (read.dataName === "candidates") {
    return read.ready([{
      className: AGENT_DEFINITION,
      primaryKey: AGENT_ID,
      label: "App Builder",
      subtitle: "Builds applications",
      fields: { icon: "" },
      outputs: { applicationId: APP_ID, kind: "app-builder" },
    }]);
  }
  expect(read.inputs.sessionTarget).toEqual({ className: AGENT_SESSION, primaryKey: SESSION_ID });
  if (read.dataName === "taskSnapshot") {
    return read.ready({ sessionId: SESSION_ID, tasks: [], queuedRuns: [], preparationFailures: [] });
  }
  if (read.dataName === "runArtifacts") return read.ready([]);
  if (read.dataName !== "history") return;

  const run = {
    id: "33333333-3333-4333-8333-333333333333", status: "stopped", stopReason: "stop", errorMessage: null,
    answerMessageId: "44444444-4444-4444-8444-444444444444", workspaceCommit: WORKSPACE_COMMIT,
    createdAt: TIMESTAMP, finishedAt: TIMESTAMP, process: [],
  };
  const messages = [
    {
      id: "55555555-5555-4555-8555-555555555555", runId: run.id, messageSeq: 1, contextSeq: 1,
      message: { role: "user", content: "Build an orders list", timestamp: 1 },
    },
    {
      id: run.answerMessageId, runId: run.id, messageSeq: 2, contextSeq: 2,
      message: { role: "assistant", content: [{ type: "text", text: "Built the orders list" }], stopReason: "stop", timestamp: 2 },
    },
  ];
  return read.ready(agentSessionHistoryValueSchema.parse({
    session: {
      id: SESSION_ID, agentId: AGENT_ID, applicationId: APP_ID, title: "Build orders list",
      createdAt: TIMESTAMP, updatedAt: TIMESTAMP,
      latestRun: { id: run.id, status: run.status, stopReason: run.stopReason },
    },
    messages,
    pendingQuestions: [],
    runs: [run],
    latestRun: {
      run, cursor: { runId: run.id, streamId: "66666666-6666-4666-8666-666666666666", seq: 2 }, messages,
      pendingQuestions: [], pendingMessages: [], artifacts: [],
    },
    replyPosition: null,
    page: { messageSeq: 2, olderCursor: null, nextCursor: null, throughCursor: "orders-cursor" },
  }));
}

const appBuilderPanel = {
  ...panelRecord(use.panelId, "App builder", definePanel({ ...manifest, members })),
  visibility: "platform" as const,
  domainId: null,
  ownerId: null,
  editable: false as const,
  content: { html, module, messages: source.content.messages },
};

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 120; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

afterEach(() => {
  leaveFrame();
  useApplicationCatalog().applications.value = [];
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("builtin-product-app-builder three-column panel", () => {
  it("mounts without Vue warnings, renders left rail, AgentChat, AppPreview, tabs, and publish drawer", async () => {
    const vueWarnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      const msg = args.map(String).join(" ");
      if (msg.includes("[Vue warn]")) vueWarnings.push(msg);
    });

    const previewRequests: string[] = [];
    const objectRefresh = ref<InstanceType<typeof PanelApplicationRoute>["$props"]["objectRefresh"]>(null);
    let sessionRunning = false;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: use.path, component: { template: "<div />" } }],
    });

    const feedbackPath = `/api/assistant/sessions/${SESSION_ID}/feedback`;
    const sent = installPlatform((request: Sent) => {
      const { path } = request;
      if (path === feedbackPath && request.method === "GET") return Response.json({ feedback: [] });
      if (path === `/api/data-query/platform/applications/${APP_ID}/panel-uses`) {
        return Response.json({
          data: { applicationId: APP_ID, entry: { path: ENTRY_PATH, renderer: "panels" }, panelUses: [use] },
        });
      }
      if (path === `/api/product-panels/${appBuilderPanel.id}`) return panelAnswer(appBuilderPanel, request);
      if (path === `/api/product-panels/${appBuilderPanel.id}/snapshot`) {
        return panelSnapshot(appBuilderPanel, Object.fromEntries(projections), request);
      }
      if (path.startsWith("/api/product-projections/")) {
        return Response.json({ projection: projections.get(path.split("/").at(-1)!) });
      }
      if (path.startsWith("/api/product-panels/preview/app/")) {
        previewRequests.push(path);
        return Response.json({ kind: "empty", appId: "app-orders" });
      }
      if (path === "/api/product-panels/read") {
        const body = request.body as ProductPanelReadRequest;
        const member = body.memberPath[0]?.member;
        if ("operations" in body) {
          return Response.json({ status: "ready", value: {} });
        }
        if (member === "chat") return readBuilderChat(request) ?? nothingAt(request);
        if (member === "projects") {
          return Response.json({
            status: "ready",
            value: [
              {
                className: APPLICATION,
                primaryKey: "app-orders",
                label: "Orders Portal",
                fields: { icon: "package", statusTag: "Draft", published: false },
              },
              {
                className: APPLICATION,
                primaryKey: "app-billing",
                label: "Billing Console",
                fields: { icon: "wallet", statusTag: "", published: true },
              },
            ],
          });
        }
        if (member === "sessions") {
          const targetKey = (body.inputs?.target as { primaryKey?: string } | undefined)?.primaryKey;
          if (targetKey === "app-orders") {
            return Response.json({
              status: "ready",
              sourceObjectTypes: [AGENT_SESSION],
              value: {
                rows: [
                  {
                    className: AGENT_SESSION,
                    primaryKey: SESSION_ID,
                    label: "Build orders list",
                    fields: { runningDot: sessionRunning ? "Session is running" : "" },
                  },
                ],
                hasMore: true,
                nextCursor: "cursor-page-2",
              },
            });
          }
          return Response.json({ status: "ready", value: { rows: [], hasMore: false }, sourceObjectTypes: [AGENT_SESSION] });
        }
        if (member === "project") {
          return Response.json({
            status: "ready",
            value: {
              className: APPLICATION,
              primaryKey: "app-orders",
              label: "Orders Portal",
              fields: {
                shortHeadCommit: "abc1234",
                busyLabel: "Idle",
              },
              outputs: {
                name: "Orders Portal",
                icon: "package",
                published: false,
                openPath: "",
                managePath: "",
                headCommit: "abc1234567890",
                busy: false,
                hasDrift: true,
                driftCount: 1,
                driftItemsJson: JSON.stringify([{ kind: "panel", id: "panel-orders", label: "Orders Panel", status: "modified" }]),
                hasConflicts: false,
                conflictCount: 0,
                conflictFilesJson: "[]",
                previewEntriesJson: JSON.stringify([{ id: "main", label: "Main" }]),
              },
            },
          });
        }
        if (member === "sourceFiles") {
          return Response.json({
            status: "ready",
            value: [
              {
                primaryKey: "application.json",
                label: "application.json",
                fields: { path: "application.json", size: 120, isText: true, language: "json" },
              },
            ],
          });
        }
        if (member === "sourceFile") {
          return Response.json({
            status: "ready",
            value: {
              primaryKey: "application.json",
              label: "application.json",
              fields: {
                path: "application.json",
                content: '{"id":"app-orders"}',
                language: "json",
                isText: true,
                nonTextNotice: "",
              },
            },
          });
        }
        if (member === "sourceDiff") {
          return Response.json({
            status: "ready",
            value: {
              className: APPLICATION,
              primaryKey: "app-orders",
              label: "Diff",
              fields: {
                content: "diff --git a/application.json b/application.json\n--- a/application.json\n+++ b/application.json\n@@ -1 +1 @@\n-old\n+new",
              },
            },
          });
        }
        if (member === "sourceCommits") {
          return Response.json({
            status: "ready",
            value: {
              rows: [
                {
                  className: APPLICATION,
                  primaryKey: "abc1234567890",
                  label: "Initial scaffold",
                  fields: {
                    id: "abc1234567890",
                    shortId: "abc1234",
                    message: "Initial scaffold",
                    createdAt: "2026-11-25T10:00:00Z",
                    isPublishable: true,
                    isHead: true,
                  },
                },
              ],
              hasMore: false,
              total: 1,
            },
          });
        }
        if (member === "releases") {
          return Response.json({ status: "ready", value: [] });
        }
        return Response.json({ status: "empty" });
      }
      return nothingAt(request);
    });

    useApplicationCatalog().applications.value = [
      {
        id: APP_ID,
        kind: "product",
        names: { en: "App builder" },
        descriptions: {},
        icon: "builder",
        rail: "apps",
        category: "build",
        sort: 0,
        entry: { path: ENTRY_PATH, renderer: "panels" },
        scheduleAdapter: null,
        releaseId: null,
        panelUses: [use],
      },
    ];

    await router.push(panelAddress(use.path, {}, appBuilderPanel.manifest));
    const Host = defineComponent({
      setup() {
        return () => h(PanelApplicationRoute, { applicationId: APP_ID, objectRefresh: objectRefresh.value });
      },
    });

    const mounted = mountPlatformPage(() => h(Host), router);
    await waitFor(() => mounted.element.querySelector(".ab-rail") !== null, "app-builder rail rendered");
    await waitFor(
      () => {
        const chatCol = mounted.element.querySelector(".ab-chat-col");
        return chatCol !== null && chatCol.querySelector("textarea") !== null;
      },
      "embedded AgentChat resolved app-builder preset and rendered composer",
    );

    // Default entry keeps the right workspace pane closed and places the reopen button at top-right of chat.
    expect(mounted.element.querySelector(".ab-pane")).toBeNull();
    expect(previewRequests).toEqual([]);
    const initialReopenBtn = mounted.element.querySelector<HTMLButtonElement>(".ab-chat-col > .ab-reopen-pane");
    expect(initialReopenBtn).not.toBeNull();
    expect(mounted.element.querySelector(".ab-composer-context")).toBeNull();
    expect(mounted.element.querySelector(".ab-chat-col")?.textContent ?? "").not.toContain("This agent is not available");

    // Left rail renders a Codex-style project tree: no search bar, no leading expand column, active app auto-expanded.
    expect(mounted.element.querySelector(".ab-rail .sdk-object-list-search")).toBeNull();
    expect(mounted.element.querySelector(".ab-rail-projects .sdk-object-list-row-expand")).toBeNull();
    await waitFor(
      () => {
        const sessions = mounted.element.querySelector(".ab-rail-sessions");
        return sessions !== null && (sessions.textContent ?? "").includes("Build orders list");
      },
      "active app auto-expanded and rendered nested session",
    );
    expect(mounted.element.querySelector(".ab-rail-sessions .sdk-object-list-load-more")).not.toBeNull();

    const runningDot = () => mounted.element.querySelector('.ab-rail-sessions [title="Session is running"]');
    const changedSession = { objectType: AGENT_SESSION, primaryKey: SESSION_ID };
    expect(runningDot()).toBeNull();
    sessionRunning = true;
    objectRefresh.value = {
      seq: 1,
      target: changedSession,
      affected: { objectTypes: [AGENT_SESSION], objects: [changedSession] },
    };
    await waitFor(() => runningDot() !== null, "session run change rereads the mounted project list");

    // Expanding a second app keeps the first expanded (multiple expand) and selects the newly expanded app.
    const projectButtons = Array.from(
      mounted.element.querySelectorAll<HTMLButtonElement>(
        ".ab-rail-projects > .sdk-object-list > .sdk-object-list-items > .sdk-object-list-row > .sdk-object-list-row-main > .sdk-object-list-item-btn",
      ),
    );
    expect(projectButtons.length).toBe(2);
    projectButtons[1]!.click();
    await waitFor(
      () =>
        mounted.element.querySelectorAll(
          '.ab-rail-projects > .sdk-object-list > .sdk-object-list-items > .sdk-object-list-row[data-expanded="true"]',
        ).length === 2,
      "multiple applications stay expanded simultaneously",
    );
    // Clicking a session under Orders Portal switches back to Orders Portal.
    const orderSessionBtn = Array.from(
      mounted.element.querySelectorAll<HTMLButtonElement>(".ab-rail-sessions .sdk-object-list-item-btn"),
    ).find((btn) => (btn.textContent ?? "").includes("Build orders list"));
    expect(orderSessionBtn).toBeDefined();
    orderSessionBtn!.click();

    // Open the right workspace pane from the top-right reopen button.
    initialReopenBtn!.click();
    await waitFor(() => mounted.element.querySelector(".ab-pane") !== null, "pane opened from top-right button");
    await waitFor(
      () => previewRequests.some((url) => url.includes("/api/product-panels/preview/app/app-orders")),
      "AppPreview queried preview descriptor for app-orders",
    );
    await waitFor(
      () => (mounted.element.querySelector(".ab-composer-context")?.textContent ?? "").includes("Orders Portal"),
      "carried page chip shows Orders Portal once pane is open",
    );

    await waitFor(
      () => mounted.element.querySelector(".ab-commit-hash") !== null,
      "the reply footer shows its public workspace commit",
    );
    mounted.element.querySelector<HTMLButtonElement>(".ab-commit-hash")!.click();
    await waitFor(() => router.currentRoute.value.query.commit === WORKSPACE_COMMIT, "reply footer opens the matching commit");
    const chatRequests = sent.filter(({ path }) => path === "/api/assistant/agents" || path.startsWith("/api/assistant/sessions"));
    expect(chatRequests.map(({ method, path }) => ({ method, path }))).toEqual([{ method: "GET", path: feedbackPath }]);

    // Switch right pane tabs to Files, Changes, and History, waiting for each tab's data read to settle.
    const tabs = Array.from(mounted.element.querySelectorAll<HTMLButtonElement>(".ab-tab"));
    expect(tabs.length).toBe(4);
    tabs[1]!.click();
    await waitFor(
      () => {
        const filesTab = mounted.element.querySelector(".ab-files-tab");
        return filesTab !== null && (filesTab.textContent ?? "").includes("application.json");
      },
      "Files tab rendered sourceFiles tree",
    );
    tabs[2]!.click();
    await waitFor(
      () => {
        const changesTab = mounted.element.querySelector(".ab-changes-tab");
        return changesTab !== null && (changesTab.textContent ?? "").includes("application.json");
      },
      "Changes tab rendered sourceDiff content",
    );
    tabs[3]!.click();
    await waitFor(
      () => {
        const historyTab = mounted.element.querySelector(".ab-history-tab");
        return historyTab !== null && (historyTab.textContent ?? "").includes("Initial scaffold");
      },
      "History tab rendered sourceCommits row",
    );

    // Close pane and restore via the top-right reopen button.
    const fullBtn = mounted.element.querySelector<HTMLButtonElement>(".ab-tool-btn[aria-label]");
    expect(fullBtn).not.toBeNull();
    const closeBtn = Array.from(mounted.element.querySelectorAll<HTMLButtonElement>(".ab-tool-btn")).at(-1)!;
    closeBtn.click();
    await waitFor(() => mounted.element.querySelector(".ab-pane") === null, "pane closed");
    await waitFor(() => mounted.element.querySelector(".ab-chat-col > .ab-reopen-pane") !== null, "top-right reopen button rendered");
    const reopenBtn = mounted.element.querySelector<HTMLButtonElement>(".ab-chat-col > .ab-reopen-pane")!;
    reopenBtn.click();
    await waitFor(() => mounted.element.querySelector(".ab-pane") !== null, "pane re-expanded");

    // Open Publish Drawer and verify live-definition drift banner appears.
    const publishBtn = Array.from(mounted.element.querySelectorAll<HTMLButtonElement>(".ab-pane-tools button"))
      .find((btn) => (btn.textContent ?? "").includes("Publish"));
    expect(publishBtn).toBeDefined();
    publishBtn!.click();
    await waitFor(
      () => (document.body.textContent ?? "").includes("Orders Panel"),
      "Publish drawer renders drift item",
    );

    // Assert zero Vue undefined-property warnings occurred.
    expect(vueWarnings.filter((w) => w.includes("was accessed during render"))).toEqual([]);
  });

  it("reconciles a stale ?app= query to the first available project once projects load", async () => {
    const previewRequests: string[] = [];
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: use.path, component: { template: "<div />" } }],
    });

    installPlatform((request: Sent) => {
      const { path } = request;
      if (path === `/api/data-query/platform/applications/${APP_ID}/panel-uses`) {
        return Response.json({
          data: { applicationId: APP_ID, entry: { path: ENTRY_PATH, renderer: "panels" }, panelUses: [use] },
        });
      }
      if (path === `/api/product-panels/${appBuilderPanel.id}`) return panelAnswer(appBuilderPanel, request);
      if (path === `/api/product-panels/${appBuilderPanel.id}/snapshot`) {
        return panelSnapshot(appBuilderPanel, Object.fromEntries(projections), request);
      }
      if (path.startsWith("/api/product-projections/")) {
        return Response.json({ projection: projections.get(path.split("/").at(-1)!) });
      }
      if (path.startsWith("/api/product-panels/preview/app/")) {
        previewRequests.push(path);
        return Response.json({ kind: "empty", appId: path.split("/").at(-1) });
      }
      if (path === "/api/product-panels/read") {
        const body = request.body as ProductPanelReadRequest;
        const member = body.memberPath[0]?.member;
        if ("operations" in body) return Response.json({ status: "ready", value: {} });
        if (member === "chat") return readBuilderChat(request) ?? nothingAt(request);
        if (member === "projects") {
          return Response.json({
            status: "ready",
            value: [
              {
                className: APPLICATION,
                primaryKey: "app-orders",
                label: "Orders Portal",
                fields: { icon: "package", statusTag: "Draft", published: false },
              },
            ],
          });
        }
        if (member === "project") {
          const targetKey = (body.inputs?.target as { primaryKey?: string } | undefined)?.primaryKey;
          if (targetKey !== "app-orders") {
            return Response.json({ status: "error", message: "Application not found" });
          }
          return Response.json({
            status: "ready",
            value: {
              className: APPLICATION,
              primaryKey: "app-orders",
              label: "Orders Portal",
              fields: { shortHeadCommit: "abc1234", busyLabel: "Idle" },
              outputs: {
                name: "Orders Portal",
                icon: "package",
                published: false,
                openPath: "",
                managePath: "",
                headCommit: "abc1234567890",
                busy: false,
                hasDrift: false,
                driftCount: 0,
                driftItemsJson: "[]",
                hasConflicts: false,
                conflictCount: 0,
                conflictFilesJson: "[]",
                previewEntriesJson: "[]",
              },
            },
          });
        }
        if (member === "sessions") {
          return Response.json({ status: "ready", value: { rows: [], hasMore: false } });
        }
        if (member === "releases" || member === "sourceFiles") {
          return Response.json({ status: "ready", value: [] });
        }
        return Response.json({ status: "ready", value: { primaryKey: "app-orders", label: "Orders Portal", fields: {} } });
      }
      return nothingAt(request);
    });

    const catalog = useApplicationCatalog();
    catalog.applications.value = [
      {
        id: APP_ID,
        kind: "product",
        names: { en: "App builder" },
        descriptions: {},
        icon: "builder",
        rail: "apps",
        category: "build",
        sort: 0,
        entry: { path: ENTRY_PATH, renderer: "panels" },
        scheduleAdapter: null,
        releaseId: null,
        panelUses: [use],
      },
    ];

    await router.push(
      panelAddress(
        use.path,
        { app: { className: APPLICATION, primaryKey: "app-deleted-stale" }, pane: "side" },
        appBuilderPanel.manifest,
      ),
    );
    const Host = defineComponent({
      setup() {
        return () => h(PanelApplicationRoute, { applicationId: APP_ID });
      },
    });
    const mounted = mountPlatformPage(() => h(Host), router);
    await waitFor(
      () => previewRequests.some((url) => url.includes("/api/product-panels/preview/app/app-orders")),
      "stale app state reconciled to first available project app-orders",
    );
    expect(mounted.element.textContent ?? "").toContain("Orders Portal");
  });
});
