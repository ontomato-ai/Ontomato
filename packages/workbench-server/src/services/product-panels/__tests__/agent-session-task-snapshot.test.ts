import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { AgentTasksSnapshot, ChannelAgentTask } from "@ontomato/contracts/agent-tasks";
import { AGENT_SESSION, platformObjectTypes, platformReadResultShapes } from "@ontomato/contracts/platform-object-types";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { RuntimeClient } from "../../../infrastructure/agent-runtime/client";
import { HttpError } from "../../../utils/errors";
import { assistantStore } from "../../assistant/store";
import type { RegisteredDataReadContext, RegisteredDataReadRegistration } from "../registered-data-read";

const backendGet = vi.hoisted(() => vi.fn());
vi.mock("../../../utils/backend-client", async original => ({
  ...await original<typeof import("../../../utils/backend-client")>(), backendGet,
}));

const id = (suffix: number) => `11111111-1111-4111-8111-${String(suffix).padStart(12, "0")}`;
const sessionId = id(1), delegatedId = id(2), originRunId = id(3), reviewRunId = id(4), reviewId = id(5);
const datasetId = id(6), queuedRunId = id(7), queuedInputId = id(8), failedRunId = id(9), failedInputId = id(10);
const owner = { domainId: "domain-1", userId: "owner-1" };
const createdAt = "2026-11-29T00:10:00.000Z";
const reviewScope = "review-scoped-caller";
const context = {
  owner,
  credentials: { token: "viewer-test-token" },
  selection: { kind: "platform", typeId: AGENT_SESSION, method: "taskSnapshot", primaryKey: sessionId },
  params: {},
} as RegisteredDataReadContext;

const delegated: ChannelAgentTask = {
  kind: "agent", id: delegatedId, root: { sessionId, runId: originRunId }, parentTaskId: null,
  status: "failed", error: { code: "TASK_FAILED", message: "Source returned no rows" }, createdAt,
  agentName: "Analyst", title: "Retrieve monthly totals",
  process: { mode: "inline", runtimeSessionId: id(11), runtimeRunId: id(12) },
  requestedBy: { session: { providerId: "private-provider", sessionId }, runId: originRunId },
  agentRef: { providerId: "private-provider", agentId: id(13) },
  sessionRef: { providerId: "private-provider", sessionId: id(11) }, runId: id(12),
  results: [{ kind: "dataset", href: "raw-result", title: "Internal result" }],
};
const reviewDisplay = { score: 82, summary: "Check the reporting period", conclusion: "Monthly totals match", fittedQuestion: "What were the monthly totals?" };
const reviewResult = { taskId: reviewId, ...reviewDisplay };
const raw: AgentTasksSnapshot = {
  sessionId,
  tasks: [delegated, {
    ...delegated, id: id(14), parentTaskId: delegatedId, status: "completed", error: null,
    process: { mode: "page", href: `/agents/chat?sessionId=${sessionId}` },
  }, {
    ...delegated, id: id(15), process: { mode: "page", href: "//private-provider.example/task" },
  }],
  qualityResults: [],
  queuedRuns: [{ runId: queuedRunId, inputIds: [queuedInputId], createdAt }],
  preparationFailures: [{ runId: failedRunId, inputId: failedInputId, error: "Could not start the run", createdAt }],
  pendingQuestions: [{ requestId: id(16), source: delegated.requestedBy, message: "Which period?", defaultAssumption: "Current period" }],
  notifications: [{
    id: id(17), runId: null, contextSeq: null, messageSeq: 1,
    message: { role: "notification", kind: "agent-message", source: { kind: "external" }, content: "Updated period", timestamp: 1 },
  }],
};

const declaration = platformObjectTypes[AGENT_SESSION]!.reads!;
let registration: RegisteredDataReadRegistration;
let continuous: NonNullable<RegisteredDataReadRegistration["continuous"]>;

beforeAll(async () => {
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  configureI18n({
    defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } },
  });
  const { registeredDataReads } = await import("../registered-data-reads");
  registration = registeredDataReads.find(read => read.typeId === AGENT_SESSION && read.method === "taskSnapshot")!;
  continuous = registration.continuous!;
});

async function read(view = context) {
  const plan = await registration.plan(view);
  expect(plan.reads[0]?.call).toBeUndefined();
  const value = await plan.present([{ status: "ready", payload: null }], view);
  return platformReadResultShapes.get(declaration.taskSnapshot!.result)!.schema.parse(value);
}

function source() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ start: controller => { writer = controller; }, cancel });
  const connect = vi.spyOn(RuntimeClient.prototype, "channelStream").mockResolvedValue(new Response(stream));
  return {
    cancel, connect,
    send(frame: unknown) { writer.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)); },
    close() { writer.close(); },
  };
}

beforeEach(() => {
  vi.stubEnv("API_BASE_URL", "https://ontology.test");
  vi.spyOn(assistantStore, "session").mockImplementation(async (session, viewer) => {
    if (session !== sessionId || viewer.userId !== owner.userId || viewer.domainId !== owner.domainId) {
      throw new HttpError(404, "Conversation not found", "NOT_FOUND");
    }
    return {
      id: sessionId, domain_id: owner.domainId, owner_id: owner.userId, agent_id: id(18),
      workspace_id: null, title: "Analysis", origin: "user", latest_run_id: null, application_id: null,
      created_at: new Date(createdAt), updated_at: new Date(createdAt),
    };
  });
  vi.spyOn(assistantStore, "turns").mockResolvedValue([{
    id: reviewRunId, session_id: sessionId, request_seq: 1, retrieval_scope_id: reviewScope, governance_record_id: null,
    input_hash: "test", class_names: [], admitted: true, settled: true, quality_pending: false, created_at: new Date(createdAt),
  }]);
  backendGet.mockImplementation(async (path, _url, { headers }) => {
    expect(path).toBe(`/ontology/retrieval-callers/${reviewScope}/quality`);
    expect(headers).toMatchObject({ "X-Ontomato-Retrieval-Caller-Id": reviewScope, "X-Domain-Id": owner.domainId });
    return { text: JSON.stringify({
      quality: [{
        kind: "quality", id: reviewId, parentTaskId: delegatedId, status: "completed", error: null, createdAt,
        process: { mode: "none" }, checks: { datasets: [{ id: datasetId, title: "Monthly totals" }] },
      }],
      qualityResults: [{ ...reviewResult, taskId: id(19) }, reviewResult],
      settled: true,
    }) };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  backendGet.mockReset();
});

it("reads the display cards, queue and failures of a real session through its object registration", async () => {
  expect(declaration.taskSnapshot).toMatchObject({ source: "object", params: {} });
  expect(declaration.tasks).toMatchObject({ source: "type", result: "panelRecordQuery" });
  vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue(raw);

  const snapshot = await read();
  expect(snapshot).toEqual({
    sessionId,
    tasks: [
      {
        kind: "agent", id: delegatedId, root: { sessionId, runId: originRunId }, parentTaskId: null,
        createdAt, agentName: "Analyst", title: delegated.title, status: "failed", error: delegated.error,
        process: { mode: "inline" },
      },
      expect.objectContaining({ id: id(14), parentTaskId: delegatedId, process: { mode: "page", href: `/agents/chat?sessionId=${sessionId}` } }),
      expect.objectContaining({ id: id(15), process: { mode: "none" } }),
      {
        kind: "quality", id: reviewId, root: { sessionId, runId: reviewRunId },
        status: "completed", error: null, result: reviewDisplay, checks: { datasets: [{ id: datasetId, title: "Monthly totals" }] },
      },
    ],
    queuedRuns: [{ runId: queuedRunId, inputIds: [queuedInputId] }],
    preparationFailures: [{ runId: failedRunId, inputId: failedInputId, error: raw.preparationFailures![0]!.error }],
  });
});

it("checks session access for reads and for each admission before using a downstream source", async () => {
  const request = vi.spyOn(RuntimeClient.prototype, "request");
  const connect = vi.spyOn(RuntimeClient.prototype, "channelStream");
  for (const viewer of [{ ...owner, userId: "another-user" }, { ...owner, domainId: "another-domain" }]) {
    const denied = { ...context, owner: viewer };
    await expect(read(denied)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(continuous.admit!(denied)).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  }
  expect(request).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  expect(backendGet).not.toHaveBeenCalled();
});

it("replaces the entire value on Runtime changes, including history-only changes, and releases the stream", async () => {
  expect(continuous.delivery).toBe("value");
  const upstream = source();
  const sink = { append: vi.fn(), value: vi.fn(), end: vi.fn() };
  const request = vi.spyOn(RuntimeClient.prototype, "request").mockResolvedValue(raw);
  const first = await read();
  request.mockClear();
  await continuous.admit!(context);
  const release = await continuous.open(context, undefined, sink);
  const emit = (snapshot: AgentTasksSnapshot) => upstream.send({ ...snapshot, type: "tasks_snapshot", settled: false });
  try {
    upstream.send({ type: "ready" });
    emit(raw);
    emit({ ...raw, pendingQuestions: [] });
    emit({ sessionId, tasks: [], qualityResults: [] });
    await vi.waitFor(() => expect(sink.value).toHaveBeenCalledTimes(3));
    expect(sink.value).toHaveBeenNthCalledWith(1, { status: "ready", value: first });
    expect(sink.value).toHaveBeenNthCalledWith(2, { status: "ready", value: first });
    expect(sink.value).toHaveBeenNthCalledWith(3, { status: "ready", value: {
      sessionId, tasks: [expect.objectContaining({ id: reviewId })], queuedRuns: [], preparationFailures: [],
    } });
    expect(upstream.connect).toHaveBeenCalledWith(`/v1/channel/sessions/${sessionId}/events`, expect.any(AbortSignal));
    expect(request).not.toHaveBeenCalled();
    expect(sink.append).not.toHaveBeenCalled();
  } finally {
    release();
  }
  expect(upstream.connect.mock.calls[0]![1].aborted).toBe(true);
  expect(upstream.cancel).toHaveBeenCalled();
  expect(sink.end).not.toHaveBeenCalled();
});

it("ends a continuous read when its upstream closes", async () => {
  const upstream = source();
  const sink = { append: vi.fn(), value: vi.fn(), end: vi.fn() };
  await continuous.admit!(context);
  const release = await continuous.open(context, undefined, sink);
  try {
    upstream.close();
    await vi.waitFor(() => expect(sink.end).toHaveBeenCalledWith(expect.objectContaining({ status: "error" })));
  } finally {
    release();
  }
});

const missingTaskName = { code: "DELEGATED_TASK_NAME_MISSING", message: "Stored delegated task has no display name" };

it("reports a name failure to the registered read and refuses an initial continuous read without a value", async () => {
  const failure = new HttpError(500, missingTaskName.message, missingTaskName.code);
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(failure);
  vi.spyOn(RuntimeClient.prototype, "channelStream").mockRejectedValue(failure);
  await expect(read()).rejects.toMatchObject({ status: 500, ...missingTaskName });

  const sink = { append: vi.fn(), value: vi.fn(), end: vi.fn() };
  await continuous.admit!(context);
  const release = await continuous.open(context, undefined, sink);
  try {
    await vi.waitFor(() => expect(sink.end).toHaveBeenCalledWith({ status: "error", ...missingTaskName }));
    expect(sink.value).not.toHaveBeenCalled();
    expect(sink.append).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

it("ends a registered task observation with the named error after a ready snapshot", async () => {
  const upstream = source();
  const sink = { append: vi.fn(), value: vi.fn(), end: vi.fn() };
  await continuous.admit!(context);
  const release = await continuous.open(context, undefined, sink);
  try {
    upstream.send({ type: "ready" });
    upstream.send({ ...raw, type: "tasks_snapshot", settled: false });
    await vi.waitFor(() => expect(sink.value).toHaveBeenCalledOnce());
    expect(sink.value).toHaveBeenCalledWith(expect.objectContaining({ status: "ready" }));

    upstream.send({ type: "error", error: missingTaskName });
    await vi.waitFor(() => expect(sink.end).toHaveBeenCalledWith({ status: "error", ...missingTaskName }));
    expect(sink.value).toHaveBeenCalledOnce();
    expect(sink.append).not.toHaveBeenCalled();
  } finally {
    release();
  }
});
