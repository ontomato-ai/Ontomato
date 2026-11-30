import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { components } from "../../../../../apps-sdk/src/catalogue";
import * as panelCheck from "@ontomato/contracts/panel-check";
import { PERMISSION_POLICY, SERVICE_LOG } from "@ontomato/contracts/platform-object-types";
import { installContentLayout } from "../../../content/layout";
import { workbenchApplications } from "../../applications/builtins";

const { query } = vi.hoisted(() => ({ query: vi.fn<[sql: string, params?: unknown[]], void>() }));
vi.mock("../../../infrastructure/postgres-transaction", () => ({
  transaction: (action: (client: { query: typeof query }) => unknown) => action({ query }),
}));
vi.mock("../entry-dependency-store", async original => ({
  ...await original<typeof import("../entry-dependency-store")>(),
  installBuiltinPanelDependencies: vi.fn(),
}));

vi.mock("../../app-builder/sdk", () => ({
  readCurrentAppSdkComponents: async () => ({
    version: "test",
    digest: "0".repeat(64),
    catalogue: {
      version: "test",
      components: components.map((component) => ({
        ...component,
        ports: { props: [], slots: [], events: [] },
      })),
    },
  }),
}));

installContentLayout({
  runtimeRoot: process.cwd(),
  publicSkillsRoot: process.cwd(),
  prompts: [],
  knowledgeRoot: process.cwd(),
  runtimeResources: [],
});

const { readBuiltinProducts, registerBuiltinProducts } = await import("../builtin-products");

describe("readBuiltinProducts", () => {
  it("accepts the conversation workbench bindings to the shipped schedules panel", async () => {
    const schedulesRoot = path.resolve(__dirname, "../../../../../platform-schedules/resources/builtin-panels");
    const bundle = await mkdtemp(path.join(tmpdir(), "builtin-schedules-"));
    const parent = path.join(bundle, "conversation-workbench");
    try {
      await mkdir(parent);
      for (const directory of ["schedules", "scheduled-task-run-detail"]) {
        await symlink(path.join(schedulesRoot, directory), path.join(bundle, directory));
      }
      await writeFile(path.join(bundle, "index.json"), JSON.stringify(["conversation-workbench", "schedules", "scheduled-task-run-detail"]));
      await writeFile(path.join(parent, "registration.json"), JSON.stringify({
        panels: [{ id: "builtin-product-conversation-workbench", input: { name: "Conversation workbench", description: "" } }],
      }));
      await writeFile(path.join(parent, "panel.html"), "<main><panel-part name=\"schedules\"></panel-part></main>");
      await writeFile(path.join(parent, "panel.json"), JSON.stringify({ manifest: {
        state: {
          agent: { type: { kind: "scalar", type: "string" } },
          scheduleCompose: { type: { kind: "scalar", type: "string" } },
          scheduleValues: { type: { kind: "json" } },
          createdTask: { type: { kind: "object", objectType: "platform:Trigger" } },
          createCancelled: { type: { kind: "scalar", type: "boolean" } },
        },
        members: { schedules: {
          target: { panelId: "builtin-product-scheduled-tasks" },
          inputs: {
            workspace: { literal: "agent" },
            app: { literal: "agents" },
            workspaceAgent: { state: "agent" },
            workspaceCompose: { state: "scheduleCompose" },
            initialValues: { state: "scheduleValues" },
          },
          outputs: {
            workspaceCompose: { state: "scheduleCompose" },
            createdTask: { state: "createdTask" },
            createCancelled: { state: "createCancelled" },
          },
        } },
      } }));

      await expect(readBuiltinProducts(bundle)).resolves.toBeDefined();
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });

  it("loads short and formal candidates from their owner directory before checking references", async () => {
    const bundle = await mkdtemp(path.join(tmpdir(), "builtin-candidates-"));
    const reader = path.join(bundle, "reader");
    const owner = path.join(bundle, "owner");
    const shortId = "builtin-product-short-list";
    const formalId = "builtin-product-formal-list";
    const formal = {
      name: "Formal list", description: "", visibility: "platform", componentId: "@ontomato/sdk:ObjectList",
      inputs: {}, outputs: {}, config: {},
      data: { rows: { source: { type: { kind: "PlatformObjectType", id: "platform:ObjectType" } }, read: "list", params: {} } },
    };
    const short = { component: "ObjectList", type: "platform:ObjectType", data: { rows: "list" } };
    const candidates = [
      { id: shortId, input: short },
      { id: formalId, input: formal },
    ];
    try {
      await writeFile(path.join(bundle, "index.json"), JSON.stringify(["reader", "owner"]));
      for (const [directory, name, members] of [
        [reader, "reader", { count: { target: { fromState: "choice", candidates: { projectionIds: [shortId, formalId] } } } }],
        [owner, "owner", {}],
      ] as const) {
        await mkdir(directory);
        await writeFile(path.join(directory, "registration.json"), JSON.stringify({
          panels: [{ id: `builtin-product-${name}`, input: { name, description: "" } }],
        }));
        await writeFile(path.join(directory, "panel.json"), JSON.stringify({
          manifest: { state: { choice: { type: { kind: "object", objectType: "platform:ProductProjection" } } }, members },
        }));
        await writeFile(path.join(directory, "panel.html"), "<main></main>");
      }
      const file = path.join(owner, "projections.json");
      await writeFile(file, JSON.stringify(candidates));
      const component = components.find(({ componentId }) => componentId === "ObjectList");
      expect(component?.data?.supplement?.required).toBe(false);
      await registerBuiltinProducts(bundle);
      const [, params] = query.mock.calls.find(([, args]) => Array.isArray(args?.[0]) && args[0].includes(formalId))!;
      const [ids, definitions] = params as [string[], string[]];
      for (const id of [shortId, formalId]) {
        expect(JSON.parse(definitions[ids.indexOf(id)]).data).toEqual(formal.data);
      }

      await writeFile(file, JSON.stringify([candidates[0]]));
      await expect(readBuiltinProducts(bundle)).rejects.toThrow(new RegExp(formalId));

      await writeFile(file, JSON.stringify([candidates[0], { id: formalId, input: { ...formal, componentId: "@ontomato/sdk:MissingCount" } }]));
      await expect(readBuiltinProducts(bundle)).rejects.toMatchObject({ code: "PANEL_COMPONENT_UNAVAILABLE" });
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });

  it("registers the shipped ops live logs entry and its two expanded projections", async () => {
    const operationApp = workbenchApplications.find(app => app.id === "operations")!;
    const entry = operationApp.declaration.panelUses?.find(use => use.id === "ops-live-logs");
    expect(entry).toMatchObject({
      pageKey: "ops-live-logs",
      panelId: "builtin-product-ops-live-logs",
      path: "/ops/live-logs",
    });
    const assets = path.resolve(__dirname, "../../../../../platform-admin/resources/builtin-panels/ops-live-logs");
    const bundle = await mkdtemp(path.join(tmpdir(), "builtin-live-logs-"));
    const firstQuery = query.mock.calls.length;
    try {
      await symlink(assets, path.join(bundle, "ops-live-logs"));
      await writeFile(path.join(bundle, "index.json"), JSON.stringify(["ops-live-logs"]));
      await registerBuiltinProducts(bundle);

      const written = new Map<string, unknown>();
      for (const [, params] of query.mock.calls.slice(firstQuery)) {
        const [ids, definitions] = params ?? [];
        if (!Array.isArray(ids) || !Array.isArray(definitions)) continue;
        ids.forEach((id: string, index) => written.set(id, JSON.parse(definitions[index])));
      }
      const workbench = "builtin-product-ops-live-logs-workbench";
      const backend = "builtin-product-ops-live-logs-backend";
      expect(written.get("builtin-product-ops-live-logs")).toMatchObject({
        manifest: { members: {
          workbenchLogs: { target: { projectionId: workbench } },
          backendLogs: { target: { projectionId: backend } },
        } },
      });
      for (const [id, source] of [[workbench, "workbench"], [backend, "backend"]]) {
        expect(written.get(id!)).toMatchObject({
          componentId: "@ontomato/sdk:ServiceLogColumn",
          config: { source },
          data: { lines: { read: source === "workbench" ? "workbenchLines" : "backendLines", source: { type: { kind: "PlatformObjectType", id: SERVICE_LOG } } } },
        });
      }
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });

  it("loads and validates every shipped builtin panel and platform projection against startup schemas", async () => {
    const packagesRoot = path.resolve(__dirname, "../../../../..");
    const roots = [
      path.join(packagesRoot, "ontology-manager/resources/builtin-panels"),
      path.join(packagesRoot, "platform-schedules/resources/builtin-panels"),
      path.join(packagesRoot, "platform-admin/resources/builtin-panels"),
      path.join(packagesRoot, "platform-shell/resources/builtin-panels"),
      path.join(packagesRoot, "workbench-ui/resources/builtin-panels"),
    ];

    const bundle = await mkdtemp(path.join(tmpdir(), "builtin-products-test-"));
    try {
      const entries: string[] = [];
      for (const root of roots) {
        for (const dirent of await readdir(root, { withFileTypes: true })) {
          if (!dirent.isDirectory()) continue;
          const relative = `${path.basename(path.resolve(root, "../.."))}-${dirent.name}`;
          await symlink(path.join(root, dirent.name), path.join(bundle, relative));
          entries.push(relative);
        }
      }
      await writeFile(path.join(bundle, "index.json"), JSON.stringify(entries));

      const { panels, projections } = await readBuiltinProducts(bundle);

      expect(panels.size).toBe(entries.length);
      expect(projections.size).toBeGreaterThan(0);
      expect(panels.has("builtin-product-ontology-actions")).toBe(true);
      expect(panels.has("builtin-product-ontology-action-detail")).toBe(true);
      expect(panels.has("builtin-product-ontology-metric-views")).toBe(true);
      expect(panels.has("builtin-product-ontology-metric-view-detail")).toBe(true);
      expect(panels.has("builtin-product-ontology-functions")).toBe(true);
      expect(panels.has("builtin-product-ontology-function-detail")).toBe(true);
      expect(panels.has("builtin-product-agent-settings")).toBe(true);
      expect(panels.has("builtin-product-agent-detail")).toBe(true);

      const agentsCatalog = panels.get("builtin-product-agent-settings")!;
      expect(agentsCatalog.manifest.state).toHaveProperty("search");
      expect(agentsCatalog.manifest.state).toHaveProperty("creating");
      expect(agentsCatalog.manifest.state).toHaveProperty("detailPath");
      expect(agentsCatalog.manifest.state).not.toHaveProperty("selected");
      expect(agentsCatalog.manifest.state).not.toHaveProperty("mode");
      expect(agentsCatalog.content.html).not.toContain("two-pane-layout");

      const agentDetail = panels.get("builtin-product-agent-detail")!;
      expect(agentDetail.manifest.state).toHaveProperty("selected");
      expect(agentDetail.manifest.state.selected?.deepLink).toBe(true);
      expect(agentDetail.manifest.state.selected?.external).toBe(true);
      expect(agentDetail.manifest.state).toHaveProperty("catalogPath");
      expect(agentDetail.manifest.state.tab?.deepLink).toBe(true);
      expect(agentDetail.manifest.state.grantDialog?.deepLink).toBe(false);
      expect(agentDetail.manifest.members).toHaveProperty("header");
      expect(agentDetail.manifest.members).toHaveProperty("form");
      expect(agentDetail.manifest.members).toHaveProperty("remove");
      expect(agentDetail.manifest.members).toHaveProperty("grantsList");
      expect(agentDetail.manifest.members).toHaveProperty("shareStatusDesc");
      expect(agentDetail.manifest.members).toHaveProperty("shareEnable");
      expect(agentDetail.manifest.members).toHaveProperty("shareDisable");
      const agentProjection = (slot: string) => {
        const member = agentDetail.manifest.members[slot];
        if (member && "target" in member && "projectionId" in member.target) {
          return projections.get(member.target.projectionId);
        }
      };
      expect(agentDetail.manifest.state.grantPolicy?.type).toEqual({ kind: "object", objectType: PERMISSION_POLICY });
      expect(agentProjection("policyPicker")).toMatchObject({
        componentId: "@ontomato/sdk:ReferencePicker",
        data: {
          options: { source: { type: { id: PERMISSION_POLICY } }, read: "options" },
          selected: { source: { type: { id: PERMISSION_POLICY } }, read: "resolve" },
        },
      });
      expect(agentProjection("grantSubmit")?.operations).toMatchObject({
        grant: {
          operation: { kind: "PlatformOperation", id: "agents.grant" },
          params: { policyId: { input: "policyId" }, verb: { input: "verb" } },
        },
      });
      expect(agentProjection("grantsList")?.operations?.revoke).toMatchObject({
        operation: { kind: "PlatformOperation", id: "agents.revoke" },
      });
      expect(agentDetail.manifest.members).not.toHaveProperty("userPicker");
      expect(agentDetail.manifest.members).not.toHaveProperty("rolePicker");
      expect(agentDetail.content.html).not.toContain('v-if="detailReady" #actions');

      const functionsCatalog = panels.get("builtin-product-ontology-functions")!;
      expect(functionsCatalog.manifest.state).not.toHaveProperty("selected");
      expect(functionsCatalog.manifest.state).not.toHaveProperty("creating");
      expect(functionsCatalog.content.html).not.toContain("two-pane-layout");

      const functionDetail = panels.get("builtin-product-ontology-function-detail")!;
      expect(functionDetail.manifest.members).toHaveProperty("header");
      expect(functionDetail.manifest.members).toHaveProperty("definition");
      expect(functionDetail.manifest.members).toHaveProperty("remove");
      expect(functionDetail.content.html).not.toContain('v-if="detailReady" #actions');
      expect(panels.has("builtin-product-skills-library")).toBe(true);
      expect(panels.has("builtin-product-skills-library-detail")).toBe(true);
      expect(panels.has("builtin-product-ontology-triggers")).toBe(false);
      const triggerPanelId = "builtin-product-scheduled-tasks";
      expect(panels.has(triggerPanelId)).toBe(true);
      expect(panels.get(triggerPanelId)!.manifest.state.selectedTask?.deepLink).toBe(true);
      expect(panels.get(triggerPanelId)!.manifest.state.selectedTask?.external).toBe(true);
      const schedules = workbenchApplications.find(app => app.id === "schedules")?.declaration.panelUses;
      expect(schedules).toContainEqual(expect.objectContaining({
        panelId: triggerPanelId, path: "/schedules", names: expect.objectContaining({ "zh-CN": "任务触发" }),
      }));
      const ontology = JSON.parse(await readFile(path.join(packagesRoot, "data-engine-core/src/main/resources/applications/ontology.json"), "utf8"));
      expect(ontology.declaration.panelUses).toContainEqual(expect.objectContaining({
        panelId: triggerPanelId, path: "/ontology/assets/triggers", names: expect.objectContaining({ "zh-CN": "任务触发" }),
      }));
      expect(panels.has("builtin-product-ontology-workflows")).toBe(true);

      const generalSettings = panels.get("builtin-product-general-settings");
      expect(generalSettings).toBeDefined();
      expect(generalSettings!.manifest.state.settings?.external).toBe(true);
      expect(generalSettings!.manifest.members).toHaveProperty("generalForm");
      expect(generalSettings!.content.html).not.toMatch(/<el-|--el-/);
      expect(generalSettings!.content.module).not.toContain("usePanelData");

      const auditLog = panels.get("builtin-product-audit-log");
      expect(auditLog).toBeDefined();
      expect(auditLog!.manifest.state.selectedLog?.deepLink).toBe(true);
      expect(auditLog!.manifest.state.business?.deepLink).toBe(true);
      expect(auditLog!.manifest.state.operation?.deepLink).toBe(true);
      expect(auditLog!.manifest.members).toHaveProperty("logList");
      expect(auditLog!.manifest.members).toHaveProperty("logDetail");
      expect(auditLog!.content.html).not.toMatch(/<el-|--el-/);
      expect(auditLog!.content.module).not.toContain("usePanelData");

      const frame = panels.get("builtin-product-ontology-frame");
      expect(frame).toBeDefined();
      const countMembers = Object.entries(frame!.manifest.members).filter(([, member]) => "projectionId" in member.target);
      expect(countMembers).toHaveLength(19);

      expect(frame!.content.module).toContain('"/ontology/members": "members"');
      expect(frame!.content.module).toContain('"/ontology/roles": "roles"');
      expect(frame!.content.module).toContain('"/ontology/policies": "policies"');
      expect(frame!.content.module).toContain('"/ontology/organization": "organizationUnits"');

      const expectedCountReads: Record<string, string> = {
        objectTypes: "platform:ObjectType",
        attributes: "platform:Attribute",
        relationships: "platform:Relationship",
        actions: "platform:Action",
        workflows: "platform:Workflow",
        triggers: "platform:Trigger",
        metricViews: "platform:MetricView",
        applications: "platform:Application",
        sdkComponents: "platform:SDKComponent",
        agents: "platform:AgentDefinition",
        knowledge: "platform:BusinessKnowledge",
        functions: "platform:Function",
        skills: "platform:Skill",
        members: "platform:User",
        roles: "platform:Role",
        policies: "platform:PermissionPolicy",
        organizationUnits: "platform:OrgUnit",
      };
      for (const [memberKey, member] of countMembers) {
        const projectionId = "projectionId" in member.target ? member.target.projectionId : "";
        const projection = projections.get(projectionId);
        expect(projection?.componentId).toBe("@ontomato/sdk:ObjectCount");
        expect(projection?.config).toEqual({ appearance: "badge" });
        if (Object.hasOwn(expectedCountReads, memberKey)) {
          expect(projection?.data.rows).toEqual({
            source: { type: { kind: "PlatformObjectType", id: expectedCountReads[memberKey] } },
            read: "count",
            params: {},
          });
        } else {
          expect(projection?.data.rows?.read).toBe("query");
        }
      }
      expect(frame!.content.html).not.toContain(".sdk-object-count");

      const projectionsCatalogPanel = panels.get("builtin-product-ontology-projections");
      expect(projectionsCatalogPanel).toBeDefined();
      expect(projectionsCatalogPanel!.manifest.members).toHaveProperty("catalogue");
      expect(projectionsCatalogPanel!.manifest.members).toHaveProperty("createForm");
      expect(projectionsCatalogPanel!.manifest.members).not.toHaveProperty("deleteProjection");
      expect(projectionsCatalogPanel!.manifest.state).not.toHaveProperty("selected");
      expect(projectionsCatalogPanel!.manifest.state.creating?.deepLink).not.toBe(true);

      const projectionDetailPanel = panels.get("builtin-product-ontology-projection-detail");
      expect(projectionDetailPanel).toBeDefined();
      expect(projectionDetailPanel!.manifest.state.detailMode?.deepLink).not.toBe(true);
      expect(projectionDetailPanel!.manifest.state).not.toHaveProperty("deleteDialog");
      expect(projectionDetailPanel!.manifest.members).not.toHaveProperty("deleteSubmit");
      expect(projectionDetailPanel!.manifest.members).toHaveProperty("deleteProjection");
      const deleteMember = projectionDetailPanel!.manifest.members.deleteProjection;
      expect(deleteMember && "target" in deleteMember && "projectionId" in deleteMember.target).toBe(true);
      const deleteProjection = deleteMember && "target" in deleteMember && "projectionId" in deleteMember.target
        ? projections.get(deleteMember.target.projectionId)
        : undefined;
      expect(deleteProjection?.operations?.delete?.operation).toEqual({
        kind: "PlatformOperation",
        id: "productProjections.delete",
      });
      const recipes = projectionDetailPanel!.content.recipes ?? "";
      expect(recipes).not.toContain("deleteDialog");
      expect(recipes).not.toContain("deleteSubmit");
      expect(recipes).toContain("deleteProjection.delete");

      const panelsCatalog = panels.get("builtin-product-ontology-panels");
      const panelDetail = panels.get("builtin-product-ontology-panel-detail");
      expect(panelsCatalog).toBeDefined();
      expect(panelDetail).toBeDefined();
      expect(panelsCatalog!.manifest.state).not.toHaveProperty("selected");
      expect(panelsCatalog!.manifest.state.creating?.deepLink).not.toBe(true);
      expect(panelsCatalog!.manifest.members).toHaveProperty("catalogue");
      expect(panelsCatalog!.manifest.members).toHaveProperty("unavailableList");
      expect(panelsCatalog!.manifest.members).toHaveProperty("createForm");
      expect(panelDetail!.manifest.state.selected?.deepLink).toBe(true);
      expect(panelDetail!.manifest.state.detailMode?.deepLink).toBe(false);
      expect(panelDetail!.manifest.members).toHaveProperty("headerTitle");
      expect(panelDetail!.manifest.members).toHaveProperty("form");
      expect(panelDetail!.manifest.members).toHaveProperty("deletePanel");

      const dashboardsPanel = panels.get("builtin-product-dashboards");
      expect(dashboardsPanel).toBeDefined();
      expect(dashboardsPanel!.manifest.state.dashboardId?.deepLink).toBe(true);
      expect(dashboardsPanel!.manifest.state.dashboardId?.external).toBe(true);
      expect(dashboardsPanel!.manifest.state.cardId?.deepLink).toBe(true);
      expect(dashboardsPanel!.manifest.state.cardDialog?.deepLink).toBe(false);
      expect(dashboardsPanel!.manifest.state).not.toHaveProperty("selectedCard");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("boardTabs");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("createBoard");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("boardGrid");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("chartCard");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("metricCard");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("cardParamForm");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("cardMetricSource");
      expect(dashboardsPanel!.manifest.members).toHaveProperty("cardMetricOpen");
      expect(dashboardsPanel!.content.html).not.toMatch(/<el-|--el-|:deep\(/);
      expect(dashboardsPanel!.content.module).not.toContain("usePanelData");

      const personalWorkspace = panels.get("builtin-product-personal-workspace");
      expect(personalWorkspace).toBeDefined();
      expect(personalWorkspace!.manifest.state.layout?.personal).toBe(true);
      expect(personalWorkspace!.manifest.state.layout?.type).toMatchObject({
        kind: "grid-layout",
        columns: 12,
        maxRowSpan: 12,
        groupIds: ["workspace"],
        itemIds: ["apps", "dashboards", "tasks", "conversations", "objects", "recent"],
      });
      expect(personalWorkspace!.manifest.state.openModeObjects?.personal).toBe(true);
      expect(personalWorkspace!.manifest.state.openModeMetrics?.personal).toBe(true);
      expect(personalWorkspace!.manifest.state.openModeTasks?.personal).toBe(true);
      expect(personalWorkspace!.manifest.state.selectedObject?.type).toEqual({ kind: "object", objectType: "@any" });
      expect(personalWorkspace!.manifest.members).toHaveProperty("homeStatus");
      expect(personalWorkspace!.manifest.members).toHaveProperty("homeActions");
      expect(personalWorkspace!.manifest.members).toHaveProperty("askInline");
      expect(personalWorkspace!.manifest.members).toHaveProperty("customizeWorkspace");
      expect(personalWorkspace!.manifest.members).toHaveProperty("workspaceGrid");
      expect(personalWorkspace!.manifest.members).toHaveProperty("favoriteApps");
      expect(personalWorkspace!.manifest.members).toHaveProperty("favoriteDashboards");
      expect(personalWorkspace!.manifest.members).toHaveProperty("favoriteDashboardCards");
      expect(personalWorkspace!.manifest.members).toHaveProperty("scheduledTasks");
      expect(personalWorkspace!.manifest.members).toHaveProperty("taskSummary");
      expect(personalWorkspace!.manifest.members).toHaveProperty("recentConversations");
      expect(personalWorkspace!.manifest.members).toHaveProperty("pinnedObjects");
      expect(personalWorkspace!.manifest.members).toHaveProperty("recentVisits");
      expect(personalWorkspace!.manifest.members).toHaveProperty("objectDetail");
      const pwMemberProjection = (slot: string) => {
        const member = personalWorkspace!.manifest.members[slot];
        if (!member || !("projectionId" in member.target)) return undefined;
        return projections.get(member.target.projectionId);
      };
      expect(pwMemberProjection("workspaceGrid")?.config).toMatchObject({
        itemSurface: "section",
        rowSizing: "auto",
        itemHeaderDivider: "none",
        controlsVisibility: "hover",
        gap: 24,
      });
      expect(pwMemberProjection("favoriteApps")?.config).toMatchObject({
        layout: "cards",
        leadingIconField: "icon",
      });
      expect(pwMemberProjection("pinnedObjects")?.config).toMatchObject({
        rowActions: {
          maxVisible: 1,
          items: expect.arrayContaining([
            expect.objectContaining({
              kind: "conversation",
              id: "askObject",
              target: { kind: "page-default" },
              labelKey: "action.askAgent",
              prefillKey: "action.askObjectPrefill",
              icon: "sparkles",
            }),
          ]),
        },
      });
      expect(pwMemberProjection("favoriteDashboardCards")?.componentId).toBe("@ontomato/sdk:GroupedGrid");
      expect(pwMemberProjection("favoriteDashboardCardsNotice")?.componentId).toBe("@ontomato/sdk:InfoBanner");
      expect(pwMemberProjection("previewMetricCard")?.componentId).toBe("@ontomato/sdk:MetricCard");
      expect(pwMemberProjection("previewChartCard")?.componentId).toBe("@ontomato/sdk:MetricChart");
      expect(pwMemberProjection("cardChartPreview")?.componentId).toBe("@ontomato/sdk:MetricChart");
      expect(pwMemberProjection("cardChartPreview")?.data).toEqual({
        template: expect.objectContaining({ read: "chartTemplate" }),
        result: expect.objectContaining({ read: "result" }),
      });
      expect(pwMemberProjection("scheduledTasks")?.componentId).toBe("@ontomato/sdk:ScheduledTaskSummaryList");
      expect(personalWorkspace!.manifest.members.taskSummary?.target).toEqual({
        panelId: "builtin-product-scheduled-task-run-detail",
      });
      const runDetailPanel = panels.get("builtin-product-scheduled-task-run-detail");
      expect(runDetailPanel).toBeDefined();
      expect(runDetailPanel!.content.html).not.toMatch(/<el-|--el-|:deep\(/);
      expect(personalWorkspace!.content.html).toContain("<object-title");
      expect(personalWorkspace!.content.html).toContain('slot="cardChartPreview"');
      expect(personalWorkspace!.content.module).toContain("currentUser");
      expect(personalWorkspace!.content.html).not.toMatch(/<el-|--el-|:deep\(/);
      expect(personalWorkspace!.content.module).not.toContain("usePanelData");

      const applicationGallery = panels.get("builtin-product-application-gallery");
      expect(applicationGallery).toBeDefined();
      const galleryMember = applicationGallery!.manifest.members.applications;
      const galleryProjection = galleryMember && "projectionId" in galleryMember.target
        ? projections.get(galleryMember.target.projectionId)
        : undefined;
      expect(galleryProjection?.config).toMatchObject({
        layout: "cards",
        leadingIconField: "icon",
        skeletonCount: 6,
        actionErrorPlacement: "top",
      });

      const repoRoot = path.resolve(packagesRoot, "..");
      const { checkBuiltinPanelSource } = await import(
        path.join(repoRoot, "agent-skills/ontomato-app-builder/scripts/panel-check.mjs")
      );
      await checkBuiltinPanelSource(
        path.join(packagesRoot, "platform-shell/resources/builtin-panels/application-gallery"),
        { ...panelCheck, draftReadOperationIds: [] },
      );
      await checkBuiltinPanelSource(
        path.join(packagesRoot, "platform-shell/resources/builtin-panels/personal-workspace"),
        { ...panelCheck, draftReadOperationIds: [] },
      );
      await checkBuiltinPanelSource(
        path.join(packagesRoot, "platform-schedules/resources/builtin-panels/scheduled-task-run-detail"),
        { ...panelCheck, draftReadOperationIds: [] },
      );
      await checkBuiltinPanelSource(
        path.join(packagesRoot, "ontology-manager/resources/builtin-panels/projections"),
        { ...panelCheck, draftReadOperationIds: [] },
      );
      await checkBuiltinPanelSource(
        path.join(packagesRoot, "ontology-manager/resources/builtin-panels/projection-detail"),
        { ...panelCheck, draftReadOperationIds: [] },
      );
      await checkBuiltinPanelSource(
        path.join(packagesRoot, "ontology-manager/resources/builtin-panels/agent-detail"),
        { ...panelCheck, draftReadOperationIds: [] },
      );
      expect(projectionsCatalogPanel!.content.module).not.toContain("usePanelData");
      expect(projectionDetailPanel!.content.module).not.toContain("usePanelData");
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });

  it("makes the capability map a shell that names neither half's projection nor its members", async () => {
    const packagesRoot = path.resolve(__dirname, "../../../../..");
    const bundle = await mkdtemp(path.join(tmpdir(), "builtin-capability-map-"));
    try {
      const entries: string[] = [];
      for (const root of [path.join(packagesRoot, "ontology-manager/resources/builtin-panels")]) {
        for (const dirent of await readdir(root, { withFileTypes: true })) {
          if (!dirent.isDirectory()) continue;
          const relative = `ontology-manager-${dirent.name}`;
          await symlink(path.join(root, dirent.name), path.join(bundle, relative));
          entries.push(relative);
        }
      }
      await writeFile(path.join(bundle, "index.json"), JSON.stringify(entries));
      const { panels, projections } = await readBuiltinProducts(bundle);

      const map = panels.get("builtin-product-capability-map")!;
      const graph = panels.get("builtin-product-ontology-graph")!;
      const browser = panels.get("builtin-product-data-browser")!;

      // Two fixed members, one per half, each handed only a source and the states it owns.
      expect(Object.keys(map.manifest.members).sort()).toEqual(["instances", "types"]);
      expect(map.manifest.members.types.target).toEqual({ panelId: "builtin-product-ontology-graph" });
      expect(map.manifest.members.instances.target).toEqual({ panelId: "builtin-product-data-browser" });
      expect(map.manifest.members.types.inputs).toHaveProperty("dataSource", { literal: "platform" });
      expect(map.manifest.members.instances.inputs).toHaveProperty("dataSource", { literal: "platform" });

      // Neither half's projection, nor the name of any member of theirs, appears in this panel's declaration.
      const declared = JSON.stringify(map.manifest);
      for (const id of projections.keys()) expect(declared).not.toContain(id);
      const otherMembers = [...Object.keys(graph.manifest.members), ...Object.keys(browser.manifest.members)];
      const declaredMembers = JSON.stringify(map.manifest.members);
      for (const member of otherMembers) expect(declaredMembers).not.toContain(`"${member}"`);

      // Each half opens four or five states and no switch of its own: no `embedded`, no projection choice.
      const external = (panel: typeof graph) => Object.entries(panel.manifest.state)
        .filter(([, field]) => field.external).map(([name]) => name).sort();
      expect(external(graph)).toEqual(["dataSource", "exploreTypeRequest", "objectType", "relation"]);
      expect(external(browser)).toEqual(["dataSource", "graphStart", "selectedClass", "selectedNode", "viewMode"]);
      for (const panel of [map, graph, browser]) expect(panel.manifest.state).not.toHaveProperty("embedded");
      // The halves' projection choices start empty: the panel writes them on its first frame.
      const chosen = Object.entries(graph.manifest.state)
        .filter(([name, field]) => name !== "dataSource" && name.endsWith("Source") && "external" in field && !field.external);
      expect(chosen.length).toBeGreaterThan(0);
      for (const [, field] of chosen) expect(field.default).toBeUndefined();

      // Both halves register their own two sets; the shell registers none.
      const owned = [...projections.keys()];
      expect(owned.some(id => id.includes("capability"))).toBe(true);
      expect(map.content.html).toContain("<projection v-if=\"mode === 'type'\" slot=\"types\">");
      // The type half keeps its own product asset graph dialog: the shell reuses the panel, it does not trim it.
      const productGraphTarget = graph.manifest.members.productGraph.target;
      const productGraph = "projectionId" in productGraphTarget ? projections.get(productGraphTarget.projectionId) : undefined;
      expect(productGraph?.componentId).toBe("@ontomato/sdk:ProductAssetGraph");
      expect(productGraph?.data.graph.read).toBe("productGraph");
      expect(graph.content.html).toContain('slot="productGraph"');
    } finally {
      await rm(bundle, { recursive: true, force: true });
    }
  });
});
