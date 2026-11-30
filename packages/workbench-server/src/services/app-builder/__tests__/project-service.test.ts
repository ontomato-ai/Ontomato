import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFile } from "@ontomato/contracts/workspaces";
import { APPLICATION } from "@ontomato/contracts/platform-object-types";
import { panelRecordListSchema, panelRecordSchema } from "@ontomato/contracts/panel-projection";
import type { ProductPanelInput, ProductProjectionInput } from "@ontomato/contracts/product-panels";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { RuntimeClient } from "../../../infrastructure/agent-runtime/client";
import { findCurrentProduct, findCurrentProducts, type CurrentProductRow } from "../../../infrastructure/product-current";
import { backendDelete, backendGet, backendPut } from "../../../utils/backend-client";
import { HttpError } from "../../../utils/errors";
import { assistantService } from "../../assistant/service";
import { saveCurrentPanel, saveCurrentProjection } from "../../product-panels/current";
import type { applicationCatalogueClient } from "../../product-panels/application-catalogue";
import { panelServerOperation, registeredPanelOperation, type PanelOperationHost } from "../../product-panels/server-operations";
import { ApplicationBuilderReadAdapter, applicationBuilderPanelDataReadRegistrations } from "../application-panel-reads";
import { applicationBuilderServerOperations } from "../application-panel-operations";
import { appBuilderProjectStore, type AppBuilderProjectRow, type AppBuilderReleaseRow, type OwnedResourceKind } from "../project-store";
import { applicationAssetsStore, type ApplicationAssetRecord } from "../../application-assets/store";
import { readApplicationPreviewDescriptor } from "../preview-service";
import {
  authorizeBuilderProject, createDraftProject, deleteApplicationBuilderDraft, ensureMaterializedWorkspace, getBuilderProject,
  publishApplicationBuilderSource, readBuilderSourceFiles, rollbackApplicationBuilderRelease, syncApplicationBuilderSource,
  updateDraftProjectMeta,
} from "../project-service";
import { decodeFileText, parseApplicationSource, serializeApplicationSource, type ApplicationSourceManifest } from "../source-codec";

vi.mock("../../../core/skills/registry/manager", () => ({ skillRegistryManager: {} }));
vi.mock("../../../infrastructure/postgres", async original => ({
  ...await original<typeof import("../../../infrastructure/postgres")>(),
  getPostgresPool: () => ({ connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }) }),
}));
vi.mock("../access", () => ({ assertAppBuilderAccess: async () => {} }));
vi.mock("../../../utils/backend-client", async importOriginal => ({
  ...await importOriginal<typeof import("../../../utils/backend-client")>(),
  backendGet: vi.fn(), backendPut: vi.fn(), backendDelete: vi.fn(),
}));
vi.mock("../../../infrastructure/product-current", async importOriginal => ({
  ...await importOriginal<typeof import("../../../infrastructure/product-current")>(),
  findCurrentProduct: vi.fn(), findCurrentProducts: vi.fn(),
}));
vi.mock("../../product-panels/current", async importOriginal => ({
  ...await importOriginal<typeof import("../../product-panels/current")>(),
  saveCurrentPanel: vi.fn(), saveCurrentProjection: vi.fn(),
}));
vi.mock("../../assistant/service", () => ({ assistantService: { deleteWorkspaceSessions: vi.fn() } }));

configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });

type OpeningAccess = Awaited<ReturnType<ReturnType<typeof applicationCatalogueClient>["create"]>>;

const owner = { domainId: "school", userId: "alice" };
const other = { ...owner, userId: "bob" };
const credentials = { locale: "en", token: "alice" };
const partner = { ...credentials, token: "bob" };
const outsider = { ...credentials, token: "visitor" };
const date = new Date("2026-11-25T00:00:00Z");
const panelId = "shared-panel";
const projectionId = "shared-projection";
const panelPath = `panels/${panelId}/panel.html`;
const originalPanel: ProductPanelInput = {
  name: "Inventory", description: "Panel description", visibility: "domain",
  manifest: { components: {}, state: {}, members: { summary: { target: { projectionId } } } },
  content: {
    html: "<section>Base</section>\n", module: "export default () => {};",
    recipes: "# Inventory", style: ".item { display: block; }",
    messages: { en: { "panel.name": "Inventory" }, "zh-CN": { "panel.name": "库存" } },
  },
  theme: { dark: { "--color-text-primary": "#eee" } },
};
const projection: ProductProjectionInput = {
  name: "Summary", description: "Records", visibility: "domain", componentId: "@ontomato/sdk:ObjectSummary",
  inputs: {}, outputs: {}, config: {}, data: {}, operations: {},
};
function application(appId: string): ApplicationSourceManifest {
  return {
    declaration: {
      names: { en: "Inventory", "zh-CN": "库存" },
      descriptions: { en: "Track supplies", "zh-CN": "跟踪物料" },
      icon: "builder",
      groups: [{ key: "main", names: { en: "Main" }, sort: 0 }],
    },
    entry: { path: `/applications/${appId}`, renderer: "panels" },
    initialOpenEntryIds: [], allowStandalone: false,
    framePanelId: "builtin-product-platform-frame",
    theme: { light: { "--color-text-primary": "#223344" }, dark: { "--color-text-primary": "#eee" } },
    panelUses: [{
      id: "main", pageKey: "inventory", path: `/applications/${appId}/main`, panelId,
      groupKey: "main", pageComposer: "none",
      inputs: { account: { literal: "school" } }, defaultAgent: { kind: "preset", agentKind: "app-builder" },
      icon: "builder", names: { en: "Inventory", "zh-CN": "库存" },
      descriptions: { en: "Stock", "zh-CN": "存货" },
    }],
    delivery: { panels: [panelId], projections: [projectionId], agents: [], skills: [], packages: [] },
  };
}
const apps = new Map<string, ApplicationSourceManifest>();
const projects = new Map<string, AppBuilderProjectRow>();
const claims = { panel: new Map<string, string>(), projection: new Map<string, string>() };
const current = { panel: new Map<string, CurrentProductRow>(), projection: new Map<string, CurrentProductRow>() };
const workspaces = new Map<string, { slot: string; name: string; commits: Map<string, WorkspaceFile[]>; head: string; working: WorkspaceFile[] }>();
const appAssets = new Map<string, ApplicationAssetRecord[]>();
const releases: AppBuilderReleaseRow[] = [];
const timeline: string[] = [];
let commitSequence = 0;
const nextCommit = () => (++commitSequence).toString(16).padStart(40, "0");
const answer = (body: unknown) => ({ text: JSON.stringify(body), status: 200, statusText: "OK", headers: new Headers() });

function setResource(kind: OwnedResourceKind, id: string, definition: Record<string, unknown>) {
  current[kind].set(id, {
    id, definition, domainId: owner.domainId, ownerId: owner.userId,
    revision: (current[kind].get(id)?.revision ?? 0) + 1, createdAt: date, updatedAt: date,
  });
}

const request = vi.fn(async function (
  this: RuntimeClient, resource: string, method?: string, input?: unknown,
) {
  const body = input as { name?: string; commit?: string; files?: WorkspaceFile[]; baseline?: WorkspaceFile[] } | undefined;
  const url = new URL(resource, "http://runtime.test");
  if (url.pathname === "/v1/workspaces/states") {
    const { workspaces: targets } = input as { workspaces: Array<{ id: string; owner: string }> };
    return { states: targets.map(({ id, owner }) => {
      const workspace = workspaces.get(id);
      if (!workspace || workspace.slot !== owner) throw new HttpError(404, "Workspace not found", "NOT_FOUND");
      return { id, activeRunId: null, updatedAt: date.toISOString() };
    }) };
  }
  const [, , , existingId, action] = url.pathname.split("/");
  const id = existingId ?? randomUUID();
  if (!existingId && method === "POST") {
    const head = nextCommit();
    workspaces.set(id, { slot: this.workspaceOwnerId!, name: body!.name!, head, commits: new Map([[head, []]]), working: [] });
  }
  const ws = workspaces.get(id);
  if (!ws || ws.slot !== this.workspaceOwnerId) throw new HttpError(404, "Workspace not found", "NOT_FOUND");
  if (method === "DELETE") {
    timeline.push("workspace");
    workspaces.delete(id);
    return { sessionIds: [] };
  }
  if (action === "import") {
    let baselineCommit: string | undefined;
    if (body!.baseline) {
      baselineCommit = nextCommit();
      ws.commits.set(baselineCommit, body!.baseline);
    }
    ws.head = nextCommit();
    ws.working = body!.files!;
    ws.commits.set(ws.head, ws.working);
    return { commit: ws.head, baselineCommit };
  }
  const ref = body?.commit ?? url.searchParams.get("commit");
  const files = ref ? ws.commits.get(ref) : ws.working;
  if (!files) throw new Error("Unexpected commit");
  if (action === "export") return { commit: ref, files };
  if (action === "tree") return { files: files.map(file => ({ path: file.path, size: file.content.length })) };
  return { id, name: ws.name, headCommit: ws.head, activeRunId: null, createdAt: date.toISOString(), updatedAt: date.toISOString() };
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const map of [apps, projects, claims.panel, claims.projection, current.panel, current.projection, workspaces, appAssets]) map.clear();
  timeline.length = 0;
  releases.length = 0;
  commitSequence = 0;
  setResource("panel", panelId, originalPanel);
  setResource("projection", projectionId, projection);
  vi.spyOn(appBuilderProjectStore, "findByAppId").mockImplementation(async (_domain, id) => projects.get(id) ?? null);
  vi.spyOn(appBuilderProjectStore, "listByAppIds").mockImplementation(async (_domain, ids) =>
    new Map([...projects].filter(([id]) => ids.includes(id))));
  vi.spyOn(appBuilderProjectStore, "listDraftsByCreator").mockImplementation(async (_domain, creator) =>
    [...projects.values()].filter(row => row.createdBy === creator && row.draftMeta !== null));
  vi.spyOn(appBuilderProjectStore, "insertProject").mockImplementation(async row => {
    const project = { lastSyncedCommit: null, lastSyncedFingerprint: null, ...row, createdAt: date.toISOString(), updatedAt: date.toISOString() };
    projects.set(row.appId, project);
    return project;
  });
  vi.spyOn(appBuilderProjectStore, "markSynced").mockImplementation(async (_domain, id, fingerprint, commit, clearDraft) => {
    const project = projects.get(id)!;
    project.lastSyncedCommit = commit;
    project.lastSyncedFingerprint = fingerprint;
    if (clearDraft) project.draftMeta = null;
    return project;
  });
  vi.spyOn(appBuilderProjectStore, "findResourceOwners").mockImplementation(async (_domain, kind, ids) =>
    new Map([...claims[kind]].filter(([id]) => ids.includes(id))));
  vi.spyOn(appBuilderProjectStore, "claimUnclaimedResources").mockImplementation(async (_domain, appId, resources) => {
    const result = { panels: new Map<string, string>(), projections: new Map<string, string>() };
    for (const { kind, resourceId } of resources) {
      if (!claims[kind].has(resourceId)) claims[kind].set(resourceId, appId);
      result[kind === "panel" ? "panels" : "projections"].set(resourceId, claims[kind].get(resourceId)!);
    }
    return result;
  });
  vi.spyOn(appBuilderProjectStore, "deleteProject").mockImplementation(async (_domain, id) => {
    timeline.push("project");
    projects.delete(id);
    for (const map of Object.values(claims)) {
      for (const [resource, appId] of map) if (id === appId) map.delete(resource);
    }
  });
  vi.spyOn(appBuilderProjectStore, "recordRelease").mockImplementation(async input => {
    const release = { id: randomUUID(), createdAt: date.toISOString(), ...input };
    releases.push(release);
    return release;
  });
  vi.spyOn(appBuilderProjectStore, "listReleases").mockImplementation(async (_domain, id) => releases.filter(r => r.appId === id));
  vi.spyOn(applicationAssetsStore, "listAll").mockImplementation(async (_domain, id) => [...(appAssets.get(id) ?? [])]);
  vi.spyOn(applicationAssetsStore, "listManifest").mockImplementation(async (_domain, id) => {
    const manifest: Record<string, { digest: string; mime: ApplicationAssetRecord["mime"]; size: number }> = {};
    for (const item of appAssets.get(id) ?? []) {
      manifest[item.path] = { digest: item.digest, mime: item.mime, size: item.size };
    }
    return manifest;
  });
  vi.spyOn(applicationAssetsStore, "replaceAll").mockImplementation(async (_domain, id, items) => {
    appAssets.set(id, [...items]);
  });
  vi.spyOn(applicationAssetsStore, "deleteAll").mockImplementation(async (_domain, id) => {
    appAssets.delete(id);
  });
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(request);
  vi.spyOn(RuntimeClient.prototype, "bytes").mockImplementation(async function (this: RuntimeClient, resource) {
    const url = new URL(resource, "http://runtime.test");
    const workspace = workspaces.get(url.pathname.split("/")[3])!;
    expect(workspace.slot).toBe(this.workspaceOwnerId);
    const ref = url.searchParams.get("commit");
    const file = (ref ? workspace.commits.get(ref)! : workspace.working).find(item => item.path === url.searchParams.get("path"))!;
    return Buffer.from(file.content, file.encoding);
  });
  vi.mocked(findCurrentProduct).mockImplementation(async (_domain, kind, id) => current[kind].get(id));
  vi.mocked(findCurrentProducts).mockImplementation(async (_domain, kind, ids) =>
    new Map([...current[kind]].filter(([id]) => ids.includes(id))));
  vi.mocked(saveCurrentPanel).mockImplementation(async (_owner, _credentials, id, input) => {
    setResource("panel", id, input);
    throw new Error("Unexpected panel save");
  });
  vi.mocked(saveCurrentProjection).mockRejectedValue(new Error("Unexpected projection save"));
  vi.mocked(assistantService.deleteWorkspaceSessions).mockImplementation(async () => { timeline.push("sessions"); });
  vi.mocked(backendGet).mockImplementation(async (_operation, raw, options) => {
    const { pathname, searchParams } = new URL(raw, "http://java.test");
    const id = pathname.split("/").at(-1)!;
    const summary = (appId: string, app: ApplicationSourceManifest) => ({
      id: appId, source: "domain", canMaintain: options?.headers?.tk !== "visitor",
      canEditEntries: app.entry.renderer === "panels" && appId !== "app-connected",
      allowStandalone: app.allowStandalone ?? true, entryCount: app.panelUses.length, names: app.declaration.names, descriptions: app.declaration.descriptions, icon: app.declaration.icon,
    });
    if (id === "catalogue") return answer({ success: true, data: { rows: [...apps].map(([id, app]) => summary(id, app)) } });
    if (id === "applications") return answer({ success: true, data: [] });
    if (id === "panel-uses") {
      expect(searchParams.get("purpose")).toBe("management");
      const appId = pathname.split("/").at(-2)!;
      const { initialOpenEntryIds: _opening, ...app } = apps.get(appId)!;
      return answer({
        success: true,
        data: {
          applicationId: appId,
          ...app,
          entry: { ...app.entry, home: app.panelUses[0]?.path ?? app.entry.path, ...(app.panelUses[0] && { entryKey: app.panelUses[0].id }) },
        },
      });
    }
    const app = apps.get(id);
    if (!app) throw new HttpError(404, "No application", "NOT_FOUND");
    if (searchParams.get("purpose") === "builder-snapshot" && options?.headers?.tk === "visitor") {
      throw new HttpError(403, "Application edit permission required", "PRODUCT_FORBIDDEN");
    }
    if (searchParams.get("purpose") === "builder-edit") {
      if (options?.headers?.tk === "visitor" || app.entry.renderer !== "panels")
        throw new HttpError(403, "Application cannot be edited in App Builder", "FORBIDDEN");
      const { names, descriptions, icon } = app.declaration;
      return answer({ success: true, data: { names, descriptions, icon } });
    }
    return answer({ success: true, data: { ...summary(id, app), groups: app.declaration.groups, entry: app.entry, panelUses: app.panelUses } });
  });
  vi.mocked(backendPut).mockImplementation(async (operation, raw, values) => {
    const id = new URL(raw, "http://java.test").pathname.split("/").at(-2)!;
    apps.set(id, values as ApplicationSourceManifest);
    if (operation === "application-catalogue-create") {
      const data: { openingAccess: OpeningAccess } = {
        openingAccess: { granted: ["Current panel"], pending: ["Borrowed metric"] },
      };
      return answer({ success: true, data });
    }
    return answer({ success: true });
  });
  vi.mocked(backendDelete).mockImplementation(async (_operation, raw) => {
    timeline.push("application");
    apps.delete(new URL(raw, "http://java.test").pathname.split("/").at(-1)!);
    return answer(null);
  });
});

function published(id: string) {
  const app = application(id);
  apps.set(id, app);
  return app;
}
function editWorkingPanel(project: AppBuilderProjectRow, html: string) {
  const workspace = workspaces.get(project.workspaceId)!;
  workspace.working = workspace.working.map(file => file.path === panelPath ? { ...file, encoding: "utf8", content: html } : file);
}
function readWorkingPanel(project: AppBuilderProjectRow) {
  return decodeFileText(workspaces.get(project.workspaceId)!.working.find(file => file.path === panelPath)!);
}
async function deletePublished(id: string) {
  const actor = { owner, credentials };
  const unused = async () => { throw new Error("Unexpected request"); };
  const host: PanelOperationHost = { initiator: actor, executor: actor, requestWorkbench: unused, request: unused };
  const operation = panelServerOperation("applications.delete");
  if (operation.effect !== "write" || operation.kind !== "action" || operation.targetInput === undefined) throw new Error("Expected a write operation");
  return operation.execute(host, { kind: "object", objectType: APPLICATION, primaryKey: id }, {}, randomUUID());
}

it("claims the shared panel and projection once and keeps a referencing application's release independent", async () => {
  published("app-first");
  published("app-second");
  await ensureMaterializedWorkspace(owner, credentials, "app-first");
  const second = await ensureMaterializedWorkspace(owner, credentials, "app-second");
  expect(claims.panel.get(panelId)).toBe("app-first");
  expect(claims.projection.get(projectionId)).toBe("app-first");
  expect((await readBuilderSourceFiles(await authorizeBuilderProject(owner, credentials, "app-second"))).map(file => file.path)).toEqual(["application.json"]);
  expect(second.lastSyncedFingerprint).toMatchObject({ panels: {}, projections: {} });

  const changed = { ...originalPanel, content: { ...originalPanel.content, html: "<section>Live edit</section>" } };
  setResource("panel", panelId, changed);
  setResource("projection", projectionId, { ...projection, name: "Live projection edit" });
  await publishApplicationBuilderSource(owner, credentials, "app-second", { commit: second.lastSyncedCommit! });
  expect(saveCurrentPanel).not.toHaveBeenCalled();
  expect(saveCurrentProjection).not.toHaveBeenCalled();
  expect(current.panel.get(panelId)?.definition).toEqual(changed);

  expect(await deletePublished("app-first")).toMatchObject({ kind: "success" });
  expect(claims.panel.has(panelId)).toBe(false);
  expect(claims.projection.has(projectionId)).toBe(false);
});

async function readProjectList(
  reader: typeof owner, credentials: Parameters<typeof authorizeBuilderProject>[1], published: readonly string[] = [],
) {
  const application = applicationBuilderPanelDataReadRegistrations.find(registration => registration.method === "builderProjects")!;
  const context = { owner: reader, credentials, selection: { typeId: APPLICATION, method: "builderProjects" }, params: {} } as never;
  const facts = published.map(id => {
    const { names, descriptions, icon } = apps.get(id)!.declaration;
    return { id, names, descriptions, icon, canEditEntries: true };
  });
  const plan = await application.plan(context);
  return panelRecordListSchema.parse(await plan.present([{ status: "ready", payload: facts }], context));
}

it("lists without snapshots or source files and gates detail, publish and rollback on owned drift", async () => {
  published("app-drift");
  const project = await ensureMaterializedWorkspace(owner, credentials, "app-drift");
  const release = await publishApplicationBuilderSource(owner, credentials, "app-drift", { commit: project.lastSyncedCommit! });
  setResource("panel", panelId, { ...originalPanel, name: "Live edit" });
  vi.mocked(backendGet).mockClear();
  vi.mocked(findCurrentProducts).mockClear();
  request.mockClear();
  const list = await readProjectList(owner, credentials, ["app-drift"]);
  expect(list[0].fields).not.toHaveProperty("hasDrift");
  expect(backendGet).not.toHaveBeenCalledWith("app-builder-panel-uses", expect.anything(), expect.anything());
  expect(findCurrentProducts).not.toHaveBeenCalled();
  expect(request.mock.calls).toEqual([["/v1/workspaces/states", "POST", {
    workspaces: [{ id: project.workspaceId, owner: "app:app-drift" }],
  }]]);
  const presenter = new ApplicationBuilderReadAdapter(owner, credentials);
  const detail = panelRecordSchema.parse(presenter.presentBuilderProject(await getBuilderProject(owner, credentials, "app-drift")));
  expect(detail.outputs?.hasDrift).toBe(true);
  expect(detail.fields.driftItems).toMatchObject({ kind: "json", value: [{ kind: "panel", id: panelId, status: "modified" }] });
  const files = presenter.presentSourceFiles(await readBuilderSourceFiles(await authorizeBuilderProject(owner, credentials, "app-drift")));
  const nestedHtml = files.find(file => file.primaryKey === panelPath);
  expect(nestedHtml).toMatchObject({
    primaryKey: panelPath,
    label: "panel.html",
    fields: { path: panelPath },
  });
  await expect(publishApplicationBuilderSource(owner, credentials, "app-drift", { commit: release.commit }))
    .rejects.toMatchObject({ code: "APPLICATION_SOURCE_DRIFT", status: 409 });
  await expect(rollbackApplicationBuilderRelease(owner, credentials, "app-drift", release.releaseId))
    .rejects.toMatchObject({ code: "APPLICATION_SOURCE_DRIFT", status: 409 });
});

it("passes the selected entries to the application owner and returns its first opening receipt", async () => {
  const draft = await createDraftProject(owner, credentials, { name: "Inventory" });
  const manifest = { ...application(draft.appId), initialOpenEntryIds: ["main"] };
  const workspace = workspaces.get(draft.workspaceId)!;
  const files = serializeApplicationSource({
    kind: "panel", appId: draft.appId, application: manifest,
    panels: [{ id: panelId, revision: 1, input: originalPanel }],
    projections: [{ id: projectionId, revision: 1, input: projection }],
  });
  workspace.commits.set(workspace.head, files);
  const receipt = await publishApplicationBuilderSource(owner, credentials, draft.appId, { commit: workspace.head });

  expect(backendPut).toHaveBeenCalledWith(
    "application-catalogue-create", expect.stringContaining("/panel-uses?create=true"),
    expect.objectContaining({ initialOpenEntryIds: ["main"] }), expect.anything(),
  );
  expect(receipt.openingAccess).toEqual({ granted: ["Current panel"], pending: ["Borrowed metric"] });
});

it("publishes a derived source with identical application payload, panel, projection and fingerprint", async () => {
  const original = published("app-roundtrip");
  const context = await ensureMaterializedWorkspace(owner, credentials, "app-roundtrip");
  const baseline = context.lastSyncedFingerprint;
  const parsed = parseApplicationSource(workspaces.get(context.workspaceId)!.working);
  const { initialOpenEntryIds: _opening, ...storedApplication } = original;
  expect(parsed).toEqual({
    kind: "panel-app", application: storedApplication,
    panels: [{ id: panelId, input: originalPanel }], projections: [{ id: projectionId, input: projection }],
    assets: [],
  });
  const republished = await publishApplicationBuilderSource(owner, credentials, "app-roundtrip", { commit: context.lastSyncedCommit! });
  expect(republished).not.toHaveProperty("openingAccess");
  expect(backendPut).not.toHaveBeenCalledWith("application-catalogue-create", expect.anything(), expect.anything(), expect.anything());
  expect(backendPut).toHaveBeenCalledWith("application-catalogue-publish-source", expect.stringContaining("/panel-uses"), storedApplication, expect.anything());
  expect(apps.get("app-roundtrip")).toEqual(storedApplication);
  expect(context.lastSyncedFingerprint).toEqual(baseline);
  expect(saveCurrentPanel).not.toHaveBeenCalled();
  expect(saveCurrentProjection).not.toHaveBeenCalled();
});

it("preserves both sides through repeated synchronization and writes explicit overlapping conflicts", async () => {
  const app = published("app-sync");
  const project = await ensureMaterializedWorkspace(owner, credentials, "app-sync");
  editWorkingPanel(project, "<section>Unpublished</section>\n");
  app.declaration.names.en = "Renamed outside Builder";
  const merged = await syncApplicationBuilderSource(owner, credentials, "app-sync");
  expect(merged).toMatchObject({ hasConflicts: false, conflictFiles: [], mergedPaths: ["application.json"] });
  expect(readWorkingPanel(project)).toContain("Unpublished");
  expect(parseApplicationSource(workspaces.get(project.workspaceId)!.working)).toMatchObject({
    application: { declaration: { names: { en: "Renamed outside Builder" } } },
  });
  await syncApplicationBuilderSource(owner, credentials, "app-sync");
  expect(readWorkingPanel(project)).toContain("Unpublished");

  setResource("panel", panelId, { ...originalPanel, content: { ...originalPanel.content, html: "<section>Live</section>\n" } });
  const conflict = await syncApplicationBuilderSource(owner, credentials, "app-sync");
  expect(conflict).toMatchObject({ hasConflicts: true, conflictFiles: [panelPath] });
  expect(readWorkingPanel(project)).toMatch(/<<<<<<<[^\n]*\n<section>Unpublished<\/section>\n=======\n<section>Live<\/section>\n>>>>>>>/);
  await expect(publishApplicationBuilderSource(owner, credentials, "app-sync", { commit: conflict.commit }))
    .rejects.toMatchObject({ code: "SOURCE_MERGE_CONFLICTS" });
});

it("keeps drafts private and shares published source only with maintainers, excluding connected apps", async () => {
  const draft = await createDraftProject(owner, credentials, { name: "Private draft" });
  expect(backendPut).not.toHaveBeenCalled();
  expect(apps.has(draft.appId)).toBe(false);
  expect((await readProjectList(owner, credentials)).map(item => item.primaryKey)).toContain(draft.appId);
  expect((await readProjectList(other, partner)).map(item => item.primaryKey)).not.toContain(draft.appId);
  await expect(getBuilderProject(other, partner, draft.appId)).rejects.toHaveProperty("status", 404);
  await expect(authorizeBuilderProject(other, partner, draft.appId).then(context => readBuilderSourceFiles(context))).rejects.toHaveProperty("status", 404);
  await expect(updateDraftProjectMeta(other, partner, draft.appId, { name: "Changed" })).rejects.toHaveProperty("status", 404);

  const connected = published("app-connected");
  connected.entry.path = "/__external/app-connected";
  published("app-maintained");
  const source = await ensureMaterializedWorkspace(owner, credentials, "app-maintained");
  await expect(ensureMaterializedWorkspace(other, partner, "app-maintained")).resolves.toMatchObject({ workspaceId: source.workspaceId });
  await expect(ensureMaterializedWorkspace(other, outsider, "app-maintained")).rejects.toHaveProperty("status", 403);
  await expect(syncApplicationBuilderSource(other, partner, "app-maintained")).resolves.toMatchObject({ hasConflicts: false });
  expect((await readProjectList(other, partner, ["app-maintained"])).map(item => item.primaryKey)).toEqual(["app-maintained"]);
});

it("deletes a draft directly and a published app through catalogue deletion before cleaning shared artifacts", async () => {
  const draft = await createDraftProject(owner, credentials, { name: "Private draft" });
  await deleteApplicationBuilderDraft(owner, credentials, draft.appId);
  expect(timeline).toEqual(["workspace", "sessions", "project"]);
  expect(projects.has(draft.appId)).toBe(false);
  expect(workspaces.has(draft.workspaceId)).toBe(false);
  timeline.length = 0;

  published("app-delete");
  const project = await ensureMaterializedWorkspace(owner, credentials, "app-delete");
  await expect(deleteApplicationBuilderDraft(owner, credentials, "app-delete"))
    .rejects.toMatchObject({ status: 409, code: "APPLICATION_PUBLISHED" });
  expect(timeline).toEqual([]);
  expect(await deletePublished("app-delete")).toMatchObject({ kind: "success" });
  expect(timeline).toEqual(["application", "workspace", "sessions", "project"]);
  expect(assistantService.deleteWorkspaceSessions).toHaveBeenLastCalledWith(owner.domainId, project.workspaceId);
  expect(projects.has("app-delete")).toBe(false);
  expect(workspaces.has(project.workspaceId)).toBe(false);
});

it("publishes, rejects missing/invalid assets, rolls back old assets, and previews binary assets losslessly", async () => {
  vi.mocked(saveCurrentPanel).mockImplementation(async (_owner, _credentials, id, input) => {
    setResource("panel", id, input);
    return {
      ...input,
      id,
      domainId: owner.domainId,
      ownerId: owner.userId,
      revision: current.panel.get(id)!.revision,
      createdAt: date.toISOString(),
      updatedAt: date.toISOString(),
      editable: true,
    };
  });
  const pngV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0xff, 0xfe]);
  const pngV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02, 0xaa, 0xbb]);
  published("app-assets");
  const project = await ensureMaterializedWorkspace(owner, credentials, "app-assets");
  const ws = workspaces.get(project.workspaceId)!;

  // Commit 1: panel references assets/hero.png and includes pngV1.
  const filesV1: WorkspaceFile[] = [
    ...ws.working.map(file => file.path === panelPath
      ? { ...file, encoding: "utf8" as const, content: `<div id="app"><img src="app-asset:assets/hero.png" /></div>\n` }
      : file),
    { path: "assets/hero.png", encoding: "base64", content: pngV1.toString("base64") },
  ];
  const commitV1 = nextCommit();
  ws.commits.set(commitV1, filesV1);
  ws.working = filesV1;
  ws.head = commitV1;

  // Working preview must preserve binary PNG bytes without UTF-8 corruption and emit applicationAssets.
  const preview = await readApplicationPreviewDescriptor(owner, credentials, "app-assets", { ref: "working" });
  expect(preview.kind).toBe("panel");
  if (preview.kind === "panel") {
    expect(preview.candidate.applicationAssets?.["assets/hero.png"]).toMatchObject({
      mime: "image/png",
      size: pngV1.byteLength,
    });
  }

  const releaseV1 = await publishApplicationBuilderSource(owner, credentials, "app-assets", { commit: commitV1 });
  expect(appAssets.get("app-assets")?.map(a => a.path)).toEqual(["assets/hero.png"]);
  expect(appAssets.get("app-assets")![0]!.bytes.equals(pngV1)).toBe(true);

  // Bad commit: panel references missing asset -> publish fails and leaves v1 assets intact.
  const filesMissing: WorkspaceFile[] = filesV1.map(file => file.path === panelPath
    ? { ...file, encoding: "utf8" as const, content: `<div id="app"><img src="app-asset:assets/missing.png" /></div>\n` }
    : file);
  const commitMissing = nextCommit();
  ws.commits.set(commitMissing, filesMissing);
  await expect(publishApplicationBuilderSource(owner, credentials, "app-assets", { commit: commitMissing }))
    .rejects.toMatchObject({ status: 400, code: "APPLICATION_ASSET_MISSING" });
  expect(appAssets.get("app-assets")![0]!.bytes.equals(pngV1)).toBe(true);

  // Bad commit: SVG file under assets/ -> publish fails.
  const filesSvg: WorkspaceFile[] = [
    ...filesV1,
    { path: "assets/icon.svg", encoding: "utf8", content: "<svg></svg>" },
  ];
  const commitSvg = nextCommit();
  ws.commits.set(commitSvg, filesSvg);
  await expect(publishApplicationBuilderSource(owner, credentials, "app-assets", { commit: commitSvg }))
    .rejects.toMatchObject({ status: 400, code: "UNSUPPORTED_ASSET_TYPE" });

  // Commit 2: replace assets/hero.png with pngV2 and publish.
  const filesV2: WorkspaceFile[] = filesV1.map(file => file.path === "assets/hero.png"
    ? { ...file, content: pngV2.toString("base64") }
    : file);
  const commitV2 = nextCommit();
  ws.commits.set(commitV2, filesV2);
  ws.working = filesV2;
  ws.head = commitV2;
  await publishApplicationBuilderSource(owner, credentials, "app-assets", { commit: commitV2 });
  expect(appAssets.get("app-assets")![0]!.bytes.equals(pngV2)).toBe(true);

  // Rollback to releaseV1 restores pngV1 through the exact same publish pipeline.
  await rollbackApplicationBuilderRelease(owner, credentials, "app-assets", releaseV1.releaseId);
  expect(appAssets.get("app-assets")![0]!.bytes.equals(pngV1)).toBe(true);
});

it("fails publish before writing any current definitions when an external panel reachable only via placement state misses an asset", async () => {
  published("app-placement-assets");
  const project = await ensureMaterializedWorkspace(owner, credentials, "app-placement-assets");
  const ws = workspaces.get(project.workspaceId)!;

  setResource("panel", "ext-placement-candidate", {
    ...originalPanel,
    manifest: { components: {}, state: {}, members: {} },
    content: { html: `<div id="app"><img src="app-asset:assets/candidate-only.png" /></div>` },
  });
  setResource("panel", "ext-placement-default", {
    ...originalPanel,
    manifest: { components: {}, state: {}, members: {} },
    content: { html: `<div id="app"><img src="app-asset:assets/default-only.png" /></div>` },
  });

  const panelDescriptorPath = `panels/${panelId}/panel.json`;
  const commitWithPlacement = (state: ProductPanelInput["manifest"]["state"]) => {
    const nextFiles = ws.working.map(file => {
      if (file.path === panelPath) {
        return { ...file, encoding: "utf8" as const, content: "<section>Changed before publish</section>\n" };
      }
      if (file.path === panelDescriptorPath) {
        const descriptor = JSON.parse(decodeFileText(file));
        descriptor.manifest.state = state;
        return { ...file, encoding: "utf8" as const, content: JSON.stringify(descriptor, null, 2) };
      }
      return file;
    });
    const commit = nextCommit();
    ws.commits.set(commit, nextFiles);
    return commit;
  };

  vi.mocked(saveCurrentPanel).mockClear();
  vi.mocked(saveCurrentProjection).mockClear();

  // Reachable only through placement state candidates.panelIds
  const candidateCommit = commitWithPlacement({
    slotView: {
      type: { kind: "placement", candidates: { panelIds: ["ext-placement-candidate"] } },
      personal: false,
      deepLink: false,
      external: false,
    },
  });
  await expect(publishApplicationBuilderSource(owner, credentials, "app-placement-assets", { commit: candidateCommit }))
    .rejects.toMatchObject({ status: 400, code: "APPLICATION_ASSET_MISSING" });
  expect(saveCurrentPanel).not.toHaveBeenCalled();
  expect(saveCurrentProjection).not.toHaveBeenCalled();

  // Reachable only through placement state default target (with { rule: "usable" } candidates)
  const defaultCommit = commitWithPlacement({
    slotView: {
      type: { kind: "placement", candidates: { rule: "usable" } },
      default: { id: "default-slot", target: { panelId: "ext-placement-default" } },
      personal: false,
      deepLink: false,
      external: false,
    },
  });
  await expect(publishApplicationBuilderSource(owner, credentials, "app-placement-assets", { commit: defaultCommit }))
    .rejects.toMatchObject({ status: 400, code: "APPLICATION_ASSET_MISSING" });
  expect(saveCurrentPanel).not.toHaveBeenCalled();
  expect(saveCurrentProjection).not.toHaveBeenCalled();
});

it("registers every builder write on the application type so the action directory can describe it", () => {
  for (const { handlerRef } of applicationBuilderServerOperations) {
    expect(registeredPanelOperation(handlerRef)).toMatchObject({
      targetType: APPLICATION,
      handler: { handlerRef, binding: { kind: "PlatformOperation", id: handlerRef } },
    });
  }
});
