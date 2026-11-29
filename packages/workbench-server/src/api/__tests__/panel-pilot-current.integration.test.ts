import { mountWorkbenchPanelReadsOwner, ownerData, ownerValue, type PanelFixtureRead } from "../../__tests__/fixtures/workbench-panel-reads-owner";
import { customerOwnerRead, modelOwnerRead } from "../../__tests__/fixtures/workbench-panel-read-facts";
import { RETRIEVAL_AGENT_ID } from "@ontomato/contracts/product-governance";
import { agentObjectDecisions } from "../../__tests__/fixtures/agent-object-decisions";
import { mockApplicationEntry } from "../../__tests__/fixtures/application-entry";
import { vuePanelContent } from "../../__tests__/fixtures/vue-panel";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { appsSdkComponentCatalogEntrySchema, appsSdkComponentCatalogSchema } from "@ontomato/contracts/apps-sdk";
import { fileURLToPath } from "node:url";
import { panelFormDescriptionSchema, panelOptionListSchema } from "@ontomato/contracts/panel-projection";
import { productPanelReadResponseSchema } from "@ontomato/contracts/panel-host";
import {
  ACTION, AGENT_DEFINITION, APPLICATION, DELETE_FUNCTION, FUNCTION, METRIC_VIEW, MODEL_OPTION, OBJECT_TYPE, ONTOLOGY_TYPE,
  RELATIONSHIP, SKILL, TEST_EXECUTE_METRIC_VIEW, TEST_METRIC_VIEW, TRIGGER, USER,
} from "@ontomato/contracts/platform-object-types";
import { skillEditorAccessRequestSchema } from "@ontomato/contracts/skill-editor-access";
import { platformScheduleFormSchema, platformTaskListSchema, platformTaskRunSchema, platformTaskSchema, type PlatformTask } from "@ontomato/contracts/platform-schedules";
import { scheduledTaskPanelMessages, scheduledTaskPanelTextZhCn } from "@ontomato/platform-schedules/panel-text";
import examples from "../../../../contracts/examples/platform-schedules.json";
import { writeBundledAppSdkFixture } from "../../__tests__/fixtures/bundled-app-sdk";
import { mountEntryDependencyOwner } from "../../__tests__/fixtures/entry-dependency-owner";
import { installContentLayout } from "../../content/layout";
import { workbenchApplications } from "../../services/applications/builtins";
import { configureI18n } from "../../i18n";
import { en, enLocaleMeta } from "../../i18n/locales/en";
import { ensureDomainComponentsSchema } from "../../infrastructure/postgres-migrations/20261122-domain-components/schema";
import { ensureProductPanelsSchema } from "../../infrastructure/postgres-migrations/20261118-product-panels/schema";
import { mountCurrentProductDecisions, productGrantCheck } from "../../__tests__/fixtures/product-grant-check";
import { ensureAssistantSchema } from "../../infrastructure/postgres-migrations/20261028-assistant/schema";
import { ensureOpsDiagnosisSchema } from "../../infrastructure/postgres-migrations/20261029-ops-diagnosis/schema";
import { ensureAgentExecutionSchema } from "../../infrastructure/postgres-migrations/20261117-agent-execution/schema";
import { ensureAssistantDefaultPromptSchema } from "../../infrastructure/postgres-migrations/20261105-assistant-default-prompts/schema";
import { HttpError } from "../../utils/errors";

const state = vi.hoisted(() => ({ pool: undefined as pg.Pool | undefined, schema: "", base: "", allowAgentEdits: true, allowAgentCreation: true }));
vi.mock("../../infrastructure/postgres", () => ({
  getPostgresPool: () => state.pool,
  qualifiedTable: (name: string) => `"${state.schema}"."${name}"`,
}));
vi.mock("../../config/application", () => ({ config: { dataQuery: { get baseUrl() { return state.base; } } } }));
vi.mock("../../config/environment", () => ({ environment: {
  agentRuntime: () => ({ queryServiceToken: "fixture-service", url: state.base, token: "fixture-runtime" }),
  publicBasePath: () => "",
  queryBase: () => state.base,
  queryTimeout: () => 5000,
} }));
vi.mock("../../utils/request-identity", async original => ({
  ...await original<typeof import("../../utils/request-identity")>(),
  requireDomainId: (req: { domainId: string }) => req.domainId,
}));

const database = process.env.RUNTIME_TEST_DATABASE_URL;
if (!database) throw new Error("Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");

const actionStatusTitle = "状态";
const actionStatusOptions = [
  { value: "PENDING_REVIEW", label: "待审核" },
  { value: "PUBLISHED", label: "已发布" },
  { value: "UNUSED", label: "已停用" },
];

let server: Server;
let contentRoot: string;
let cataloguePath: string;
const resourceIds = new Set<string>();
const projectionId = "projection-pilot-summary";
const panelId = "panel-schedules-pilot";
const graphPanelId = "panel-ontology-pilot";
const dataPanelId = "panel-data-port-pilot";
const agentPanelId = "panel-agent-settings-pilot";
const agentId = randomUUID();
const pilotAgentApplicationName = "智能体平台";
const mcpServiceId = randomUUID();
const pilotModel = {
  classDef: [{ className: "warehouse", displayLabel: "Warehouse", attrs: [] }, { className: "item", displayLabel: "item", attrs: [] }],
  relationship_rule: { contains: { fromclass: "warehouse", toclass: "item", desc: "Contains" } },
};
const task = platformTaskSchema.parse(examples.creates.find(item => item.name === "agents-instruction")!.response);
const taskForm = platformScheduleFormSchema.parse(examples.forms.find(item => item.name === "agents-empty")!.response);
const taskRun = platformTaskRunSchema.parse({
  ...examples.runs.find(item => item.name === "agents-running")!.response, taskId: task.id,
});
const lastRun = {
  id: taskRun.id, taskId: task.id, trigger: taskRun.trigger, status: taskRun.status,
  scheduledAt: taskRun.scheduledAt, startedAt: taskRun.startedAt, finishedAt: taskRun.finishedAt,
  error: taskRun.error, resultSummary: "Last schedule summary", resultLink: taskRun.resultLink, spendTime: taskRun.spendTime,
};
const createdTaskId = "10000000-0000-4000-8000-000000000011";
const ownerWrites: string[] = [];
let ownerTasks: typeof task[] = [];
const taskType = { kind: "object", objectType: "platform:Trigger" };
/** The metric and function owners' one definition each, answered by their catalogue reads and forms. */
const catalogueOwners = [
  { root: "metricView", objectType: "platform:MetricView",
    definition: { id: "metric-pilot", name: "Example metric", statusLabel: "Published", function: { name: "example_query" } } },
  { root: "function", objectType: "platform:Function",
    definition: { id: "function-pilot", name: "example_query", operationLabel: "Read" } },
] as const;
const catalogueReadNames = new Set(["list", "query", "record"]);
let lastCatalogueRead: { call: Parameters<PanelFixtureRead>[0]; tk?: string; language?: string } | undefined;
/** The metric owner's output columns, its partial-result mark, and the refusals it answers some years with. */
const columns = [{ key: "value", label: null, type: null }];
const metricTruncation = { truncated: true as const, rowLimit: 1, truncationHint: "Narrow the year to see every customer" };
const metricRefusals: Record<number, { status: number; message: string }> = {
  1990: { status: 400, message: "Missing parameter: region" },
  1991: { status: 403, message: "Field is outside the authorized scope" },
  1992: { status: 404, message: "Executable read metric not found" },
  1993: { status: 409, message: "Metric specification changed; retrieve it again" },
};
function pilotSkillEditorAccess(input: unknown) {
  const { agentTarget, target, ownerFacts } = skillEditorAccessRequestSchema.parse(input);
  if (agentTarget === "draft") {
    expect(target).toBeUndefined();
    expect(ownerFacts).toBeUndefined();
  } else {
    expect(target).toEqual({ kind: "AGENT", id: agentTarget, domainId: "pilot" });
    expect(ownerFacts).toBeDefined();
  }
  const allowed = agentTarget === "draft" ? state.allowAgentCreation : agentTarget === agentId && state.allowAgentEdits;
  return allowed ? { allowed: true } : { allowed: false, code: "FORBIDDEN", reason: "Agent editor access denied" };
}

const pilotOwnerRead: PanelFixtureRead = async (call, owner, viewer) => {
  const { type, name, parameters } = call;
  const key = String(parameters.primaryKey);
  if (type === "customer:Relationship" && name === "neighbors") {
    expect(owner.credential).toBe("pilot-reader");
    expect(parameters).toEqual({
      relationshipId: "person_to_org", node: { className: "person", primaryKey: "p1" }, limit: 10, offset: 0,
    });
    return {
      anchorLabel: "Alice", label: "Contains", typeLabels: {},
      directions: [{ targetClass: "org", direction: "outgoing", status: "ok", rows: [{ primaryKey: "org1", label: "Example Org" }] }],
    };
  }
  if (type === SKILL && name === "editorAccess") return pilotSkillEditorAccess(parameters);
  if (type === ONTOLOGY_TYPE) {
    if (name === "start") return viewer.userName;
    if (name === "metadataCounts")
      return { objectTypes: pilotModel.classDef.length, attributes: 0, relationships: Object.keys(pilotModel.relationship_rule).length };
    if (name === "modelInstanceDirectory") {
      expect(parameters).toEqual({ type: OBJECT_TYPE });
      return { classDef: pilotModel.classDef };
    }
    if (name === "modelNeighbors") {
      expect(parameters.className).toBe(OBJECT_TYPE);
      const classDef = pilotModel.classDef.filter(row => row.className === key);
      const requested = parameters.relations as string[];
      const relations = Object.fromEntries(requested.map(kind => {
        if (kind === "object-type.has-attribute") return [kind, { classDef, relationDef: [], edges: [] }];
        const field = kind === "relationship.from-object-type" ? "fromclass" : "toclass";
        const relationDef = Object.entries(pilotModel.relationship_rule)
          .filter(([, relation]) => relation[field] === key)
          .map(([relationship, relation]) => ({ relationship, ...relation }));
        const edges = relationDef.map(relation => ({
          from: { className: RELATIONSHIP, primaryKey: relation.relationship },
          to: { className: OBJECT_TYPE, primaryKey: relation[field] },
        }));
        return [kind, { classDef: [], relationDef, edges }];
      }));
      return { center: { classDef, relationDef: [] }, relations };
    }
  }
  if (type === APPLICATION && name === "scheduleTargets")
    return ownerData(await owner.get("/platform/applications", { purpose: "schedules" }));
  if (type === TRIGGER) {
    const row = (item: PlatformTask) => ({
      task: item, attention: item.activeRunId == null
        ? { isRunning: false, needsIntervention: false, attentionGroup: "idle" }
        : { isRunning: true, needsIntervention: false, attentionGroup: "running" },
    });
    const formFacts = {
      targetKindLabels: [
        { key: "application", label: "应用" }, { key: "action", label: "动作" }, { key: "workflow", label: "流程" },
      ],
      frequencyValueSchema: { anyOf: [] }, frequencyErrors: [],
    };
    if (name === "status") return owner.get("/platform/triggers");
    if (name === "list") return platformTaskListSchema.parse(await owner.get("/platform/triggers")).tasks.map(row);
    if (name === "record") return owner.get(`/platform/triggers/${key}`);
    if (name === "panelRecord") return row(platformTaskSchema.parse(await owner.get(`/platform/triggers/${key}`)));
    if (name === "targets") return owner.get("/platform/triggers/targets");
    if (name === "form") return { task: await owner.get(`/platform/triggers/${key}`), edit: { allowed: true }, ...formFacts };
    if (name === "createForm") return { timeZone: task.timeZone, ...formFacts };
    if (name === "applicationLabelAccess") return { inspection: { allowed: false }, caseSets: { allowed: false } };
    if (name === "runs") return owner.get(`/platform/triggers/${key}/runs`, { cursor: String(parameters.cursor) });
    if (name === "run") return owner.get(`/platform/triggers/${key}/runs/${parameters.runId}`);
  }
  if (type === MODEL_OPTION && (name === "options" || name === "resolve")) {
    const { models, defaultModel } = ownerData(await owner.get("/model-options")) as {
      models: { name: string; type: string }[]; defaultModel: string | null;
    };
    const chat = new Set(models.filter(model => model.type === "chat").map(model => model.name));
    const defaultOption = { primaryKey: "@default", value: null,
      label: defaultModel && chat.has(defaultModel) ? `Domain default (${defaultModel})` : "Use the domain default" };
    const option = (value: string | null) => value === null ? defaultOption : {
      primaryKey: value, value, label: value,
      ...(!chat.has(value) && { unavailable: { reason: "This option is no longer available." } }),
    };
    return { options: (name === "options" ? [null, ...chat] : parameters.values as (string | null)[]).map(option) };
  }
  if (type === USER && name === "options") {
    expect(parameters).toEqual({ keyword: "Ada", page: { number: 2, size: 5 } });
    const { keyword, page } = parameters as { keyword: string; page: { number: number; size: number } };
    const { users: [user] } = await owner.get("/platform/agent-execution/options", {
      keyword, pageNum: String(page.number), pageSize: String(page.size),
    });
    return { options: [{ primaryKey: user.id, value: user.id, label: user.name }] };
  }
  if (type === USER && name === "resolve") {
    expect(parameters).toEqual({ values: ["former", null] });
    const [id] = parameters.values as [string, null];
    const { selected } = await owner.get("/platform/agent-execution/options", { selected: id });
    return { options: [
      { primaryKey: selected.id, value: selected.id, label: selected.name, unavailable: { reason: "This user is disabled." } },
      { primaryKey: "@default", value: null, label: "The reader's own permissions" },
    ] };
  }
  if (type === AGENT_DEFINITION) {
    if (name === "list")
      return {
        retriever: ownerData(await owner.get(`/ontology/ai/agent-models/${RETRIEVAL_AGENT_ID}`)),
        applicationNames: { agents: pilotAgentApplicationName },
      };
    if ((name === "record" || name === "form") && key === RETRIEVAL_AGENT_ID)
      return { retriever: ownerData(await owner.get(`/ontology/ai/agent-models/${RETRIEVAL_AGENT_ID}`)) };
    if (name === "createForm") {
      const { decisions: [create] } = await owner.post("/authorization/objects/decide-batch", { requests: [{ create: "AGENT" }] });
      if (!create.allowed) throw new HttpError(403, create.reason, create.code);
      expect(parameters.validation).toBeUndefined();
      const { canSetExecutionUser } = await owner.get("/platform/agent-execution/options");
      return { canSetExecutionUser };
    }
    if (name === "record" || name === "deleteAvailability" || name === "form") {
      const requests = ["VIEW", "EDIT"].map(verb => ({
        target: { kind: "AGENT", domainId: viewer.domainId, id: key },
        ownerFacts: { ownerId: parameters.ownerId, state: "PUBLISHED" }, verb,
      }));
      const { decisions: [view, edit] } = await owner.post("/authorization/objects/decide-batch", { requests });
      if (name === "deleteAvailability") return edit.allowed;
      if (!view.allowed) throw new HttpError(403, view.reason, view.code);
      if (name === "form") {
        expect(parameters.validation).toBeUndefined();
        const { canSetExecutionUser } = await owner.get("/platform/agent-execution/options");
        return { editable: edit.allowed, canSetExecutionUser };
      }
      expect(parameters.applicationId).toBe("agents");
      return { editable: edit.allowed, ...(edit.allowed && { shared: false }), applicationName: pilotAgentApplicationName };
    }
  }
  const catalogueOwner = catalogueOwners.find(({ objectType }) => objectType === type);
  if (type === METRIC_VIEW && name === "result") {
    const { revision, sourceObjectTypes } = await owner.post("/ontology/query/metrics/describe", { id: key });
    const output = await owner.post("/ontology/query/metrics/execute", { id: key, revision, parameters: parameters.parameters });
    return ownerValue({ ...output, sourceObjectTypes }, { sourceObjectTypes });
  }
  if (catalogueOwner && catalogueReadNames.has(name)) {
    const { definition } = catalogueOwner;
    const record = {
      primaryKey: definition.id,
      label: definition.name,
      fields: catalogueOwner.objectType === METRIC_VIEW
        ? { status: catalogueOwner.definition.statusLabel, function: catalogueOwner.definition.function.name }
        : { operation: catalogueOwner.definition.operationLabel },
    };
    if (name === "record") {
      if (key !== definition.id) throw new HttpError(422, "Definition not found");
      return record;
    }
    return { rows: [record], total: 1 };
  }
  const root = type === ACTION ? "action" : catalogueOwner?.root;
  if (root) {
    if (type === ACTION && (name === "list" || name === "record" || name === "definition" || name === "explanation")) {
      type ActionRecordFact = { id: string; name: string; statusLabel: string };
      const toRecord = (action: ActionRecordFact) => ({
        primaryKey: action.id, label: action.name, fields: { status: action.statusLabel },
      });
      if (name === "list") {
        const actions = ownerData(await owner.post("/action/queryList", {})) as ActionRecordFact[];
        return actions.map(toRecord);
      }
      const action = ownerData(await owner.post("/action/queryById", { id: key })) as ActionRecordFact & {
        definition: unknown; function: { code: string }; codeHash: string; explanationVersion: number; codeSegments: unknown;
      };
      if (name === "record") return toRecord(action);
      if (name === "definition") return action.definition;
      const { function: { code }, codeHash, explanationVersion, codeSegments } = action;
      return { code, codeHash, explanationVersion, codeSegments };
    }
    if (type === ACTION && name === "query") return ownerData(await owner.post("/action/queryList", {}));
    if (name === "form" || name === "createForm") return ownerData(await owner.post(`/${root}/${type === ACTION ? "definitionForm" : "form"}`, {
      target: name === "createForm" ? { kind: "draft" } : { kind: "object", objectType: type, primaryKey: key },
      changedField: parameters.changedField ?? null, values: parameters.values,
    }));
    // The fixture owner's delete rules stand in for the Java delete refusal reads.
    if (name === "deleteRefusal") return ownerData(await owner.post(`/fixture/${root}/deleteRefusal`, { id: key }));
  }
  return await customerOwnerRead(call, owner, viewer) ?? await modelOwnerRead(call, owner, viewer);
};

const projection = {
  name: "Task summary", description: "", visibility: "domain",
  componentId: "@ontomato/sdk:ObjectSummary",
  inputs: { task: taskType },
  outputs: {},
  data: { record: { source: { object: { input: "task" } }, read: "record", params: {} } },
  config: { fields: ["state"] },
};
const runIdType = { kind: "scalar", type: "string" } as const;
const panel = {
  name: "Schedules", description: "", visibility: "domain",
  content: vuePanelContent("summary", "tasks", "form", "run", "create", "history", "manage", "renew"),
  manifest: {
    state: {
      selectedTask: { type: taskType, deepLink: true, external: true, personal: false, default: null },
      selectedRunId: { type: runIdType },
      app: { type: runIdType },
    },
    members: {
      summary: { target: { projectionId }, inputs: { task: { state: "selectedTask" } } },
      tasks: { target: { projectionId: "projection-pilot-list" } },
      form: { target: { projectionId: "projection-pilot-form" }, inputs: { task: { state: "selectedTask" } } },
      run: { target: { projectionId: "projection-pilot-run" }, inputs: { task: { state: "selectedTask" } } },
      create: { target: { projectionId: "projection-pilot-create-task" }, inputs: { defaultAppId: { state: "app" } } },
      renew: { target: { projectionId: "projection-pilot-renew-credential" } },
      history: {
        target: { projectionId: "projection-pilot-task-history" },
        inputs: { task: { state: "selectedTask" }, runId: { state: "selectedRunId" } },
      },
      manage: { target: { projectionId: "projection-pilot-manage-task" }, inputs: { task: { state: "selectedTask" } } },
    },
  },
};

beforeAll(async () => {
  configureI18n({
    defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: true,
    packs: {
      en: { ...enLocaleMeta, messages: en },
      "zh-CN": { ...enLocaleMeta, messages: {
        ...scheduledTaskPanelMessages(scheduledTaskPanelTextZhCn),
        "assistant.default.knowledge-governance.name": "知识治理",
        "assistant.skills.unavailable.name": "技能不可用",
        "assistant.skills.unavailable.reason": "你无法使用此技能。",
      } },
    },
  });
  state.schema = `panel_pilot_${randomUUID().replaceAll("-", "")}`;
  state.pool = new pg.Pool({ connectionString: database });
  await state.pool.query(`CREATE SCHEMA "${state.schema}"`);
  await ensureProductPanelsSchema(state.pool);
  await ensureDomainComponentsSchema(state.pool);
  await ensureAssistantSchema(state.pool);
  await ensureOpsDiagnosisSchema(state.pool);
  await ensureAssistantDefaultPromptSchema(state.pool);
  await ensureAgentExecutionSchema(state.pool);
  await state.pool.query(
    `INSERT INTO "${state.schema}".assistant_agents (id,domain_id,kind,name,description,system_prompt,enabled)
     VALUES ($1,'pilot','custom','Inventory analyst','Inventory summary','Read inventory',false)`, [agentId],
  );
  contentRoot = await mkdtemp(path.join(os.tmpdir(), "panel-pilot-"));
  cataloguePath = await writeBundledAppSdkFixture(contentRoot);
  installContentLayout({
    runtimeRoot: contentRoot, publicSkillsRoot: contentRoot, knowledgeRoot: contentRoot, runtimeResources: [],
    prompts: [{ from: fileURLToPath(new URL("../../../prompts", import.meta.url)), to: "." }],
  });

  const { panelOperationsRouter, productPanelsRouter, productProjectionsRouter } = await import("../routes/product-panels");
  const { ensurePanelOperationsSchema } = await import("../../infrastructure/postgres-migrations/20261118-panel-operations/schema");
  await ensurePanelOperationsSchema(state.pool);
  const app = express();
  app.use(express.json());
  mountEntryDependencyOwner(app, { token: "fixture-service", entries: domain => domain === "pilot"
    ? [
      { entryId: "app-schedules/pilot", roots: { panelIds: [panelId], agentIds: [] } },
      { entryId: "ontology-pilot/graph", roots: { panelIds: [graphPanelId], agentIds: [] } },
      { entryId: "ontology-pilot/data", roots: { panelIds: [dataPanelId], agentIds: [] } },
    ] : [] });
  mountCurrentProductDecisions(app, {
    token: "fixture-service", domain: "pilot", kinds: ["PANEL", "PROJECTION", "COMPONENT"],
    allow: ({ verb, ownerFacts }, caller) => caller === "pilot-reader" &&
      (ownerFacts.ownerId === "reader" || (verb === "USE" && ownerFacts.ownerId === null)),
  });
  app.post("/authorization/objects/product-access", (_req, res) => res.json({ shared: false, grants: [] }));
  app.post("/product-governance/register", (req, res) => {
    expect(req.header("X-Ontomato-Query-Service-Token")).toBe("fixture-service");
    resourceIds.add(req.body.id);
    res.json({ success: true });
  });
  const allowsAgentVerb = (verb: string) => verb !== "EDIT" || state.allowAgentEdits;
  app.post("/authorization/objects/skill-editor-access", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json(pilotSkillEditorAccess(req.body));
  });
  app.post("/authorization/objects/decide-batch", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json(agentObjectDecisions(req.body, request =>
      "create" in request ? state.allowAgentCreation : request.target.domainId === "pilot" &&
        request.target.id === agentId && allowsAgentVerb(request.verb)));
  });
  app.post("/authorization/objects/read-ranges", (req, res) => {
    expect(req.header("X-Ontomato-Query-Service-Token")).toBe("fixture-service");
    expect(req.header("tk")).toBe("pilot-reader");
    const { kind, verbs } = req.body as { kind: string; verbs: string[] };
    if (kind === "COMPONENT") {
      expect(verbs).toEqual(["USE"]);
      res.json({ ranges: { USE: { fixed: true, authorId: null, objectIds: [], all: false } } });
      return;
    }
    expect(kind).toBe("AGENT");
    res.json({ ranges: Object.fromEntries(verbs.map(verb => {
      expect(["VIEW", "EDIT", "USE"]).toContain(verb);
      return [verb, { fixed: false, authorId: null, objectIds: allowsAgentVerb(verb) ? [agentId] : [], all: false }];
    })) });
  });
  app.post("/authorization/objects/agent-access", (_req, res) => res.json({ shared: false, grants: [] }));
  app.post("/product-governance/service-authentication", (_req, res) => res.json({ grants: [] }));
  const allowed = (id: string, verb: string, token?: string) => {
    expect(token).toBe("pilot-reader");
    return id === agentId || resourceIds.has(id) || (verb === "use" && id.startsWith("builtin-product-"));
  };
  app.post("/product-governance/check", (req, res) => {
    const token = req.header("tk");
    res.json(productGrantCheck(req.body, "reader", (id, verb) => allowed(id, verb, token)));
  });
  app.post("/product-governance/check-batch", (req, res) => {
    res.json({ allowed: Object.fromEntries(req.body.ids.map((id: string) => [id, allowed(id, req.body.verb, req.header("tk"))])) });
  });
  app.post("/product-governance/resources", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({ ids: [...resourceIds, agentId] });
  });
  mockApplicationEntry(app, "/platform/applications", (req, res, next) => {
    if (req.query.applicationId !== "schedules") { next(); return; }
    expect(req.header("tk")).toBe("pilot-reader");
    const uses = workbenchApplications.find(app => app.id === "schedules")!.declaration.panelUses!;
    res.json({ success: true, data: {
      applicationId: "schedules", menu: { singleEntry: uses.filter(use => use.names != null).length <= 1, groups: [], panelUses: uses },
      use: uses.find(use => use.id === req.query.useId),
    } });
  });
  mockApplicationEntry(app, "/platform/applications", (req, res, next) => {
    if (req.query.applicationId !== "app-schedules") { next(); return; }
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({ success: true, data: {
      applicationId: "app-schedules",
      menu: { singleEntry: true, groups: [], panelUses: [] },
      use: { id: "pilot", names: { en: "pilot" }, pageKey: "pilot", path: "/applications/app-schedules/pilot", panelId },
    } });
  });
  mockApplicationEntry(app, "/platform/applications", (req, res, next) => {
    if (req.query.applicationId !== "ontology-pilot") { next(); return; }
    expect(req.header("tk")).toBe("pilot-reader");
    // Java answers the one admitted entry the request names.
    const uses = [
      { id: "graph", names: { en: "graph" }, pageKey: "graph", path: "/applications/ontology-pilot/graph", panelId: graphPanelId },
      { id: "data", names: { en: "data" }, pageKey: "data", path: "/applications/ontology-pilot/data", panelId: dataPanelId },
    ];
    res.json({ success: true, data: {
      applicationId: "ontology-pilot", menu: { singleEntry: true, groups: [], panelUses: [] }, use: uses.find(use => use.id === req.query.useId),
    } });
  });
  app.post("/admin/getMetas", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    res.json({ success: true, data: pilotModel });
  });
  app.get("/ontology/model/field-labels", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    res.json({ objectType: { className: "API 名称" }, attribute: { name: "API 名称" }, relationship: { fromclass: "来源对象" } });
  });
  app.get("/ontology/model/object-types", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json([{ className: "warehouse", showName: "Warehouse", displayLabel: "Warehouse", classDesc: "", attributeCount: 1,
      businessKeyCount: 0, relationshipCount: 1, primaryKey: { status: "ok", count: 1, name: "id", showName: "id" } }]);
  });
  app.get("/ontology/model/relationships", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    const relationship = { relationship: "contains", fromclass: "warehouse", toclass: "item", desc: "Contains", fromField: "id", toField: "store" };
    if (req.query.className === "person") {
      res.json([{ ...relationship, relationship: "person_to_org", fromclass: "person", toclass: "org" }]);
    } else {
      res.json(req.query.className === "item" ? [{ ...relationship, relationship: "filtered-contains" }] : [relationship]);
    }
  });
  app.get("/ontology/model/attributes", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    const className = req.query.className;
    expect(["warehouse", "person", "org"]).toContain(className);
    const primary = { className, name: "id", showName: "Identifier", type: "string", attrDesc: "",
      enable: true, businessKey: false, primaryKey: true };
    res.json(className === "warehouse" ? [primary] : [
      primary, { ...primary, name: "name", showName: "Name", primaryKey: false, businessKey: true },
    ]);
  });
  mockApplicationEntry(app, "/platform/applications", (req, res, next) => {
    if (req.query.applicationId !== "agent-settings") { next(); return; }
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({ success: true, data: {
      applicationId: "agent-settings", menu: { singleEntry: true, groups: [], panelUses: [] },
      use: {
        id: "settings", names: { en: "settings" }, pageKey: "settings", path: "/applications/agent-settings/settings", panelId: agentPanelId,
      },
    } });
  });
  app.get("/v1/mcp/services/names", (req, res) => {
    expect(req.header("authorization")).toBe("Bearer fixture-runtime");
    expect(req.header("x-domain-id")).toBe("pilot");
    expect(req.header("x-ontomato-user-id")).toBe("reader");
    res.json([{ id: mcpServiceId, name: "Inventory tools" }]);
  });
  app.get("/model-options", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    res.json({ success: true, data: {
      models: [
        { type: "chat", name: "demo-chat" },
        { type: "embedding", name: "demo-embed", dimensions: 3 },
      ],
      defaultModel: "demo-chat", embeddingModel: "demo-embed",
    } });
  });
  app.post("/internal/agent-execution/validate-setting", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.status(204).end();
  });
  app.get("/platform/agent-execution/options", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    if (req.query.selected) {
      res.json({ canSetExecutionUser: false, users: [],
        selected: { id: req.query.selected, name: "Former reader", available: false, reason: "disabled" } });
      return;
    }
    if (req.query.keyword) {
      expect(req.query).toEqual({ keyword: "Ada", pageNum: "2", pageSize: "5" });
      res.json({ canSetExecutionUser: true, users: [{ id: "ada", name: "Ada" }] });
      return;
    }
    res.json({ canSetExecutionUser: false, users: [] });
  });
  mockApplicationEntry(app, "/platform/applications", (req, res) => {
    const family = String(req.query.applicationId);
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({ success: true, data: {
      applicationId: family, menu: { singleEntry: true, groups: [], panelUses: [] },
      ...(family === "owner-customer" && { framePanelId: "panel-owner-customer" }),
      use: { id: "data", names: { en: "data" }, pageKey: "data", path: `/applications/${family}/data`,
        panelId: `panel-${family}` },
    } });
  });
  for (const endpoint of ["queryList", "queryById", "definitionForm"]) {
    app.post("/action/" + endpoint, (req, res) => {
      expect(req.header("tk")).toBe("pilot-reader");
      expect(req.header("Accept-Language")).toBe("zh-CN");
      const action = {
        id: "review", name: "Review", statusLabel: "Published", codeHash: "c".repeat(64), explanationVersion: 3,
        function: { name: "review", code: "# ontomato-python:2" },
        definition: {
          version: 1, source: "DERIVED", verified: false, name: "Review", description: null, codeHash: "c".repeat(64),
          explanationVersion: 3, effects: [{ kind: "UPDATE_OBJECT", kindLabel: "更新对象", className: "Order" }], affects: ["Order"],
        },
        codeSegments: [{
          id: "s1", kind: "TRY_CATCH", kindLabel: "异常捕获", title: "Guarded update", codeRange: { start: 1, end: 6 },
          trySegs: [{ id: "s2", kind: "UPDATE_OBJECT", kindLabel: "更新对象", title: "Approve", codeRange: { start: 2, end: 3 } }],
        }],
      };
      if (endpoint === "queryList") {
        expect(req.body).toEqual({});
        res.json({ success: true, data: [action] });
      } else if (endpoint === "queryById") {
        expect(req.body).toEqual({ id: action.id });
        res.json({ success: true, data: action });
      } else if (req.body.target.kind === "draft") {
        const { values = {} } = req.body;
        expect(req.body).toEqual({
          target: { kind: "draft" }, changedField: null, ...(req.body.values && { values: { name: "New review" } }),
        });
        res.json({ success: true, data: {
          fields: [{
            path: "/status", label: actionStatusTitle, required: false, readOnly: false,
            valueSchema: { type: "string", enum: actionStatusOptions.map(option => option.value) },
            control: { kind: "select", options: actionStatusOptions.map(option => ({
              ...option, description: null, disabled: false, disabledReason: null,
            })) },
          }],
          values, errors: [],
          save: { method: "POST", path: "/action/save", bodySchema: {} },
        } });
      } else {
        expect(req.body).toMatchObject({
          target: { kind: "object", objectType: "platform:Action", primaryKey: action.id },
          values: { name: "Draft review" }, changedField: "/name",
        });
        res.json({ success: true, data: {
          fields: [], values: req.body.values, errors: [],
          save: { method: "POST", path: "/action/save", bodySchema: {} },
        } });
      }
    });
  }
  // The metric and function owners' catalogues: one definition each, its form for a saved or a new definition.
  for (const { root, objectType, definition } of catalogueOwners) {
    app.post(`/${root}/queryList`, (req, res) => {
      expect(req.header("tk")).toBe("pilot-reader");
      expect(req.header("Accept-Language")).toBe("zh-CN");
      expect(req.body).toEqual({});
      res.json({ success: true, data: [definition] });
    });
    app.post(`/${root}/queryById`, (req, res) => {
      expect(req.header("tk")).toBe("pilot-reader");
      res.json(req.body.id === definition.id ? { success: true, data: definition }
        : { success: false, code: `${root === "metricView" ? "METRIC_VIEW" : "FUNCTION"}_NOT_FOUND`, message: "Definition not found" });
    });
    app.post(`/${root}/form`, (req, res) => {
      expect(req.header("tk")).toBe("pilot-reader");
      const draft = req.body.target.kind === "draft";
      if (!draft) expect(req.body.target).toEqual({ kind: "object", objectType, primaryKey: definition.id });
      res.json({ success: true, data: {
        fields: [], values: req.body.values ?? { name: draft ? "" : definition.name }, errors: [],
        save: { method: "POST", path: `/${root}/save`, bodySchema: {} },
      } });
    });
  }
  // The action owner's deletion rule: a system action cannot be deleted.
  app.post("/fixture/action/deleteRefusal", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    expect(["review", "system-review"]).toContain(req.body.id);
    res.json({ success: true, data: { reason: req.body.id === "system-review" ? "系统自带动作不能删除" : null } });
  });
  // The function owner's deletion rule in the reader's language: the pilot function is referenced, any other is free.
  app.post("/fixture/function/deleteRefusal", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    const referenced: Record<string, string> = {
      "zh-CN": "被指标引用的函数不能修改或删除", en: "Function referenced by MetricView cannot be modified or deleted",
    };
    res.json({ success: true, data: {
      reason: req.body.id === "function-pilot" ? referenced[req.header("Accept-Language") ?? ""] : null,
    } });
  });
  app.post("/ontology/query/metrics/describe", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    expect(req.body).toEqual({ id: "metric-pilot" });
    res.json({ id: "metric-pilot", revision: "metric-r2", status: "PUBLISHED", name: "Example metric",
      parameterDefs: [], outputColumns: columns, sourceObjectTypes: [] });
  });
  app.post("/ontology/query/metrics/execute", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.body).toMatchObject({ id: "metric-pilot", revision: "metric-r2", parameters: { customer: "p1" } });
    const { year } = req.body.parameters;
    const refusal = metricRefusals[year];
    if (refusal) {
      res.status(refusal.status).json({ error: { code: "ONTOLOGY_QUERY_FAILED", message: refusal.message } });
      return;
    }
    const truncation = year === 2024 || year === 2025 ? metricTruncation : null;
    res.json({ columns, rows: year === 2023 || year === 2025 ? [] : [{ value: 15 }], truncation });
  });
  app.post("/data/getWholeClassDataByPage", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Accept-Language")).toBe("zh-CN");
    expect(req.body).toEqual({ classname: "person", pagenum: 2, pagecount: 3, search: "Ali" });
    res.json({ success: true, data: [{ id: "p1", name: "Alice" }], total_count: 12, readable_fields: ["id", "name"] });
  });
  app.post("/data/queryInfoByNode", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.body).toEqual({ class: "person", id: "person:p1" });
    res.json({ success: true, data: { data: { name: "Alice" } } });
  });
  app.get("/platform/triggers", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({ tasks: ownerTasks, timeZone: task.timeZone });
  });
  app.get("/platform/applications", (req, res, next) => {
    if (req.query.purpose === "navigation") {
      expect(req.header("tk")).toBe("pilot-reader");
      res.json({ success: true, data: [] });
      return;
    }
    if (req.query.purpose !== "schedules") { next(); return; }
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({
      success: true,
      data: [{
        id: "agents", kind: "native", names: { en: "Agents", "zh-CN": "应用名称" },
        descriptions: {}, icon: "apps", rail: "apps", category: "business", sort: 0,
        entry: { path: "/agents", entryKey: "agents" }, scheduleAdapter: "java:agents", releaseId: null,
        entryAvailable: true,
      }],
    });
  });
  app.get(`/ontology/ai/agent-models/${RETRIEVAL_AGENT_ID}`, (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({
      success: true,
      data: {
        id: RETRIEVAL_AGENT_ID, kind: "retrieval", name: "Data retrieval", applicationId: null, modelSelection: { modelId: null }, editable: false,
      },
    });
  });
  app.post("/platform/triggers/credential/renew", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    ownerWrites.push("renew");
    res.sendStatus(204);
  });
  app.get("/platform/triggers/targets", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    res.json({ actions: [], workflows: [] });
  });
  app.get("/platform/triggers/:taskId", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    if (req.params.taskId === task.id) { res.json(task); return; }
    if (req.params.taskId === createdTaskId && ownerWrites.includes("create")) {
      res.json({ ...task, id: createdTaskId, title: "New scheduled task" });
      return;
    }
    res.status(404).json({ error: { code: "TASK_NOT_FOUND", message: "Task no longer exists" }, correlationId: "fixture" });
  });
  app.post("/platform/triggers/applications/:appId/form", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.appId).toBe(task.appId);
    expect(req.body.changedField).toBeNull();
    if (req.body.taskId === null && Object.keys(req.body.values).length === 0) {
      res.json(taskForm);
      return;
    }
    expect(req.body.values).toEqual(task.content);
    expect([task.id, null]).toContain(req.body.taskId);
    res.json({ ...taskForm, values: req.body.values, submittable: true });
  });
  app.post("/platform/triggers", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.header("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(req.body).toMatchObject({ appId: task.appId, content: task.content, title: "New scheduled task" });
    ownerWrites.push("create");
    res.status(201).json({ ...task, id: createdTaskId, title: req.body.title });
  });
  app.get("/platform/triggers/:taskId/runs", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.taskId).toBe(task.id);
    expect(req.query.cursor).toBe("previous-page");
    res.json({ runs: [taskRun], nextCursor: "next-page" });
  });
  app.get("/platform/triggers/:taskId/runs/:runId", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.taskId).toBe(task.id);
    expect(req.params.runId).toBe(taskRun.id);
    res.json(taskRun);
  });
  app.put("/platform/triggers/:taskId/enabled", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.taskId).toBe(createdTaskId);
    expect(req.body).toEqual({ enabled: false, revision: task.revision });
    ownerWrites.push("setEnabled");
    res.json({ ...task, id: createdTaskId, enabled: false, nextRunAt: null, revision: task.revision + 1 });
  });
  app.delete("/platform/triggers/:taskId", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.taskId).toBe(task.id);
    expect(req.header("If-Match")).toBe(`"${task.revision}"`);
    ownerWrites.push("delete");
    res.sendStatus(204);
  });
  app.put("/platform/triggers/:taskId", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.taskId).toBe(task.id);
    if (req.body.revision !== task.revision) {
      res.status(409).json({ correlationId: "pilot-conflict", error: { code: "REVISION_CONFLICT", message: "The task changed; reload before editing" } });
      return;
    }
    expect(req.body.content).toEqual(task.content);
    ownerWrites.push("save");
    res.json({ ...task, revision: task.revision + 1 });
  });
  app.post("/platform/triggers/:taskId/runs", (req, res) => {
    expect(req.header("tk")).toBe("pilot-reader");
    expect(req.params.taskId).toBe(task.id);
    ownerWrites.push("runNow");
    res.json(taskRun);
  });
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { domainId: "pilot", userId: "reader", userName: "Pilot Reader", token: "pilot-reader", locale: req.header("Accept-Language") });
    next();
  };
  app.post("/internal/workbench-panel-reads", (req, _res, next) => {
    if (req.body.kind === "read") {
      for (const { call } of req.body.reads as { call?: Parameters<PanelFixtureRead>[0] }[]) {
        if (call && (call.type === METRIC_VIEW || call.type === FUNCTION) && catalogueReadNames.has(call.name))
          lastCatalogueRead = { call, tk: req.header("tk"), language: req.header("Accept-Language") };
      }
    }
    next();
  });
  mountWorkbenchPanelReadsOwner(app, { token: "fixture-service", viewer: () => ({ domainId: "pilot", userId: "reader", userName: "Pilot Reader" }), read: pilotOwnerRead });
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
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await state.pool!.query(`DROP SCHEMA "${state.schema}" CASCADE`);
  await state.pool!.end();
  await rm(contentRoot, { recursive: true });
});

function request(method: string, resource: string, body?: object, locale = "zh-CN") {
  return fetch(`${state.base}/api/${resource}`, {
    method, headers: { tk: "pilot-reader", "Content-Type": "application/json", "Accept-Language": locale }, body: JSON.stringify(body),
  });
}

it("registers the packaged schedules panel at startup with the owner form and credential operation", async () => {
  const { registerBuiltinProducts } = await import("../../services/product-panels/builtin-products");
  const bundle = await mkdtemp(path.join(os.tmpdir(), "schedules-panel-bundle-"));
  try {
    const material = fileURLToPath(new URL("../../../../platform-schedules/resources/builtin-panels/schedules", import.meta.url));
    const runDetail = fileURLToPath(new URL("../../../../platform-schedules/resources/builtin-panels/scheduled-task-run-detail", import.meta.url));
    await symlink(material, path.join(bundle, "schedules"));
    await symlink(runDetail, path.join(bundle, "scheduled-task-run-detail"));
    await writeFile(path.join(bundle, "index.json"), JSON.stringify(["schedules", "scheduled-task-run-detail"]));
    await registerBuiltinProducts(bundle);
    const registered = await request("GET", "product-panels/builtin-product-scheduled-tasks");
    const receipt = await registered.json();
    expect(registered.status, JSON.stringify(receipt)).toBe(200);
    expect(receipt).toMatchObject({
      panel: {
        id: "builtin-product-scheduled-tasks",
        manifest: { members: { newForm: {}, renew: {} } },
      },
    });
    const source = { kind: "registered", applicationId: "schedules", useId: "schedules-tasks" };
    const applicationRef = { className: "platform:Application", primaryKey: "schedules" };
    const operations = await request("POST", "product-panels/read", {
      source, memberPath: [{ member: "renew" }], operations: true, inputs: { application: applicationRef },
    });
    expect(await operations.json()).toMatchObject({
      status: "ready", value: { renewCredential: { kind: "action", effect: "write" } },
    });
  } finally {
    await rm(bundle, { recursive: true, force: true });
  }
});

it("reads back stable member keys and named data, and leaves the record intact after a rejected update", async () => {
  const projectionPath = `product-projections/${projectionId}`;
  const panelPath = `product-panels/${panelId}`;
  const projectionWrite = await request("PUT", projectionPath, { ...projection, revision: 0 });
  expect(projectionWrite.status, await projectionWrite.text()).toBe(200);
  expect(await (await request("GET", projectionPath)).json()).toMatchObject({
    projection: { id: projectionId, data: projection.data },
  });
  const listWrite = await request("PUT", "product-projections/projection-pilot-list", {
    name: "Tasks", description: "", visibility: "domain", revision: 0, componentId: "@ontomato/sdk:ObjectList",
    inputs: {}, outputs: {}, config: {},
    data: { rows: { source: { type: { kind: "PlatformObjectType", id: taskType.objectType } }, read: "list", params: {} } },
  });
  expect(listWrite.status, await listWrite.text()).toBe(200);
  const formWrite = await request("PUT", "product-projections/projection-pilot-form", {
    ...projection, componentId: "@ontomato/sdk:ObjectForm", revision: 0,
    data: { form: { ...projection.data.record, read: "form" } },
    operations: { save: { operation: { kind: "PlatformOperation", id: "platform:Trigger.save" }, target: { input: "task" } } },
  });
  expect(formWrite.status, await formWrite.text()).toBe(200);
  const runWrite = await request("PUT", "product-projections/projection-pilot-run", {
    ...projection, componentId: "@ontomato/sdk:OperationButton", revision: 0,
    data: {}, operations: { runNow: { operation: { kind: "PlatformOperation", id: "triggers.runNow" }, target: { input: "task" } } },
  });
  expect(runWrite.status, await runWrite.text()).toBe(200);
  const operationRef = (id: string) => ({ kind: "PlatformOperation", id });
  for (const [id, input] of Object.entries({
    "projection-pilot-create-task": {
      ...projection, componentId: "@ontomato/sdk:ObjectForm", inputs: { defaultAppId: runIdType }, config: {},
      data: { createForm: {
        source: { type: { kind: "PlatformObjectType", id: taskType.objectType } }, read: "createForm", params: { defaultAppId: { input: "defaultAppId" } },
      } },
      operations: { create: { operation: operationRef("triggers.create") } },
    },
    "projection-pilot-renew-credential": {
      ...projection, componentId: "@ontomato/sdk:PanelData", inputs: {}, config: {}, data: {},
      operations: {
        renewCredential: {
          operation: operationRef("triggers.renewCredential"),
          target: { literal: { className: "platform:Application", primaryKey: "schedules" } },
        },
      },
    },
    "projection-pilot-task-history": {
      ...projection, componentId: "@ontomato/sdk:PanelData", config: {}, inputs: { ...projection.inputs, runId: runIdType },
      data: {
        runs: { ...projection.data.record, read: "runs", params: { cursor: { literal: "previous-page" } } },
        run: { ...projection.data.record, read: "run", params: { runId: { input: "runId" } } },
      },
    },
    "projection-pilot-manage-task": {
      ...projection, componentId: "@ontomato/sdk:PanelData", config: {}, data: {},
      operations: {
        setEnabled: { operation: operationRef("triggers.setEnabled"), target: { input: "task" } },
        delete: { operation: operationRef("triggers.delete"), target: { input: "task" } },
      },
    },
  })) {
    const response = await request("PUT", `product-projections/${id}`, { ...input, revision: 0 });
    expect(response.status, await response.text()).toBe(200);
  }
  const panelWrite = await request("PUT", panelPath, { ...panel, revision: 0 });
  expect(panelWrite.status, await panelWrite.text()).toBe(200);
  const original = (await (await request("GET", panelPath)).json()).panel;
  expect(original).toMatchObject({ id: panelId, revision: 1, manifest: { members: panel.manifest.members } });

  expect((await request("PUT", panelPath, { ...panel, revision: original.revision })).status).toBe(200);
  expect((await request("PUT", panelPath, { ...panel, revision: original.revision })).status).toBe(409);
  const current = (await (await request("GET", panelPath)).json()).panel;
  const malformed = { ...panel, content: { module: panel.content.module }, revision: current.revision };
  const rejected = await request("PUT", panelPath, malformed);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { message: "Panel 'panel-schedules-pilot', field 'content.html' is required" } });
  expect((await (await request("GET", panelPath)).json()).panel).toEqual(current);

  const source = { kind: "registered", applicationId: "app-schedules", useId: "pilot" };
  const read = (member: string, dataName: string, inputs: object, locale?: string) =>
    request("POST", "product-panels/read", { source, memberPath: [{ member }], dataName, inputs }, locale);
  const taskRef = { className: taskType.objectType, primaryKey: task.id };
  const fieldLabels = { targetName: "目标", settings: "配置", state: "状态", nextRun: "下次运行", lastRun: "上次运行" };
  const record = await (await read("summary", "record", { task: taskRef })).json();
  expect(record).toMatchObject({
    status: "ready", value: { primaryKey: task.id, label: task.title, fieldLabels },
  });
  expect(await (await read("summary", "record", { task: taskRef }, "en")).json()).toMatchObject({
    status: "ready", value: { primaryKey: task.id, fieldLabels: { targetName: "Target", state: "Status" } },
  });
  expect(await (await read("tasks", "rows", {})).json()).toEqual({ status: "empty" });
  ownerTasks = [{ ...task, lastRun, activeRunId: lastRun.id }];
  const rows = await (await read("tasks", "rows", {})).json();
  expect(rows).toMatchObject({
    status: "ready",
    value: [{ primaryKey: task.id, fieldLabels, fields: {
      frequency: "每 2 小时", lastRunAt: lastRun.startedAt, lastRunSummary: lastRun.resultSummary,
    } }],
  });
  ownerTasks = [task];
  expect(await (await read("related", "record", { task: taskRef })).json()).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(await (await read("summary", "record", { task: { ...taskRef, primaryKey: "removed" } })).json()).toEqual({
    status: "error", message: "Task no longer exists",
  });
  expect(await (await read("form", "form", { task: taskRef })).json()).toMatchObject({
    status: "ready", value: { revision: task.revision, values: { task: { title: task.title, frequency: task.frequency } } },
  });
  expect(await (await read("create", "createForm", {})).json()).toMatchObject({
    status: "ready", value: { values: { task: { appId: "", timeZone: task.timeZone } } },
  });
  expect(await (await read("create", "createForm", { defaultAppId: task.appId })).json()).toMatchObject({
    status: "ready", value: {
      values: { task: { appId: task.appId } },
      fields: expect.arrayContaining([expect.objectContaining({
        path: "/task/appId", readOnly: false, control: {
          kind: "select", options: expect.arrayContaining([expect.objectContaining({ value: task.appId, label: "应用名称" })]),
        },
      })]),
    },
  });
  expect(await (await read("history", "runs", { task: taskRef })).json()).toEqual({
    status: "ready", value: { runs: [taskRun], nextCursor: "next-page" },
  });
  expect(await (await read("history", "run", { task: taskRef, runId: taskRun.id })).json()).toEqual({ status: "ready", value: taskRun });
  const operation = await (await request("POST", "product-panels/read", {
    source, memberPath: [{ member: "run" }], operations: true, inputs: { task: taskRef },
  })).json();
  expect(operation).toMatchObject({
    status: "ready", value: { runNow: { kind: "action", effect: "write", handlerRef: "triggers.runNow", label: "立即运行" } },
  });
  const target = { kind: "object", objectType: taskType.objectType, primaryKey: task.id };
  let runNowReceipt: unknown;
  for (const [operationId, input] of [
    ["form.save", {
      values: { ...task.content, unsubmitted: "" },
      revision: task.revision,
      submittedFields: ["/instruction"],
    }], ["run.runNow", {}],
  ] as const) {
    const prepared = await request("POST", "panel-operations/intents", {
      applicationId: source.applicationId, useId: source.useId, operationId, call: { target, input },
    });
    const { intentId, ...preparation } = await prepared.json();
    expect(prepared.status, JSON.stringify(preparation)).toBe(200);
    expect(preparation).toMatchObject({ operationId, confirmation: { kind: "none" } });
    const dispatch = `panel-operations/intents/${intentId}/dispatch`;
    const receipt = await (await request("POST", dispatch, {})).json();
    expect(receipt).toMatchObject({ kind: "dispatched", outcome: { kind: "success" } });
    if (operationId === "run.runNow") {
      expect(receipt).toMatchObject({ outcome: { message: "已开始运行。", data: { status: "running", taskId: task.id } } });
      runNowReceipt = receipt;
    }
    expect(await (await request("POST", dispatch, {})).json()).toEqual(receipt);
  }
  expect(ownerWrites).toEqual(["save", "runNow"]);
  const dispatchManagement = async (operationId: string, target: object, input: object, confirmation: string) => {
    const started = await request("POST", "panel-operations/intents", {
      applicationId: source.applicationId, useId: source.useId, operationId, call: { target, input },
    });
    const intent = await started.json();
    expect(started.status, JSON.stringify(intent)).toBe(200);
    expect(intent.confirmation.kind).toBe(confirmation);
    if (confirmation === "impact") expect(ownerWrites).not.toContain("delete");
    return (await request("POST", `panel-operations/intents/${intent.intentId}/dispatch`, {})).json();
  };
  expect(await dispatchManagement("create.create", { kind: "draft" }, {
    values: { ...task.content, task: { title: "New scheduled task", appId: task.appId, timeZone: task.timeZone } },
  }, "none")).toMatchObject({ outcome: { kind: "success", data: { id: createdTaskId } } });
  expect(await dispatchManagement("manage.setEnabled", { ...target, primaryKey: createdTaskId }, {
    enabled: false, revision: task.revision,
  }, "none")).toMatchObject({ outcome: { kind: "success", data: { id: createdTaskId, enabled: false } } });
  expect(await dispatchManagement("manage.delete", target, { revision: task.revision }, "impact"))
    .toMatchObject({ outcome: { kind: "success", data: { id: task.id } } });
  await expect(dispatchManagement("form.save", target, {
    values: task.content, revision: task.revision + 1,
  }, "none")).resolves.toMatchObject({
    outcome: { kind: "refusal", code: "REVISION_CONFLICT", message: "任务已变更，请重新加载后再编辑。" },
  });
  await expect(dispatchManagement("renew.renewCredential", {
    kind: "object", objectType: "platform:Application", primaryKey: "schedules",
  }, {}, "none")).resolves.toMatchObject({
    outcome: { kind: "success", affected: { objects: [], objectTypes: [taskType.objectType] } },
  });
  expect(ownerWrites).toEqual(["save", "runNow", "create", "setEnabled", "delete", "renew"]);

  const evidence = process.env.SCHEDULED_TASK_PANEL_HTTP_EVIDENCE;
  if (evidence) {
    await writeFile(evidence, JSON.stringify({ rows, record, operation, runNowReceipt }, null, 2) + "\n");
  }
});

it("rejects reader requests carrying a caller-selected URL or handler", async () => {
  const read = {
    source: { kind: "registered", applicationId: "app-schedules", useId: "pilot" },
    memberPath: [{ member: "summary" }], dataName: "record", inputs: {},
  };
  expect((await request("POST", "product-panels/read", { ...read, url: "/api/other-owner" })).status).toBe(400);
  expect((await request("POST", "product-panels/read", { ...read, handler: "otherOwner.record" })).status).toBe(400);
  expect((await request("POST", "product-panels/read", { ...read, executor: "another-user" })).status).toBe(400);
});

it("reads named graph and instance data with the panel viewer", async () => {
  const type = (id: string, read: string, params = {}) => ({
    source: { type: { kind: "PlatformObjectType", id } }, read, params,
  });
  const members: Record<string, { target: { projectionId: string } }> = {};
  const projections = {
    scope: { componentId: "@ontomato/sdk:RecordGraph",
      data: { nodes: type("platform:ObjectType", "list"), edges: type("platform:Relationship", "list") } },
    ontology: { componentId: "@ontomato/sdk:InstanceGraph", inputs: { node: { kind: "json" } }, data: {
      counts: type("platform:OntologyType", "counts"),
      start: type("platform:OntologyType", "start"),
      neighbors: type("platform:OntologyType", "neighbors", { node: { input: "node" }, relationKinds: { literal: [] } }),
    } },
    instances: { componentId: "@ontomato/sdk:ObjectList", data: {
      rows: type("platform:OntologyType", "instances", { className: { literal: "platform:ObjectType" } }),
    } },
    attributes: { componentId: "@ontomato/sdk:ObjectList", data: {
      rows: type("platform:Attribute", "list", { className: { literal: "warehouse" } }),
    } },
    relationships: { componentId: "@ontomato/sdk:ObjectList", data: {
      rows: type("platform:Relationship", "list", { className: { literal: "item" } }),
    } },
  };
  const runtimeProjectionId = "ontology-pilot-runtime";
  const runtimeProjection = {
    name: "Runtime neighbors", description: "", visibility: "domain", revision: 0, inputs: {}, outputs: {}, config: {},
    componentId: "@ontomato/sdk:InstanceGraph",
    data: { neighbors: type("platform:OntologyType", "neighbors", { relationKinds: { literal: [] } }) },
  };
  const catalogue = appsSdkComponentCatalogSchema.parse(JSON.parse(await readFile(cataloguePath, "utf8")));
  const declareGraphParameters = (runtimeParams: string[]) => writeFile(cataloguePath, JSON.stringify({
    ...catalogue,
    components: catalogue.components.map(component => component.componentId === "InstanceGraph"
      ? { ...component, data: { ...component.data, neighbors: { ...component.data!.neighbors, runtimeParams } } }
      : component),
  }));
  await declareGraphParameters([]);
  const registered = await request("PUT", "product-projections/" + runtimeProjectionId, runtimeProjection);
  expect(registered.status, await registered.text()).toBe(200);

  const state = { focus: { type: { kind: "object", objectType: "platform:ObjectType" }, default: null } };
  const placement = { target: { projectionId: runtimeProjectionId } };
  const saveGraph = (placements: Record<string, typeof placement>, revision: number) => request("PUT", "product-panels/" + graphPanelId, {
    name: "Ontology", description: "", visibility: "domain", revision,
    content: vuePanelContent(...Object.keys(placements)),
    manifest: { state, members: placements },
  });
  const unbound = await saveGraph({ runtime: placement }, 0);
  expect(unbound.status).toBe(400);
  expect(await unbound.json()).toMatchObject({ error: { message: expect.stringContaining("node") } });
  const typo = { ...placement, inputs: { nodo: { state: "focus" } } };
  const rejected = await saveGraph({ runtime: typo }, 0);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { message: expect.stringContaining("nodo") } });
  expect(resourceIds.has(graphPanelId)).toBe(false);

  const implicit = { ...placement, inputs: { node: { state: "focus" } } };
  const implicitOutput = { ...placement, outputs: { node: { state: "focus" } } };
  const authored = await saveGraph({ implicit, implicitOutput }, 0);
  expect(authored.status, await authored.text()).toBe(200);
  await declareGraphParameters(["node"]);
  for (const [key, projection] of Object.entries(projections)) {
    const projectionId = "ontology-pilot-" + key;
    const saved = await request("PUT", "product-projections/" + projectionId, {
      name: key, description: "", visibility: "domain", revision: 0, inputs: {}, outputs: {}, config: {}, ...projection,
    });
    expect(saved.status, await saved.text()).toBe(200);
    members[key] = { target: { projectionId } };
  }
  const saved = await saveGraph({ ...members, runtime: placement, implicit, implicitOutput }, 1);
  expect(saved.status, await saved.text()).toBe(200);
  const read = async (member: string, dataName: string, inputs: object = {}, runtimeParams?: object) => {
    const response = await request("POST", "product-panels/read", {
      source: { kind: "registered", applicationId: "ontology-pilot", useId: "graph" },
      memberPath: [{ member }], dataName, inputs, runtimeParams,
    });
    expect(response.status).toBe(200);
    return productPanelReadResponseSchema.parse(await response.json());
  };
  const ready = async (...args: Parameters<typeof read>) => {
    const reply = await read(...args);
    expect(reply, args.slice(0, 2).join("/")).toMatchObject({ status: "ready" });
    if (reply.status !== "ready") throw new Error(reply.status);
    return reply.value;
  };
  expect(await ready("scope", "nodes")).toContainEqual(expect.objectContaining({
    primaryKey: "warehouse", label: "Warehouse", fieldLabels: { className: "API 名称" },
  }));
  expect(await ready("scope", "edges")).toMatchObject([{ primaryKey: "contains", fields: { fromclass: "warehouse", toclass: "item" } }]);
  expect(await ready("attributes", "rows")).toMatchObject([{ label: "Identifier", fields: { className: "warehouse", name: "id" } }]);
  expect(await ready("relationships", "rows")).toMatchObject([{ primaryKey: "filtered-contains" }]);
  expect(await ready("ontology", "counts")).toMatchObject({ counts: expect.any(Array) });
  expect(await ready("ontology", "start")).toMatchObject({ node: { primaryKey: "reader", label: "Pilot Reader" } });
  expect(await ready("ontology", "neighbors", { node: { className: "platform:ObjectType", primaryKey: "warehouse" } }))
    .toMatchObject({ node: { primaryKey: "warehouse" }, neighbors: expect.any(Array) });
  expect(await ready("instances", "rows")).toMatchObject({ rows: expect.arrayContaining([
    expect.objectContaining({ className: "platform:ObjectType", primaryKey: "warehouse" }),
  ]) });
  const warehouse = { className: "platform:ObjectType", primaryKey: "warehouse" };
  const item = { className: "platform:ObjectType", primaryKey: "item" };
  expect(await ready("runtime", "neighbors", {}, { node: warehouse })).toMatchObject({ node: { primaryKey: "warehouse" } });
  expect(await ready("ontology", "neighbors", { node: warehouse }, { node: item }))
    .toMatchObject({ node: { primaryKey: "warehouse" } });
  expect(await ready("implicit", "neighbors", { node: warehouse }, { node: item }))
    .toMatchObject({ node: { primaryKey: "warehouse" } });
  expect(await ready("implicitOutput", "neighbors", { node: warehouse }))
    .toMatchObject({ node: { primaryKey: "warehouse" } });
  expect(await read("runtime", "neighbors", { node: warehouse })).toMatchObject({
    status: "error", message: expect.stringContaining("Unknown projection input: node"),
  });
  expect(await read("runtime", "neighbors", {}, { node: null })).toMatchObject({
    status: "error", message: "Missing read parameter: node",
  });
  expect(await read("runtime", "neighbors", {}, { node: warehouse, relationKinds: [] }))
    .toMatchObject({ status: "error", message: expect.stringContaining("relationKinds") });
  expect(await read("runtime", "neighbors", {}, { node: "warehouse" })).toMatchObject({ status: "error" });

  await declareGraphParameters([]);
  const update = await request("PUT", "product-projections/" + runtimeProjectionId, { ...runtimeProjection, revision: 1 });
  expect(update.status).toBe(409);
  expect(await update.json()).toMatchObject({ error: { message: expect.stringContaining("node") } });
});

it("registers and reads an author-named datum through the SDK catalogue wildcard", async () => {
  const original = await readFile(cataloguePath, "utf8");
  const catalogue = appsSdkComponentCatalogSchema.parse(JSON.parse(original));
  await writeFile(cataloguePath, JSON.stringify({
    ...catalogue,
    components: [...catalogue.components, {
      componentId: "Data", module: "@ontomato/sdk/base", exportName: "Data", role: "presentation",
      meaning: "Supplies author-named data to the panel.", ports: { props: [], events: [], slots: [] },
      data: { "*": { results: ["platform:OntologyGraph/Neighbors"], required: false, runtimeParams: ["node", "page"] } },
    }],
  }));

  try {
    const source = { type: { kind: "PlatformObjectType", id: "platform:OntologyType" } };
    const datumName = "nearbyWarehouses";
    const projection = {
      name: "Warehouse neighbors", description: "", visibility: "domain", componentId: "@ontomato/sdk:Data",
      revision: 0, inputs: {}, outputs: {}, config: {},
      data: { [datumName]: { source, read: "neighbors", params: {} } },
    };
    const projectionPath = "product-projections/data-port-pilot";
    const wrongResult = await request("PUT", projectionPath, {
      ...projection, data: { [datumName]: { source, read: "counts", params: {} } },
    });
    expect(wrongResult.status).toBe(400);
    expect(await wrongResult.json()).toMatchObject({
      error: { code: "PANEL_COMPONENT_DATA_RESULT_MISMATCH", message: expect.stringContaining(datumName) },
    });

    const savedProjection = await request("PUT", projectionPath, projection);
    expect(savedProjection.status, await savedProjection.text()).toBe(200);
    const savedPanel = await request("PUT", "product-panels/" + dataPanelId, {
      name: "Warehouse data", description: "", visibility: "domain", revision: 0,
      content: vuePanelContent("data"),
      manifest: { state: {}, members: { data: { target: { projectionId: "data-port-pilot" } } } },
    });
    expect(savedPanel.status, await savedPanel.text()).toBe(200);

    const read = async (runtimeParams: object) => {
      const response = await request("POST", "product-panels/read", {
        source: { kind: "registered", applicationId: "ontology-pilot", useId: "data" },
        memberPath: [{ member: "data" }], dataName: datumName, inputs: {}, runtimeParams,
      });
      expect(response.status).toBe(200);
      return productPanelReadResponseSchema.parse(await response.json());
    };
    const node = { className: "platform:ObjectType", primaryKey: "warehouse" };
    expect(await read({ node })).toMatchObject({ status: "ready", value: { node: { primaryKey: "warehouse" } } });
    expect(await read({ node, page: { number: 1, size: 10 } })).toMatchObject({
      status: "error", message: expect.stringContaining("parameter 'page'"),
    });
    expect(await read({ node, relationKinds: [] })).toMatchObject({
      status: "error", message: expect.stringContaining("parameter 'relationKinds'"),
    });
  } finally {
    await writeFile(cataloguePath, original);
  }
});

it("reads agent settings and reference options with the panel viewer", async () => {
  const type = (id: string, read: string, params = {}) => ({
    source: { type: { kind: "PlatformObjectType", id } }, read, params,
  });
  const object = (read: string) => ({ source: { object: { input: "agent" } }, read, params: {} });
  const picker = (id: string, inputs = {}, params = {}) => ({
    componentId: "@ontomato/sdk:ReferencePicker",
    inputs: { values: { kind: "json" }, ...inputs },
    data: { options: type(id, "options", params), selected: type(id, "resolve", { values: { input: "values" } }) },
  });
  const agentType = { agent: { kind: "object", objectType: "platform:AgentDefinition" } };
  const written: Record<string, { componentId: string; inputs?: object; data: object; operations?: object }> = {
    agents: { componentId: "@ontomato/sdk:ObjectList", data: { rows: type("platform:AgentDefinition", "list") } },
    summary: { componentId: "@ontomato/sdk:ObjectSummary", inputs: agentType, data: { record: object("record") } },
    definition: { componentId: "@ontomato/sdk:ObjectForm", inputs: agentType,
      data: { form: object("form"), createForm: type("platform:AgentDefinition", "createForm") },
      operations: {
        save: { operation: { kind: "PlatformOperation", id: "platform:AgentDefinition.save" }, target: { input: "agent" } },
        remove: { operation: { kind: "PlatformOperation", id: "agents.delete" }, target: { input: "agent" } },
      },
    },
    models: picker("platform:ModelOption"),
    tools: picker("platform:ExternalMcpService"),
    users: picker("platform:User", { keyword: { kind: "scalar", type: "string" }, page: { kind: "json" } },
      { keyword: { input: "keyword" }, page: { input: "page" } }),
    skills: {
      ...picker("platform:Skill"),
      data: {
        options: type("platform:Skill", "options", { agentTarget: { literal: agentId } }),
        selected: type("platform:Skill", "resolve", { agentTarget: { literal: agentId }, values: { input: "values" } }),
      },
    },
    draftSkills: {
      ...picker("platform:Skill"),
      data: {
        options: type("platform:Skill", "options", { agentTarget: { literal: "draft" } }),
      },
    },

  };
  const members: Record<string, { target: { projectionId: string }; inputs?: object }> = {};
  for (const [key, projection] of Object.entries(written)) {
    const projectionId = "agent-settings-" + key;
    const saved = await request("PUT", "product-projections/" + projectionId, {
      name: key, description: "", visibility: "domain", revision: 0, inputs: {}, outputs: {}, config: {}, ...projection,
    });
    expect(saved.status, await saved.text()).toBe(200);
    members[key] = { target: { projectionId }, ...(key === "definition" && { inputs: { agent: { state: "selectedAgent" } } }) };
  }
  const saved = await request("PUT", "product-panels/" + agentPanelId, {
    name: "Agent settings", description: "", visibility: "domain", revision: 0,
    content: vuePanelContent(...Object.keys(members)),
    manifest: { state: { selectedAgent: { type: agentType.agent, default: null } }, members },
  });
  expect(saved.status, await saved.text()).toBe(200);
  const read = async (member: string, dataName: string, inputs: object = {}) => {
    const response = await request("POST", "product-panels/read", {
      source: { kind: "registered", applicationId: "agent-settings", useId: "settings" },
      memberPath: [{ member }], dataName, inputs,
    });
    expect(response.status).toBe(200);
    return productPanelReadResponseSchema.parse(await response.json());
  };
  const ready = async (...args: Parameters<typeof read>) => {
    const reply = await read(...args);
    expect(reply, args.join("/")).toMatchObject({ status: "ready" });
    if (reply.status !== "ready") throw new Error(reply.status);
    return reply.value;
  };
  const agent = { className: "platform:AgentDefinition", primaryKey: agentId };
  const describeSave = async (inputs: object) => (await request("POST", "product-panels/read", {
    source: { kind: "registered", applicationId: "agent-settings", useId: "settings" },
    memberPath: [{ member: "definition" }], operations: true, inputs,
  })).json();
  expect(await describeSave({ agent })).toMatchObject({
    status: "ready", value: {
      save: { kind: "form.save", target: { source: "input", input: "agent" } },
      remove: { handlerRef: "agents.delete", kind: "action", target: { source: "input", input: "agent" } },
    },
  });
  expect(await describeSave({ agent: null })).toMatchObject({
    status: "ready", value: { save: { kind: "form.save", target: { source: "draft", slot: "definition" } } },
  });
  const disabled = { primaryKey: agentId, label: "Inventory analyst",
    fields: { name: "Inventory analyst", description: "Inventory summary", icon: "", agentTitle: ["Inventory analyst", ""], enabled: "Disabled", enabledValue: false, delegationProviderId: "workbench", delegationAgentId: agentId, category: "Custom", applicationName: "智能体平台" }, tones: { enabled: "default" } };
  expect(await ready("agents", "rows")).toEqual(expect.arrayContaining([
    expect.objectContaining(disabled),
    expect.objectContaining({ primaryKey: RETRIEVAL_AGENT_ID, outputs: expect.objectContaining({ canEdit: false }) }),
  ]));
  expect(await ready("summary", "record", { agent })).toMatchObject({
    ...disabled, fieldLabels: { description: "Description", enabled: "Enabled", category: "Category", applicationName: "Application" },
  });
  const setEnabled = (enabled: boolean) => state.pool!.query(
    `UPDATE "${state.schema}".assistant_agents SET enabled=$2 WHERE id=$1`, [agentId, enabled],
  );
  await setEnabled(true);
  try {
    const enabled = { ...disabled, fields: { ...disabled.fields, enabled: "Enabled", enabledValue: true }, tones: { enabled: "success" } };
    expect(await ready("agents", "rows")).toContainEqual(expect.objectContaining(enabled));
    expect(await ready("summary", "record", { agent })).toMatchObject(enabled);
  } finally {
    await setEnabled(false);
  }
  const form = panelFormDescriptionSchema.parse(await ready("definition", "form", { agent }));
  const createForm = panelFormDescriptionSchema.parse(await ready("definition", "createForm"));
  for (const answer of [form, createForm]) {
    for (const path of ["/skills", "/enabledMcpServiceIds"]) {
      expect(answer.fields.find(field => field.path === path)?.required).toBe(false);
    }
  }
  expect(form.values).toMatchObject({ name: "Inventory analyst", enabled: false, skills: [] });
  expect(form.fields.find(field => field.path === "/executionUserId")?.readOnly).toBe(true);
  expect(panelFormDescriptionSchema.parse(await ready("definition", "createForm")).values).toMatchObject({
    name: "", enabled: true, modelSelection: { modelId: null }, skills: [], publicationAccess: { kind: "private" },
  });
  // The empty choice, following the domain's default model, comes first (原页面对照《智能体设置》, f3468a825).
  expect(panelOptionListSchema.parse(await ready("models", "options")).options.map(option => option.value)).toEqual([null, "demo-chat"]);
  const models = panelOptionListSchema.parse(await ready("models", "selected", { values: ["missing", "demo-chat", null] }));
  expect(models.options.map(option => option.value)).toEqual(["missing", "demo-chat", null]);
  expect(models.options[0]?.unavailable?.reason).toEqual(expect.any(String));
  const service = { primaryKey: mcpServiceId, value: mcpServiceId, label: "Inventory tools" };
  expect(panelOptionListSchema.parse(await ready("tools", "options")).options).toEqual([service]);
  const unavailableId = randomUUID();
  expect(panelOptionListSchema.parse(await ready("tools", "selected", { values: [unavailableId, mcpServiceId, mcpServiceId] })).options)
    .toEqual([
      { primaryKey: unavailableId, value: unavailableId, label: unavailableId, unavailable: { reason: "This option is no longer available." } },
      service, service,
    ]);
  const users = panelOptionListSchema.parse(await ready("users", "options", { keyword: "Ada", page: { number: 2, size: 5 } }));
  expect(users).toEqual({ options: [{ primaryKey: "ada", value: "ada", label: "Ada" }] });
  expect(panelOptionListSchema.parse(await ready("users", "selected", { values: ["former", null] })).options).toMatchObject([
    { primaryKey: "former", value: "former", label: "Former reader", unavailable: { reason: expect.stringMatching(/\S/u) } },
    { primaryKey: "@default", value: null },
  ]);
  const governance = { namespace: { kind: "provider", provider: "ontology" }, name: "knowledge-governance" };
  const missing = { namespace: { kind: "domain", domainId: "elsewhere" }, name: "private-skill" };
  expect(panelOptionListSchema.parse(await ready("skills", "options")).options).toContainEqual(expect.objectContaining({
    value: governance, label: "知识治理",
  }));
  const skills = panelOptionListSchema.parse(await ready("skills", "selected", { values: [missing, governance, missing] })).options;
  expect(skills.map(option => option.value)).toEqual([missing, governance, missing]);
  expect(skills[0]).toMatchObject({ label: "技能不可用", unavailable: { reason: "你无法使用此技能。" } });
  expect(skills[0]).toEqual(skills[2]);
  expect(panelOptionListSchema.parse(await ready("draftSkills", "options")).options).toContainEqual(expect.objectContaining({
    value: governance,
  }));

  const partial = await request("POST", "panel-operations/intents", {
    applicationId: "agent-settings", useId: "settings", operationId: "definition.save",
    call: {
      target: { kind: "object", objectType: "platform:AgentDefinition", primaryKey: agentId },
      input: { values: { name: "Renamed analyst", description: "Stale form text" }, submittedFields: ["/name"] },
    },
  });
  expect(partial.status, await partial.clone().text()).toBe(200);
  const { intentId } = await partial.json();
  const dispatched = await request("POST", `panel-operations/intents/${intentId}/dispatch`, {});
  expect(dispatched.status, await dispatched.clone().text()).toBe(200);
  expect(await dispatched.json()).toMatchObject({
    kind: "dispatched", outcome: { kind: "success", data: { name: "Renamed analyst", description: "Inventory summary" } },
  });
  const { rows } = await state.pool!.query(
    `SELECT name, description, enabled, system_prompt, skills FROM "${state.schema}".assistant_agents WHERE id=$1`, [agentId],
  );
  expect(rows).toEqual([{
    name: "Renamed analyst", description: "Inventory summary", enabled: false, system_prompt: "Read inventory", skills: [],
  }]);

  state.allowAgentCreation = false;
  expect(await read("definition", "createForm")).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(await read("draftSkills", "options")).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(await ready("agents", "rows")).toContainEqual(expect.objectContaining({ primaryKey: agentId }));
  state.allowAgentEdits = false;
  const readOnlyForm = panelFormDescriptionSchema.parse(await ready("definition", "form", { agent }));
  expect(readOnlyForm.fields.find(field => field.path === "/name")?.readOnly).toBe(true);
  expect(await read("skills", "options")).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  expect(await read("skills", "selected", { values: [missing] })).toEqual({ status: "forbidden", reason: expect.stringMatching(/\S/u) });
  state.allowAgentEdits = true;
});

async function ownerReadPanel(
  family: string, projections: Record<string, object>, state = {},
  wiring: Record<string, object> = {},
) {
  const members: Record<string, object> = {};
  for (const [name, projection] of Object.entries(projections)) {
    const projectionId = `${family}-${name}`;
    const response = await request("PUT", "product-projections/" + projectionId, {
      name, description: "", visibility: "domain", revision: 0, inputs: {}, outputs: {}, config: {}, ...projection,
    });
    expect(response.status, await response.text()).toBe(200);
    members[name] = { target: { projectionId }, ...wiring[name] };
  }
  const response = await request("PUT", "product-panels/panel-" + family, {
    name: family, description: "", visibility: "domain", revision: 0,
    content: vuePanelContent(...Object.keys(members)),
    manifest: { state, members },
  });
  expect(response.status, await response.text()).toBe(200);
  return async (member: string, dataName: string, inputs: object = {}) => {
    const read = await request("POST", "product-panels/read", {
      source: { kind: "registered", applicationId: family, useId: "data" },
      memberPath: [{ member }], dataName, inputs,
    });
    expect(read.status).toBe(200);
    return productPanelReadResponseSchema.parse(await read.json());
  };
}

it("reads the metric and function catalogues, a definition and its forms with the panel viewer", async () => {
  for (const { objectType, definition } of catalogueOwners) {
    const type = { kind: "PlatformObjectType", id: objectType };
    const search = definition.name.slice(0, 4);
    const size = 10;
    const identity = { tk: "pilot-reader", language: "zh-CN" };
    const selected = (primaryKey: string) => ({ object: { literal: { className: objectType, primaryKey } } });
    const read = await ownerReadPanel(`owner-${objectType.slice("platform:".length).toLowerCase()}`, {
      list: { componentId: "@ontomato/sdk:ObjectList", data: { rows: {
        source: { type }, read: "query", params: { search: { literal: search }, size: { literal: size } },
      } } },
      summary: { componentId: "@ontomato/sdk:ObjectSummary", data: {
        record: { source: selected(definition.id), read: "record", params: {} },
      } },
      missing: { componentId: "@ontomato/sdk:ObjectSummary", data: {
        record: { source: selected("gone"), read: "record", params: {} },
      } },
      definition: { componentId: "@ontomato/sdk:ObjectForm", data: { form: {
        source: selected(definition.id), read: "form",
        params: { values: { literal: { name: "Draft" } }, changedField: { literal: "/name" } },
      } } },
      create: { componentId: "@ontomato/sdk:ObjectForm", data: { form: { source: { type }, read: "createForm", params: {} } } },
    });
    expect(await read("list", "rows")).toMatchObject({
      status: "ready", value: { rows: [{ primaryKey: definition.id, label: definition.name }], total: 1 },
    });
    expect(lastCatalogueRead).toEqual({ call: { type: objectType, name: "query", parameters: { search, size } }, ...identity });
    expect(await read("summary", "record")).toMatchObject({ status: "ready", value: { primaryKey: definition.id } });
    expect(lastCatalogueRead).toEqual({
      call: { type: objectType, name: "record", parameters: { primaryKey: definition.id } }, ...identity,
    });
    expect(await read("missing", "record")).toEqual({ status: "error", message: "Definition not found" });
    expect(await read("definition", "form")).toMatchObject({ status: "ready", value: { values: { name: "Draft" }, errors: [] } });
    expect(await read("create", "form")).toMatchObject({ status: "ready", value: { values: { name: "" } } });
  }
});

it("reads the SDK component catalogue, record, detail tables, and definition from the installed SDK release", async () => {
  const componentType = "platform:SDKComponent";
  const typeSource = { type: { kind: "PlatformObjectType", id: componentType } };
  const read = await ownerReadPanel("sdk-components", {
    components: {
      componentId: "@ontomato/sdk:PanelData",
      inputs: {
        search: { kind: "scalar", type: "string" },
        component: { kind: "object", objectType: componentType },
      },
      data: {
        matches: {
          source: typeSource,
          read: "catalogue",
          params: { search: { input: "search" } },
        },
        definition: { source: { object: { input: "component" } }, read: "definition", params: {} },
        record: { source: { object: { input: "component" } }, read: "record", params: {} },
        dataRows: { source: { object: { input: "component" } }, read: "dataRows", params: {} },
        configRows: { source: { object: { input: "component" } }, read: "configRows", params: {} },
        inputRows: { source: { object: { input: "component" } }, read: "inputRows", params: {} },
        outputRows: { source: { object: { input: "component" } }, read: "outputRows", params: {} },
        operationRows: { source: { object: { input: "component" } }, read: "operationRows", params: {} },
      },
    },
  });
  const catalogue = appsSdkComponentCatalogSchema.parse(JSON.parse(await readFile(cataloguePath, "utf8")));
  const summary = catalogue.components.find(component => component.componentId === "ObjectSummary")!;
  expect(await read("components", "matches", { search: "oBJECTsUMMARY" })).toEqual({
    status: "ready", value: [{
      primaryKey: "@ontomato/sdk:ObjectSummary", label: "ObjectSummary",
      fields: { package: "@ontomato/sdk", role: "Presentation", panelUsable: "Panel-usable", group: "Details" },
      tags: { bindsElement: summary.bindsElement },
      tones: { role: "default", panelUsable: "success" },
      fieldLabels: {
        package: "SDK package",
        role: "Role",
        panelUsable: "Availability",
        group: "Purpose group",
        bindsElement: "Applicable object types",
      },
    }],
  });
  expect(await read("components", "matches", { search: "light or dark theme" })).toMatchObject({
    status: "ready", value: expect.arrayContaining([expect.objectContaining({ primaryKey: "@ontomato/sdk:MarkdownView" })]),
  });
  expect(await read("components", "matches", { search: "no-matching-component-9f82" })).toEqual({ status: "empty" });
  const component = { className: componentType, primaryKey: "@ontomato/sdk:ObjectSummary" };
  const definition = await read("components", "definition", { component });
  expect(definition.status).toBe("ready");
  if (definition.status !== "ready") throw new Error(definition.status);
  expect(appsSdkComponentCatalogEntrySchema.parse(definition.value)).toEqual(summary);
  expect(await read("components", "record", { component })).toMatchObject({
    status: "ready",
    value: {
      primaryKey: "@ontomato/sdk:ObjectSummary",
      className: componentType,
      label: "ObjectSummary",
      subtitle: "@ontomato/sdk",
      fields: {
        componentId: "ObjectSummary",
        package: "@ontomato/sdk",
        module: summary.module,
        exportName: summary.exportName,
        role: "Presentation",
        meaning: summary.meaning,
      },
      tags: { bindsElement: summary.bindsElement },
    },
  });
  expect(await read("components", "dataRows", { component })).toMatchObject({
    status: "ready",
    value: [expect.objectContaining({ primaryKey: "record", label: "record", fields: { required: "Yes" } })],
  });
  expect(await read("components", "configRows", { component })).toEqual({ status: "empty" });
  expect(await read("components", "outputRows", { component })).toMatchObject({
    status: "ready",
    value: [
      expect.objectContaining({ primaryKey: "readOnlyOutput:label", label: "label" }),
      expect.objectContaining({ primaryKey: "readOnlyOutput:status", label: "status" }),
    ],
  });
  expect(await read("components", "operationRows", { component })).toEqual({ status: "empty" });
  expect(await read("components", "definition", { component: { ...component, primaryKey: "@ontomato/sdk:Missing" } })).toMatchObject({
    status: "error", message: "SDK component '@ontomato/sdk:Missing' is not in the current release.",
  });
});

it("dispatches the action catalog's reads and both operation descriptions", async () => {
  const action = { className: "platform:Action", primaryKey: "review" };
  const actionType = { kind: "object", objectType: action.className };
  const selected = { object: { literal: action } };
  const operation = (id: string) => ({
    componentId: "@ontomato/sdk:OperationButton", inputs: { action: actionType },
    data: {}, operations: { change: { operation: { kind: "PlatformOperation", id }, target: { input: "action" } } },
  });
  const read = await ownerReadPanel("owner-actions", {
    list: { componentId: "@ontomato/sdk:ObjectList", data: {
      rows: { source: { type: { kind: "PlatformObjectType", id: action.className } }, read: "list", params: {} },
    } },
    summary: { componentId: "@ontomato/sdk:ObjectSummary", data: { record: { source: selected, read: "record", params: {} } } },
    definition: { componentId: "@ontomato/sdk:ObjectForm", data: {
      form: { source: selected, read: "form", params: {
        values: { literal: { name: "Draft review" } }, changedField: { literal: "/name" },
      } },
    } },
    create: { componentId: "@ontomato/sdk:ObjectForm", data: {
      createForm: { source: { type: { kind: "PlatformObjectType", id: action.className } }, read: "createForm", params: {
        values: { literal: { name: "New review" } }, changedField: { literal: null },
      } },
    } },
    explained: { componentId: "@ontomato/sdk:PanelData", data: {
      definition: { source: selected, read: "definition", params: {} },
      explanation: { source: selected, read: "explanation", params: {} },
    } },
    status: operation("actions.setStatus"),
    remove: operation("actions.delete"),
  }, { selected: { type: actionType, default: null } }, {
    status: { inputs: { action: { state: "selected" } } },
    remove: { inputs: { action: { state: "selected" } } },
  });
  expect(await read("list", "rows")).toMatchObject({ status: "ready", value: [{ primaryKey: "review", label: "Review" }] });
  expect(await read("summary", "record")).toMatchObject({ status: "ready", value: { fields: { status: "Published" } } });
  expect(await read("definition", "form")).toMatchObject({ status: "ready", value: { values: { name: "Draft review" }, errors: [] } });
  expect(await read("create", "createForm")).toMatchObject({
    status: "ready", value: { values: { name: "New review" } },
  });
  expect(await read("explained", "definition")).toMatchObject({
    status: "ready", value: { source: "DERIVED", effects: [{ kind: "UPDATE_OBJECT", kindLabel: "更新对象" }], affects: ["Order"] },
  });
  expect(await read("explained", "explanation")).toEqual({
    status: "ready", value: {
      code: "# ontomato-python:2", codeHash: "c".repeat(64), explanationVersion: 3,
      codeSegments: [{
        id: "s1", kind: "TRY_CATCH", kindLabel: "异常捕获", title: "Guarded update", codeRange: { start: 1, end: 6 },
        trySegs: [{ id: "s2", kind: "UPDATE_OBJECT", kindLabel: "更新对象", title: "Approve", codeRange: { start: 2, end: 3 } }],
      }],
    },
  });
  const readOperations = async (member: string, selectedAction = action) => (await request("POST", "product-panels/read", {
    source: { kind: "registered", applicationId: "owner-actions", useId: "data" },
    memberPath: [{ member }], operations: true, inputs: { action: selectedAction },
  })).json();
  expect(await readOperations("status")).toMatchObject({
    status: "ready", value: { change: {
      handlerRef: "actions.setStatus", batch: true,
      inputSchema: { properties: { status: {
        title: actionStatusTitle,
        oneOf: actionStatusOptions.map(option => ({ const: option.value, title: option.label })),
      } } },
    } },
  });
  const ordinaryDelete = await readOperations("remove");
  expect(ordinaryDelete).toMatchObject({
    status: "ready", value: { change: { handlerRef: "actions.delete", inspectImpact: { handlerRef: "actions.delete.inspect-impact" } } },
  });
  expect(ordinaryDelete.value.change).not.toHaveProperty("unavailable");
  expect(await readOperations("remove", { ...action, primaryKey: "system-review" })).toMatchObject({
    status: "ready", value: { change: { handlerRef: "actions.delete", unavailable: { reason: "系统自带动作不能删除" } } },
  });
});

/*
 * The metric trials read an unsaved definition. The owner says only that they read a draft; the placing panel names the
 * form member that holds it, under any key, and a panel that leaves it out is refused when it is saved. The buttons show
 * the owner's names for the trials, never the name the projection was filed under.
 */
it("describes the metric trials by the owner's names and takes their draft from the form member the panel names", async () => {
  const metric = { kind: "object", objectType: METRIC_VIEW };
  const projections = {
    metricEditor: {
      componentId: "@ontomato/sdk:ObjectForm", inputs: { target: metric },
      data: {
        form: { source: { object: { input: "target" } }, read: "form", params: {} },
        createForm: { source: { type: { kind: "PlatformObjectType", id: METRIC_VIEW } }, read: "createForm", params: {} },
      },
    },
    trials: {
      name: "Metric trial runner", componentId: "@ontomato/sdk:OperationButton",
      operations: {
        test: { operation: { kind: "PlatformOperation", id: TEST_METRIC_VIEW } },
        testExecute: { operation: { kind: "PlatformOperation", id: TEST_EXECUTE_METRIC_VIEW } },
      },
    },
  };
  for (const [key, projection] of Object.entries(projections)) {
    const response = await request("PUT", "product-projections/owner-metric-trials-" + key, {
      name: key, description: "", visibility: "domain", revision: 0, inputs: {}, outputs: {}, config: {}, data: {}, ...projection,
    }, "en");
    expect(response.status, await response.text()).toBe(200);
  }
  const panel = (trials: object) => ({
    name: "Metric trials", description: "", visibility: "domain", revision: 0,
    content: vuePanelContent("metricEditor", "trials"),
    manifest: { state: {}, members: {
      metricEditor: { target: { projectionId: "owner-metric-trials-metricEditor" } },
      trials: { target: { projectionId: "owner-metric-trials-trials" }, ...trials },
    } },
  });

  const unbound = await request("PUT", "product-panels/panel-owner-metric-trials", panel({}), "en");
  const refusal = await unbound.text();
  expect(unbound.status, refusal).toBe(400);
  expect(refusal).toContain("trials");
  expect(refusal).toContain("operation 'test' must declare a form member in readOperationInputs.test.draft.slot");

  const draft = { draft: { slot: "metricEditor" }, parameters: { fields: {} } };
  const saved = await request("PUT", "product-panels/panel-owner-metric-trials",
    panel({ readOperationInputs: { test: draft, testExecute: draft } }), "en");
  expect(saved.status, await saved.text()).toBe(200);
  const described = await request("POST", "product-panels/read", {
    source: { kind: "registered", applicationId: "owner-metric-trials", useId: "data" },
    memberPath: [{ member: "trials" }], operations: true, inputs: {},
  }, "en");
  expect(await described.json()).toEqual({ status: "ready", value: {
    test: expect.objectContaining({ handlerRef: TEST_METRIC_VIEW, label: "Test", target: { source: "draft", slot: "metricEditor" } }),
    testExecute: expect.objectContaining({
      handlerRef: TEST_EXECUTE_METRIC_VIEW, label: "Test and return JSON", target: { source: "draft", slot: "metricEditor" },
    }),
  } });
});

/*
 * The function delete says why it is unavailable before anyone tries it: the owner's own deletion rule, read for the
 * function the panel holds now and in the reader's language. A function the owner would delete carries no reason.
 */
it("describes the function delete with the owner's reason it is unavailable, in the reader's language", async () => {
  await ownerReadPanel("owner-function-delete", {
    remove: {
      componentId: "@ontomato/sdk:OperationButton", inputs: { function: { kind: "object", objectType: FUNCTION } }, data: {},
      operations: { remove: { operation: { kind: "PlatformOperation", id: DELETE_FUNCTION }, target: { input: "function" } } },
    },
  }, { selected: { type: { kind: "object", objectType: FUNCTION }, default: null } }, {
    remove: { inputs: { function: { state: "selected" } } },
  });
  const described = async (primaryKey: string) => (await request("POST", "product-panels/read", {
    source: { kind: "registered", applicationId: "owner-function-delete", useId: "data" },
    memberPath: [{ member: "remove" }], operations: true, inputs: { function: { className: FUNCTION, primaryKey } },
  })).json();
  expect(await described("function-pilot")).toMatchObject({ status: "ready", value: {
    remove: { handlerRef: DELETE_FUNCTION, unavailable: { reason: "被指标引用的函数不能修改或删除" } },
  } });
  const free = await described("function-free");
  expect(free).toMatchObject({ status: "ready", value: { remove: { handlerRef: DELETE_FUNCTION } } });
  expect(free.value.remove).not.toHaveProperty("unavailable");
});

/** Reads a MetricView result through a registered projection whose SDK component this fixture declares as its consumer. */
async function withMetricProjection(
  family: string, projection: { inputs: object; params: object },
  check: (read: (inputs: object) => Promise<ReturnType<typeof productPanelReadResponseSchema.parse>>) => Promise<void>,
) {
  const installed = await readFile(cataloguePath, "utf8");
  const catalogue = appsSdkComponentCatalogSchema.parse(JSON.parse(installed));
  await writeFile(cataloguePath, JSON.stringify({
    ...catalogue, components: catalogue.components.map(component => component.componentId === "MetricViewData"
      ? { ...component, data: { result: { results: ["platform:MetricView/Output"], required: true } } } : component),
  }));
  try {
    const read = await ownerReadPanel(family, {
      metric: {
        componentId: "@ontomato/sdk:MetricViewData", inputs: projection.inputs,
        data: { result: {
          source: { object: { literal: { className: "platform:MetricView", primaryKey: "metric-pilot" } } },
          read: "result", params: projection.params,
        } },
      },
    });
    await check(inputs => read("metric", "result", inputs));
  } finally {
    await writeFile(cataloguePath, installed);
  }
}

it("passes named metric parameters to the owner and reports untruncated zero rows as empty", async () => {
  await withMetricProjection("owner-metric", {
    inputs: { year: { kind: "scalar", type: "number" } },
    params: { customer: { literal: { className: "person", primaryKey: "p1" } }, year: { input: "year" } },
  }, async read => {
    expect(await read({ year: 2026 })).toMatchObject({ status: "ready", value: { rows: [{ value: 15 }] } });
    expect(await read({ year: 2023 })).toEqual({ status: "empty" });
  });
});

it("gives a metric parameter the chosen object's key and keeps the owner's truncation and refusals", async () => {
  await withMetricProjection("owner-metric-outcomes", {
    inputs: { customer: { kind: "object", objectType: "person" }, year: { kind: "scalar", type: "number" } },
    params: { customer: { input: "customer" }, year: { input: "year" } },
  }, async read => {
    const customer = { className: "person", primaryKey: "p1" };
    // A partial result is still the owner's answer, with its hint, even when the processed part has no rows.
    expect(await read({ customer, year: 2024 })).toEqual({
      status: "ready", value: { columns, rows: [{ value: 15 }], truncation: metricTruncation, sourceObjectTypes: [] }, sourceObjectTypes: [],
    });
    expect(await read({ customer, year: 2025 })).toEqual({
      status: "ready", value: { columns, rows: [], truncation: metricTruncation, sourceObjectTypes: [] }, sourceObjectTypes: [],
    });
    for (const [year, { status, message }] of Object.entries(metricRefusals))
      expect(await read({ customer, year: Number(year) }))
        .toEqual(status === 403 ? { status: "forbidden", reason: message } : { status: "error", message });
  });
});

it("reads a customer type and a relationship by the registered source identity", async () => {
  const person = { className: "person", primaryKey: "p1" };
  const read = await ownerReadPanel("owner-customer", {
    rows: { componentId: "@ontomato/sdk:ObjectList", data: { rows: {
      source: { type: { kind: "ObjectType", id: "person" } }, read: "query",
      params: { search: { literal: "Ali" }, page: { literal: { number: 2, size: 3 } } },
    } } },
    detail: { componentId: "@ontomato/sdk:ObjectSummary", data: { record: {
      source: { object: { literal: person } }, read: "record", params: {},
    } } },
    relations: { componentId: "@ontomato/sdk:ObjectRelations", data: { neighbors: {
      source: { type: { kind: "Relationship", id: "person_to_org" } }, read: "neighbors",
      params: { node: { literal: person }, limit: { literal: 10 } },
    } } },
  });
  expect(await read("rows", "rows")).toMatchObject({ status: "ready", value: { rows: [{ label: "Alice" }], total: 12 } });
  expect(await read("detail", "record")).toMatchObject({ status: "ready", value: { primaryKey: "p1", label: "Alice" } });
  expect(await read("relations", "neighbors")).toMatchObject({
    status: "ready", value: { neighbors: [{ primaryKey: "org1", label: "Example Org" }] },
  });
});
