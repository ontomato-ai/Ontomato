import { mountCurrentProductDecisions } from "../../__tests__/fixtures/product-grant-check";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXECUTION_CONTEXT_HEADER } from "@ontomato/contracts/execution-context";
import { productPanelReadResponseSchema } from "@ontomato/contracts/panel-host";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { writeBundledAppSdkFixture } from "../../__tests__/fixtures/bundled-app-sdk";
import { config } from "../../config/application";
import { installContentLayout } from "../../content/layout";
import { configureI18n } from "../../i18n";
import { en, enLocaleMeta } from "../../i18n/locales/en";
import { ensureProductPanelsSchema } from "../../infrastructure/postgres-migrations/20261118-product-panels/schema";

const state = vi.hoisted(() => ({ pool: undefined as pg.Pool | undefined, schema: "" }));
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
const workspaceId = randomUUID();
const projectionId = "candidate-action";
const previousQueryUrl = config.dataQuery.baseUrl;
let ownerReads = 0;
let canUseProjection: boolean;
let server: Server;
let root: string;
let base: string;

beforeAll(async () => {
  configureI18n({ defaultLocale: "en", languageSwitchEnabled: false, appTextLocale: "en",
    packs: { en: { messages: en, ...enLocaleMeta } } });
  state.schema = `candidate_read_${randomUUID().replaceAll("-", "")}`;
  state.pool = new pg.Pool({ connectionString: database });
  await state.pool.query(`CREATE SCHEMA "${state.schema}"`);
  await ensureProductPanelsSchema(state.pool);
  root = await mkdtemp(join(tmpdir(), "candidate-panel-read-"));
  await writeBundledAppSdkFixture(root);
  installContentLayout({ runtimeRoot: root, publicSkillsRoot: root, prompts: [], knowledgeRoot: root, runtimeResources: [] });

  const { productPanelsRouter, productProjectionsRouter } = await import("../routes/product-panels");
  const app = express();
  app.use(express.json());
  const runtime = express.Router();
  runtime.use((req, res, next) => {
    expect(req.header("authorization")).toBe("Bearer runtime-service");
    if (req.header("x-domain-id") !== "domain" || req.header("x-workspace-owner-id") !== "alice") {
      res.status(404).json({ error: { code: "NOT_FOUND", message: "Workspace not found" } });
      return;
    }
    next();
  });
  const files = {
    "panel.html": '<projection slot="result" />',
    "panel.mjs": 'throw new Error("Definition loading never runs the module");',
    "panel.json": JSON.stringify({ manifest: {
      state: {}, members: { result: { target: { projectionId } } },
    } }),
  };
  runtime.get("/", (_req, res) => res.json({ id: workspaceId }));
  runtime.get("/tree", (_req, res) => res.json({ files: Object.keys(files).map(path => ({ path })) }));
  runtime.get("/files/content", (req, res) => res.send(files[req.query.path as keyof typeof files]));
  app.use(`/v1/workspaces/${workspaceId}`, runtime);
  app.get("/java/platform/applications", (_req, res) => res.json({ success: true, data: [{
    id: "app-builder", kind: "native", names: { en: "App Builder" }, descriptions: {}, icon: "Hammer",
    rail: "apps", category: "build", sort: 1, entry: { path: "/app-builder", renderer: "app-builder", entryKey: "app-builder" },
    scheduleAdapter: null, releaseId: null,
  }] }));
  mountCurrentProductDecisions(app, {
    prefix: "/java", token: "fixture-service", domain: "domain",
    allow: ({ target, ownerFacts, verb }, caller) =>
      target.id === projectionId && ownerFacts.ownerId === "alice" && caller === "alice" && (verb === "EDIT" || canUseProjection),
  });
  app.post("/java/product-governance/register", (req, res) => {
    expect(req.header("X-Ontomato-Query-Service-Token")).toBe("fixture-service");
    expect(req.body).toMatchObject({ id: projectionId, domainId: "domain", ownerId: "alice" });
    res.json({ success: true });
  });
  app.post("/java/product-governance/check", (req, res) => {
    expect(req.body.id).toBe(projectionId);
    res.json({ allowed: req.header("tk") === "alice" && canUseProjection });
  });
  app.post("/java/internal/workbench-panel-reads", (req, res) => {
    expect(req.header("tk")).toBe("alice");
    expect(req.header("Accept-Language")).toBe("en");
    expect(req.header("X-Ontomato-Query-Service-Token")).toBe("fixture-service");
    // A candidate's read is the reader's own live read: it carries no preview identity.
    expect(req.header(EXECUTION_CONTEXT_HEADER)).toBeUndefined();
    expect(req.body).toEqual({
      kind: "read",
      viewer: { userId: "alice", domainId: "domain" },
      reads: [{
        source: { kind: "direct" },
        call: { type: "platform:Action", name: "record", parameters: { primaryKey: "review" } },
      }],
    });
    ownerReads += req.body.reads.length;
    res.json({
      viewer: req.body.viewer,
      results: [{ status: "ready", payload: { primaryKey: "review", label: "Review candidate", fields: { status: "Pending review" } } }],
    });
  });
  const authenticate: express.RequestHandler = (req, _res, next) => {
    const user = req.header("tk");
    Object.assign(req, { userId: user, domainId: "domain", token: user, locale: "en" });
    next();
  };
  const { createProductPanelReadRouter } = await import("../routes/product-panel-data");
  app.use("/api", createProductPanelReadRouter(authenticate));
  app.use("/api", authenticate);
  app.use("/api/product-panels", productPanelsRouter);
  app.use("/api/product-projections", productProjectionsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("AGENT_RUNTIME_URL", base);
  vi.stubEnv("AGENT_RUNTIME_SERVICE_TOKEN", "runtime-service");
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "fixture-service");
  vi.stubEnv("DATA_QUERY_BASE_URL", base + "/java");
  config.dataQuery.baseUrl = base + "/java";
  canUseProjection = true;
  const registration = await fetch(`${base}/api/product-projections/${projectionId}`, {
    method: "PUT", headers: { tk: "alice", "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Action record", description: "", visibility: "domain", revision: 0,
      componentId: "@ontomato/sdk:ObjectSummary", inputs: {}, outputs: {}, config: {},
      data: { record: { source: { object: { literal: { className: "platform:Action", primaryKey: "review" } } },
        read: "record", params: {} } },
    }),
  });
  expect(registration.status, await registration.text()).toBe(200);
});

beforeEach(() => {
  canUseProjection = true;
  ownerReads = 0;
});

afterAll(async () => {
  config.dataQuery.baseUrl = previousQueryUrl;
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await state.pool!.query(`DROP SCHEMA "${state.schema}" CASCADE`);
  await state.pool!.end();
  await rm(root, { recursive: true });
});

async function readCandidate(member = "result", caller = "alice") {
  const response = await fetch(`${base}/api/product-panels/read`, {
    method: "POST",
    headers: { tk: caller, "Content-Type": "application/json" },
    body: JSON.stringify({
      source: { kind: "candidate", workspace: { id: workspaceId, ref: "working" } },
      memberPath: [{ member }], dataName: "record", inputs: {},
    }),
  });
  expect(response.status).toBe(200);
  return productPanelReadResponseSchema.parse(await response.json());
}

it("reads an authored candidate member live", async () => {
  expect(await readCandidate()).toMatchObject({ status: "ready", value: { primaryKey: "review", label: "Review candidate" } });
});

it("refuses a missing member, an off-workspace caller and a projection without use", async () => {
  expect(await readCandidate("invented")).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(await readCandidate("result", "bob")).toMatchObject({ status: "error", message: "Workspace not found" });
  canUseProjection = false;
  expect(await readCandidate()).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(ownerReads).toBe(0);
});
