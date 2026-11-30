import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeBundledAppSdkFixture } from "../../../__tests__/fixtures/bundled-app-sdk";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { productPanelNestedReadResponseSchema, type ProductPanelNestedReadRequest } from "@ontomato/contracts/panel-host";
import { productPanelInputSchema, registerProductPanelRequestSchema, registerProductProjectionRequestSchema } from "@ontomato/contracts/product-panels";
import type { EntryDependency } from "@ontomato/contracts/entry-dependencies";
import { panelManifestSchema } from "@ontomato/contracts/panel-manifest";
import type { PanelConversationEntry } from "@ontomato/contracts/panel-conversation-entry";
import { CLEAR_OBJECT_DETAIL_PANEL, METRIC_VIEW, PRODUCT_PROJECTION, SKILL } from "@ontomato/contracts/platform-object-types";
import type { PoolClient } from "pg";
import { objectDecisions } from "../../../__tests__/fixtures/agent-object-decisions";
import type { ObjectDecisionRequest } from "../../product-governance/authorization";
const mocks = vi.hoisted(() => ({
  query: vi.fn(), backendGet: vi.fn(), decide: vi.fn(), publish: vi.fn(), notify: vi.fn(), edits: [] as string[],
}));
vi.mock("../../../infrastructure/postgres", () => ({ getPostgresPool: () => ({ query: mocks.query }), qualifiedTable: (name: string) => name }));
vi.mock("../../../infrastructure/postgres-transaction", () => ({ transaction: (action: (client: { query: typeof mocks.query }) => unknown) => action({ query: mocks.query }) }));
vi.mock("../../../config/environment", async original => {
  const { environment } = await original<typeof import("../../../config/environment")>();
  return { environment: { ...environment, agentRuntime: () => ({ ...environment.agentRuntime(), queryServiceToken: "fixture" }) } };
});
vi.mock("../../../utils/backend-client", async original => ({
  ...await original<typeof import("../../../utils/backend-client")>(),
  backendGet: mocks.backendGet,
  backendPost: async (endpoint: string, _url: string, body: { requests: ObjectDecisionRequest[] }) => {
    if (endpoint === "object-authorization-decide-batch")
      return { text: JSON.stringify(objectDecisions(body, mocks.decide)) };
    if (endpoint === "object-authorization-first-publication") {
      mocks.publish(body);
      return { text: JSON.stringify({ status: "granted" }) };
    }
    throw new Error(`Unexpected backend endpoint: ${endpoint}`);
  },
}));
vi.mock("../../app-builder/access", () => ({ assertAppBuilderAccess: async () => undefined }));
vi.mock("../definition-stream", () => ({ notifyProductDefinitionChanged: mocks.notify }));
vi.mock("../entry-dependency-publication", () => ({ deliverEntryDependencyPublications: vi.fn() }));
import { readCurrentPanel, readCurrentProjection, readCurrentProjectionRecords, saveCurrentPanel, saveCurrentProjection, validateApplicationPanelReferences } from "../current";
import type { CurrentProductRow } from "../../../infrastructure/product-current";
import { entryDependencyCompiler } from "../entry-dependency-compiler";
import { readBoundEntryDependencies, saveBoundEntryDependencies } from "../entry-dependency-store";
import { readNestedPanel } from "../member-path";

installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
const { generatePanelPageDescription } = await import("../skill-package");

const owner = { domainId: "domain", userId: "author" }, credentials = { token: "caller", locale: "en" };
let rows: Map<string, CurrentProductRow>;
let dependencies: Map<string, EntryDependency[]>;
let boundDependencies: Awaited<ReturnType<typeof readBoundEntryDependencies>>;
let agentDomains: Map<string, string>;
let applicationAssetRows: Map<string, Array<{ path: string; digest: string; mime: string; size: number }>>;
const projectionInput = { name: "Task summary", description: "", visibility: "domain",
  componentId: "@ontomato/sdk:ObjectSummary", inputs: { task: { kind: "object", objectType: "platform:Trigger" } },
  data: { record: { source: { object: { input: "task" } }, read: "record", params: {} } }, outputs: {}, config: { fields: ["name"] } };
const projection = () => registerProductProjectionRequestSchema.parse({ ...projectionInput, revision: 0 });
const panel = () => registerProductPanelRequestSchema.parse({ name: "Tasks", description: "", visibility: "domain", revision: 0,
  content: { html: "<main></main>", module: "throw new Error('Node must never execute this module')", recipes: "Choose a test task." },
  manifest: { state: { selectedTask: { type: { kind: "object", objectType: "platform:Trigger" } } },
    members: { summary: { target: { projectionId: "x" }, inputs: { task: { state: "selectedTask" } } } } } });
async function seedProjection() {
  return saveCurrentProjection(owner, credentials, "x", projection());
}

const descriptionEntrance = { applicationId: "app", useId: "entry", path: "/app/entry", names: { en: "Tasks" } };

function seedDescriptionCandidates() {
  const stateValue = (primaryKey: string) => ({ className: PRODUCT_PROJECTION, primaryKey });
  const state = { type: { kind: "object", objectType: PRODUCT_PROJECTION } };
  const { revision: _revision, ...definition } = panel();
  const candidates = { projectionIds: ["shared-view", "other-view", "private-view"] };
  const member = (fromState: string) => ({ target: { fromState, candidates }, inputs: definition.manifest.members.summary.inputs });
  const store = (key: string, id: string, definition: Record<string, unknown>) => rows.set(key, {
    id, definition, domainId: owner.domainId, ownerId: owner.userId, revision: 1, createdAt: new Date(0), updatedAt: new Date(0),
  });
  store("panel:p", "p", { ...definition, manifest: {
    state: { ...definition.manifest.state, choice: { ...state, default: stateValue("private-view") }, alternateChoice: state },
    members: {
      fixed: { ...definition.manifest.members.summary, target: { projectionId: "shared-view" } },
      selected: member("choice"),
      alternate: member("alternateChoice"),
      open: { target: { fromState: "choice", candidates: { rule: "usable" } } },
      slot: { target: { projectionId: "shared-view" } },
    },
  } });
  for (const id of ["shared-view", "other-view", "private-view"]) {
    const operations = id === "shared-view" ? {
      clear: { operation: { kind: "PlatformOperation", id: CLEAR_OBJECT_DETAIL_PANEL } },
    } : undefined;
    store(`projection:${id}`, id, {
      ...projectionInput, name: id, data: { [`record-${id}`]: projectionInput.data.record }, operations,
    });
  }
  return () => generatePanelPageDescription(owner, credentials, "p", descriptionEntrance);
}

it("describes explicit USE-admitted candidates once and does not disclose a denied state default", async () => {
  const generate = seedDescriptionCandidates();
  const decisions: ObjectDecisionRequest[] = [];
  mocks.decide.mockImplementation((request: ObjectDecisionRequest) => {
    decisions.push(request);
    return "create" in request || request.target.id !== "private-view";
  });

  const result = await generate();
  expect(result).toContain("record-other-view");
  expect(result.match(/record-shared-view/g)).toHaveLength(1);
  expect(result.match(new RegExp(CLEAR_OBJECT_DETAIL_PANEL.replaceAll(".", "\\."), "g"))).toHaveLength(1);
  expect(result).toContain("fixed.clear");
  expect(result).not.toContain("selected.clear");
  expect(result).not.toContain("alternate.clear");
  expect(result).not.toContain("private-view");
  expect(result).toMatch(/- `open`[^\n]*`choice`/);
  expect(result).toMatch(/- `slot`[^\n]*inputs\.task[^\n]*className:\s*"platform:Trigger"[^\n]*primaryKey/);
  expect(result).not.toMatch(/- `fixed`[^\n]*inputs\.task/);
  expect(decisions).toContainEqual(expect.objectContaining({ verb: "USE", target: expect.objectContaining({ id: "private-view" }) }));
  expect(decisions.filter(request => "target" in request && request.target.id === "shared-view")).toHaveLength(1);
});

it("propagates a candidate lookup failure and preserves a fixed projection refusal", async () => {
  const generate = seedDescriptionCandidates();
  const failure = new Error("authorization unavailable");
  mocks.decide.mockImplementation((request: ObjectDecisionRequest) => {
    if ("target" in request && request.target.id === "other-view") throw failure;
    return true;
  });
  await expect(generate()).rejects.toBe(failure);

  mocks.decide.mockImplementation((request: ObjectDecisionRequest) => "create" in request || request.target.id !== "shared-view");
  await expect(generate()).rejects.toMatchObject({ status: 403, code: "OBJECT_FORBIDDEN" });
});

let runtimeRoot: string;
beforeAll(async () => {
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: {
    en: { ...enLocaleMeta, messages: en },
  } });
  runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "current-product-"));
  await writeBundledAppSdkFixture(runtimeRoot);
  installContentLayout({ runtimeRoot, publicSkillsRoot: runtimeRoot, prompts: [], knowledgeRoot: runtimeRoot, runtimeResources: [] });
});
afterAll(() => rm(runtimeRoot, { recursive: true }));

beforeEach(() => {
  vi.resetAllMocks(); mocks.edits = []; rows = new Map();
  dependencies = new Map();
  boundDependencies = new Map();
  agentDomains = new Map();
  applicationAssetRows = new Map();
  mocks.decide.mockImplementation((request: ObjectDecisionRequest) =>
    "create" in request || request.verb !== "EDIT" || mocks.edits.includes(request.target.id));
  mocks.query.mockImplementation(async (sql: string, args: unknown[] = []) => {
    if (sql.includes("FROM application_assets")) {
      const [domainId, appId] = args as [string, string];
      return { rows: applicationAssetRows.get(`${domainId}:${appId}`) ?? [] };
    }
    if (sql.includes("FROM assistant_agents WHERE id=$1 AND domain_id=$2")) {
      const [id, domainId] = args as [string, string];
      return { rows: agentDomains.get(id) === domainId ? [{ id }] : [] };
    }
    if (sql.startsWith("SELECT panel_id,dependencies")) {
      const [reference] = JSON.parse(String(args[1])) as Pick<EntryDependency, "objectType" | "objectKey">[];
      return { rows: [...dependencies].filter(([, list]) =>
        list.some(item => item.objectType === reference.objectType && item.objectKey === reference.objectKey),
      ).map(([panel_id, dependencies]) => ({ panel_id, dependencies })) };
    }
    if (sql.startsWith("INSERT INTO product_panel_entry_dependencies")) {
      dependencies.set(String(args[1]), JSON.parse(String(args[2])));
      return { rows: [] };
    }
    if (sql.startsWith('SELECT entry_id AS "entryId"') && sql.includes("FROM product_bound_entry_panel_dependencies")) {
      if (sql.includes("entry_id=ANY")) return { rows: [...boundDependencies.values()]
        .filter(({ entryId }) => (args[1] as string[]).includes(entryId)) };
      const [reference] = JSON.parse(String(args[1])) as Pick<EntryDependency, "objectType" | "objectKey">[];
      return { rows: [...boundDependencies.values()].filter(({ dependencies: list }) =>
        list.some(item => item.objectType === reference.objectType && item.objectKey === reference.objectKey)) };
    }
    if (sql.startsWith("INSERT INTO product_bound_entry_panel_dependencies")) {
      const entryId = String(args[1]);
      boundDependencies.set(entryId, {
        entryId, panelId: String(args[2]), inputs: JSON.parse(String(args[3])), dependencies: JSON.parse(String(args[4])),
      });
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO product_publication_outbox")) return { rows: [] };
    const kind = sql.includes("product_panels") ? "panel" : "projection";
    const key = `${kind}:${args[1]}`;
    if (sql.startsWith("SELECT id,definition")) return { rows: [...rows.entries()]
      .filter(([key]) => key.startsWith("panel:"))
      .map(([, row]) => ({ id: row.id, definition: row.definition })) };
    if (sql.startsWith("SELECT id,domain_id") && sql.includes("ANY")) {
      const stored = (args[1] as string[]).map(id => rows.get(`${kind}:${id}`));
      return { rows: stored.filter(row => row?.domainId === args[0]) };
    }
    if (sql.startsWith("SELECT id,domain_id")) {
      const stored = rows.get(key);
      return { rows: stored?.domainId === args[0] ? [stored] : [] };
    }
    if (sql.startsWith("SELECT id FROM") && sql.includes("ANY")) return { rows: (args[1] as string[]).filter(id => rows.has(`panel:${id}`)).map(id => ({ id })) };
    if (sql.startsWith("SELECT id FROM")) return { rows: [] };
    if (sql.startsWith("INSERT INTO product_") && !rows.has(key)) {
      const row = { id: String(args[1]), domainId: String(args[0]), ownerId: String(args[2]), definition: JSON.parse(String(args[3])),
        revision: 1, createdAt: new Date(), updatedAt: new Date() };
      rows.set(key, row); mocks.edits.push(row.id); return { rows: [row] };
    }
    if (sql.startsWith("UPDATE product_")) {
      const row = rows.get(key);
      if (!row || row.revision !== args[3]) return { rows: [] };
      const updated = { ...row, definition: JSON.parse(String(args[2])), revision: row.revision + 1, updatedAt: new Date() };
      rows.set(key, updated); return { rows: [updated] };
    }
    return { rows: [] };
  });
});

it("registers source text without executing it, uses current definitions and never writes legacy asset history", async () => {
  await seedProjection();
  const { revision, ...input } = panel();
  const saved = await saveCurrentPanel(owner, credentials, "p", input, revision, { kind: "domain" });
  expect(mocks.publish).toHaveBeenCalledTimes(1);
  expect(mocks.publish).toHaveBeenCalledWith({
    target: { id: "p", domainId: owner.domainId, kind: "PANEL" },
    ownerFacts: { ownerId: owner.userId, state: "DRAFT" }, access: { kind: "domain" },
  });
  expect(saved.content).toEqual(input.content);
  const updated = registerProductProjectionRequestSchema.parse({ ...projection(), revision: 1, config: { fields: ["name", "status"] } });
  await saveCurrentProjection(owner, credentials, "x", updated);
  expect((await readCurrentProjection(owner, credentials, "x")).config).toEqual({ fields: ["name", "status"] });
  expect((await readCurrentPanel(owner, credentials, "p")).manifest.members.summary.target).toEqual({ projectionId: "x" });
  expect(mocks.notify).toHaveBeenCalledWith({ kind: "definition-changed", domainId: "domain", target: { kind: "projection", id: "x" } });
  expect(mocks.query.mock.calls.some(([sql]) => /(?:INSERT INTO|UPDATE) (?:product_assets|product_asset_revisions|product_releases|product_bundle_heads)/.test(sql))).toBe(false);
});

it("recompiles the upper closure without inheriting a child default through a personal state wire", async () => {
  const metric = (primaryKey: string) => ({ className: METRIC_VIEW, primaryKey });
  const type = { kind: "object", objectType: METRIC_VIEW } as const;
  const { revision, ...input } = panel();
  const metricProjection = {
    revision: 0, name: "Metric", description: "", visibility: "domain",
    componentId: "@ontomato/sdk:ObjectSummary", inputs: { metric: type }, outputs: {}, config: { fields: ["name"] },
    data: { record: { source: { object: { input: "metric" } }, read: "record", params: {} } },
  } as const;
  for (const id of ["selected-metric", "other-metric"])
    await saveCurrentProjection(owner, credentials, id, registerProductProjectionRequestSchema.parse(metricProjection));
  const child = productPanelInputSchema.parse({
    ...input,
    manifest: {
      state: {
        metric: { type, external: true, default: metric("child-default") },
        selected: { type: { kind: "object", objectType: PRODUCT_PROJECTION } },
      },
      members: {
        summary: {
          target: { fromState: "selected", candidates: { projectionIds: ["selected-metric", "other-metric"] } },
          inputs: { metric: { state: "metric" } },
        },
      },
    },
  });
  const parent = productPanelInputSchema.parse({
    ...input,
    manifest: {
      state: { metric: { type, personal: true, default: metric("personal-default") } },
      members: { child: { target: { panelId: "child" } } },
    },
  });
  const metricDependencies = (id: string) => dependencies.get(id)?.filter(item => item.objectType === "METRIC");
  await saveCurrentPanel(owner, credentials, "child", child, revision);
  await saveCurrentPanel(owner, credentials, "parent", parent, revision);
  expect(metricDependencies("parent")).toEqual([{ objectType: "METRIC", objectKey: "child-default", verb: "VIEW" }]);

  await saveCurrentPanel(owner, credentials, "parent", {
    ...parent, manifest: {
      ...parent.manifest, members: { child: { target: { panelId: "child" }, inputs: { metric: { state: "metric" } } } },
    },
  }, 1);
  expect(metricDependencies("parent")).toEqual([]);
  expect(metricDependencies("child")).toEqual([{ objectType: "METRIC", objectKey: "child-default", verb: "VIEW" }]);

  await saveCurrentProjection(owner, credentials, "other-metric", registerProductProjectionRequestSchema.parse({
    ...metricProjection, revision: 1,
    data: { record: { source: { object: { literal: metric("projection-fixed") } }, read: "record", params: {} } },
  }));
  expect(metricDependencies("parent")).toEqual([{ objectType: "METRIC", objectKey: "projection-fixed", verb: "VIEW" }]);
});

it("does not publish a grant change when a projection adds a skill library read", async () => {
  await seedProjection();
  const { revision, ...input } = panel();
  await saveCurrentPanel(owner, credentials, "p", input, revision);
  const original = dependencies.get("p");
  const queued = () => mocks.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO product_publication_outbox")).length;
  const count = queued();
  await saveCurrentProjection(owner, credentials, "x", registerProductProjectionRequestSchema.parse({
    ...projection(), revision: 1,
    data: { record: { source: { object: { literal: { className: SKILL, primaryKey: "stored-skill" } } }, read: "record", params: {} } },
  }));
  expect(dependencies.get("p")).toEqual(original);
  expect(queued()).toBe(count);
});

it("publishes a bound entry change even when the projection leaves the unbound closure unchanged", async () => {
  const metric = (primaryKey: string) => ({ className: METRIC_VIEW, primaryKey });
  const type = { kind: "object", objectType: METRIC_VIEW } as const;
  const view = { ...projection(), inputs: { metric: type },
    data: { record: { source: { object: { input: "metric" } }, read: "record", params: {} } } };
  await saveCurrentProjection(owner, credentials, "metric-projection", registerProductProjectionRequestSchema.parse(view));
  const { revision, ...input } = panel();
  await saveCurrentPanel(owner, credentials, "metric-panel", productPanelInputSchema.parse({
    ...input, manifest: {
      state: { metric: { type, external: true, default: metric("panel-default") } },
      members: { summary: { target: { projectionId: "metric-projection" }, inputs: { metric: { state: "metric" } } } },
    },
  }), revision);

  const client = { query: mocks.query } as unknown as PoolClient;
  const entryId = "metrics/main", panelId = "metric-panel";
  const inputs = { metric: { literal: metric("entry-metric") } };
  const compile = entryDependencyCompiler(client, owner.domainId);
  const before = await compile(panelId, inputs);
  await saveBoundEntryDependencies(client, owner.domainId, entryId, { panelId, inputs }, before);
  const unbound = dependencies.get(panelId);

  await saveCurrentProjection(owner, credentials, "metric-projection", registerProductProjectionRequestSchema.parse({
    ...view, revision: 1,
    data: { record: { source: { object: { literal: metric("panel-default") } }, read: "record", params: {} } },
  }));

  const publications = mocks.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO product_publication_outbox"));
  const after = boundDependencies.get(entryId)!.dependencies;
  expect(dependencies.get(panelId)).toBe(unbound);
  expect(before.dependencies).toContainEqual({ objectType: "METRIC", objectKey: "entry-metric", verb: "VIEW" });
  expect(after.filter(({ objectType }) => objectType === "METRIC")).toEqual([
    { objectType: "METRIC", objectKey: "panel-default", verb: "VIEW" },
  ]);
  expect(JSON.parse(String(publications.at(-1)![1][1]))).toMatchObject({
    panels: [], boundPanels: [{ entryId, panelId, inputs, before: before.dependencies, after }],
  });
});

it("excludes placement targets from a nested closure while the parent controls that state field", async () => {
  await seedProjection();
  const { revision, ...input } = panel();
  const child = productPanelInputSchema.parse({
    ...input,
    manifest: {
      state: {
        placed: {
          type: { kind: "placement", candidates: { projectionIds: ["x"] } }, external: true,
          default: { id: "summary", target: { projectionId: "x" } },
        },
      },
      members: {},
    },
  });
  const parent = productPanelInputSchema.parse({
    ...input,
    manifest: {
      state: {},
      members: { child: { target: { panelId: "child" }, inputs: { placed: { literal: null } } } },
    },
  });
  await saveCurrentPanel(owner, credentials, "child", child, revision);
  await saveCurrentPanel(owner, credentials, "parent", parent, revision);
  const projectionUse = { objectType: "PROJECTION", objectKey: "x", verb: "USE" };
  expect(dependencies.get("child")).toContainEqual(projectionUse);
  expect(dependencies.get("parent")).not.toContainEqual(projectionUse);
});

it.each(["ObjectList", "GroupedGrid"])("checks and compiles the declared row conversation agents of %s", async component => {
  agentDomains.set("top-agent", owner.domainId);
  agentDomains.set("row-agent", owner.domainId);
  agentDomains.set("foreign-agent", "another-domain");
  const rowConversation = (id: string, target?: PanelConversationEntry["target"]) =>
    ({ kind: "conversation", id, ...(target && { target }) });
  const rowActions = [
    rowConversation("explicit", { kind: "id", id: "row-agent" }),
    rowConversation("preset", { kind: "preset", agentKind: "regular" }),
    rowConversation("dynamic", { kind: "page-default" }),
    rowConversation("inherited"),
  ];
  const projectionRequest = (revision: number, items = rowActions) => registerProductProjectionRequestSchema.parse({
    name: "Row conversations", description: "", visibility: "domain", revision,
    componentId: `@ontomato/sdk:${component}`, inputs: {}, outputs: {}, data: {},
    config: { rowActions: { items } },
    conversationEntry: { target: { kind: "id", id: "top-agent" } },
  });
  await saveCurrentProjection(owner, credentials, "row-conversations", projectionRequest(0));
  const { revision, ...input } = panel();
  await saveCurrentPanel(owner, credentials, "row-panel", {
    ...input, manifest: { state: {}, members: { list: { target: { projectionId: "row-conversations" } } } },
  }, revision);
  expect(new Set(dependencies.get("row-panel")?.filter(item => item.objectType === "AGENT"))).toEqual(new Set([
    { objectType: "AGENT", objectKey: "top-agent", verb: "USE" },
    { objectType: "AGENT", objectKey: "row-agent", verb: "USE" },
    { objectType: "AGENT", objectKey: "preset:regular", verb: "USE" },
  ]));

  await expect(saveCurrentProjection(owner, credentials, "row-conversations", projectionRequest(1, [
    rowConversation("foreign", { kind: "id", id: "foreign-agent" }),
  ]))).rejects.toMatchObject({ status: 400, code: "INVALID_PANEL_REFERENCE" });
  expect(rows.get("projection:row-conversations")?.revision).toBe(1);
});

it("requires current use/edit grants, preserves the owner for delegated edits and compares the current revision", async () => {
  await seedProjection();
  const { revision, ...input } = panel(); await saveCurrentPanel(owner, credentials, "p", input, revision);
  const editor = { ...owner, userId: "editor" };
  expect((await saveCurrentPanel(editor, credentials, "p", { ...input, visibility: "private", content: { html: "updated", module: "export {}" } }, 1)).ownerId).toBe("author");
  expect(mocks.publish).not.toHaveBeenCalled();
  await expect(saveCurrentPanel(editor, credentials, "p", input, 1)).rejects.toMatchObject({ code: "PRODUCT_CONFLICT" });
  expect((await readCurrentPanel(editor, credentials, "p")).content.html).toBe("updated");
  mocks.decide.mockImplementation((request: ObjectDecisionRequest) => "verb" in request && request.verb === "USE");
  await expect(saveCurrentPanel(editor, credentials, "p", input, 2)).rejects.toMatchObject({ status: 403 });
  mocks.decide.mockReturnValue(false);
  await expect(readCurrentPanel(editor, credentials, "p")).rejects.toMatchObject({ status: 403 });
});

it("rejects missing projection IDs, unknown slot inputs and mismatched ontology types before creating a panel", async () => {
  await seedProjection();
  const { revision, ...input } = panel();
  for (const [members, state, code] of [
    [{ summary: { target: { projectionId: "missing" }, inputs: {} } }, input.manifest.state, "PRODUCT_UNAVAILABLE"],
    [{ summary: { target: { projectionId: "x" }, inputs: { unknown: { state: "selectedTask" } } } }, input.manifest.state, "PANEL_PORT_MISMATCH"],
    [input.manifest.members, { selectedTask: { type: { kind: "scalar", type: "string" }, deepLink: false } }, "PANEL_PORT_MISMATCH"],
  ] as const) {
    const request = registerProductPanelRequestSchema.parse({ ...input, revision, manifest: { ...input.manifest, members, state } });
    await expect(saveCurrentPanel(owner, credentials, "invalid", request, revision)).rejects.toMatchObject({ code });
    expect(rows.has("panel:invalid")).toBe(false);
  }
});

it("does not accept a legacy asset ID as a current panel reference", async () => {
  const request = (panelId: string) => ({
    domainId: owner.domainId, registrant: credentials, uses: [{ id: "use", panelId }], delivery: { panels: [], projections: [] },
  });
  await expect(validateApplicationPanelReferences(request("legacy-page"))).rejects.toMatchObject({ code: "INVALID_PANEL_REFERENCE" });
  await seedProjection(); const { revision, ...input } = panel(); await saveCurrentPanel(owner, credentials, "p", input, revision);
  await expect(validateApplicationPanelReferences(request("p"))).resolves.toBeUndefined();
});

it("batches USE for the unique declared roots and frame before checking their structural references", async () => {
  const { revision, ...input } = panel();
  await saveCurrentPanel(owner, credentials, "frame", { ...input, manifest: { state: {}, members: {} } }, revision);
  await saveCurrentPanel(owner, credentials, "root", { ...input, manifest: { state: {}, members: {} } }, revision);
  const request = {
    domainId: owner.domainId, registrant: credentials, framePanelId: "frame",
    uses: [{ id: "first", panelId: "root" }, { id: "second", panelId: "root" }],
    delivery: { panels: [], projections: [] },
  };

  for (const denied of ["root", "frame"]) {
    mocks.decide.mockImplementation((item: ObjectDecisionRequest) => "create" in item || item.target.id !== denied);
    await expect(validateApplicationPanelReferences(request)).rejects.toMatchObject({
      status: 403, details: { panelId: denied },
    });
  }
  mocks.decide.mockReturnValue(true);
  mocks.decide.mockClear();
  await expect(validateApplicationPanelReferences(request)).resolves.toBeUndefined();
  expect(mocks.decide.mock.calls.map(([request]) => request)).toEqual(["root", "frame"].map(id => ({
    target: { id, domainId: owner.domainId, kind: "PANEL" },
    ownerFacts: { ownerId: owner.userId, state: "PUBLISHED" },
    verb: "USE",
  })));
});

it("requires pageComposer: 'none' on any application entry mounting an AgentChat projection (direct or nested)", async () => {
  const file = new URL("../../../../../workbench-ui/resources/builtin-panels/agents-conversation/projections.json", import.meta.url);
  const [chat] = JSON.parse(await readFile(file, "utf8"));
  const { manifest } = JSON.parse(await readFile(new URL("panel.json", file), "utf8"));
  const chatManifest = panelManifestSchema.parse({
    state: manifest.state,
    members: { chat: { ...manifest.members.chat, target: { projectionId: "chat-proj" } } },
  });
  await saveCurrentProjection(owner, credentials, "chat-proj", registerProductProjectionRequestSchema.parse({
    ...chat.input, visibility: "domain", config: {}, revision: 0,
  }));
  const basePanel = panel();
  const { revision, ...input } = basePanel;
  await saveCurrentPanel(owner, credentials, "chat-panel", {
    ...input,
    manifest: chatManifest,
  }, revision);
  await saveCurrentPanel(owner, credentials, "outer-panel", {
    ...input,
    manifest: { state: {}, members: { child: { target: { panelId: "chat-panel" } } } },
  }, revision);

  for (const panelId of ["chat-panel", "outer-panel"]) {
    await expect(validateApplicationPanelReferences({
      domainId: owner.domainId, registrant: credentials,
      uses: [{ id: "chat-use", panelId }],
      delivery: { panels: [], projections: [] },
    })).rejects.toMatchObject({ status: 400, code: "INVALID_PANEL_ENTRY_PAGE_COMPOSER" });

    await expect(validateApplicationPanelReferences({
      domainId: owner.domainId, registrant: credentials,
      uses: [{ id: "chat-use", panelId, pageComposer: "bottom" }],
      delivery: { panels: [], projections: [] },
    })).rejects.toMatchObject({ status: 400, code: "INVALID_PANEL_ENTRY_PAGE_COMPOSER" });

    await expect(validateApplicationPanelReferences({
      domainId: owner.domainId, registrant: credentials,
      uses: [{ id: "chat-use", panelId, pageComposer: "none" }],
      delivery: { panels: [], projections: [] },
    })).resolves.toBeUndefined();
  }
});

it("rejects a frame state input without a frame and preserves typed literal wiring", async () => {
  const { revision, ...input } = panel();
  const type = { kind: "scalar", type: "string" } as const;
  const field = { type, personal: false, deepLink: true, external: true };
  const definition = { ...input, manifest: { state: { term: field }, members: {} } };
  await saveCurrentPanel(owner, credentials, "content", definition, revision);
  const validates = (ref: { literal: string } | { frameState: string }, framePanelId?: string) =>
    validateApplicationPanelReferences({
      domainId: owner.domainId, registrant: credentials, framePanelId,
      uses: [{ id: "orders", panelId: "content", inputs: { term: ref } }],
      delivery: { panels: [], projections: [] },
    });

  await expect(validates({ frameState: "semester" })).rejects.toMatchObject({
    status: 400, code: "INVALID_PANEL_ENTRY_INPUT", message: expect.stringMatching(/orders.*term.*frame.*semester/),
  });
  await expect(validates({ literal: "A" })).resolves.toBeUndefined();
  await saveCurrentPanel(owner, credentials, "frame", {
    ...definition, manifest: { ...definition.manifest, state: { semester: field, privateTerm: { ...field, external: false } } },
  }, revision);
  await expect(validates({ frameState: "semester" }, "frame")).resolves.toBeUndefined();
  await expect(validates({ frameState: "privateTerm" }, "frame")).rejects.toMatchObject({ code: "INVALID_PANEL_ENTRY_INPUT" });
});

it("checks theme values in the application registration preflight with relaxed CSS value rules", async () => {
  const request = { domainId: owner.domainId, registrant: credentials, uses: [], delivery: { panels: [], projections: [] } };
  await expect(validateApplicationPanelReferences({
    ...request,
    theme: {
      light: { "--sdk-color-primary": "oklch(0.6 0.15 240)", "--radius-md": "calc(2px + 6px)", "--custom-accent": "#498" },
      dark: { "--elevation-panel": "0 8px 24px rgba(0,0,0,0.2)" },
    },
  })).resolves.toBeUndefined();
  for (const [name, value] of [
    ["not-a-var", "#fff"], ["--el-color-primary", "#498"], ["--sdk-color-primary", ""],
    ["--sdk-color-primary", "#fff; color: red"], ["--radius-md", "8px } body {"], ["--radius-md", "</style><script>"],
  ]) {
    await expect(validateApplicationPanelReferences({
      ...request, theme: { dark: { [name]: value } },
    })).rejects.toMatchObject({ status: 400, code: "INVALID_PANEL_THEME", message: expect.stringContaining(`dark.${name}`) });
  }
  expect(mocks.query).not.toHaveBeenCalled();
});

it("refuses a new projection before publication when creation is denied", async () => {
  mocks.decide.mockReturnValue(false);
  await expect(saveCurrentProjection(owner, credentials, "x", projection())).rejects.toMatchObject({ status: 403 });
  expect(mocks.decide).toHaveBeenCalledWith({ create: "PROJECTION" });
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(rows.has("projection:x")).toBe(false);
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("limits source text by UTF-8 bytes at the registration boundary", () => {
  const request = panel();
  expect(registerProductPanelRequestSchema.safeParse({ ...request, content: { ...request.content, module: "é".repeat(150_000) } }).success).toBe(false);
});

it("batches grant checks, database reads, and edit-grant checks in readCurrentProjectionRecords with per-id 403/404 isolation", async () => {
  await seedProjection();
  await saveCurrentProjection(owner, credentials, "y", projection());
  await saveCurrentProjection(owner, credentials, "denied", projection());
  rows.set("projection:foreign", { ...rows.get("projection:x")!, id: "foreign", domainId: "other-domain" });
  mocks.query.mockClear();
  mocks.decide.mockClear();
  mocks.decide.mockImplementation((request: ObjectDecisionRequest) => "target" in request && request.target.id !== "denied");

  const results = await readCurrentProjectionRecords(owner, credentials, ["x", "y", "x", "denied", "missing", "foreign"]);
  expect(mocks.query).toHaveBeenCalledTimes(1);
  expect(mocks.query.mock.invocationCallOrder[0]).toBeLessThan(mocks.decide.mock.invocationCallOrder[0]);
  expect(mocks.decide.mock.calls.map(([request]) => request)).toEqual(
    ["USE", "EDIT"].flatMap(verb => ["x", "y", "denied"].map(id => ({
      target: { id, domainId: owner.domainId, kind: "PROJECTION" },
      ownerFacts: { ownerId: owner.userId, state: "PUBLISHED" }, verb,
    }))),
  );

  expect(results.get("x")).toMatchObject({ ok: true, projection: { id: "x", editable: true } });
  expect(results.get("y")).toMatchObject({ ok: true, projection: { id: "y", editable: true } });
  expect(results.get("denied")).toMatchObject({ ok: false, error: expect.objectContaining({ status: 403 }) });
  expect(results.get("missing")).toMatchObject({ ok: false, error: expect.objectContaining({ status: 404 }) });
  expect(results.get("foreign")).toMatchObject({ ok: false, error: expect.objectContaining({ status: 404 }) });
});


it.each(["registered", "frame"] as const)("bundles fixed projections for a %s nested render with per-member access results", async kind => {
  await seedProjection();
  await saveCurrentProjection(owner, credentials, "denied", projection());
  const { revision, ...definition } = panel();
  const date = new Date();
  const row = { domainId: owner.domainId, ownerId: owner.userId, revision: revision + 1, createdAt: date, updatedAt: date };
  rows.set("panel:root", {
    ...row, id: "root", definition: { ...definition, manifest: { state: {}, members: { drawer: { target: { panelId: "child" } } } } },
  });
  rows.set("panel:child", {
    ...row, id: "child", definition: { ...definition, manifest: { state: {}, members: {
      visible: { target: { projectionId: "x" } },
      forbidden: { target: { projectionId: "denied" } },
      missing: { target: { projectionId: "missing" } },
    } } },
  });
  mocks.backendGet.mockResolvedValue({ text: JSON.stringify({ success: true, data: {
    applicationId: "app", framePanelId: "root", use: { id: "use", names: { en: "use" }, pageKey: "use", panelId: "root", path: "/app/use" },
  } }) });
  const deniedIds = new Set(["denied"]);
  mocks.decide.mockImplementation((request: ObjectDecisionRequest) =>
    "target" in request && request.verb === "USE" && !deniedIds.has(request.target.id));
  const request: ProductPanelNestedReadRequest = {
    source: { kind, applicationId: "app", useId: "use" }, memberPath: [{ member: "drawer" }],
  };

  const response = productPanelNestedReadResponseSchema.parse(await readNestedPanel(owner, credentials, request, true));
  expect(response.panel.id).toBe("child");
  expect(response.projections).toMatchObject({
    x: { status: "ready", projection: { id: "x", editable: false } },
    denied: { status: "unavailable", httpStatus: 403 },
    missing: { status: "unavailable", httpStatus: 404 },
  });
  expect(await readNestedPanel(owner, credentials, request)).not.toHaveProperty("projections");

  deniedIds.add("child");
  await expect(readNestedPanel(owner, credentials, request, true)).rejects.toMatchObject({ status: 403, code: "OBJECT_FORBIDDEN" });
});

it("reuses the current panel definition while checking the caller's grants and the stored revision on each read", async () => {
  await seedProjection();
  const { revision, ...input } = panel();
  await saveCurrentPanel(owner, credentials, "p", input, revision);
  const first = await readCurrentPanel(owner, credentials, "p");
  expect(await readCurrentPanel(owner, credentials, "p")).toBe(first);

  mocks.edits = [];
  const readOnly = await readCurrentPanel(owner, credentials, "p");
  expect(readOnly).toMatchObject({ revision: 1, editable: false });
  expect(readOnly.manifest).toBe(first.manifest);

  mocks.decide.mockReturnValueOnce(false);
  await expect(readCurrentPanel(owner, credentials, "p")).rejects.toMatchObject({
    status: 403,
    code: "OBJECT_FORBIDDEN",
    message: "You cannot use this panel.",
  });
  mocks.edits = ["p"];
  await saveCurrentPanel(owner, credentials, "p", { ...input, name: "Updated tasks" }, first.revision);
  expect(await readCurrentPanel(owner, credentials, "p")).toMatchObject({ name: "Updated tasks", revision: 2 });
});

it("fails registration reference validation when a second application reuses a panel without matching assets", async () => {
  await seedProjection();
  const { revision, ...baseInput } = panel();
  await saveCurrentPanel(owner, credentials, "shared-media-panel", {
    ...baseInput,
    content: {
      ...baseInput.content,
      html: `<div id="app"><img src="app-asset:assets/banner.png" /></div>`,
    },
  }, revision);

  const requestFor = (applicationId: string) => ({
    domainId: owner.domainId,
    applicationId,
    registrant: credentials,
    uses: [{ id: "main", panelId: "shared-media-panel" }],
    delivery: { panels: ["shared-media-panel"], projections: ["x"] },
  });

  await expect(validateApplicationPanelReferences(requestFor("app-second")))
    .rejects.toMatchObject({ status: 400, code: "APPLICATION_ASSET_MISSING" });

  applicationAssetRows.set(`${owner.domainId}:app-second`, [{
    path: "assets/banner.png",
    digest: "a".repeat(64),
    mime: "image/png",
    size: 128,
  }]);
  await expect(validateApplicationPanelReferences(requestFor("app-second"))).resolves.toBeUndefined();
});
