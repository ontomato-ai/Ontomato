import { catalogueOwnerRead } from "../../__tests__/fixtures/workbench-panel-read-facts";
import { mountWorkbenchPanelReadsOwner } from "../../__tests__/fixtures/workbench-panel-reads-owner";
import { mockApplicationEntry } from "../../__tests__/fixtures/application-entry";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { APPLICATION, PRODUCT_PANEL, PRODUCT_PROJECTION } from "@ontomato/contracts/platform-object-types";
import { productPanelReadResponseSchema } from "@ontomato/contracts/panel-host";
import { writeBundledAppSdkFixture } from "../../__tests__/fixtures/bundled-app-sdk";
import { mountCurrentProductDecisions } from "../../__tests__/fixtures/product-grant-check";
import { z } from "zod";
import { panelReadResultSchemas } from "@ontomato/contracts/panel-operations";
import { panelManifestSchema } from "@ontomato/contracts/panel-manifest";
import { ensurePanelOperationsSchema } from "../../infrastructure/postgres-migrations/20261118-panel-operations/schema";
import { ensureDomainComponentsSchema } from "../../infrastructure/postgres-migrations/20261122-domain-components/schema";
import { ensureProductPanelsSchema } from "../../infrastructure/postgres-migrations/20261118-product-panels/schema";
import { configureI18n } from "../../i18n";
import { en, enLocaleMeta } from "../../i18n/locales/en";
import { installContentLayout } from "../../content/layout";
import { config } from "../../config/application";
import { createProductPanelReadAdapter, createProductProjectionReadAdapter } from "../../services/product-panels/catalog-reads";
import { readCurrentProjection } from "../../services/product-panels/current";
import { mountEntryDependencyOwner } from "../../__tests__/fixtures/entry-dependency-owner";
import type { applicationCatalogueClient } from "../../services/product-panels/application-catalogue";

type OpeningAccess = Awaited<ReturnType<ReturnType<typeof applicationCatalogueClient>["create"]>>;

const state = vi.hoisted(() => ({
  pool: undefined as pg.Pool | undefined,
  schema: "",
  use: ["one", "two", "catalogue-panel", "catalogue-data"],
  edit: ["one", "catalogue-data"],
  fixed: false,
  editAuthorId: null as string | null,
}));
vi.mock("../../infrastructure/postgres", () => ({
  getPostgresPool: () => state.pool,
  qualifiedTable: (name: string) => `"${state.schema}"."${name}"`,
}));
vi.mock("../../utils/request-identity", async original => ({
  ...await original<typeof import("../../utils/request-identity")>(),
  requireDomainId: () => "domain",
}));

const database = process.env.RUNTIME_TEST_DATABASE_URL;
if (!database) throw new Error("Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");

const owner = { domainId: "domain", userId: "viewer" };
const viewer = { token: "viewer-session" };
const previousQueryUrl = config.dataQuery.baseUrl;
let server: Server;
let root: string;
let base: string;
const applicationId = "app-catalogue";
const entry = { path: `/applications/${applicationId}`, renderer: "panels" };
const publicUse = { id: "shown", names: { en: "shown" }, pageKey: "shown", path: `${entry.path}/shown`,
  panelId: "catalogue-panel" };
const admittedEntry = { ...entry, home: publicUse.path, entryKey: publicUse.id };
const hiddenUse = { ...publicUse, id: "hidden", names: { en: "hidden" }, pageKey: "hidden", path: `${entry.path}/hidden`, panelId: "hidden" };
const draftId = "app-14d40829-d7d4-4b14-94bf-11c4c8b12e1b";
const declaration = { names: { en: "Application" }, descriptions: {}, icon: "pages", groups: [] };
const initialCreateValues = { declaration, entry: { ...entry, path: `/applications/${draftId}` },
  initialOpenEntryIds: [], panelUses: [], allowStandalone: true };
const entryValues = { entry, panelUses: [publicUse, hiddenUse], framePanelId: "catalogue-panel" };
const identityValues = { names: { en: "Application", fr: "Application française" }, descriptions: { en: "Kept description" }, icon: "pages" };
const writes: { path: string; actor?: string; body: unknown }[] = [];
const formReads: unknown[] = [];
const createdApplications = new Set([applicationId]);
const content = {
  html: '<div id="app"><p>Test panel</p></div>',
  module: 'import { mountPanel } from "@ontomato/sdk/panel";\nawait mountPanel({});',
};
const manifest = { state: {}, members: {} };

beforeAll(async () => {
  configureI18n({
    defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false,
    packs: { en: { ...enLocaleMeta, messages: en } },
  });
  state.schema = `m2_catalogue_${randomUUID().replaceAll("-", "")}`;
  state.pool = new pg.Pool({ connectionString: database });
  await state.pool.query(`CREATE SCHEMA "${state.schema}"`);
  await ensureProductPanelsSchema(state.pool);
  await ensureDomainComponentsSchema(state.pool);
  await ensurePanelOperationsSchema(state.pool);
  for (const [id, name, ownerId] of [["one", "Alpha directory", "viewer"], ["two", "Beta directory", "author"], ["hidden", "Hidden directory", "author"]]) {
    await state.pool.query(`INSERT INTO "${state.schema}".product_panels (domain_id,id,owner_id,definition)
      VALUES ($1,$2,$3,$4)`, [owner.domainId, id, ownerId, {
        name, content, manifest, description: "", visibility: "private", ...(id !== "hidden" && { template: true }),
      }]);
  }

  await state.pool.query(`INSERT INTO "${state.schema}".product_panels (domain_id,id,owner_id,definition)
    VALUES ($1,'catalogue-panel',$2,$3)`, [owner.domainId, owner.userId, {
    name: "Aardvark catalogue host", description: "", visibility: "domain",
    content: { ...content, html: '<div id="app"><projection slot="list"></projection></div>' },
    manifest: {
      ...manifest,
      state: { application: { type: { kind: "object", objectType: APPLICATION },
        deepLink: false, external: false, personal: false, default: null } },
      members: { list: { target: { projectionId: "catalogue-data" }, inputs: { application: { state: "application" } } } },
    },
  }]);
  await state.pool.query(`INSERT INTO "${state.schema}".product_projections (domain_id,id,owner_id,definition)
    VALUES ($1,'catalogue-data',$2,$3)`, [owner.domainId, owner.userId, {
    name: "Catalogue data", description: "", visibility: "domain", componentId: "@ontomato/sdk:PanelData",
    inputs: {
      application: { kind: "object", objectType: APPLICATION },
      panel: { kind: "object", objectType: PRODUCT_PANEL },
      projection: { kind: "object", objectType: PRODUCT_PROJECTION },
      cursor: { kind: "scalar", type: "string" },
      section: { kind: "scalar", type: "string" },
      values: { kind: "json" },
      changedField: { kind: "scalar", type: "string" },
    },
    operations: { save: { operation: { kind: "PlatformOperation", id: `${APPLICATION}.save` }, target: { input: "application" } } },
    outputs: {}, config: { drawing: { color: "blue", width: 400 } },
    data: {
      listing: { source: { type: { kind: "PlatformObjectType", id: PRODUCT_PANEL } }, read: "query",
        params: { search: { literal: "directory" }, sort: { literal: "name" }, size: { literal: 1 } } },
      templates: { source: { type: { kind: "PlatformObjectType", id: PRODUCT_PANEL } }, read: "query",
        params: { sort: { literal: "name" }, size: { literal: 1 }, cursor: { input: "cursor" } } },
      panelGrants: { source: { object: { input: "panel" } }, read: "grants", params: {} },
      projectionGrants: { source: { object: { input: "projection" } }, read: "grants", params: {} },
      apps: { source: { type: { kind: "PlatformObjectType", id: APPLICATION } }, read: "query",
        params: { search: { literal: "App" }, scope: { literal: "visible" }, size: { literal: 4 } } },
      appRecord: { source: { object: { literal: { className: APPLICATION, primaryKey: applicationId } } }, read: "record", params: {} },
      appEntries: { source: { object: { literal: { className: APPLICATION, primaryKey: applicationId } } }, read: "entries", params: {} },
      appDraft: { source: { type: { kind: "PlatformObjectType", id: APPLICATION } }, read: "createForm",
        params: { values: { input: "values" }, changedField: { input: "changedField" } } },
      appForm: { source: { object: { input: "application" } }, read: "form",
        params: { section: { input: "section" }, values: { input: "values" }, changedField: { input: "changedField" } } },
    },
  }]);

  root = await mkdtemp(join(tmpdir(), "m2-catalogue-"));
  await writeBundledAppSdkFixture(root);
  installContentLayout({ runtimeRoot: root, publicSkillsRoot: root, prompts: [], knowledgeRoot: root, runtimeResources: [] });
  const { productPanelsRouter, panelOperationsRouter } = await import("../routes/product-panels");
  const app = express();
  app.use(express.json());
  mountEntryDependencyOwner(app, { prefix: "/java", token: "governance", entries: domain => domain === null || domain === owner.domainId
    ? entryValues.panelUses.map(use => ({
      entryId: `${applicationId}/${use.id}`,
      domainId: owner.domainId,
      roots: { panelIds: [...new Set([use.panelId, entryValues.framePanelId])], agentIds: [],
        contentPanelId: use.panelId, framePanelId: entryValues.framePanelId },
    })) : [] });
  mockApplicationEntry(app, "/java/platform/applications", (req, res) => {
    expect([viewer.token, "executor"]).toContain(req.header("tk"));
    expect(req.query).toMatchObject({ applicationId, useId: publicUse.id });
    res.json({ success: true, data: { applicationId, use: publicUse, framePanelId: entryValues.framePanelId,
      menu: { singleEntry: true, names: declaration.names, groups: [], panelUses: [] } } });
  });
  const summary = { id: applicationId, names: declaration.names, descriptions: {}, icon: "pages",
    source: "domain", canMaintain: false, canEditEntries: false, entryCount: 1, allowStandalone: true };
  app.get("/java/platform/applications/catalogue", (req, res) => {
    expect(req.header("tk")).toBe(viewer.token);
    expect(req.query).toEqual({ search: "App", scope: "visible", size: "4" });
    res.json({ success: true, data: { rows: [summary] } });
  });
  app.get(`/java/platform/applications/catalogue/${applicationId}`, (req, res) => {
    expect(req.header("tk")).toBe(viewer.token);
    res.json({ success: true, data: { ...summary, entry: admittedEntry, panelUses: [publicUse], groups: [],
      framePanelId: entryValues.framePanelId } });
  });
  mountCurrentProductDecisions(app, {
    prefix: "/java", token: "governance", domain: owner.domainId,
    allow: ({ target, verb }, caller) => [viewer.token, "executor"].includes(caller ?? "") &&
      (verb === "USE" ? state.use : state.edit).includes(target.id),
  });
  app.post("/java/authorization/objects/read-ranges", (req, res) => {
    expect(req.header("X-Ontomato-Query-Service-Token")).toBe("governance");
    expect([viewer.token, "executor"]).toContain(req.header("tk"));
    expect(["PANEL", "PROJECTION"]).toContain(req.body.kind);
    const { verbs } = req.body as { verbs: ("USE" | "VIEW" | "EDIT")[] };
    res.json({ ranges: Object.fromEntries(verbs.map(verb => [verb, {
      fixed: verb !== "EDIT" && state.fixed,
      authorId: verb === "USE" ? null : state.editAuthorId,
      objectIds: verb === "VIEW" ? [...new Set([...state.use, ...state.edit])] : verb === "USE" ? state.use : state.edit,
      all: false,
    }])) });
  });
  app.post("/java/platform/identity/principals", (req, res) => {
    expect([viewer.token, "executor"]).toContain(req.header("tk"));
    res.json({ options: [] });
  });
  app.post("/java/authorization/objects/product-access", (req, res) => {
    expect(req.header("tk")).toBe(viewer.token);
    const { target, ownerFacts } = req.body;
    expect(target.domainId).toBe(owner.domainId);
    expect(ownerFacts.state).toBe("PUBLISHED");
    if (!state.edit.includes(target.id)) {
      res.status(403).json({ success: false, message: "Edit grant required" });
      return;
    }
    res.json({ shared: target.id === "one", grants: [{ policyId: "editors", name: "Editors", verb: "EDIT" }] });
  });
  app.post("/java/platform/applications/catalogue/form", (req, res) => {
    const draft = req.body.section === "create";
    const identity = req.body.section === "identity";
    expect(req.header("tk")).toBe(draft ? viewer.token : "executor");
    expect(req.body.target.kind).toBe(draft ? "draft" : "object");
    const current = draft ? initialCreateValues : identity ? identityValues : entryValues;
    const values = req.body.mergeCurrentValues ? { ...current, ...req.body.values } : req.body.values;
    formReads.push({ ...req.body, ...(values !== undefined && { values }) });
    res.json({ success: true, data: {
      fields: [], values: values ?? current, errors: [],
      save: { method: "PUT",
        path: `/platform/applications/${draft ? draftId : applicationId}/${identity ? "identity" : "panel-uses"}${draft ? "?create=true" : ""}`,
        bodySchema: {} },
    } });
  });
  app.put(["/java/platform/applications/:id/panel-uses", "/java/platform/applications/:id/identity"], (req, res) => {
    if (req.query.create === "true") {
      if (createdApplications.has(req.params.id)) {
        res.status(409).json({ success: false, message: "Application already exists" });
        return;
      }
      createdApplications.add(req.params.id);
    }
    writes.push({ path: req.originalUrl, actor: req.header("tk"), body: req.body });
    if (req.query.create === "true") {
      const data: { openingAccess: OpeningAccess } = {
        openingAccess: { granted: ["Reports"], pending: ["Borrowed metric"] },
      };
      res.json({ success: true, data });
      return;
    }
    res.json({ success: true });
  });
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, owner, { token: req.header("tk") ?? viewer.token });
    next();
  };
  mountWorkbenchPanelReadsOwner(app, { prefix: "/java", token: "governance", viewer: () => owner, read: catalogueOwnerRead });
  const { createProductPanelReadRouter } = await import("../routes/product-panel-data");
  app.use("/api", createProductPanelReadRouter(authenticate));
  app.use("/api", authenticate);
  app.use("/api/product-panels", productPanelsRouter);
  app.use("/api", panelOperationsRouter);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.dataQuery.baseUrl = base + "/java";
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "governance");
});

afterAll(async () => {
  vi.unstubAllEnvs();
  config.dataQuery.baseUrl = previousQueryUrl;
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
  await state.pool?.query(`DROP SCHEMA "${state.schema}" CASCADE`);
  await state.pool?.end();
});

it("maps catalogue filters and cursors into the current product listing", async () => {
  const adapter = createProductPanelReadAdapter(owner, viewer);
  const query = { search: "directory", sort: "name", size: 1 };
  const first = panelReadResultSchemas.panelRecordQuery.parse(await adapter.query(query));
  expect(first.rows.map(item => item.primaryKey)).toEqual(["one"]);
  expect(first.nextCursor).toBeTruthy();
  const next = panelReadResultSchemas.panelRecordQuery.parse(await adapter.query({ ...query, cursor: first.nextCursor! }));
  expect(next.rows.map(item => item.primaryKey)).toEqual(["two"]);
  const own = panelReadResultSchemas.panelRecordQuery.parse(await adapter.query({ ...query, scope: "mine" }));
  expect(own.rows.map(item => item.primaryKey)).toEqual(["one"]);
});

it("keeps members and editable form values with their current authorized panel", async () => {
  const adapter = createProductPanelReadAdapter(owner, viewer);
  const record = panelReadResultSchemas.panelRecord.parse(await adapter.record("one"));
  expect(record).toMatchObject({
    primaryKey: "one",
    className: PRODUCT_PANEL,
    label: "Alpha directory",
    outputs: { canEdit: true, canGrant: true, canDelete: true, isBuiltin: false, revision: 1 },
  });
  expect(z.record(panelManifestSchema.innerType().shape.members).readonly().parse(await adapter.members("one"))).toEqual(manifest.members);
  const sourceFiles = panelReadResultSchemas.panelRecordList.parse(await adapter.sourceFiles("one"));
  expect(sourceFiles.map(file => file.primaryKey)).toContain("panel.html");
  const htmlFile = panelReadResultSchemas.panelRecord.parse(await adapter.sourceFile("one", "panel.html"));
  expect(htmlFile.fields.content).toBe(content.html);
  const form = panelReadResultSchemas.panelFormDescription.parse(await adapter.form("one", {}));
  expect(form.values).toMatchObject({ name: "Alpha directory", content, manifest });
  expect(form.fields.find(field => field.path === "/content/module")?.readOnly).toBe(false);
  await expect(adapter.record("hidden")).rejects.toMatchObject({ code: "PRODUCT_FORBIDDEN" });
});

it("uses the registered save operation to write the current panel and refuses a stale revision", async () => {
  const adapter = createProductPanelReadAdapter(owner, viewer);
  const form = await adapter.form("one", {});
  const actor = { owner, credentials: viewer };
  const unusedRequest = async () => { throw new Error("The Node owner should write through its own store"); };
  const host = { initiator: actor, executor: actor, request: unusedRequest, requestWorkbench: unusedRequest };
  const { panelServerOperation } = await import("../../services/product-panels/server-operations");
  const save = panelServerOperation(`${PRODUCT_PANEL}.save`);
  if (save.effect !== "write" || save.kind !== "form.save") throw new Error("Expected a form save");
  const target = { kind: "object" as const, objectType: PRODUCT_PANEL, primaryKey: "one" };
  const input = {
    values: { ...form.values, name: "Alpha revised directory", description: "An unsubmitted stale description" },
    submittedFields: ["/name"], revision: form.revision,
  };

  expect(await save.execute(host, target, input, "first-save")).toMatchObject({
    kind: "success", data: { id: "one" }, affected: { objects: [{ objectType: PRODUCT_PANEL, primaryKey: "one" }] },
  });
  expect(await save.execute(host, target, { ...input, values: { ...input.values, name: "Stale edit" } }, "stale-save"))
    .toMatchObject({ kind: "refusal", code: "PRODUCT_CONFLICT" });
  expect(await adapter.record("one")).toMatchObject({
    primaryKey: "one",
    label: "Alpha revised directory",
    fields: { name: "Alpha revised directory", revision: 2 },
    outputs: { revision: 2 },
  });
  expect(await save.execute(host, target, { values: { name: "Unused" }, submittedFields: [], revision: 2 }, "no-edit"))
    .toMatchObject({ kind: "success" });
  expect(await adapter.record("one")).toMatchObject({
    primaryKey: "one",
    label: "Alpha revised directory",
    outputs: { revision: 2 },
  });
});

function post(path: string, body: unknown, token = viewer.token) {
  return fetch(base + "/api/" + path, { method: "POST",
    headers: { "Content-Type": "application/json", tk: token }, body: JSON.stringify(body) });
}

async function readCatalogueResult(dataName: string, inputs: Record<string, unknown>, token?: string, runtimeParams?: Record<string, unknown>) {
  const response = await post("product-panels/read", {
    source: { kind: "registered", applicationId, useId: publicUse.id },
    memberPath: [{ member: "list" }], inputs, dataName, runtimeParams,
  }, token);
  expect(response.status).toBe(200);
  return productPanelReadResponseSchema.parse(await response.json());
}

async function readCatalogue(dataName: string, inputs: Record<string, unknown> = {}, token?: string, runtimeParams?: Record<string, unknown>) {
  const result = await readCatalogueResult(dataName, inputs, token, runtimeParams);
  if (result.status !== "ready") throw new Error(JSON.stringify(result));
  return result.value;
}

it("dispatches catalogue query through the real panel HTTP path to PostgreSQL", async () => {
  expect(await readCatalogue("listing")).toMatchObject({ rows: [{ primaryKey: "one" }], nextCursor: expect.any(String) });
});

it("reports an unreadable panel beside healthy results without losing its stored references", async () => {
  const id = "legacy-directory";
  await state.pool!.query(`INSERT INTO "${state.schema}".product_panels (domain_id,id,owner_id,definition)
    VALUES ($1,$2,$3,$4)`, [owner.domainId, id, owner.userId, {
    name: "A legacy directory", description: "", visibility: "private", content,
    manifest: { state: {}, events: {}, members: { child: { target: { panelId: "one" } } } },
  }]);
  state.use.push(id);
  try {
    const { registerBuiltinProducts, installRegisteredPanelDependencies } = await import("../../services/product-panels/builtin-products");
    await registerBuiltinProducts();
    await installRegisteredPanelDependencies();
    const response = await fetch(`${base}/api/product-panels?q=directory&sort=name&limit=1`);
    expect(response.status).toBe(200);
    const first = await response.json();
    expect(first).toMatchObject({ items: [], total: 3, unavailableItems: [{ id, reason: expect.stringContaining("events") }] });
    expect(first.nextCursor).toBeTruthy();
    const next = await fetch(`${base}/api/product-panels?q=directory&sort=name&limit=1&cursor=${first.nextCursor}`);
    expect(await next.json()).toMatchObject({ items: [{ id: "one" }], total: first.total });
    expect(await readCatalogue("listing")).toMatchObject({
      rows: [], diagnostics: [expect.stringContaining(`${id}:`)],
    });
    const { findPanelUsers } = await import("../../services/product-panels/references");
    expect(await findPanelUsers(owner.domainId, "panel", "one")).toEqual([{ id, name: "A legacy directory" }]);
  } finally {
    state.use.splice(state.use.indexOf(id), 1);
    await state.pool!.query(`DELETE FROM "${state.schema}".product_panels WHERE id=$1`, [id]);
  }
});

it("traverses named and then unnamed raw rows by ID without changing the catalogue total", async () => {
  const description = "Null name cursor fixture";
  const baseDefinition = { description, visibility: "private", content, manifest };
  const records = [
    { id: "null-name-z", definition: { ...baseDefinition, name: "Named row" } },
    { id: "null-name-b", definition: baseDefinition },
    { id: "null-name-a", definition: baseDefinition },
  ];
  for (const { id, definition } of records) {
    await state.pool!.query(`INSERT INTO "${state.schema}".product_panels (domain_id,id,owner_id,definition)
      VALUES ($1,$2,$3,$4)`, [owner.domainId, id, owner.userId, definition]);
    state.use.push(id);
  }
  try {
    const { listCurrentProducts } = await import("../../services/product-panels/catalog");
    const input = { q: description, scope: "all", sort: "name", limit: 1 } as const;
    const first = await listCurrentProducts(owner, viewer, "panel", input);
    expect(first).toMatchObject({ items: [{ id: "null-name-z" }], total: 3, nextCursor: expect.any(String) });
    const second = await listCurrentProducts(owner, viewer, "panel", { ...input, cursor: first.nextCursor! });
    expect(second).toMatchObject({ items: [], unavailableItems: [{ id: "null-name-a" }], total: 3, nextCursor: expect.any(String) });
    const third = await listCurrentProducts(owner, viewer, "panel", { ...input, cursor: second.nextCursor! });
    expect(third).toMatchObject({ items: [], unavailableItems: [{ id: "null-name-b" }], total: 3, nextCursor: null });
  } finally {
    const ids = records.map(record => record.id);
    state.use = state.use.filter(id => !ids.includes(id));
    await state.pool!.query(`DELETE FROM "${state.schema}".product_panels WHERE domain_id=$1 AND id=ANY($2::text[])`, [owner.domainId, ids]);
  }
});

it("dispatches application reads from current PostgreSQL records and preserves the complete table when an executor changes it", async () => {
  expect(await readCatalogue("apps")).toMatchObject({
    rows: [{ primaryKey: applicationId, className: APPLICATION, fields: { canMaintain: false, entryCount: 1 } }],
  });
  expect(await readCatalogue("appRecord")).toMatchObject({
    primaryKey: applicationId, className: APPLICATION, fields: { canMaintain: false, path: entry.path },
  });
  expect(await readCatalogue("appEntries")).toMatchObject({
    applicationId, entry: admittedEntry, panelUses: [publicUse], groups: [],
  });

  const actor = { owner, credentials: viewer };
  const executor = { owner, credentials: { token: "executor" } };
  const unusedRequest = async () => { throw new Error("The application owner has its own HTTP client"); };
  const host = { initiator: actor, executor, request: unusedRequest, requestWorkbench: unusedRequest };
  const { panelServerOperation } = await import("../../services/product-panels/server-operations");
  const add = panelServerOperation("applications.addEntry");
  if (add.effect !== "write" || add.kind !== "action" || add.targetInput === undefined) throw new Error("Expected a targeted action");
  const added = { ...publicUse, id: "added", pageKey: "added", path: `${entry.path}/added` };
  await expect(add.execute(host, { kind: "object", objectType: APPLICATION, primaryKey: applicationId }, { entry: added }, "add"))
    .resolves.toMatchObject({ kind: "success" });
  expect(writes.at(-1)).toEqual({
    path: `/java/platform/applications/${applicationId}/panel-uses`, actor: "executor",
    body: { ...entryValues, panelUses: [publicUse, hiddenUse, added] },
  });
});

it("updates only the submitted projection configuration field in PostgreSQL", async () => {
  const adapter = createProductProjectionReadAdapter(owner, viewer);
  const before = await readCurrentProjection(owner, viewer, "catalogue-data");
  const beforeRecord = await adapter.record("catalogue-data");
  expect(beforeRecord).toMatchObject({
    primaryKey: before.id,
    className: PRODUCT_PROJECTION,
    label: before.name,
    outputs: { canEdit: true, revision: before.revision },
  });
  const actor = { owner, credentials: viewer };
  const unusedRequest = async () => { throw new Error("The Node owner should write through its own store"); };
  const host = { initiator: actor, executor: actor, request: unusedRequest, requestWorkbench: unusedRequest };
  const { panelServerOperation } = await import("../../services/product-panels/server-operations");
  const save = panelServerOperation(`${PRODUCT_PROJECTION}.save`);
  if (save.effect !== "write" || save.kind !== "form.save") throw new Error("Expected a form save");
  const target = { kind: "object" as const, objectType: PRODUCT_PROJECTION, primaryKey: before.id };

  const saved = await save.execute(host, target, {
    values: { config: { drawing: { color: "orange", width: 1 } } },
    submittedFields: ["/config/drawing/color"], revision: before.revision,
  }, "projection-save");
  expect(saved.kind, JSON.stringify(saved)).toBe("success");
  expect(await readCurrentProjection(owner, viewer, before.id)).toMatchObject({
    name: before.name, data: before.data, componentId: before.componentId,
    config: { drawing: { color: "orange", width: 400 } },
  });
  expect(await adapter.configRows(before.id)).toContainEqual(expect.objectContaining({
    primaryKey: "drawing",
    fields: { value: JSON.stringify({ color: "orange", width: 400 }, null, 2) },
  }));
});

it.each(["identity", "entries"] as const)("submits only the changed application %s field without losing owner values", async section => {
  const actor = { owner, credentials: viewer };
  const executor = { owner, credentials: { token: "executor" } };
  const unusedRequest = async () => { throw new Error("The application owner has its own HTTP client"); };
  const host = { initiator: actor, executor, request: unusedRequest, requestWorkbench: unusedRequest };
  const { panelServerOperation } = await import("../../services/product-panels/server-operations");
  const save = panelServerOperation(`${APPLICATION}.save`);
  if (save.effect !== "write" || save.kind !== "form.save") throw new Error("Expected a form save");
  const target = { kind: "object" as const, objectType: APPLICATION, primaryKey: applicationId };
  const path = `${entry.path}/renamed`;
  const input = section === "identity"
    ? { values: { names: { en: "Renamed", fr: "Stale name" } }, submittedFields: ["/names/en"] }
    : { values: { panelUses: [{ path }] }, submittedFields: ["/panelUses/0/path"] };

  await expect(save.execute(host, target, input, `partial-${section}`)).resolves.toMatchObject({ kind: "success" });
  expect(writes.at(-1)).toEqual({
    path: `/java/platform/applications/${applicationId}/${section === "identity" ? "identity" : "panel-uses"}`, actor: "executor",
    body: section === "identity"
      ? { ...identityValues, names: { ...identityValues.names, en: "Renamed" } }
      : { ...entryValues, panelUses: [{ ...publicUse, path }, hiddenUse] },
  });
});

async function submitApplicationForm(target: { kind: "draft" } | { kind: "object"; objectType: string; primaryKey: string },
  input: { values: unknown; submittedFields: string[] }, token?: string,
) {
  const prepared = await post("panel-operations/intents", {
    applicationId, useId: publicUse.id, operationId: "list.save", call: { target, input },
  }, token);
  expect(prepared.status, await prepared.clone().text()).toBe(200);
  const { intentId } = await prepared.json();
  const dispatched = await post(`panel-operations/intents/${intentId}/dispatch`, {}, token);
  expect(dispatched.status, await dispatched.clone().text()).toBe(200);
  return dispatched.json();
}

it("reuses the allocated draft ID and dispatches a create-only application save through the panel", async () => {
  const initial = panelReadResultSchemas.panelFormDescription.parse(await readCatalogue("appDraft"));
  expect(formReads.at(-1)).toMatchObject({ section: "create", target: { kind: "draft" } });
  expect(formReads.at(-1)).not.toHaveProperty("target.id");
  expect(initial.values.id).toBe(draftId);

  const values = { ...initial.values, entry: { ...initialCreateValues.entry, path: `${initialCreateValues.entry.path}/edited` } };
  const refreshed = panelReadResultSchemas.panelFormDescription.parse(
    await readCatalogue("appDraft", { values, changedField: "/entry/path" }),
  );
  expect(formReads.at(-1)).toMatchObject({ section: "create", target: { kind: "draft", id: draftId }, changedField: "/entry/path" });
  expect(formReads.at(-1)).not.toHaveProperty("values.id");
  expect(refreshed).toMatchObject({ values, save: { path: initial.save.path } });

  const args = { values: initial.values, submittedFields: ["/declaration/names"] };
  const dispatched = await submitApplicationForm({ kind: "draft" }, args);
  expect(dispatched).toMatchObject({ kind: "dispatched", outcome: { kind: "success", data: { id: draftId } } });
  expect(dispatched.outcome.message).toContain("Reports");
  expect(dispatched.outcome.message).toContain("Borrowed metric");
  expect(writes.at(-1)).toEqual({
    path: `/java/platform/applications/${draftId}/panel-uses?create=true`, actor: viewer.token, body: initialCreateValues,
  });
  const writesAfterCreation = writes.length;
  expect(await submitApplicationForm({ kind: "draft" }, args)).toMatchObject({ outcome: { kind: "refusal" } });
  expect(writes).toHaveLength(writesAfterCreation);
});

it("reads both edit forms for the selected application and accepts only the submitted field", async () => {
  const application = { className: APPLICATION, primaryKey: applicationId };
  const target = { kind: "object" as const, objectType: APPLICATION, primaryKey: applicationId };
  const identity = panelReadResultSchemas.panelFormDescription.parse(
    await readCatalogue("appForm", { application, section: "identity" }, "executor"),
  );
  expect(formReads.at(-1)).toMatchObject({ section: "identity", target });
  expect(identity.values).toEqual(identityValues);
  expect(await submitApplicationForm(target, {
    values: { names: { en: "Renamed", fr: "Stale form name" } }, submittedFields: ["/names/en"],
  }, "executor")).toMatchObject({ outcome: { kind: "success" } });
  expect(writes.at(-1)).toEqual({
    path: `/java/platform/applications/${applicationId}/identity`, actor: "executor",
    body: { ...identityValues, names: { ...identityValues.names, en: "Renamed" } },
  });

  const entries = panelReadResultSchemas.panelFormDescription.parse(
    await readCatalogue("appForm", { application, section: "entries" }, "executor"),
  );
  expect(formReads.at(-1)).toMatchObject({ section: "entries", target });
  expect(entries.values).toEqual(entryValues);
  const path = `${entry.path}/new-entry-path`;
  expect(await submitApplicationForm(target, {
    values: { panelUses: [{ path }] }, submittedFields: ["/panelUses/0/path"],
  }, "executor")).toMatchObject({ outcome: { kind: "success" } });
  expect(writes.at(-1)).toEqual({
    path: `/java/platform/applications/${applicationId}/panel-uses`, actor: "executor",
    body: { ...entryValues, panelUses: [{ ...publicUse, path }, hiddenUse] },
  });

  const reads = formReads.length;
  expect(await readCatalogueResult("appForm", { application, section: "create" }, "executor"))
    .toMatchObject({ status: "error" });
  expect(formReads).toHaveLength(reads);
});

it("checks partial application drafts against Java's current identity and entry table without writing", async () => {
  const application = { className: APPLICATION, primaryKey: applicationId };
  const writesBefore = writes.length;
  const cases = [
    { section: "identity", values: { icon: "folder" }, expected: { ...identityValues, icon: "folder" } },
    { section: "entries", values: { panelUses: [hiddenUse] }, expected: { ...entryValues, panelUses: [hiddenUse] } },
  ];
  for (const { section, values, expected } of cases) {
    const checked = await readCatalogue("appForm", { application, section, values }, "executor");
    expect(formReads.at(-1)).toMatchObject({ section, mergeCurrentValues: true, values: expected });
    expect(checked).toMatchObject({ values: expected, errors: [] });
  }
  expect(writes).toHaveLength(writesBefore);
});

it("requires edit for grant reads and derives domain sharing from the owner Grants", async () => {
  expect(await readCatalogueResult("panelGrants", { panel: { className: PRODUCT_PANEL, primaryKey: "two" } }))
    .toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(await readCatalogue("panelGrants", { panel: { className: PRODUCT_PANEL, primaryKey: "one" } })).toEqual({
    grants: [{ policyId: "editors", name: "Editors", verb: "EDIT" }],
    shared: true,
  });
  expect(await readCatalogue("projectionGrants", {
    projection: { className: PRODUCT_PROJECTION, primaryKey: "catalogue-data" },
  })).toEqual({ grants: [{ policyId: "editors", name: "Editors", verb: "EDIT" }], shared: false });
});

it("filters panel templates in PostgreSQL before scanning cursor pages", async () => {
  const first = panelReadResultSchemas.panelRecordQuery.parse(await readCatalogue("templates", {}, undefined, { template: true }));
  expect(first.rows.map(item => ({ id: item.primaryKey, isTemplate: item.fields.isTemplate }))).toEqual([{ id: "one", isTemplate: true }]);
  expect(first.nextCursor).toEqual(expect.any(String));
  const second = panelReadResultSchemas.panelRecordQuery.parse(await readCatalogue("templates", { cursor: first.nextCursor }, undefined, { template: true }));
  expect(second.rows.map(item => ({ id: item.primaryKey, isTemplate: item.fields.isTemplate }))).toEqual([{ id: "two", isTemplate: true }]);
  expect(second.nextCursor).toBeUndefined();
});

it("merges fixed and current-domain management rows while the picker uses only USE", async () => {
  const { listCurrentProducts } = await import("../../services/product-panels/catalog");
  const fixed = "builtin-product-range-panel";
  const authored = "range-author-panel";
  const used = "range-reader-panel";
  const editGrant = "range-editor-panel";
  const definition = (name: string) => ({ name, description: "", visibility: "private", content, manifest });
  await state.pool!.query(`INSERT INTO "${state.schema}".builtin_product_panels (id,definition) VALUES ($1,$2)`, [
    fixed, { ...definition("Range check A"), visibility: "platform" },
  ]);
  for (const [domain, id, author, name] of [
    [owner.domainId, authored, owner.userId, "Range check A"],
    [owner.domainId, used, "another-author", "Range check C"],
    [owner.domainId, editGrant, "another-author", "Range check D"],
    ["other-domain", used, owner.userId, "Range check other domain"],
  ]) {
    await state.pool!.query(`INSERT INTO "${state.schema}".product_panels (domain_id,id,owner_id,definition)
      VALUES ($1,$2,$3,$4)`, [domain, id, author, definition(name)]);
  }
  state.use.push(used);
  state.edit.push(editGrant);
  state.editAuthorId = owner.userId;
  const input = { q: "Range check", scope: "all", sort: "name", limit: 1 } as const;
  try {
    expect(await listCurrentProducts(owner, viewer, "panel", { ...input, limit: 10 })).toMatchObject({
      items: [{ id: authored }, { id: used }, { id: editGrant }], total: 3,
    });
    state.fixed = true;
    const first = await listCurrentProducts(owner, viewer, "panel", input);
    expect(first).toMatchObject({ items: [{ id: fixed, editable: false }], total: 4, nextCursor: expect.any(String) });
    expect(await listCurrentProducts(owner, viewer, "panel", { ...input, limit: 10, cursor: first.nextCursor! })).toMatchObject({
      items: [{ id: authored, editable: true }, { id: used, editable: false }, { id: editGrant, editable: true }], total: 4,
    });
    const picker = await createProductPanelReadAdapter(owner, viewer).options(input.q);
    expect(picker.total).toBe(2);
    expect(picker.options.map(option => option.primaryKey).sort()).toEqual([fixed, used]);
  } finally {
    state.fixed = false;
    state.editAuthorId = null;
    state.use.pop();
    state.edit.pop();
    await state.pool!.query(`DELETE FROM "${state.schema}".builtin_product_panels WHERE id=$1`, [fixed]);
    await state.pool!.query(`DELETE FROM "${state.schema}".product_panels WHERE id=ANY($1::text[])`, [[authored, used, editGrant]]);
  }
});

it("filters projections in PostgreSQL by componentId and bound objectType before paging and returns distinct facets", async () => {
  const { listCurrentProducts, listProjectionFilterFacets } = await import("../../services/product-panels/catalog");
  const { TRIGGER } = await import("@ontomato/contracts/platform-object-types");

  const seedProjection = async (id: string, definition: Record<string, unknown>, hasUse = true) => {
    await state.pool!.query(
      `INSERT INTO "${state.schema}".product_projections (domain_id,id,owner_id,definition) VALUES ($1,$2,$3,$4)`,
      [owner.domainId, id, owner.userId, { visibility: "domain", inputs: {}, outputs: {}, config: {}, data: {}, ...definition }],
    );
    if (hasUse) state.use.push(id);
  };
  await seedProjection("filter-sched-list", {
    name: "Filter A Schedule List", description: "Lists schedules",
    componentId: "@ontomato/sdk:ObjectList",
    data: { rows: { source: { type: { kind: "PlatformObjectType", id: TRIGGER } }, read: "list", params: {} } },
  });
  await seedProjection("filter-stu-list-1", {
    name: "Filter B Student List 1", description: "Lists students 1",
    componentId: "@ontomato/sdk:ObjectList",
    data: { rows: { source: { type: { kind: "ObjectType", id: "Student" } }, read: "query", params: {} } },
  });
  await seedProjection("filter-stu-list-2", {
    name: "Filter C Student List 2", description: "Lists students 2",
    componentId: "@ontomato/sdk:ObjectList",
    data: { rows: { source: { type: { kind: "ObjectType", id: "Student" } }, read: "query", params: {} } },
  });
  await seedProjection("filter-stu-form", {
    name: "Filter D Student Form", description: "Edits student",
    componentId: "@ontomato/sdk:ObjectForm",
    inputs: { target: { kind: "object", objectType: "Student" } },
    data: { form: { source: { object: { input: "target" } }, read: "form", params: {} } },
  });
  await seedProjection("filter-sched-run", {
    name: "Filter E Run Schedule", description: "Runs schedule",
    componentId: "@ontomato/sdk:OperationButton",
    operations: { run: { operation: { kind: "PlatformOperation", id: "triggers.runNow" } } },
  });

  await seedProjection("filter-edit-only", {
    name: "Filter Edit Only", description: "Not usable",
    componentId: "@ontomato/sdk:HiddenFixture",
    data: { rows: { source: { type: { kind: "ObjectType", id: "HiddenFixture" } }, read: "query", params: {} } },
  }, false);
  state.edit.push("filter-stu-list-1", "filter-edit-only");
  const editOnly = await listCurrentProducts(owner, viewer, "projection", {
    q: "Filter Edit Only", scope: "all", sort: "name", limit: 10,
  });
  expect(editOnly).toMatchObject({ total: 0, items: [] });

  const byComponent = await listCurrentProducts(owner, viewer, "projection", {
    q: "Filter ", scope: "all", sort: "name", limit: 10, componentId: "@ontomato/sdk:ObjectList",
  });
  expect(byComponent.total).toBe(3);
  expect(byComponent.items.map(item => item.id)).toEqual(["filter-sched-list", "filter-stu-list-1", "filter-stu-list-2"]);

  const byPlatformType = await listCurrentProducts(owner, viewer, "projection", {
    q: "Filter ", scope: "all", sort: "name", limit: 10, objectType: TRIGGER,
  });
  expect(byPlatformType.total).toBe(2);
  expect(byPlatformType.items.map(item => item.id)).toEqual(["filter-sched-list", "filter-sched-run"]);

  const combinedPage1 = await listCurrentProducts(owner, viewer, "projection", {
    q: "Filter ", scope: "all", sort: "name", limit: 1,
    componentId: "@ontomato/sdk:ObjectList", objectType: "Student",
  });
  expect(combinedPage1.total).toBe(2);
  expect(combinedPage1.items).toMatchObject([{ id: "filter-stu-list-1", editable: true }]);
  expect(combinedPage1.nextCursor).toEqual(expect.any(String));

  const combinedPage2 = await listCurrentProducts(owner, viewer, "projection", {
    q: "Filter ", scope: "all", sort: "name", limit: 1,
    componentId: "@ontomato/sdk:ObjectList", objectType: "Student", cursor: combinedPage1.nextCursor!,
  });
  expect(combinedPage2.total).toBe(2);
  expect(combinedPage2.items).toMatchObject([{ id: "filter-stu-list-2", editable: false }]);
  expect(combinedPage2.nextCursor).toBeNull();

  const facets = await listProjectionFilterFacets(owner, viewer);
  expect(facets.componentIds).toEqual(expect.arrayContaining([
    "@ontomato/sdk:ObjectList", "@ontomato/sdk:ObjectForm", "@ontomato/sdk:OperationButton",
  ]));
  expect(facets.objectTypes).toEqual(expect.arrayContaining([TRIGGER, "Student"]));
  expect(facets.componentIds).not.toContain("@ontomato/sdk:HiddenFixture");
  expect(facets.objectTypes).not.toContain("HiddenFixture");
});
