import { modelOwnerRead } from "../../__tests__/fixtures/workbench-panel-read-facts";
import { mountWorkbenchPanelReadsOwner } from "../../__tests__/fixtures/workbench-panel-reads-owner";
import { mountCurrentProductDecisions } from "../../__tests__/fixtures/product-grant-check";
import { mockApplicationEntry } from "../../__tests__/fixtures/application-entry";
import { vuePanelContent } from "../../__tests__/fixtures/vue-panel";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { panelHumanOperationDispatchResponseSchema, panelHumanOperationPreparationSchema } from "@ontomato/contracts/panel-agent";
import { productPanelOperationsReadResponseSchema, productPanelReadResponseSchema } from "@ontomato/contracts/panel-host";
import {
  ATTRIBUTE, DELETE_ATTRIBUTE, DELETE_OBJECT_TYPE, OBJECT_TYPE, RELATIONSHIP,
} from "@ontomato/contracts/platform-object-types";
import { writeBundledAppSdkFixture } from "../../__tests__/fixtures/bundled-app-sdk";
import { mountEntryDependencyOwner } from "../../__tests__/fixtures/entry-dependency-owner";
import { installContentLayout } from "../../content/layout";
import { configureI18n } from "../../i18n";
import { en, enLocaleMeta } from "../../i18n/locales/en";
import { ensureProductPanelsSchema } from "../../infrastructure/postgres-migrations/20261118-product-panels/schema";

const state = vi.hoisted(() => ({ pool: undefined as pg.Pool | undefined, schema: "", base: "" }));
vi.mock("../../infrastructure/postgres", () => ({
  getPostgresPool: () => state.pool,
  qualifiedTable: (name: string) => `"${state.schema}"."${name}"`,
}));
vi.mock("../../config/application", () => ({ config: { dataQuery: { get baseUrl() { return state.base; } } } }));
vi.mock("../../config/environment", () => ({ environment: { agentRuntime: () => ({ queryServiceToken: "fixture-service" }), publicBasePath: () => "" } }));
vi.mock("../../utils/request-identity", async original => ({
  ...await original<typeof import("../../utils/request-identity")>(),
  requireDomainId: (req: { domainId: string }) => req.domainId,
}));

const database = process.env.RUNTIME_TEST_DATABASE_URL;
if (!database) throw new Error("Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");

const panelId = "panel-ontology-model";
const use = { kind: "registered", applicationId: "ontology-model", useId: "catalog" } as const;
const resourceIds = new Set<string>();
let server: Server;
let contentRoot: string;

/** The Java owner's model, held the way OntologyModelController answers it. */
type Attribute = { name: string; showName: string; type: string; attrDesc: string; enable: boolean; businessKey: boolean; primaryKey: boolean };
const model = {
  classes: new Map<string, { showName: string; classDesc: string; attrs: Attribute[] }>(),
  relationships: new Map<string, { fromclass: string; toclass: string; desc: string; fromField: string; toField: string }>(),
};
const ownerCalls: string[] = [];
const attribute = (name: string, primaryKey = false): Attribute =>
  ({ name, showName: name.toUpperCase(), type: "varchar", attrDesc: "", enable: true, businessKey: false, primaryKey });

function seed() {
  model.classes.clear();
  model.relationships.clear();
  model.classes.set("warehouse", { showName: "Warehouse", classDesc: "", attrs: [attribute("id", true), attribute("code")] });
  model.classes.set("item", { showName: "", classDesc: "Stock item", attrs: [attribute("id", true), attribute("warehouse_code")] });
  model.relationships.set("contains", { fromclass: "warehouse", toclass: "item", desc: "Contains", fromField: "code", toField: "warehouse_code" });
}

const touching = (className: string) =>
  [...model.relationships].filter(([, rel]) => rel.fromclass === className || rel.toclass === className);
const classLabel = (className: string) => model.classes.get(className)?.showName || className;
const relationshipView = ([relationship, rel]: [string, typeof model.relationships extends Map<string, infer V> ? V : never]) => ({
  relationship, ...rel, fromShowName: classLabel(rel.fromclass), toShowName: classLabel(rel.toclass),
});
function objectTypeView(className: string) {
  const { showName, classDesc, attrs } = model.classes.get(className)!;
  const keys = attrs.filter(attr => attr.primaryKey);
  const searchableAttributes = [...new Set(attrs.flatMap(attr => [attr.showName, attr.name].filter(Boolean)))];
  return {
    className, showName, displayLabel: classLabel(className), classDesc, attributeCount: attrs.length,
    businessKeyCount: attrs.filter(attr => attr.businessKey).length, relationshipCount: touching(className).length,
    primaryKey: keys.length === 1
      ? { status: "ok", count: 1, name: keys[0]!.name, showName: keys[0]!.showName }
      : { status: keys.length ? "multiple" : "missing", count: keys.length },
    searchableAttributes,
  };
}
const textField = (pointer: string, label: string, required: boolean) => ({
  path: pointer, label, control: { kind: "text" }, valueSchema: { type: "string" }, required, readOnly: false,
});

function javaOwner(app: express.Express) {
  const reader = (req: express.Request) => {
    expect(req.header("tk")).toBe("model-reader");
    expect(req.header("Accept-Language")).toBe("en");
    ownerCalls.push(`${req.method} ${req.path}${req.query.className ? `?className=${String(req.query.className)}` : ""}`);
  };
  const notFound = (res: express.Response, code: string) => res.status(404).json({ error: { code, message: "Not found" } });
  app.get("/ontology/model/field-labels", (req, res) => {
    reader(req);
    res.json({
      objectType: { className: "API name", primaryKeyName: "Primary key name", showName: "Display name", classDesc: "Description" },
      attribute: { className: "Owner object type", name: "API name", type: "Data type", showName: "Display name", attrDesc: "Description",
        enable: "Enabled", businessKey: "Business key", primaryKey: "Primary key" },
      relationship: { relationship: "Relationship", fromclass: "Source object", fromField: "Source field", toclass: "Target object",
        toField: "Target field", desc: "Description" },
    });
  });
  app.get("/ontology/model/object-types", (req, res) => { reader(req); res.json([...model.classes.keys()].map(objectTypeView)); });
  app.get("/ontology/model/object-type", (req, res) => {
    reader(req);
    const className = String(req.query.className);
    if (!model.classes.has(className)) { notFound(res, "OBJECT_TYPE_NOT_FOUND"); return; }
    res.json(objectTypeView(className));
  });
  app.get("/ontology/model/object-type/deletion-impact", (req, res) => {
    reader(req);
    res.json({ relationships: touching(String(req.query.className)).map(relationshipView) });
  });
  app.get("/ontology/model/attributes", (req, res) => {
    reader(req);
    const className = req.query.className === undefined ? undefined : String(req.query.className);
    res.json([...model.classes].filter(([name]) => className === undefined || name === className)
      .flatMap(([name, { attrs }]) => attrs.map(attr => ({ className: name, ...attr }))));
  });
  app.get("/ontology/model/relationships", (req, res) => {
    reader(req);
    const className = req.query.className === undefined ? undefined : String(req.query.className);
    res.json((className === undefined ? [...model.relationships] : touching(className)).map(relationshipView));
  });
  app.get("/ontology/model/relationship", (req, res) => {
    reader(req);
    const name = String(req.query.relationship);
    const rel = model.relationships.get(name);
    if (!rel) { notFound(res, "RELATIONSHIP_NOT_FOUND"); return; }
    res.json(relationshipView([name, rel]));
  });
  app.post("/ontology/model/object-type/form", (req, res) => {
    reader(req);
    expect(req.body).toEqual({ target: { kind: "draft" }, changedField: null });
    res.json({
      fields: [textField("/className", "API name", true), textField("/primaryKeyName", "Primary key name", true),
        textField("/showName", "Display name", true), textField("/classDesc", "Description", false)],
      values: { className: "", primaryKeyName: "", showName: "", classDesc: "" },
      save: { method: "POST", path: "/ontology/model/object-type/create", bodySchema: { type: "object" } },
    });
  });
  app.post("/ontology/model/object-type/create", (req, res) => {
    reader(req);
    const { className, primaryKeyName, showName, classDesc } = req.body;
    if (model.classes.has(className)) {
      res.status(422).json({ error: { code: "FIELD_VALIDATION_FAILED", message: "Class name: already exists",
        fields: [{ field: "/values/className", code: "already_exists", message: "Class name already exists" }] } });
      return;
    }
    model.classes.set(className, { showName, classDesc, attrs: [attribute(primaryKeyName, true)] });
    res.status(201).json(objectTypeView(className));
  });
  app.post("/ontology/model/object-type/delete", (req, res) => {
    reader(req);
    const removed = touching(req.body.className).map(([name]) => name);
    removed.forEach(name => model.relationships.delete(name));
    model.classes.delete(req.body.className);
    res.json({ relationships: removed });
  });
  app.post("/ontology/model/attribute/delete", (req, res) => {
    reader(req);
    const { className, name } = req.body;
    const user = [...model.relationships].find(([, rel]) =>
      (rel.fromclass === className && rel.fromField === name) || (rel.toclass === className && rel.toField === name));
    if (user) {
      res.status(409).json({ error: { code: "ATTRIBUTE_IN_USE", message: `Attribute ${name} joins relationship ${user[0]}`, relationships: [user[0]] } });
      return;
    }
    const owner = model.classes.get(className)!;
    owner.attrs = owner.attrs.filter(attr => attr.name !== name);
    res.json({});
  });
}

const type = (id: string, read: string, params = {}) => ({ source: { type: { kind: "PlatformObjectType", id } }, read, params });
/** An owner's operation the projection names, under its own local name, acting on the object one of its inputs holds. */
const operation = (id: string, input?: string) => ({ operation: { kind: "PlatformOperation", id }, ...(input && { target: { input } }) });
const projections: Record<string, object> = {
  types: { componentId: "@ontomato/sdk:ObjectList", data: { rows: type(OBJECT_TYPE, "list") } },
  attributes: { componentId: "@ontomato/sdk:ObjectList", data: { rows: type(ATTRIBUTE, "list", { className: { literal: "warehouse" } }) } },
  attributeLookup: { componentId: "@ontomato/sdk:PanelData", data: { rows: type(ATTRIBUTE, "list") } },
  relationships: { componentId: "@ontomato/sdk:ObjectList", data: { rows: type(RELATIONSHIP, "list", { className: { literal: "item" } }) } },
  summary: {
    componentId: "@ontomato/sdk:ObjectSummary", inputs: { objectType: { kind: "object", objectType: OBJECT_TYPE } },
    data: { record: { source: { object: { input: "objectType" } }, read: "record", params: {} } },
  },
  create: {
    componentId: "@ontomato/sdk:ObjectForm", data: { form: type(OBJECT_TYPE, "createForm") },
    operations: { save: operation(`${OBJECT_TYPE}.save`) },
  },
  removeType: {
    componentId: "@ontomato/sdk:OperationButton", inputs: { objectType: { kind: "object", objectType: OBJECT_TYPE } },
    data: {}, operations: { delete: operation(DELETE_OBJECT_TYPE, "objectType") }, config: { operation: "delete" },
  },
  removeAttribute: {
    componentId: "@ontomato/sdk:OperationButton", inputs: { attribute: { kind: "object", objectType: ATTRIBUTE } },
    data: {}, operations: { delete: operation(DELETE_ATTRIBUTE, "attribute") }, config: { operation: "delete" },
  },
};
const warehouse = { className: OBJECT_TYPE, primaryKey: "warehouse" };
const joinAttribute = { className: ATTRIBUTE, primaryKey: JSON.stringify(["warehouse", "code"]) };
const members = {
  types: {}, attributes: {}, attributeLookup: {}, relationships: {},
  summary: { inputs: { objectType: { literal: warehouse } } },
  create: {},
  removeType: { inputs: { objectType: { literal: warehouse } } },
  removeAttribute: { inputs: { attribute: { literal: joinAttribute } } },
};

beforeAll(async () => {
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });
  state.schema = `ontology_model_${randomUUID().replaceAll("-", "")}`;
  state.pool = new pg.Pool({ connectionString: database });
  await state.pool.query(`CREATE SCHEMA "${state.schema}"`);
  await ensureProductPanelsSchema(state.pool);
  contentRoot = await mkdtemp(path.join(os.tmpdir(), "ontology-model-panel-"));
  await writeBundledAppSdkFixture(contentRoot);
  installContentLayout({ runtimeRoot: contentRoot, publicSkillsRoot: contentRoot, prompts: [], knowledgeRoot: contentRoot, runtimeResources: [] });

  const { panelOperationsRouter, productPanelsRouter, productProjectionsRouter } = await import("../routes/product-panels");
  const { ensurePanelOperationsSchema } = await import("../../infrastructure/postgres-migrations/20261118-panel-operations/schema");
  await ensurePanelOperationsSchema(state.pool);
  const app = express();
  app.use(express.json());
  mountEntryDependencyOwner(app, { token: "fixture-service", entries: domain => domain === "model"
    ? [{ entryId: `${use.applicationId}/${use.useId}`, roots: { panelIds: [panelId], agentIds: [] } }] : [] });
  mountCurrentProductDecisions(app, {
    token: "fixture-service", domain: "model",
    allow: (request, caller) => caller === "model-reader" &&
      (request.ownerFacts.ownerId === "reader" || (request.verb === "USE" && request.ownerFacts.ownerId === null)),
  });
  app.post("/product-governance/register", (req, res) => { resourceIds.add(req.body.id); res.json({ success: true }); });
  app.post("/product-governance/check", (req, res) => res.json({ allowed: resourceIds.has(req.body.id) }));
  app.post("/product-governance/resources", (_req, res) => res.json({ ids: [...resourceIds] }));
  mockApplicationEntry(app, "/platform/applications", (req, res, next) => {
    if (req.query.applicationId !== use.applicationId) { next(); return; }
    expect(req.header("tk")).toBe("model-reader");
    res.json({ success: true, data: {
      applicationId: use.applicationId, menu: { singleEntry: true, groups: [], panelUses: [] },
      use: { id: use.useId, names: { en: String(use.useId) }, pageKey: use.useId, path: `/applications/${use.applicationId}/${use.useId}`, panelId },
    } });
  });
  javaOwner(app);
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { domainId: "model", userId: "reader", userName: "Model Reader", token: "model-reader", locale: req.header("Accept-Language") });
    next();
  };
  mountWorkbenchPanelReadsOwner(app, { token: "fixture-service", viewer: () => ({ domainId: "model", userId: "reader", userName: "Model Reader" }), read: modelOwnerRead });
  const { createProductPanelReadRouter } = await import("../routes/product-panel-data");
  app.use("/api", createProductPanelReadRouter(authenticate));
  app.use("/api", authenticate);
  app.use("/api/product-panels", productPanelsRouter);
  app.use("/api/product-projections", productProjectionsRouter);
  app.use("/api", panelOperationsRouter);
  server = await new Promise<Server>(resolve => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  for (const [key, projection] of Object.entries(projections)) {
    const saved = await request("PUT", `product-projections/ontology-model-${key}`, {
      name: key, description: "", visibility: "domain", revision: 0, inputs: {}, outputs: {}, config: {}, ...projection,
    });
    expect(saved.status, await saved.text()).toBe(200);
  }
  const saved = await request("PUT", `product-panels/${panelId}`, {
    name: "Ontology model", description: "", visibility: "domain", revision: 0, content: vuePanelContent(...Object.keys(members).filter(member => member !== "attributeLookup")),
    manifest: { state: {}, members: Object.fromEntries(Object.entries(members).map(([key, member]) =>
      [key, { target: { projectionId: `ontology-model-${key}` }, ...member }])) },
  });
  expect(saved.status, await saved.text()).toBe(200);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await state.pool!.query(`DROP SCHEMA "${state.schema}" CASCADE`);
  await state.pool!.end();
  await rm(contentRoot, { recursive: true });
});

function request(method: string, resource: string, body?: object) {
  return fetch(`${state.base}/api/${resource}`, {
    method, headers: { tk: "model-reader", "Content-Type": "application/json", "Accept-Language": "en" }, body: JSON.stringify(body),
  });
}

async function read(member: string, dataName: string) {
  const response = await request("POST", "product-panels/read", { source: use, memberPath: [{ member }], dataName, inputs: {} });
  expect(response.status, member).toBe(200);
  const reply = productPanelReadResponseSchema.parse(await response.json());
  if (reply.status !== "ready") throw new Error(`${member}/${dataName}: ${JSON.stringify(reply)}`);
  return reply.value;
}

/** The operations a member can do, as the owners admit them for its placement. */
async function operations(member: string) {
  const response = await request("POST", "product-panels/read", { source: use, memberPath: [{ member }], operations: true, inputs: {} });
  expect(response.status, member).toBe(200);
  const reply = productPanelOperationsReadResponseSchema.parse(await response.json());
  if (reply.status !== "ready") throw new Error(`${member}/operations: ${JSON.stringify(reply)}`);
  return reply.value;
}

async function operate(operationId: string, call: object) {
  const prepared = await request("POST", "panel-operations/intents", {
    applicationId: use.applicationId, useId: use.useId, operationId, call,
  });
  const preparation = await prepared.json();
  expect(prepared.status, JSON.stringify(preparation)).toBe(200);
  const { intentId, confirmation } = panelHumanOperationPreparationSchema.parse(preparation);
  const dispatched = await request("POST", `panel-operations/intents/${intentId}/dispatch`, {});
  return { confirmation, receipt: panelHumanOperationDispatchResponseSchema.parse(await dispatched.json()) };
}

it("serves the ontology model's catalog reads to a panel viewer through the owner's typed endpoints", async () => {
  seed();
  ownerCalls.length = 0;
  expect(await read("types", "rows")).toEqual([
    {
      primaryKey: "warehouse", label: "Warehouse",
      fields: { className: "warehouse", showName: "Warehouse", classDesc: "", attributeCount: "2", businessKeyCount: "0",
        relationshipCount: "1", primaryKey: "ok", primaryKeyCount: "1", primaryKeyName: "id",
        searchableAttributes: ["ID", "id", "CODE", "code"] },
      fieldLabels: { className: "API name", primaryKeyName: "Primary key name", showName: "Display name", classDesc: "Description" },
      tones: { primaryKey: "success" },
      outputs: {
        className: "warehouse", primaryKeyStatus: "ok", primaryKeyName: "id", primaryKeyShowName: "ID",
        primaryKeyCount: 1, attributeCount: 2, businessKeyCount: 0, relationshipCount: 1,
      },
    },
    expect.objectContaining({ primaryKey: "item", label: "item" }),
  ]);
  expect(await read("attributes", "rows")).toMatchObject([
    { primaryKey: '["warehouse","id"]', label: "ID", fields: {
      className: "warehouse", primaryKey: "true", classNameLabel: "Warehouse",
      ownerObject: { kind: "reference", className: OBJECT_TYPE, primaryKey: "warehouse", label: "Warehouse" },
    },
      fieldLabels: { className: "Owner object type", businessKey: "Business key" } },
    { primaryKey: '["warehouse","code"]', label: "CODE" },
  ]);
  expect(await read("relationships", "rows")).toEqual([{
    primaryKey: "contains", label: "Contains", subtitle: "Warehouse → item",
    fields: {
      fromclass: "warehouse", toclass: "item",
      fromclassLabel: "Warehouse", toclassLabel: "item",
      fromObject: { kind: "reference", className: OBJECT_TYPE, primaryKey: "warehouse", label: "Warehouse" },
      toObject: { kind: "reference", className: OBJECT_TYPE, primaryKey: "item", label: "item" },
      desc: "Contains", fromField: "code", toField: "warehouse_code",
    },
    fieldLabels: {
      fromclass: "Source object", toclass: "Target object", fromObject: "Source object", toObject: "Target object",
      fromclassLabel: "Source object", toclassLabel: "Target object",
      desc: "Description", fromField: "Source field", toField: "Target field",
    },
  }]);
  expect(await read("summary", "record")).toMatchObject({ primaryKey: "warehouse", fields: { attributeCount: "2" } });
  expect(await read("create", "form")).toMatchObject({
    values: { className: "" }, errors: [],
  });
  expect((await operations("removeType")).delete).toMatchObject({
    kind: "action", handlerRef: DELETE_OBJECT_TYPE, label: "Delete object type", effect: "write", batch: false,
    target: { source: "input", input: "objectType" }, inspectImpact: { handlerRef: `${DELETE_OBJECT_TYPE}.inspect-impact` },
  });
  // Lists and records read under the readers' GET permission; className filters reach the owner.
  expect(ownerCalls).toEqual(expect.arrayContaining([
    "GET /ontology/model/attributes?className=warehouse", "GET /ontology/model/relationships?className=item",
  ]));
  expect(ownerCalls.filter(call => !call.startsWith("GET ")).every(call => call === "POST /ontology/model/object-type/form")).toBe(true);
});

it("passes a class filter to the owner for a declared data member outside the template", async () => {
  seed();
  ownerCalls.length = 0;
  const response = await request("POST", "product-panels/read", {
    source: use, memberPath: [{ member: "attributeLookup" }], dataName: "rows",
    inputs: {}, runtimeParams: { className: "warehouse" },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: "ready", value: [
    { primaryKey: '["warehouse","id"]' }, { primaryKey: '["warehouse","code"]' },
  ] });
  expect(ownerCalls).toContain("GET /ontology/model/attributes?className=warehouse");
});

it("rejects form value keys written as pointers before requesting the model owner", async () => {
  seed();
  ownerCalls.length = 0;
  const values = { "/className": "bin" };
  const form = await request("POST", "product-panels/read", {
    source: use, memberPath: [{ member: "create" }], dataName: "form", inputs: {},
    runtimeParams: { values, changedField: null },
  });
  expect(await form.json()).toMatchObject({ status: "error", message: expect.stringContaining('values key "/className"') });
  const save = await request("POST", "panel-operations/intents", {
    applicationId: use.applicationId, useId: use.useId, operationId: "create.save",
    call: { target: { kind: "draft" }, input: { values } },
  });
  expect(save.status).toBe(400);
  expect(await save.json()).toMatchObject({
    error: { code: "INVALID_REQUEST", message: expect.stringContaining('values key "/className"') },
  });
  expect(ownerCalls).toEqual([]);
});

it("creates, refuses and deletes model objects through the panel coordinator against the owner", async () => {
  seed();
  const draft = { className: "bin", primaryKeyName: "id", showName: "Bin", classDesc: "" };
  const created = await operate("create.save", { target: { kind: "draft" }, input: { values: draft } });
  expect(created.confirmation).toEqual({ kind: "none" });
  expect(created.receipt).toMatchObject({ kind: "dispatched", outcome: {
    kind: "success", data: { className: "bin", showName: "Bin" },
    affected: { objects: [{ objectType: OBJECT_TYPE, primaryKey: "bin" }], objectTypes: [OBJECT_TYPE, ATTRIBUTE] },
  } });
  const duplicate = await operate("create.save", { target: { kind: "draft" }, input: { values: draft } });
  expect(duplicate.receipt).toMatchObject({ outcome: {
    kind: "refusal", code: "FIELD_VALIDATION_FAILED",
    errors: [{ field: "/className", code: "already_exists", message: "Class name already exists" }],
  } });

  const target = (literal: { className: string; primaryKey: string }) =>
    ({ kind: "object", objectType: literal.className, primaryKey: literal.primaryKey });
  const inUse = await operate("removeAttribute.delete", { target: target(joinAttribute), input: {} });
  expect(inUse.confirmation).toMatchObject({ kind: "impact", impact: {
    objects: [{ target: { objectType: ATTRIBUTE, primaryKey: joinAttribute.primaryKey }, label: "Warehouse · CODE" }], total: 1,
  } });
  expect(inUse.receipt).toMatchObject({ outcome: {
    kind: "refusal", code: "ATTRIBUTE_IN_USE", message: "Attribute code joins relationship contains",
  } });
  expect(model.classes.get("warehouse")!.attrs.map(attr => attr.name)).toEqual(["id", "code"]);

  const removed = await operate("removeType.delete", { target: target(warehouse), input: {} });
  expect(removed.confirmation).toMatchObject({ kind: "impact", impact: {
    objects: [
      { target: { objectType: OBJECT_TYPE, primaryKey: "warehouse" }, label: "Warehouse" },
      { target: { objectType: RELATIONSHIP, primaryKey: "contains" }, label: "Contains" },
    ],
    total: 2,
  } });
  // The owner says what it deleted by its name, and that the type and the relationships joining it are gone.
  expect(removed.receipt).toMatchObject({ kind: "dispatched", outcome: {
    kind: "success", data: { relationships: ["contains"] }, message: expect.stringContaining("Warehouse"),
    affected: {
      objects: [{ objectType: OBJECT_TYPE, primaryKey: "warehouse" }, { objectType: RELATIONSHIP, primaryKey: "contains" }],
      objectTypes: [OBJECT_TYPE, ATTRIBUTE, RELATIONSHIP],
      removed: [{ objectType: OBJECT_TYPE, primaryKey: "warehouse" }, { objectType: RELATIONSHIP, primaryKey: "contains" }],
    },
  } });
  expect([...model.classes.keys()]).toEqual(["item", "bin"]);
  expect(model.relationships.size).toBe(0);
  expect((await request("POST", "product-panels/read", { source: use, memberPath: [{ member: "relationships" }], dataName: "rows", inputs: {} })
    .then(response => response.json()))).toEqual({ status: "empty" });
});
