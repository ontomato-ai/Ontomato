import type { Request, RequestHandler, Response as ExpressResponse } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { agentHostSendRequestSchema } from "@ontomato/contracts/agent-host";
import { agentInputSchema } from "@ontomato/contracts/agent-channel";
import { EXECUTION_CONTEXT_HEADER, PREVIEW_WRITE_FORBIDDEN, previewExecutionContextHeader } from "@ontomato/contracts/execution-context";
import { panelHumanOperationPreparationSchema, type PanelOperationIntent } from "@ontomato/contracts/panel-agent";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import {
  AGENT_DEFINITION, AGENT_SESSION, ANSWER_AGENT_SESSION, CANCEL_AGENT_SESSION, CREATE_AGENT_SESSION,
  CREATE_REPORT_DASHBOARD, RENAME_AGENT_SESSION, SEND_AGENT_SESSION, STAGE_SESSION_FILE,
} from "@ontomato/contracts/platform-object-types";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { installWorkbenchIdentity, workbenchIdentity } from "../../../identity/installed";
import type { AuthenticatedRequest } from "../../../utils/request-identity";
import type { ObjectDecisionRequest } from "../../../services/product-governance/authorization";
import type { AgentRow, SessionRow } from "../../../services/assistant/store";
import { serializeApplicationSource } from "../../../services/app-builder/source-codec";

const database = vi.hoisted(() => vi.fn());
vi.mock("../../../infrastructure/postgres", async original => ({
  ...await original<typeof import("../../../infrastructure/postgres")>(),
  getPostgresPool: () => ({
    query: database, connect: async () => ({ query: database, release() {} }),
  }),
  qualifiedTable: (name: string) => name,
}));

const key = (n: number) => "11111111-1111-4111-8111-" + String(n).padStart(12, "0");
const sessionId = key(1), agentId = key(2), runId = key(3), questionId = key(4);
const workspaceId = key(5), projectWorkspaceId = key(6);
const owner = { domainId: "candidate-domain", userId: "candidate-author" };
const token = "candidate-test-credential";
const appId = "chat-draft";
const entryId = "chat-entry";
const frameId = "chat-frame";
const panelId = "chat-panel";
const projectionId = "chat-projection";
const commit = "a".repeat(40);
const use = { applicationId: "registered-chat", useId: entryId };
const entry = { id: entryId, names: { en: "Chat" }, panelId, pageKey: "chat", path: "/chat" };
const workspace = { kind: "candidate", workspace: { id: workspaceId, ref: "working" } } as const;
const application = { kind: "app-candidate", app: { id: appId, ref: commit, entryId } } as const;
type CandidateSource = typeof workspace | typeof application;
const memberPath = [{ member: "chat" }];
const operations = {
  send: SEND_AGENT_SESSION, answer: ANSWER_AGENT_SESSION, cancel: CANCEL_AGENT_SESSION,
  create: CREATE_AGENT_SESSION, rename: RENAME_AGENT_SESSION,
  stageFile: STAGE_SESSION_FILE, createReportDashboard: CREATE_REPORT_DASHBOARD,
};
type LocalOperation = keyof typeof operations;
const content = { html: '<div id="app"></div>' };
const definition = { name: "Candidate chat", description: "", visibility: "domain" as const };
const now = new Date("2026-11-29T00:00:00Z");
const metadata = { names: { en: "Chat" }, descriptions: {}, icon: "Chat" };
const agent: AgentRow = {
  id: agentId, domain_id: owner.domainId, owner_id: owner.userId, execution_user_id: null,
  enabled: true, kind: "custom", name: "Chat agent", description: "", icon: null, system_prompt: null,
  model_selection: { modelId: null }, skills: [], class_names: [], enabled_mcp_service_ids: [], sort_order: 0, application_id: "agents",
};
const intents = new Map<string, PanelOperationIntent>();
const sessions = new Map<string, SessionRow>();
const callbacks: { path: string; headers: Headers; body: unknown }[] = [];
const runtimeWrites: { path: string; body: unknown; key: string | null }[] = [];
const grants: ObjectDecisionRequest[] = [];
let builderAllowed: boolean, projectAuthor: string, projectionAllowed: boolean, agentAllowed: boolean;
let candidateProjection: string, fixedMessage: string;

function manifest(projection: string) {
  return definePanel({
    state: {
      session: { type: { kind: "object", objectType: AGENT_SESSION } },
      agent: { type: { kind: "object", objectType: AGENT_DEFINITION } },
    },
    members: { chat: { target: { projectionId: projection }, inputs: { session: { state: "session" }, agent: { state: "agent" } } } },
  });
}

function projection(message: string) {
  return {
    ...definition, componentId: "@ontomato/sdk:AgentChat", config: {}, outputs: {}, data: {},
    inputs: {
      session: { kind: "object" as const, objectType: AGENT_SESSION },
      agent: { kind: "object" as const, objectType: AGENT_DEFINITION },
    },
    operations: Object.fromEntries(Object.entries(operations).map(([name, id]) => [name, {
      operation: { kind: "PlatformOperation" as const, id }, target: { input: name === "create" ? "agent" : "session" },
      ...(name === "send" && { params: { message: { literal: message } } }),
    }])),
  };
}

function saveSession(id: string) {
  sessions.set(id, {
    id, origin: "user", domain_id: owner.domainId, owner_id: owner.userId, agent_id: agentId, workspace_id: null,
    title: "Draft conversation", latest_run_id: null, application_id: null, created_at: now, updated_at: now,
  });
}

function rows(items: unknown[]) {
  return { rows: items, rowCount: items.length };
}

function query(sql: string, values: unknown[] = []) {
  const [first, second, third, fourth, fifth] = values;
  if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.startsWith("SELECT pg_advisory_xact_lock"))
    return rows([]);
  if (sql.startsWith("SELECT id FROM assistant_sessions"))
    return rows(sessions.has(String(first)) ? [{ id: first }] : []);
  if (sql.includes("FROM product_projections") && first === owner.domainId &&
    [projectionId, "alternate-chat", "frame-chat"].includes(String(second))) {
    return rows([{ id: second, domainId: owner.domainId, ownerId: owner.userId, revision: 1, createdAt: now, updatedAt: now,
      definition: projection(second === "frame-chat" ? "frame message" : fixedMessage) }]);
  }
  if (sql.includes("FROM product_panels") && first === owner.domainId && [panelId, frameId].includes(String(second))) {
    return rows([{ id: second, domainId: owner.domainId, ownerId: owner.userId, revision: 1, createdAt: now, updatedAt: now,
      definition: { ...definition, content, manifest: manifest(second === frameId ? "frame-chat" : projectionId) } }]);
  }
  if (sql.includes("FROM app_builder_projects")) {
    return rows(first === owner.domainId && second === appId ? [{
      domain_id: first, app_id: second, workspace_id: projectWorkspaceId, created_by: projectAuthor,
      draft_meta: metadata, created_at: now, updated_at: now,
    }] : []);
  }
  if (sql.includes("FROM assistant_agents") && first === agentId && second === owner.domainId) return rows([agent]);
  if (sql.startsWith("INSERT INTO assistant_sessions")) {
    expect([second, third, fourth, fifth]).toEqual([owner.domainId, owner.userId, agentId, "user"]);
    saveSession(String(first));
    return rows([{ id: first }]);
  }
  if (sql.startsWith("SELECT s.*, a.application_id FROM assistant_sessions")) {
    const session = sessions.get(String(first));
    return rows(session && second === session.domain_id && third === session.owner_id ? [session] : []);
  }
  if (sql.startsWith("SELECT session_id FROM assistant_turns")) return rows([]);
  if (sql.startsWith("INSERT INTO panel_operation_intents")) {
    expect([first, third]).toEqual([owner.domainId, owner.userId]);
    intents.set(String(second), structuredClone(fifth as PanelOperationIntent));
    return rows([]);
  }
  if (sql.includes("panel_operation_intents")) {
    const intent = first === owner.domainId && second === owner.userId ? intents.get(String(third)) : undefined;
    if (sql.startsWith("SELECT intent")) return rows(intent ? [{ intent: structuredClone(intent) }] : []);
    if (sql.includes("id<>$3")) return rows([]);
    if (sql.includes("SET intent=$4::jsonb")) {
      if (!intent || intent.dispatched) return rows([]);
      intents.set(String(third), structuredClone(fourth as PanelOperationIntent));
      return rows([{ id: third }]);
    }
    if (sql.includes("'{outcome}'") && intent) {
      intent.outcome = JSON.parse(String(fourth));
      return rows([{ id: third }]);
    }
  }
  throw new Error("Unexpected fixture SQL: " + sql);
}

const authenticate: RequestHandler = (req, res, next) => {
  if (req.header("tk") !== token) {
    res.status(401).json({ error: { code: "UNAUTHENTICATED" } });
    return;
  }
  Object.assign(req, { ...owner, token, locale: "en", apiKey: "" } satisfies
    Pick<AuthenticatedRequest, "domainId" | "userId" | "token" | "locale" | "apiKey">);
  next();
};
function unexpectedIdentityCall(): never { throw new Error("Unexpected identity call"); }

let panelRouter: RequestHandler;
let assistantRouter: RequestHandler;

beforeAll(async () => {
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  installWorkbenchIdentity({
    authenticate,
    requireDomainId: value => value.domainId!,
    resolveAutotestActor: unexpectedIdentityCall, resolveMcpCaller: unexpectedIdentityCall,
    resolveSkillResourceDomain: unexpectedIdentityCall, requireDeploymentMaintenance: unexpectedIdentityCall,
  });
  vi.stubEnv("DATA_QUERY_BASE_URL", "https://java.test");
  vi.stubEnv("AGENT_RUNTIME_URL", "https://runtime.test");
  vi.stubEnv("AGENT_RUNTIME_CALLBACK_URL", "https://workbench.test");
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "query-fixture");
  vi.stubEnv("AGENT_RUNTIME_SERVICE_TOKEN", "runtime-fixture");
  ({ panelOperationsRouter: panelRouter } = await import("../product-panels"));
  const { createAgentHostRouter } = await import("../agent-host");
  const { assistantService } = await import("../../../services/assistant/service");
  assistantRouter = createAgentHostRouter(assistantService, true);
});
afterAll(() => { vi.unstubAllEnvs(); });

function request(router: RequestHandler, path: string, init: globalThis.RequestInit = {}) {
  const address = new URL(path, "https://workbench.test");
  const headers = new Headers(init.headers);
  const expressHeaders: Record<string, string> = {};
  headers.forEach((value, name) => { expressHeaders[name] = value; });
  return new Promise<Response>((resolve, reject) => {
    let status = 200;
    const req = {
      method: init.method ?? "GET", url: address.pathname + address.search,
      query: Object.fromEntries(address.searchParams), headers: expressHeaders,
      header: (name: string) => headers.get(name) ?? undefined,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    } as Request;
    const res = {
      status(code: number) { status = code; return this; },
      set() { return this; },
      json(body: unknown) { resolve(Response.json(body, { status })); return this; },
    } as unknown as ExpressResponse;
    workbenchIdentity().authenticate(req, res, error => {
      if (error) reject(error);
      else router(req, res, failure => reject(failure ?? new Error("No matching route: " + path)));
    });
  });
}

function applicationFiles() {
  return serializeApplicationSource({
    kind: "panel", appId,
    application: {
      declaration: { ...metadata, groups: [] }, entry: { path: "/chat", renderer: "panels" }, panelUses: [entry],
    },
    panels: [{ id: panelId, revision: 1, input: { ...definition, manifest: manifest(candidateProjection), content } }],
    projections: [{ id: projectionId, revision: 1, input: projection(fixedMessage) }],
  });
}

function refusal(status: number, code: string) {
  return Response.json({ error: { code, message: code } }, { status });
}

const runtimeSend = agentHostSendRequestSchema.innerType().pick({ replyTo: true, selectedOption: true })
  .extend({ input: agentInputSchema }).strip();

async function transport(input: Parameters<typeof fetch>[0], init?: globalThis.RequestInit): Promise<Response> {
  const url = new URL(String(input), "https://java.test");
  const path = url.pathname;
  const headers = new Headers(init?.headers);
  const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
  const idempotencyKey = headers.get("idempotency-key");
  if (url.hostname === "workbench.test") {
    callbacks.push({ path, headers, body });
    return request(assistantRouter, path.replace("/api/assistant", ""), init);
  }
  if (url.hostname === "java.test") {
    expect(headers.get("tk")).toBe(token);
    if (path === "/platform/applications") {
      expect(url.searchParams.get("purpose")).toBe("navigation");
      return Response.json({ success: true, data: builderAllowed ? [{
        id: "app-builder", kind: "native", ...metadata, rail: "apps", category: "build", sort: 0,
        entry: { path: "/app-builder" }, scheduleAdapter: null, releaseId: null,
      }] : [] });
    }
    if (path === "/authorization/objects/decide-batch") {
      expect(headers.get("x-ontomato-query-service-token")).toBe("query-fixture");
      const requests = (body as { requests: ObjectDecisionRequest[] }).requests;
      grants.push(...requests);
      return Response.json({ decisions: requests.map(request =>
        "target" in request && ((request.target.kind === "PROJECTION" && !projectionAllowed) ||
          (request.target.kind === "AGENT" && !agentAllowed))
          ? { allowed: false, code: "USE_REFUSED", reason: "Current USE grant was revoked" }
          : { allowed: true }) });
    }
    if (path === "/platform/agent-channel/callers")
      return Response.json({ id: body.id, domainId: owner.domainId });
    if (path === "/platform/applications/resolve-entry") {
      expect(Object.fromEntries(url.searchParams)).toEqual(use);
      return Response.json({ success: true, data: {
        applicationId: use.applicationId, use: entry, framePanelId: frameId, menu: { singleEntry: true, groups: [], panelUses: [] },
      } });
    }
  }
  if (url.hostname === "runtime.test") {
    expect(headers.get("x-domain-id")).toBe(owner.domainId);
    if (path.startsWith("/v1/sessions/") && init?.method === "GET" && !path.includes("/run-intents/")) {
      const session = path.slice("/v1/sessions/".length);
      if (!sessions.has(session)) return refusal(404, "NOT_FOUND");
    }
    expect(headers.get("x-ontomato-user-id")).toBe(owner.userId);
    if (path === `/v1/workspaces/${projectWorkspaceId}/export`) {
      expect(headers.get("x-workspace-owner-id")).toBe(`app:${appId}`);
      if (body.commit !== commit) return refusal(404, "NOT_FOUND");
      return Response.json({ commit, files: applicationFiles() });
    }
    if (path.startsWith(`/v1/workspaces/${workspaceId}/`)) {
      expect(headers.get("x-workspace-owner-id")).toBe(owner.userId);
      if (path.endsWith("/tree")) return Response.json({ files: [{ path: "panel.html" }, { path: "panel.json" }] });
      if (path.endsWith("/files/content")) {
        const file = url.searchParams.get("path");
        if (file === "panel.html") return new Response(content.html);
        if (file === "panel.json") return Response.json({ manifest: manifest(candidateProjection) });
      }
    }
    if (path === `/v1/channel/sessions/${sessionId}/bind`) return new Response(null, { status: 204 });
    if (path === `/v1/channel/sessions/${sessionId}/runs`) {
      runtimeWrites.push({ path, body, key: idempotencyKey });
      const send = runtimeSend.parse(body);
      return Response.json({
        delivery: { messageId: key(8), sessionRef: { providerId: "workbench", sessionId }, runId: send.replyTo ? runId : idempotencyKey,
          delivery: send.replyTo ? "receipt" : "run", status: send.replyTo ? "completed" : "starting" },
        input: { id: key(8), runId: null, messageSeq: 1, contextSeq: null, message: send.replyTo
          ? { ...send.input, role: "notification", kind: "agent-answer", source: { kind: "user" }, replyTo: send.replyTo,
            selectedOption: send.selectedOption } : send.input },
        pendingQuestions: [], replayed: false,
      });
    }
    if (path === `/v1/sessions/${sessionId}/run-intents/${runId}/cancel`) {
      runtimeWrites.push({ path, body, key: idempotencyKey });
      return new Response(null, { status: 204 });
    }
    if (path === `/v1/runs/${runId}`) return refusal(404, "NOT_FOUND");
    if (path === "/v1/sessions" && idempotencyKey && sessions.has(idempotencyKey)) {
      runtimeWrites.push({ path, body, key: idempotencyKey });
      return Response.json({ session: runtimeSession(idempotencyKey), replayed: false });
    }
    const session = path.slice("/v1/sessions/".length);
    if (path.startsWith("/v1/sessions/") && sessions.has(session))
      return Response.json({ session: runtimeSession(session), messages: [], pendingQuestions: [], latestRun: null });
  }
  throw new Error(`Unexpected fixture request: ${init?.method ?? "GET"} ${url}`);
}

function runtimeSession(id: string) {
  return { id, domainId: owner.domainId, workspaceId: null, activeRunId: null, latestRunId: null,
    createdAt: now.toISOString(), updatedAt: now.toISOString() };
}

beforeEach(() => {
  intents.clear();
  sessions.clear();
  saveSession(sessionId);
  callbacks.length = runtimeWrites.length = grants.length = 0;
  builderAllowed = projectionAllowed = agentAllowed = true;
  projectAuthor = owner.userId;
  candidateProjection = projectionId;
  fixedMessage = "From the draft binding";
  database.mockImplementation(query);
  vi.spyOn(globalThis, "fetch").mockImplementation(transport);
});
afterEach(() => { vi.restoreAllMocks(); });

function panel(path: string, body?: object, headers: Record<string, string> = { tk: token }) {
  return request(panelRouter, path, { headers, ...(body && { method: "POST", body: JSON.stringify(body) }) });
}

function candidateRef(source: CandidateSource, operationId: LocalOperation) {
  return { source, memberPath, operationId };
}

function operationCall(name: LocalOperation, input: object = {}) {
  return { target: { kind: "object", objectType: name === "create" ? AGENT_DEFINITION : AGENT_SESSION,
    primaryKey: name === "create" ? agentId : sessionId }, input };
}

async function prepared(body: object) {
  const response = await panel("/panel-operations/intents", body);
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return panelHumanOperationPreparationSchema.parse(result);
}

function confirm(intentId: string, scope: CandidateSource | typeof use) {
  const query = new URLSearchParams("kind" in scope ? { source: JSON.stringify(scope) } : scope);
  return panel(`/panel-operation-intents/${intentId}?${query}`);
}

function dispatch(intentId: string, source?: object) {
  return panel(`/panel-operations/intents/${intentId}/dispatch`, source ? { source } : {});
}

async function expectError(response: Response, status: number, code: string) {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  expect(body).toMatchObject({ error: { code } });
}

it.each([workspace, application])("prepares and dispatches all four owner-declared operations as $kind", async (source) => {
  const cases = [
    { name: "create", input: {}, path: "/api/assistant/sessions" },
    { name: "send", input: {}, path: `/api/assistant/sessions/${sessionId}/runs` },
    { name: "answer", input: { message: "This month", replyTo: questionId, selectedOption: 0 }, path: `/api/assistant/sessions/${sessionId}/runs` },
    { name: "cancel", input: { runId }, path: `/api/assistant/sessions/${sessionId}/runs/${runId}/cancel` },
  ] as const;

  for (const { name, input, path } of cases) {
    const ref = candidateRef(source, name);
    const query = new URLSearchParams({ source: JSON.stringify(source), memberPath: JSON.stringify(memberPath), operationId: name });
    const descriptor = await panel(`/panel-operations/descriptor?${query}`);
    expect(await descriptor.json()).toMatchObject({ handlerRef: operations[name], effect: "write" });

    const count = callbacks.length;
    const preparation = await prepared({ ...ref, call: operationCall(name, input) });
    const { intentId } = preparation;
    const confirmation = await confirm(intentId, source);
    expect(confirmation.status).toBe(200);
    expect(await confirmation.json()).toEqual(preparation);
    expect(callbacks).toHaveLength(count);

    const response = await dispatch(intentId, source);
    const receipt = await response.json();
    expect(response.status, JSON.stringify(receipt)).toBe(200);
    expect(receipt, `${name}: ${JSON.stringify(receipt)}`).toMatchObject({ kind: "dispatched", intentId, outcome: { kind: "success" } });
    if (name === "create") expect(receipt.outcome.data).toEqual({ sessionId: intentId });
    if (name === "send") expect(receipt.outcome.data.delivery).toMatchObject({ delivery: "run", runId: intentId });
    if (name === "answer") expect(receipt.outcome.data.delivery).toMatchObject({ delivery: "receipt", runId });
    if (name === "cancel") expect(receipt.outcome.data).toMatchObject({ runId, accepted: true });
    expect(await (await dispatch(intentId, source)).json()).toEqual(receipt);
    expect(callbacks).toHaveLength(count + 1);
    const callback = callbacks.at(-1)!;
    expect(callback.path).toBe(path);
    expect(callback.headers.get("tk")).toBe(token);
    expect(callback.headers.get(EXECUTION_CONTEXT_HEADER)).toBe(previewExecutionContextHeader);
    if (name !== "cancel") expect(callback.headers.get("idempotency-key")).toBe(intentId);
    if (name === "send") expect(callback.body).toEqual({ message: fixedMessage });
    if (name === "answer") expect(callback.body).toEqual(input);
  }
  expect(runtimeWrites).toHaveLength(cases.length);
  expect(runtimeWrites[1]?.body).toMatchObject({
    channel: { authority: { executionKind: "preview" } }, credential: { token },
  });
  expect(runtimeWrites[2]?.body).toMatchObject({ channel: { authority: { executionKind: "preview" } } });
  expect(runtimeWrites[3]?.body).toEqual({ executionKind: "preview" });
  expect(grants).toContainEqual(expect.objectContaining({ verb: "USE", target: { id: agentId, kind: "AGENT", domainId: owner.domainId } }));
});

it("rechecks the workspace reader and the referenced projection's USE grant during confirmation, dispatch and replay", async () => {
  const body = { ...candidateRef(workspace, "send"), call: operationCall("send") };
  const { intentId } = await prepared(body);
  builderAllowed = false;
  await expectError(await confirm(intentId, workspace), 403, "FORBIDDEN");
  await expectError(await dispatch(intentId, workspace), 403, "FORBIDDEN");
  builderAllowed = true;
  projectionAllowed = false;
  await expectError(await confirm(intentId, workspace), 403, "USE_REFUSED");
  await expectError(await dispatch(intentId, workspace), 403, "USE_REFUSED");
  expect(callbacks).toEqual([]);
  projectionAllowed = true;
  expect((await dispatch(intentId, workspace)).status).toBe(200);
  projectionAllowed = false;
  await expectError(await dispatch(intentId, workspace), 403, "USE_REFUSED");
  expect(runtimeWrites).toHaveLength(1);
});

it("rechecks draft project ownership before showing confirmation or replaying an app candidate receipt", async () => {
  const { intentId } = await prepared({ ...candidateRef(application, "send"), call: operationCall("send") });
  projectAuthor = "another-author";
  await expectError(await confirm(intentId, application), 404, "NOT_FOUND");
  await expectError(await dispatch(intentId, application), 404, "NOT_FOUND");
  projectAuthor = owner.userId;
  const response = await dispatch(intentId, application);
  expect(await response.json()).toMatchObject({ outcome: { kind: "success" } });
  projectAuthor = "another-author";
  await expectError(await dispatch(intentId, application), 404, "NOT_FOUND");
  expect(runtimeWrites).toHaveLength(1);
});

it.each([
  { source: workspace, revoke: () => { builderAllowed = false; }, status: 403, code: "FORBIDDEN" },
  { source: application, revoke: () => { projectAuthor = "another-author"; }, status: 404, code: "NOT_FOUND" },
])("recovers the persisted $source.kind receipt without a locator only while the owner is admitted", async ({ source, revoke, status, code }) => {
  const { intentId } = await prepared({ ...candidateRef(source, "send"), call: operationCall("send") });
  const dispatched = await dispatch(intentId, source);
  expect(dispatched.status).toBe(200);
  const receipt = await dispatched.json();
  expect(receipt).toMatchObject({ kind: "dispatched", intentId, outcome: {
    kind: "success", data: { delivery: { messageId: key(8) } },
  } });

  const path = `/panel-operation-intents/${intentId}`;
  for (let read = 0; read < 2; read += 1) {
    const recovered = await panel(path);
    expect(recovered.status).toBe(200);
    const stored = await recovered.json();
    expect(stored).toMatchObject({ intentId, dispatched: true });
    expect(stored.outcome).toEqual(receipt.outcome);
  }

  revoke();
  const denied = await panel(path);
  expect(denied.status).toBe(status);
  const body = await denied.json();
  expect(body).toMatchObject({ error: { code } });
  expect(body).not.toHaveProperty("outcome");
  // An error can carry details, so check that no part of the denial contains the receipt's message ID.
  expect(JSON.stringify(body)).not.toContain(receipt.outcome.data.delivery.messageId);
  expect(callbacks).toHaveLength(1);
  expect(runtimeWrites).toHaveLength(1);
});

it("refuses another candidate, a changed ref, and a missing explicit application entry", async () => {
  const { intentId } = await prepared({ ...candidateRef(application, "send"), call: operationCall("send") });
  await expectError(await dispatch(intentId, workspace), 404, "NOT_FOUND");
  await expectError(await dispatch(intentId, { ...application, app: { ...application.app, ref: "working" } }), 404, "NOT_FOUND");
  await expectError(await dispatch(intentId), 404, "NOT_FOUND");
  const wrongEntry = { ...application, app: { ...application.app, entryId: "missing-entry" } };
  await expectError(await panel("/panel-operations/intents", { ...candidateRef(application, "send"),
    source: wrongEntry, call: operationCall("send") }), 404, "NOT_FOUND");
  expect(callbacks).toEqual([]);
});

it.each(["member binding", "fixed parameter"] as const)("rejects confirmation and dispatch after changing the working %s", async change => {
  const body = { ...candidateRef(workspace, "send"), call: operationCall("send") };
  const { intentId } = await prepared(body);
  const initialMessage = fixedMessage;
  const changeBinding = () => {
    if (change === "member binding") candidateProjection = "alternate-chat";
    else fixedMessage = "A different bound message";
  };
  changeBinding();
  await expectError(await confirm(intentId, workspace), 409, "INTENT_CHANGED");
  await expectError(await dispatch(intentId, workspace), 409, "INTENT_CHANGED");
  expect(callbacks).toEqual([]);

  candidateProjection = projectionId;
  fixedMessage = initialMessage;
  expect(await (await dispatch(intentId, workspace)).json()).toMatchObject({ outcome: { kind: "success" } });
  changeBinding();
  await expectError(await dispatch(intentId, workspace), 409, "INTENT_CHANGED");
  expect(runtimeWrites).toHaveLength(1);
});

it.each([workspace, application])("does not grant an undeclared write on the same session from $kind", async source => {
  await expectError(await panel("/panel-operations/intents", { ...candidateRef(source, "rename"),
    call: operationCall("rename", { title: "New title" }) }), 422, PREVIEW_WRITE_FORBIDDEN);
  const missingMember = await panel("/panel-operations/intents", {
    ...candidateRef(source, "send"), memberPath: [{ member: "undeclared" }], call: operationCall("send"),
  });
  expect(missingMember.status).toBe(403);
  expect(intents.size).toBe(0);
});

it.each([workspace, application])("rejects file and dashboard writes from $kind preview", async source => {
  await expectError(await panel("/panel-operations/intents", {
    ...candidateRef(source, "stageFile"),
    call: operationCall("stageFile", { file: { kind: "upload", uploadId: key(7) } }),
  }), 422, PREVIEW_WRITE_FORBIDDEN);
  await expectError(await panel("/panel-operations/intents", {
    ...candidateRef(source, "createReportDashboard"),
    call: operationCall("createReportDashboard", { artifactId: key(8), name: "Preview" }),
  }), 422, PREVIEW_WRITE_FORBIDDEN);
  expect(intents.size).toBe(0);
  expect(runtimeWrites).toEqual([]);
});

it("does not turn a preview header into candidate admission or a reader identity", async () => {
  const body = { ...candidateRef(workspace, "send"), call: operationCall("send") };
  const preview = { [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader };
  await expectError(await panel("/panel-operations/intents", body, preview), 401, "UNAUTHENTICATED");
  builderAllowed = false;
  await expectError(await panel("/panel-operations/intents", body, { tk: token, ...preview }), 403, "FORBIDDEN");
  expect(intents.size).toBe(0);
  expect(callbacks).toEqual([]);
});

it("keeps a newly created session when its first send is refused by the owner's agent USE check", async () => {
  const creation = await prepared({ ...candidateRef(workspace, "create"), call: operationCall("create") });
  const created = await (await dispatch(creation.intentId, workspace)).json();
  const createdSessionId = creation.intentId;
  expect(created).toMatchObject({ outcome: { kind: "success", data: { sessionId: createdSessionId } } });

  const call = operationCall("send");
  const { intentId } = await prepared({
    ...candidateRef(workspace, "send"), call: { ...call, target: { ...call.target, primaryKey: createdSessionId } },
  });
  agentAllowed = false;
  const response = await dispatch(intentId, workspace);
  expect(await response.json()).toMatchObject({ kind: "dispatched", outcome: { kind: "refusal", code: "USE_REFUSED" } });
  expect(runtimeWrites.map(write => write.path)).toEqual(["/v1/sessions"]);
  expect(sessions.get(createdSessionId)).toMatchObject({ agent_id: agentId, owner_id: owner.userId });
});

it.each([undefined, "frame"] as const)("preserves the registered use and execution identity for root %s", async root => {
  const preparation = await prepared({ ...use, ...(root && { root }), operationId: "chat.send", call: operationCall("send") });
  const confirmation = await confirm(preparation.intentId, use);
  expect(await confirmation.json()).toEqual(preparation);
  const response = await dispatch(preparation.intentId);
  const receipt = await response.json();
  expect(receipt).toMatchObject({ outcome: { kind: "success", data: { sessionId } } });
  expect(await (await dispatch(preparation.intentId)).json()).toEqual(receipt);
  expect(callbacks).toHaveLength(1);
  expect(callbacks[0]?.headers.get(EXECUTION_CONTEXT_HEADER)).toBeNull();
  expect(callbacks[0]?.headers.get("tk")).toBe(token);
  expect(callbacks[0]?.body).toEqual({ message: root ? "frame message" : fixedMessage });
  expect(runtimeWrites[0]?.body).toMatchObject({ channel: { authority: { executionKind: "live" } } });
});
