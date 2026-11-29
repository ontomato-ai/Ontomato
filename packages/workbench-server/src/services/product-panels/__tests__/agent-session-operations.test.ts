import { createServer, type Server } from "node:http";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AGENT_EXECUTION_HEADER } from "@ontomato/contracts/agent-runtime-business-callbacks";
import { AGENT_SESSION, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { panelHumanOperationPreparationSchema, type PanelAgentRunRef, type PanelOperationIntent } from "@ontomato/contracts/panel-agent";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { installWorkbenchIdentity } from "../../../identity/installed";
import type { WorkbenchIdentity } from "../../../identity/types";
import { RuntimeClient } from "../../../infrastructure/agent-runtime/client";
import { HttpError } from "../../../utils/errors";
import { assistantStore, type AgentRow } from "../../assistant/store";

const mocks = vi.hoisted(() => ({
  query: vi.fn(), entry: vi.fn(), panel: vi.fn(), placement: vi.fn(), requireObject: vi.fn(), caller: vi.fn(),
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

const id = (suffix: number) => "11111111-1111-4111-8111-" + String(suffix).padStart(12, "0");
const sessionId = id(1), foreignSessionId = id(2), agentId = id(3), runId = id(4);
const messageId = id(5), questionId = id(6), viewId = id(7);
const owner = { domainId: "test-domain", userId: "alice" };
const token = "human-test-token";
const actor = { id: id(8), domainId: owner.domainId };
const target = { kind: "object", objectType: AGENT_SESSION, primaryKey: sessionId };
const use = { id: "chat", panelId: "chat-panel", path: "/applications/app/chat", pageKey: "chat", names: { en: "Chat" } };
const ref = { applicationId: "app", useId: use.id };
const operationIds = { send: "agentSessions.send", cancel: "agentSessions.cancel", answer: "agentSessions.answer" } as const;
const pageSkillContext = {
  ...ref, entryKey: use.id, panelId: use.panelId, path: use.path, pageKey: use.pageKey,
  memberPath: [{ member: "chat" }],
};
const presentationBinding = { viewId };
const intents = new Map<string, PanelOperationIntent>();
let server: Server;
let origin: string;
let runtimeRequest: ReturnType<typeof vi.spyOn<RuntimeClient, "request">>;

beforeAll(async () => {
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  installWorkbenchIdentity({ requireDomainId: ({ domainId }) => domainId! } as WorkbenchIdentity);
  const { panelOperationsRouter } = await import("../../../api/routes/product-panels");
  const { default: assistantRouter } = await import("../../../api/routes/assistant");
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.header("tk") !== token) return void res.sendStatus(401);
    Object.assign(req, owner, { token, apiKey: req.header("X-API-Key"), locale: "en" });
    next();
  });
  app.use("/api", panelOperationsRouter);
  app.use("/api/assistant", assistantRouter);
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  origin = "http://127.0.0.1:" + address.port;
}, 30_000);

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

beforeEach(() => {
  intents.clear();
  vi.stubEnv("AGENT_RUNTIME_CALLBACK_URL", origin);
  const member = { target: { projectionId: "chat-projection" }, inputs: { session: { state: "session" } } };
  mocks.entry.mockResolvedValue({ use, framePanelId: "frame" });
  mocks.panel.mockResolvedValue({
    id: use.panelId, manifest: {
      state: { session: { type: { kind: "object", objectType: AGENT_SESSION } } },
      members: { chat: member },
    },
  });
  mocks.placement.mockResolvedValue({
    member, projection: {
      id: member.target.projectionId,
      inputs: { session: { kind: "object", objectType: AGENT_SESSION } },
      data: {},
      operations: Object.fromEntries(Object.entries(operationIds).map(([name, op]) => [
        name, { operation: { kind: "PlatformOperation", id: op }, target: { input: "session" } },
      ])),
    },
  });
  mocks.query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.startsWith("SELECT s.*, a.application_id FROM assistant_sessions")) {
      const rows = values[0] === sessionId && values[1] === owner.domainId && values[2] === owner.userId
        ? [{ id: sessionId, agent_id: agentId, title: "Chat", workspace_id: null }]
        : [];
      return { rowCount: rows.length, rows };
    }
    if (sql.startsWith("SELECT session_id FROM assistant_turns")) return { rows: [] };
    if (sql.startsWith("SELECT t.* FROM assistant_turns")) return { rowCount: 1, rows: [{ id: runId, session_id: sessionId }] };
    if (sql.startsWith("SELECT confirm_before_execute FROM panel_operation_settings")) return { rows: [{ confirm_before_execute: false }] };
    const intent = intents.get(String(values[2]));
    if (sql.startsWith("SELECT intent FROM panel_operation_intents")) return { rows: intent ? [{ intent }] : [] };
    if (sql.startsWith("INSERT INTO panel_operation_intents")) {
      intents.set(String(values[1]), structuredClone(values[4] as PanelOperationIntent));
      return { rows: [] };
    }
    if (sql.includes("id<>$3")) return { rows: [] };
    if (sql.includes("SET intent=$4::jsonb")) {
      if (intent?.dispatched) return { rowCount: 0 };
      intents.set(String(values[2]), structuredClone(values[3] as PanelOperationIntent));
      return { rowCount: 1 };
    }
    if (sql.includes("'{outcome}'")) {
      intent!.outcome = JSON.parse(String(values[3]));
      return { rowCount: 1 };
    }
    throw new Error("Unexpected SQL: " + sql);
  });
  vi.spyOn(assistantStore, "agent").mockResolvedValue({
    id: agentId, domain_id: owner.domainId, owner_id: owner.userId, enabled: true, kind: "custom", class_names: [],
  } as AgentRow);
  mocks.requireObject.mockImplementation(async (_request, credentials) => {
    if (credentials.apiKey === "no-use") throw new HttpError(403, "USE was refused", "USE_REFUSED");
  });
  mocks.caller.mockResolvedValue(actor);
  vi.spyOn(RuntimeClient.prototype, "run").mockRejectedValue(new HttpError(404, "Not started", "NOT_FOUND"));
  runtimeRequest = vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async (path, _method, raw, key) => {
    if (path.endsWith("/bind") || path.endsWith("/cancel")) return;
    if (path !== "/v1/channel/sessions/" + sessionId + "/runs") throw new Error("Unexpected Runtime call: " + path);
    const body = raw as { replyTo?: string; selectedOption?: number; input: { content: string; timestamp: number } };
    const message = body.replyTo
      ? { ...body.input, role: "notification", kind: "agent-answer", source: { kind: "user" }, replyTo: body.replyTo, selectedOption: body.selectedOption }
      : body.input;
    return {
      delivery: {
        messageId, sessionRef: { providerId: "workbench", sessionId },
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

async function prepare(name: keyof typeof operationIds, input: object, { primaryKey = sessionId, headers, agentRun }: {
  primaryKey?: string; headers?: Record<string, string>; agentRun?: PanelAgentRunRef;
} = {}) {
  const response = await post("/panel-operations/intents", {
    ...ref, operationId: "chat." + name, call: { target: { ...target, primaryKey }, input }, agentRun,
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
      credential: { token, apiKey: null },
    }), intentId,
  ]]);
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

const messageOperations = [
  ["send", { message: "Send on my behalf" }],
  ["answer", { message: "Yes", replyTo: questionId }],
] as const;

it.each(messageOperations)("keeps the trusted agent marker and refuses an agent attempting to %s as the user", async (name, input) => {
  const headers = { [AGENT_EXECUTION_HEADER]: id(9) };
  const { intentId } = await prepare(name, input, { headers });
  expect(await dispatch(intentId, headers)).toMatchObject({ outcome: { kind: "refusal", code: "FORBIDDEN" } });
  expect(mocks.caller).not.toHaveBeenCalled();
  expect(runtimeRequest).not.toHaveBeenCalled();
});

it.each(messageOperations)("refuses an automatic agent-page %s even when dispatched by the browser", async (name, input) => {
  const session = { providerId: "workbench", sessionId };
  vi.mocked(RuntimeClient.prototype.run).mockResolvedValueOnce({
    run: { id: runId, sessionId, status: "running", channel: {
      authority: { executionKind: "live" }, userRecipient: { session, actor },
    } },
  } as Awaited<ReturnType<RuntimeClient["run"]>>);
  const prepared = await prepare(name, input, { agentRun: { sessionId, runId, toolCallId: "page-action" } });
  expect(prepared.autoMode).toBe(true);
  expect(await dispatch(prepared.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "FORBIDDEN" } });
  expect(mocks.caller).not.toHaveBeenCalled();
  expect(runtimeRequest).not.toHaveBeenCalled();
});

it("keeps the original session, run and agent USE permission checks", async () => {
  const foreignSend = await prepare("send", { message: "Hi" }, { primaryKey: foreignSessionId });
  expect(await dispatch(foreignSend.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "NOT_FOUND" } });

  const limited = await prepare("send", { message: "Hi" });
  expect(await dispatch(limited.intentId, { "X-API-Key": "no-use" })).toMatchObject({ outcome: { kind: "refusal", code: "USE_REFUSED" } });
  expect(mocks.requireObject).toHaveBeenCalledWith(expect.objectContaining({ verb: "USE" }), expect.objectContaining({ apiKey: "no-use" }));

  vi.mocked(RuntimeClient.prototype.run).mockResolvedValueOnce(
    { run: { sessionId: foreignSessionId } } as Awaited<ReturnType<RuntimeClient["run"]>>,
  );
  const foreignRun = await prepare("cancel", { runId });
  expect(await dispatch(foreignRun.intentId)).toMatchObject({ outcome: { kind: "refusal", code: "NOT_FOUND" } });
  expect(runtimeRequest).not.toHaveBeenCalled();
});
