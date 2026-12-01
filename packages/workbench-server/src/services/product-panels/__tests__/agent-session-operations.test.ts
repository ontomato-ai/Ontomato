import { createServer, type Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { AGENT_EXECUTION_HEADER } from "@ontomato/contracts/agent-runtime-business-callbacks";
import { EXECUTION_CONTEXT_HEADER, PREVIEW_CONVERSATION_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN, previewExecutionContextHeader } from "@ontomato/contracts/execution-context";
import { AGENT_DEFINITION, AGENT_SESSION, DASHBOARD, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { agentInputSchema } from "@ontomato/contracts/agent-channel";
import { agentHostSendRequestSchema } from "@ontomato/contracts/agent-host";
import type { RuntimeRunSnapshot } from "@ontomato/contracts/agent-runtime";
import { codeLimitsSchema } from "@ontomato/contracts/agent-runtime-code";
import { SESSION_FILE_MAX_BYTES } from "@ontomato/contracts/session-file";
import {
  panelHumanOperationPreparationSchema, panelOperationIntentSchema, panelOperationOutcomeSchema,
  type PanelAgentRunRef, type PanelOperationIntent,
} from "@ontomato/contracts/panel-agent";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { installWorkbenchIdentity } from "../../../identity/installed";
import type { WorkbenchIdentity } from "../../../identity/types";
import { RuntimeClient } from "../../../infrastructure/agent-runtime/client";
import { HttpError } from "../../../utils/errors";
import type { AuthenticatedRequest } from "../../../utils/request-identity";
import { assistantStore, type AgentRow, type SessionRow } from "../../assistant/store";
import { panelUploadStore } from "../upload-store";

const mocks = vi.hoisted(() => ({
  query: vi.fn(), entry: vi.fn(), panel: vi.fn(), placement: vi.fn(), requireObject: vi.fn(), caller: vi.fn(),
  workspace: vi.fn(),
}));
vi.mock("../../../infrastructure/postgres", async original => ({
  ...await original<typeof import("../../../infrastructure/postgres")>(),
  getPostgresPool: () => ({ query: mocks.query }),
  qualifiedTable: (name: string) => name,
}));
vi.mock("../application-use", async original => ({
  ...await original<typeof import("../application-use")>(), requirePanelUseEntry: mocks.entry,
}));
vi.mock("../current", async original => ({
  ...await original<typeof import("../current")>(), readCurrentPanelRecord: mocks.panel, requireDirectPanelMember: mocks.placement,
}));
vi.mock("../../product-governance/authorization", async original => ({
  ...await original<typeof import("../../product-governance/authorization")>(), requireObject: mocks.requireObject,
}));
vi.mock("../../agent-host/caller", async original => ({
  ...await original<typeof import("../../agent-host/caller")>(), openAgentCaller: mocks.caller,
}));
vi.mock("../../app-builder/project-service", async original => ({
  ...await original<typeof import("../../app-builder/project-service")>(), ensureMaterializedWorkspace: mocks.workspace,
}));

const id = (suffix: number) => "11111111-1111-4111-8111-" + String(suffix).padStart(12, "0");
const sessionId = id(1), foreignSessionId = id(2), agentId = id(3), runId = id(4);
const messageId = id(5), questionId = id(6), viewId = id(7);
const workspaceId = id(10);
const owner = { domainId: "test-domain", userId: "alice" };
const token = "human-test-token";
const actor = { id: id(8), domainId: owner.domainId };
const target = { kind: "object", objectType: AGENT_SESSION, primaryKey: sessionId };
const createTarget = { kind: "object", objectType: AGENT_DEFINITION, primaryKey: agentId };
const use = { id: "chat", panelId: "chat-panel", path: "/applications/app/chat", pageKey: "chat", names: { en: "Chat" } };
const ref = { applicationId: "app", useId: use.id };
const operationIds = { diagnoseTurn: "agentSessions.diagnoseTurn", send: "agentSessions.send", cancel: "agentSessions.cancel", answer: "agentSessions.answer" } as const;
const reportOperationIds = {
  stageFile: "agentSessions.stageFile",
  downloadReportPdf: "agentSessions.downloadReportPdf",
  createReportDashboard: "agentSessions.createReportDashboard",
} as const;
const createOperationId = "agents.createSession";
const pageSkillContext = {
  ...ref, entryKey: use.id, panelId: use.panelId, path: use.path, pageKey: use.pageKey,
  memberPath: [{ member: "chat" }],
};
const presentationBinding = { viewId };
const intents = new Map<string, PanelOperationIntent>();
const sessions = new Map<string, SessionRow>();
const time = new Date("2026-11-29T00:00:00.000Z");
const agent: AgentRow = {
  id: agentId, domain_id: owner.domainId, owner_id: owner.userId, execution_user_id: null,
  enabled: true, kind: "custom", name: "Chat agent", description: "", icon: null, system_prompt: null,
  model_selection: { modelId: null }, skills: [], class_names: [], enabled_mcp_service_ids: [],
  sort_order: 0, application_id: "agents",
};
const runtimeSendBodySchema = agentHostSendRequestSchema.innerType().pick({ replyTo: true, selectedOption: true })
  .extend({ input: agentInputSchema }).strip();
let server: Server;
let origin: string;
let confirmBeforeExecute: boolean;
let runtimeRequest: MockInstance<Parameters<RuntimeClient["request"]>, ReturnType<RuntimeClient["request"]>>;

function runningSnapshot(sessionKey: string): RuntimeRunSnapshot {
  const session = { providerId: "workbench", sessionId: sessionKey };
  return {
    run: {
      id: runId, sessionId: sessionKey, status: "running", domainId: owner.domainId, correlationId: runId,
      language: "en", createdAt: time.toISOString(), finishedAt: null, stopReason: null, errorMessage: null,
      answerMessageId: null, workspaceCommit: null, resolvedSkills: [],
      channel: {
        agent: { providerId: "workbench", agentId }, actor, authority: { classNames: [], executionKind: "live" },
        requestedBy: null, root: { session, runId }, userRecipient: { session, actor },
      },
      definition: {
        systemPrompt: "", modelId: null, skills: [], sandbox: { limits: codeLimitsSchema.parse({}) }, externalMcp: [],
      },
    },
    cursor: { runId, streamId: id(12), seq: 0 },
    messages: [], pendingQuestions: [], pendingMessages: [], toolExecutions: [], artifacts: [],
  };
}

function unexpectedIdentityCall(): never {
  throw new Error("Unexpected identity operation");
}

beforeAll(async () => {
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  const identity: WorkbenchIdentity = {
    authenticate(req, res, next) {
      if (req.header("tk") !== token) return void res.sendStatus(401);
      Object.assign(req, {
        ...owner, userName: "Alice", roles: [], token, apiKey: req.header("X-API-Key") ?? "", locale: "en",
      } satisfies Pick<AuthenticatedRequest, "domainId" | "userId" | "userName" | "roles" | "token" | "apiKey" | "locale">);
      next();
    },
    requireDomainId({ domainId }) {
      if (!domainId) throw new HttpError(403, "A domain is required", "FORBIDDEN");
      return domainId;
    },
    resolveAutotestActor: unexpectedIdentityCall,
    resolveMcpCaller: unexpectedIdentityCall,
    resolveSkillResourceDomain: unexpectedIdentityCall,
    requireDeploymentMaintenance: unexpectedIdentityCall,
  };
  installWorkbenchIdentity(identity);
  const { panelOperationsRouter } = await import("../../../api/routes/product-panels");
  const { default: assistantRouter } = await import("../../../api/routes/assistant");
  const app = express();
  app.use(express.json());
  app.use(identity.authenticate);
  app.use("/api", panelOperationsRouter);
  app.use("/api/assistant", assistantRouter);
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  origin = "http://127.0.0.1:" + address.port;
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

beforeEach(() => {
  intents.clear();
  sessions.clear();
  confirmBeforeExecute = false;
  const saveSession = (key: string, by: typeof owner, selectedAgentId: string, origin: SessionRow["origin"] = "user", workspace?: string) => {
    const row: SessionRow = {
      id: key, domain_id: by.domainId, owner_id: by.userId, agent_id: selectedAgentId, origin,
      workspace_id: workspace ?? null, title: "Chat", latest_run_id: null, application_id: null, created_at: time, updated_at: time,
    };
    sessions.set(key, row);
    return row;
  };
  saveSession(sessionId, owner, agentId);
  vi.stubEnv("AGENT_RUNTIME_CALLBACK_URL", origin);
  const member = { target: { projectionId: "chat-projection" }, inputs: { session: { state: "session" }, agent: { state: "agent" } } };
  mocks.entry.mockResolvedValue({ use, framePanelId: "frame" });
  mocks.panel.mockResolvedValue({
    id: use.panelId, manifest: {
      state: {
        session: { type: { kind: "object", objectType: AGENT_SESSION } },
        agent: { type: { kind: "object", objectType: AGENT_DEFINITION } },
      },
      members: { chat: member },
    },
  });
  mocks.placement.mockResolvedValue({
    member, projection: {
      id: member.target.projectionId,
      inputs: {
        session: { kind: "object", objectType: AGENT_SESSION },
        agent: { kind: "object", objectType: AGENT_DEFINITION },
      },
      data: {},
      operations: {
        ...Object.fromEntries(Object.entries({ ...operationIds, ...reportOperationIds }).map(([name, op]) => [
          name, { operation: { kind: "PlatformOperation", id: op }, target: { input: "session" } },
        ])),
        create: { operation: { kind: "PlatformOperation", id: createOperationId }, target: { input: "agent" } },
      },
    },
  });
  mocks.query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.startsWith("SELECT s.*, a.application_id FROM assistant_sessions")) {
      const row = sessions.get(String(values[0]));
      const rows = row && values[1] === row.domain_id && values[2] === row.owner_id ? [row] : [];
      return { rowCount: rows.length, rows };
    }
    if (sql.startsWith("SELECT session_id FROM assistant_turns")) return { rows: [] };
    if (sql.startsWith("SELECT t.* FROM assistant_turns")) return { rowCount: 1, rows: [{ id: runId, session_id: sessionId }] };
    if (sql.startsWith("SELECT confirm_before_execute FROM panel_operation_settings")) {
      return { rows: [{ confirm_before_execute: confirmBeforeExecute }] };
    }
    const intent = intents.get(String(values[2]));
    if (sql.startsWith("SELECT intent FROM panel_operation_intents")) return { rows: intent ? [{ intent }] : [] };
    if (sql.startsWith("INSERT INTO panel_operation_intents")) {
      intents.set(String(values[1]), panelOperationIntentSchema.parse(values[4]));
      return { rows: [] };
    }
    if (sql.includes("id<>$3")) return { rows: [] };
    if (sql.includes("SET intent=$4::jsonb")) {
      if (intent?.dispatched) return { rowCount: 0 };
      intents.set(String(values[2]), panelOperationIntentSchema.parse(values[3]));
      return { rowCount: 1 };
    }
    if (sql.includes("'{outcome}'")) {
      intent!.outcome = panelOperationOutcomeSchema.parse(JSON.parse(String(values[3])));
      return { rowCount: 1 };
    }
    throw new Error("Unexpected SQL: " + sql);
  });
  vi.spyOn(assistantStore, "agent").mockResolvedValue(agent);
  vi.spyOn(assistantStore, "create").mockImplementation(async (key, by, selectedAgentId, sessionOrigin, workspace) => ({
    row: saveSession(key, by, selectedAgentId, sessionOrigin, workspace),
    replayed: false,
  }));
  mocks.requireObject.mockImplementation(async ({ verb }, credentials) => {
    if (verb === "USE" && credentials.apiKey === "no-use") throw new HttpError(403, "USE was refused", "USE_REFUSED");
    if (verb === "VIEW" && credentials.apiKey === "use-only") throw new HttpError(403, "VIEW was refused", "VIEW_REFUSED");
  });
  mocks.caller.mockResolvedValue(actor);
  mocks.workspace.mockResolvedValue({ workspaceId });
  vi.spyOn(RuntimeClient.prototype, "run").mockRejectedValue(new HttpError(404, "Not started", "NOT_FOUND"));
  runtimeRequest = vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async (path, method, raw, key) => {
    if (path === "/v1/channel/user-questions" && method === "POST") return;
    if (path.endsWith("/bind") || path.endsWith("/cancel")) return;
    if (path.startsWith("/v1/sessions")) {
      const created = path === "/v1/sessions" && method === "POST";
      const row = sessions.get(created ? key! : path.split("/").at(-1)!);
      if (!row) throw new Error("Unexpected session request: " + path);
      const session = {
        id: row.id, domainId: row.domain_id, workspaceId: row.workspace_id, activeRunId: null, latestRunId: null,
        createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
      };
      return created ? { session, replayed: false } : { session, messages: [], pendingQuestions: [], latestRun: null };
    }
    const runSession = path.split("/")[4]!;
    if (!path.endsWith("/runs") || !sessions.has(runSession)) throw new Error("Unexpected Runtime call: " + path);
    const body = runtimeSendBodySchema.parse(raw);
    const message = body.replyTo
      ? { ...body.input, role: "notification", kind: "agent-answer", source: { kind: "user" }, replyTo: body.replyTo, selectedOption: body.selectedOption }
      : body.input;
    return {
      delivery: {
        messageId, sessionRef: { providerId: "workbench", sessionId: runSession },
        runId: body.replyTo ? runId : key, delivery: body.replyTo ? "receipt" : "run",
        status: body.replyTo ? "completed" : "starting",
      },
      input: { id: messageId, runId: null, messageSeq: 1, contextSeq: null, message },
      pendingQuestions: [],
      replayed: false,
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

function post(path: string, input: unknown, headers: Record<string, string> = {}) {
  return fetch(origin + "/api" + path, {
    method: "POST", headers: { tk: token, "Content-Type": "application/json", ...headers }, body: JSON.stringify(input),
  });
}

async function prepare(name: keyof typeof operationIds | keyof typeof reportOperationIds | "create", input: object, { primaryKey, headers, agentRun }: {
  primaryKey?: string; headers?: Record<string, string>; agentRun?: PanelAgentRunRef;
} = {}) {
  const selected = name === "create" ? createTarget : target;
  const response = await post("/panel-operations/intents", {
    ...ref, operationId: "chat." + name, call: { target: { ...selected, primaryKey: primaryKey ?? selected.primaryKey }, input }, agentRun,
  }, headers);
  return panelHumanOperationPreparationSchema.parse(await response.json());
}

async function dispatch(intentId: string, headers = {}) {
  const response = await post("/panel-operations/intents/" + intentId + "/dispatch", {}, headers);
  expect(response.status).toBe(200);
  return response.json();
}

it("sends through the registered owner with the real page input and one admission per intent", async () => {
  expect(platformObjectTypes[AGENT_SESSION]?.operations).toEqual(expect.arrayContaining(Object.values(operationIds)));
  const input = { message: "List the orders", pageSkillContext, presentationBinding, variables: { filters: ["open"] } };
  const { intentId } = await prepare("send", input);
  const response = await dispatch(intentId);
  expect(response).toEqual({ kind: "dispatched", intentId, outcome: { kind: "success", data: {
    sessionId, delivery: { messageId, runId: intentId, delivery: "run", status: "starting" }, replayed: false,
  } } });
  expect(await dispatch(intentId)).toEqual(response);
  expect(runtimeRequest.mock.calls.filter(([path]) => path.endsWith("/runs"))).toEqual([[
    "/v1/channel/sessions/" + sessionId + "/runs", "POST", expect.objectContaining({
      input: expect.objectContaining({ content: input.message }),
      context: { pageSkillContext, variables: input.variables }, presentationBinding,
      channel: expect.objectContaining({ actor, userRecipient: { session: { providerId: "workbench", sessionId }, actor } }),
      credential: { token, apiKey: "" },
    }), intentId,
  ]]);
});

it.each(["accepted", "refused"])("keeps the same diagnosis and first turn on repeated dispatch with a %s first send", async result => {
  const { assistantService } = await import("../../assistant/service");
  const send = vi.spyOn(assistantService, "send");
  if (result === "refused") send.mockRejectedValueOnce(new HttpError(403, "The doctor refused the first turn", "DOCTOR_REFUSED"));
  const doctor = { ...agent, id: id(44), kind: "ops-diagnosis", application_id: "operations" };
  vi.spyOn(assistantStore, "opsDiagnosis").mockResolvedValue(doctor);
  vi.spyOn(assistantStore, "agent").mockResolvedValue(doctor);
  vi.spyOn(assistantStore, "readableSessions").mockResolvedValue(new Set([sessionId]));
  vi.spyOn(await import("../application-use"), "requirePanelEntry").mockResolvedValue({
    applicationId: "operations", framePanelId: "test-frame", menu: { singleEntry: true, groups: [], panelUses: [] },
    use: { id: "ops-diagnosis", pageKey: "ops-diagnosis", names: { en: "New chat" }, path: "/ops/diagnosis", kind: "frame-conversation", defaultAgent: { kind: "preset", agentKind: "ops-diagnosis" } },
  });
  const { workbenchApplications } = await import("../../applications/builtins");
  const ops = workbenchApplications.find(app => app.id === "operations")!;
  vi.spyOn(await import("../java-panel-reads"), "readViaJava").mockResolvedValue({ viewer: owner, results: [{
    status: "ready", payload: [{ ...ops, ...ops.declaration, releaseId: null, entryPaths: ["/ops/diagnosis"] }],
    visibility: { AGENT: { USE: { fixed: false, all: false, objectIds: [doctor.id], authorId: null } } },
  }] });
  const { intentId } = await prepare("diagnoseTurn", { runId });
  const first = await dispatch(intentId);
  const outcome = result === "accepted"
    ? { kind: "success", data: { sessionId: intentId }, created: { objectType: AGENT_SESSION, primaryKey: intentId } }
    : { kind: "refusal", code: "DOCTOR_REFUSED", message: "The doctor refused the first turn" };
  expect(first).toMatchObject({ outcome });
  expect(await dispatch(intentId)).toEqual(first);
  expect(send).toHaveBeenCalledTimes(1);
  expect(assistantStore.create).toHaveBeenCalledTimes(1);
  expect(sessions.get(intentId)?.agent_id).toBe(doctor.id);
  expect(runtimeRequest.mock.calls.filter(([path]) => path.endsWith("/runs"))).toEqual(result === "refused" ? [] : [[
    "/v1/channel/sessions/" + intentId + "/runs", "POST", expect.objectContaining({
      input: expect.objectContaining({ content: `Diagnose this Turn (sessionId: ${sessionId}, runId: ${runId}).` }),
    }), intentId,
  ]]);
});

it("stages arbitrary files only in an owned session and leaves the path to the runtime", async () => {
  const uploadId = id(20), path = `session-files/${id(21)}`;
  const bytes = Buffer.from("tabular data");
  const file = { name: "README", size: bytes.length, mime: "application/octet-stream" };
  vi.spyOn(panelUploadStore, "stage").mockImplementation(async (_owner, _operation, staged) => {
    expect(staged).toEqual({ ...file, bytes });
    return { uploadId, ...file };
  });
  vi.spyOn(panelUploadStore, "read").mockResolvedValue({ ...file, bytes });
  const remove = vi.spyOn(panelUploadStore, "remove").mockResolvedValue(undefined);
  const form = new FormData();
  form.set("operation", JSON.stringify({ ...ref, operationId: "chat.stageFile" }));
  form.set("file", new Blob([bytes], { type: "text/csv" }), file.name);
  const staged = await fetch(origin + "/api/panel-operations/uploads", { method: "POST", headers: { tk: token }, body: form });
  expect(staged.status).toBe(200);
  expect(await staged.json()).toEqual({ uploadId, ...file });

  sessions.set(foreignSessionId, { ...sessions.get(sessionId)!, id: foreignSessionId, owner_id: "someone-else" });
  const input = { file: { kind: "upload", uploadId } };
  const denied = await prepare("stageFile", input, { primaryKey: foreignSessionId });
  expect(await dispatch(denied.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "NOT_FOUND" } });
  expect(runtimeRequest).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();

  runtimeRequest.mockResolvedValueOnce({ path });
  const allowed = await prepare("stageFile", input);
  expect(await dispatch(allowed.intentId)).toMatchObject({ outcome: { kind: "success", data: { path } } });
  expect(runtimeRequest).toHaveBeenCalledWith(`/v1/sessions/${sessionId}/files`, "POST", { bytes: bytes.toString("base64") });
  expect(remove).toHaveBeenCalledWith(owner, uploadId);
});

it("refuses a wildcard upload above the owner limit before staging it", async () => {
  const { stagePanelUpload } = await import("../operations");
  const stage = vi.spyOn(panelUploadStore, "stage");
  await expect(stagePanelUpload(owner, { token, locale: "en" }, { ...ref, operationId: "chat.stageFile" }, {
    name: "README", bytes: Buffer.alloc(SESSION_FILE_MAX_BYTES + 1),
  })).rejects.toMatchObject({ status: 413, code: "UPLOAD_TOO_LARGE" });
  expect(stage).not.toHaveBeenCalled();
});

it("refuses batch invocation of the single-target file operation before reading a staged upload", async () => {
  const read = vi.spyOn(panelUploadStore, "read");
  const response = await post("/panel-operations/intents", {
    ...ref, operationId: "chat.stageFile",
    calls: [{ target, input: { file: { kind: "upload", uploadId: id(20) } } }],
  });
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ error: { code: "OPERATION_BATCH_UNSUPPORTED" } });
  expect(read).not.toHaveBeenCalled();
  expect(runtimeRequest).not.toHaveBeenCalled();
});

it("rejects preview multipart staging before touching the upload store", async () => {
  const stage = vi.spyOn(panelUploadStore, "stage");
  const form = new FormData();
  form.set("operation", JSON.stringify({ ...ref, operationId: "chat.stageFile" }));
  form.set("file", new Blob(["preview"]), "README");
  const response = await fetch(origin + "/api/panel-operations/uploads", {
    method: "POST", headers: { tk: token, [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader }, body: form,
  });
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ error: { code: PREVIEW_WRITE_FORBIDDEN } });
  expect(stage).not.toHaveBeenCalled();
});

it("refuses preview file and dashboard intents even when dispatched outside preview", async () => {
  const bytes = Buffer.from("temporary file");
  vi.spyOn(panelUploadStore, "read").mockResolvedValue({
    name: "README", size: bytes.length, mime: "application/octet-stream", bytes,
  });
  const remove = vi.spyOn(panelUploadStore, "remove");
  const headers = { [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader };
  const staged = await prepare("stageFile", { file: { kind: "upload", uploadId: id(20) } }, { headers });
  expect(await dispatch(staged.intentId)).toMatchObject({ outcome: { kind: "refusal", code: PREVIEW_WRITE_FORBIDDEN } });
  const dashboard = await prepare("createReportDashboard", { artifactId: id(21), name: "Preview" }, { headers });
  expect(await dispatch(dashboard.intentId)).toMatchObject({ outcome: { kind: "refusal", code: PREVIEW_WRITE_FORBIDDEN } });
  expect(runtimeRequest).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it("downloads a PDF from the registered report operation with its selected session and artifact", async () => {
  const artifactId = id(20);
  const bytes = Buffer.from("%PDF-fixture");
  const download = vi.spyOn(await import("../../assistant/report-actions"), "downloadAssistantReport")
    .mockResolvedValue({ bytes, fileName: "Report.pdf" });
  const response = await post("/panel-operations/read", {
    ...ref, operationId: "chat.downloadReportPdf", call: { target, input: { artifactId } },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/pdf");
  expect(response.headers.get("content-disposition")).toContain("Report.pdf");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  expect(download).toHaveBeenCalledWith(sessionId, artifactId, owner, "en");
});

it("returns the new dashboard identity or the report owner's refusal", async () => {
  const artifactId = id(20), name = "Sales", dashboard = { id: id(21), name };
  const create = vi.spyOn(await import("../../assistant/report-actions"), "createDashboardFromResults").mockResolvedValueOnce(dashboard)
    .mockRejectedValueOnce(new HttpError(422, "No source", "REPORT_NO_DASHBOARD_SOURCES"));
  const parameters = { artifactId, name: " Sales " };
  const success = await prepare("createReportDashboard", parameters);
  expect(await dispatch(success.intentId)).toMatchObject({
    outcome: {
      kind: "success", data: dashboard, created: { objectType: DASHBOARD, primaryKey: dashboard.id },
      affected: { objects: [{ objectType: DASHBOARD, primaryKey: dashboard.id }] },
    },
  });
  expect(create).toHaveBeenCalledWith(sessionId, [artifactId], name, owner, expect.any(Object));
  const denied = await prepare("createReportDashboard", parameters);
  expect(await dispatch(denied.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "REPORT_NO_DASHBOARD_SOURCES" } });
});

it("preserves skippedCharts and returns a localized refusal when chart data sources are missing", async () => {
  const artifactId = id(20), relatedArtifactId = id(22), name = "Sales";
  const dashboard = { id: id(21), name, skippedCharts: 2 };
  const create = vi.spyOn(await import("../../assistant/report-actions"), "createDashboardFromResults")
    .mockResolvedValueOnce(dashboard)
    .mockRejectedValueOnce(new HttpError(422, "No chart has a reusable data source", "METRIC_REFERENCE_REQUIRED"));
  const parameters = { artifactId, relatedArtifactIds: [relatedArtifactId], name: " Sales " };
  const success = await prepare("createReportDashboard", parameters);
  expect(await dispatch(success.intentId)).toMatchObject({
    outcome: {
      kind: "success", data: dashboard, created: { objectType: DASHBOARD, primaryKey: dashboard.id },
      affected: { objects: [{ objectType: DASHBOARD, primaryKey: dashboard.id }] },
    },
  });
  expect(create).toHaveBeenCalledWith(sessionId, [artifactId, relatedArtifactId], name, owner, expect.any(Object));
  const missingSource = await prepare("createReportDashboard", parameters);
  expect(await dispatch(missingSource.intentId)).toMatchObject({
    outcome: {
      kind: "refusal",
      code: "METRIC_REFERENCE_REQUIRED",
      message: en["dashboard.datasetSourceUnavailable"],
    },
  });
});

it("answers by the original question reference and accepts a receipt without a new run", async () => {
  const { intentId } = await prepare("answer", { message: "This month", replyTo: questionId, selectedOption: 0 });
  expect(await dispatch(intentId)).toEqual({ kind: "dispatched", intentId, outcome: { kind: "success", data: {
    sessionId, delivery: { messageId, runId, delivery: "receipt", status: "completed" }, replayed: false,
  } } });
  expect(runtimeRequest).toHaveBeenCalledWith("/v1/channel/sessions/" + sessionId + "/runs", "POST", expect.objectContaining({
    replyTo: questionId, selectedOption: 0, input: expect.objectContaining({ content: "This month" }),
  }), intentId);
  expect(RuntimeClient.prototype.run).not.toHaveBeenCalled();
});

it("requires a question reference for the answer operation", async () => {
  const response = await post("/panel-operations/intents", {
    ...ref, operationId: "chat.answer", call: { target, input: { message: "Yes", selectedOption: 0 } },
  });
  expect(response.status).toBe(400);
  expect(runtimeRequest).not.toHaveBeenCalled();
});

it("stops a queued run by its owned session and returns only the cancellation receipt", async () => {
  const { intentId } = await prepare("cancel", { runId });
  expect(await dispatch(intentId)).toEqual({
    kind: "dispatched", intentId, outcome: { kind: "success", data: { accepted: true, sessionId, runId } },
  });
  expect(runtimeRequest).toHaveBeenCalledWith("/v1/sessions/" + sessionId + "/run-intents/" + runId + "/cancel", "POST", {});
});

it.each([
  { caller: "preview", selected: "live", refused: true },
  { caller: "preview", selected: "preview", refused: false },
  { caller: "live", selected: "live", refused: false },
] as const)("carries the trusted $caller identity when cancelling a $selected run", async ({ caller, selected, refused }) => {
  const headers: Record<string, string> = caller === "preview" ? { [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader } : {};
  const { intentId } = await prepare("cancel", { runId }, { headers });
  const query = mocks.query.getMockImplementation()!;
  mocks.query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.startsWith("SELECT session_id FROM assistant_turns")) return { rows: [{ session_id: sessionId }] };
    return query(sql, values);
  });
  const effects: string[] = [];
  const authoring = await import("../../assistant/authoring");
  const governance = await import("../../assistant/governance");
  const closeAuthoring = vi.spyOn(authoring, "closeAuthoringRun").mockImplementation(async () => { effects.push("authoring"); });
  const closeGovernance = vi.spyOn(governance, "closeGovernanceWindow").mockImplementation(async () => { effects.push("governance"); });
  const runtimeCancel = `/v1/sessions/${sessionId}/run-intents/${runId}/cancel`;
  runtimeRequest.mockImplementationOnce(async (_path, _method, body) => {
    effects.push("runtime");
    if (selected === "live" && JSON.stringify(body) === JSON.stringify({ executionKind: "preview" }))
      throw new HttpError(422, PREVIEW_CONVERSATION_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN);
  });

  const response = await dispatch(intentId);
  expect({ calls: runtimeRequest.mock.calls, effects }).toEqual({
    calls: [[runtimeCancel, "POST", caller === "preview" ? { executionKind: "preview" } : {}]],
    effects: refused ? ["runtime"] : caller === "preview" ? ["runtime", "authoring", "governance"] : ["authoring", "governance", "runtime"],
  });
  if (refused) {
    expect(response).toMatchObject({ outcome: { kind: "refusal", code: PREVIEW_WRITE_FORBIDDEN, message: PREVIEW_CONVERSATION_WRITE_MESSAGE } });
    expect(closeAuthoring).not.toHaveBeenCalled();
    expect(closeGovernance).not.toHaveBeenCalled();
  } else {
    expect(response).toMatchObject({ outcome: { kind: "success", data: { accepted: true, sessionId, runId } } });
    expect(closeAuthoring).toHaveBeenCalledWith(runId, sessionId, owner, "cancelled");
    expect(closeGovernance).toHaveBeenCalledWith(runId, owner);
  }
});

it("ignores browser-supplied execution identity in the cancellation body", async () => {
  const response = await post(`/assistant/sessions/${sessionId}/runs/${runId}/cancel`, { executionKind: "preview" });
  expect(response.status).toBe(200);
  expect(runtimeRequest.mock.calls).toEqual([[`/v1/sessions/${sessionId}/run-intents/${runId}/cancel`, "POST", {}]]);
});

const humanOperations = [
  ["send", { message: "Send on my behalf" }],
  ["answer", { message: "Yes", replyTo: questionId }],
  ["create", {}],
] as const;

it.each(humanOperations)("keeps the trusted agent marker and refuses an agent attempting to %s as the user", async (name, input) => {
  const headers = { [AGENT_EXECUTION_HEADER]: id(9) };
  const { intentId } = await prepare(name, input, { headers });
  expect(await dispatch(intentId, headers)).toMatchObject({ outcome: { kind: "refusal", code: "FORBIDDEN" } });
  expect(mocks.caller).not.toHaveBeenCalled();
  expect(assistantStore.create).not.toHaveBeenCalled();
  expect(runtimeRequest).not.toHaveBeenCalled();
});

it.each(humanOperations)("refuses an automatic agent-page %s even when dispatched by the browser", async (name, input) => {
  vi.mocked(RuntimeClient.prototype.run).mockResolvedValueOnce(runningSnapshot(sessionId));
  const prepared = await prepare(name, input, { agentRun: { sessionId, runId, toolCallId: "page-action" } });
  expect(prepared.autoMode).toBe(true);
  expect(await dispatch(prepared.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "FORBIDDEN" } });
  expect(mocks.caller).not.toHaveBeenCalled();
  expect(assistantStore.create).not.toHaveBeenCalled();
  expect(runtimeRequest).not.toHaveBeenCalled();
});

it("keeps the original session, run and agent USE permission checks", async () => {
  const foreignSend = await prepare("send", { message: "Hi" }, { primaryKey: foreignSessionId });
  expect(await dispatch(foreignSend.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "NOT_FOUND" } });

  const limited = await prepare("send", { message: "Hi" });
  expect(await dispatch(limited.intentId, { "X-API-Key": "no-use" })).toMatchObject({ outcome: { kind: "refusal", code: "USE_REFUSED" } });
  expect(mocks.requireObject).toHaveBeenCalledWith(expect.objectContaining({ verb: "USE" }), expect.objectContaining({ apiKey: "no-use" }));

  vi.mocked(RuntimeClient.prototype.run).mockResolvedValueOnce(runningSnapshot(foreignSessionId));
  const foreignRun = await prepare("cancel", { runId });
  expect(await dispatch(foreignRun.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "NOT_FOUND" } });
  expect(runtimeRequest).not.toHaveBeenCalled();
});

function prepareCreateConfirmation(candidate: AgentRow, apiKey: string) {
  confirmBeforeExecute = true;
  vi.spyOn(assistantStore, "findAgent").mockResolvedValue(candidate);
  vi.mocked(assistantStore.agent).mockResolvedValue(candidate);
  vi.mocked(RuntimeClient.prototype.run).mockResolvedValueOnce(runningSnapshot(sessionId));
  return post("/panel-operations/intents", {
    ...ref, operationId: "chat.create", call: { target: createTarget, input: {} },
    agentRun: { sessionId, runId, toolCallId: "create-conversation" },
  }, { "X-API-Key": apiKey });
}

it.each([
  { applicationId: "agents", apiKey: "use-only", name: "USE-only agent" },
  { applicationId: "test-app", apiKey: "use-and-view", name: "Application conversation agent" },
])("prepares create confirmation for $name using its authorized display name", async ({ applicationId, apiKey, name }) => {
  const response = await prepareCreateConfirmation({ ...agent, application_id: applicationId, name }, apiKey);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  const prepared = panelHumanOperationPreparationSchema.parse(body);
  expect(prepared).toMatchObject({ autoMode: false, questionId: expect.any(String) });
  expect(mocks.requireObject).toHaveBeenCalledWith(
    expect.objectContaining({ verb: "USE", target: { domainId: owner.domainId, kind: "AGENT", id: agentId } }),
    expect.objectContaining({ token, apiKey }),
  );
  expect(runtimeRequest).toHaveBeenCalledWith("/v1/channel/user-questions", "POST", expect.objectContaining({
    message: expect.stringContaining(name),
  }), prepared.questionId);
  expect(assistantStore.create).not.toHaveBeenCalled();
});

it("refuses create confirmation without USE before revealing the label or publishing a question", async () => {
  const response = await prepareCreateConfirmation({ ...agent, application_id: "test-app" }, "no-use");
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "USE_REFUSED" } });
  expect(intents.size).toBe(0);
  expect(runtimeRequest).not.toHaveBeenCalled();
  expect(assistantStore.create).not.toHaveBeenCalled();
});

it("creates on the selected AgentDefinition and retains the workspace, context and trusted preview identity", async () => {
  expect(platformObjectTypes[AGENT_DEFINITION]?.operations).toContain(createOperationId);
  vi.mocked(assistantStore.agent).mockResolvedValue({ ...agent, kind: "app-builder" });
  const headers = { [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader };
  const context = { appId: "test-app" };
  const { intentId } = await prepare("create", { workspaceId, context }, { headers });
  const response = await dispatch(intentId);
  expect(response).toEqual({ kind: "dispatched", intentId, outcome: {
    kind: "success", data: { sessionId: intentId }, created: { objectType: AGENT_SESSION, primaryKey: intentId },
  } });
  expect(await dispatch(intentId)).toEqual(response);
  expect(assistantStore.create).toHaveBeenCalledTimes(1);
  expect(assistantStore.create).toHaveBeenCalledWith(intentId, owner, agentId, "user", workspaceId);
  expect(mocks.workspace).toHaveBeenCalledWith(owner, expect.objectContaining({ token, executionKind: "preview" }), context.appId);
  expect(runtimeRequest).toHaveBeenCalledWith("/v1/sessions", "POST", { workspaceId }, intentId);
});

it("cannot supply a different agent ID or create a session without agent USE", async () => {
  const override = await post("/panel-operations/intents", {
    ...ref, operationId: "chat.create", call: { target: createTarget, input: { agentId: id(11) } },
  });
  expect(override.status).toBe(400);
  const { intentId } = await prepare("create", {});
  expect(await dispatch(intentId, { "X-API-Key": "no-use" })).toMatchObject({ outcome: { kind: "refusal", code: "USE_REFUSED" } });
  expect(assistantStore.create).not.toHaveBeenCalled();
  expect(runtimeRequest).not.toHaveBeenCalled();
  expect(sessions.has(intentId)).toBe(false);
});

it("keeps a created session available for the next send after the first send is refused", async () => {
  const { intentId: createdSession } = await prepare("create", {});
  expect(await dispatch(createdSession)).toMatchObject({ outcome: { kind: "success", data: { sessionId: createdSession } } });
  const refused = await prepare("send", { message: "Start here" }, { primaryKey: createdSession });
  const restricted = { "X-API-Key": "no-use" };
  expect(await dispatch(refused.intentId, restricted)).toMatchObject({ outcome: { kind: "refusal", code: "USE_REFUSED" } });
  const retry = await prepare("send", { message: "Try again" }, { primaryKey: createdSession });
  expect(await dispatch(retry.intentId)).toMatchObject({ outcome: { kind: "success", data: { sessionId: createdSession } } });
  expect(assistantStore.create).toHaveBeenCalledTimes(1);
});
