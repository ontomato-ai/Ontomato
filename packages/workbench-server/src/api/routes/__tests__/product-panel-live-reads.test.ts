import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import express, { type Request, type RequestHandler, type Response } from "express";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadFrameSchema,
  productPanelReadResponseSchema,
  type ProductPanelLiveReadFrame,
  type ProductPanelLiveReadItem,
} from "@ontomato/contracts/panel-host";
import type { ParsedLogRecord, ParsedLogSource } from "@ontomato/contracts/observe";
import { SERVICE_LOG } from "@ontomato/contracts/platform-object-types";
import { readSseData } from "@ontomato/contracts/sse";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import { objectDecisions } from "../../../__tests__/fixtures/agent-object-decisions";
import { RuntimeClient } from "../../../infrastructure/agent-runtime/client";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import type { JavaPanelRead } from "../../../services/product-panels/java-panel-reads";
import { HttpError } from "../../../utils/errors";

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), query: vi.fn(), subscribe: vi.fn() }));
vi.mock("../../../utils/backend-client", async original => ({
  ...await original<typeof import("../../../utils/backend-client")>(), backendGet: mocks.get, backendPost: mocks.post,
}));
vi.mock("@ontomato/contracts/platform-object-types", async original => {
  const actual = await original<typeof import("@ontomato/contracts/platform-object-types")>();
  const { z } = await import("zod");
  const shape = {
    id: "example:BackendAppend/Line", meaning: "One backend append test line.",
    schema: z.object({ message: z.string() }).strict(),
  };
  const owner = {
    source: "type" as const, parameterMode: "fixed" as const,
    params: { term: "keyword" as const }, delivery: "append" as const, result: shape,
  };
  return {
    ...actual,
    platformObjectTypes: {
      ...actual.platformObjectTypes,
      "example:BackendAppend": { reads: { tail: { ...owner, result: shape.id } } },
    },
    platformReadResultShapes: new Map([...actual.platformReadResultShapes, [shape.id, shape]]),
    readOwnerDeclaration(kind: string, typeId: string, method: string) {
      if (kind === "PlatformObjectType" && typeId === "example:BackendAppend" && method === "tail") return owner;
      return actual.readOwnerDeclaration(kind, typeId, method);
    },
  };
});
vi.mock("../../../infrastructure/postgres", async original => ({
  ...await original<typeof import("../../../infrastructure/postgres")>(), getPostgresPool: () => ({ query: mocks.query }),
}));
vi.mock("../../../platform/diagnosis/observe/live-logs", () => ({ subscribeLiveLogs: mocks.subscribe }));
vi.mock("../../../product/installed", () => ({
  workbenchProduct: () => ({ logSource: "ontomato" }),
}));
vi.mock("../../../utils/request-identity", async original => ({
  ...await original<typeof import("../../../utils/request-identity")>(),
  requireDomainId: (identity: typeof reader) => identity.domainId,
}));

const reader = { userId: "reader", domainId: "domain-a" };
const source = { kind: "frame", applicationId: "operations", useId: "live-logs" } as const;
const panelId = "live-log-panel";
const projections = {
  workbench: { id: "workbench-log-column", source: "workbench" },
  backend: { id: "backend-log-column", source: "backend" },
  append: { id: "backend-append-column", source: "backend" },
} as const;
const appendType = "example:BackendAppend";
const appendMember: ProductPanelLiveReadItem = {
  source, memberPath: [{ member: "append" }], dataName: "lines", inputs: {}, position: "P",
};
const reads: ProductPanelLiveReadItem[] = [
  { source, memberPath: [{ member: "workbench" }], dataName: "lines", inputs: {}, position: 20 },
  { source, memberPath: [{ member: "backend" }], dataName: "lines", inputs: {} },
];
const authenticate = vi.fn<Parameters<RequestHandler>, void>();
let router: ReturnType<typeof import("../product-panel-data").createProductPanelReadRouter>;

beforeAll(async () => {
  configureI18n({
    defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false,
    packs: { en: { ...enLocaleMeta, messages: en } },
  });
  installContentLayout({ runtimeRoot: tmpdir(), publicSkillsRoot: tmpdir(), prompts: [], knowledgeRoot: tmpdir(), runtimeResources: [] });
  router = (await import("../product-panel-data")).createProductPanelReadRouter(authenticate);
});

const streams: { disconnect: () => void }[] = [];

function postReads(items = reads, token?: string | null) {
  return postReadRequest(PANEL_LIVE_READS_PATH, { reads: items }, token);
}

function postReadRequest(path: string, body: unknown, token: string | null = "reader-token") {
  const headers = { ...(token !== null && { tk: token }) };
  const req = Object.assign(new EventEmitter(), {
    method: "POST", url: path, path,
    body, query: {}, headers, protocol: "https",
    header: (name: string) => headers[name as keyof typeof headers],
  }) as unknown as Request;
  const chunks: string[] = [];
  const responseHeaders = new Map<string, string>();
  const next = vi.fn();
  const json = vi.fn();
  const res = Object.assign(new EventEmitter(), {
    json,
    writableEnded: false,
    setHeader(name: string, value: string) { responseHeaders.set(name, value); },
    write(data: string) { chunks.push(data); },
    end() { this.writableEnded = true; },
  });
  router(req, res as unknown as Response, next);
  const stream = {
    disconnect: () => res.emit("close"),
    responseHeaders,
    next,
    json,
    frames: () => chunks.join("").split("\n")
      .filter(line => line.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)))
      .filter(data => data.ok !== true)
      .map(data => productPanelLiveReadFrameSchema.parse(data)),
  };
  streams.push(stream);
  return stream;
}

const heartbeatMs = 15_000;
let deniedProjection: string | undefined;
let entryAllowed: boolean;
let logsPermission: boolean;
let workbenchSource: string;
const admissions: JavaPanelRead[][] = [];
const appendAdmissions: JavaPanelRead[] = [];
const appendCalls: JavaPanelRead[] = [];
let appendAllowed: boolean;
let appendAdmissionGate: Promise<void> | undefined;
let appendResponseGate: Promise<void> | undefined;
let appendResponder: (read: JavaPanelRead) => unknown | Promise<unknown>;
const permissionChecks: unknown[] = [];
const tails = new Map<ParsedLogSource, {
  emit: (seq: number, record: ParsedLogRecord) => void;
  close: ReturnType<typeof vi.fn>;
}>();

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "reader-fixture");
  deniedProjection = undefined;
  entryAllowed = true;
  logsPermission = true;
  workbenchSource = projections.workbench.source;
  admissions.length = 0;
  appendAdmissions.length = 0;
  appendCalls.length = 0;
  appendAllowed = true;
  appendAdmissionGate = undefined;
  appendResponseGate = undefined;
  appendResponder = () => ({ status: "ready", items: [], next: "Q", readAfterMs: 60_000 });
  permissionChecks.length = 0;
  tails.clear();

  mocks.post.mockImplementation(async (_endpoint, url: string, body, options) => {
    expect(options.headers.tk).toBe("reader-token");
    if (url.endsWith("/authorization/objects/decide-batch")) {
      return { text: JSON.stringify(objectDecisions(body, request =>
        "target" in request && request.verb === "USE"
          && (request.target.id === projections.backend.id || request.target.id === projections.append.id),
      )) };
    }
    if (url.endsWith("/internal/workbench-management/require")) {
      permissionChecks.push(body);
      if (!logsPermission) throw new HttpError(403, "Log access revoked");
      return { status: 204, text: "" };
    }
    if (!url.endsWith("/internal/workbench-panel-reads")) throw new Error(`Unexpected backend request: ${url}`);
    if (body.kind === "locate") return { text: JSON.stringify({ viewer: reader, entries: [{
      kind: "ready", entry: {
        applicationId: source.applicationId, framePanelId: panelId,
        use: { id: source.useId, names: { en: "Live Logs" }, pageKey: "logs", panelId, path: "/operations/logs" },
      },
    }] }) };
    if (body.kind !== "read") throw new Error(`Unexpected panel read request: ${body.kind}`);
    const batch = body.reads as JavaPanelRead[];
    admissions.push(batch);
    const results = await Promise.all(batch.map(async read => {
      if (!entryAllowed && read.source.applicationId === source.applicationId && read.source.useId === source.useId)
        return { status: "forbidden", code: "ENTRY_FORBIDDEN", error: "Entry access denied" };
      if (deniedProjection && read.uses.some(use => use.target.id === deniedProjection))
        return { status: "forbidden", error: "Projection access denied" };
      if (read.call?.action === "admit") {
        appendAdmissions.push(read);
        if (appendAdmissionGate) await appendAdmissionGate;
        return appendAllowed ? { status: "ready" } : { status: "forbidden", error: "Backend append access revoked" };
      }
      if (read.call?.action === "append") {
        appendCalls.push(read);
        if (appendResponseGate) await appendResponseGate;
        return appendResponder(read);
      }
      return { status: "ready" };
    }));
    return { text: JSON.stringify({ viewer: reader, results }) };
  });

  const time = new Date("2026-11-29T00:00:00Z");
  const base = { name: "Logs", description: "", visibility: "domain", revision: 1, createdAt: time, updatedAt: time };
  mocks.query.mockImplementation(async (_sql, [domainId, selected]: [string, string | string[]]) => {
    const ids = typeof selected === "string" ? [selected] : selected;
    if (ids.includes(panelId)) return { rows: [{
      ...base, id: panelId, domainId, ownerId: "author", definition: {
        ...base, content: { html: "<div></div>" },
        manifest: { state: {}, members: Object.fromEntries(Object.entries(projections).map(([member, { id }]) =>
          [member, { target: { projectionId: id } }])) },
      },
    }] };
    return { rows: Object.values(projections).filter(projection => ids.includes(projection.id)).map(projection => ({
      ...base, id: projection.id, domainId, ownerId: "author", definition: {
        ...base, componentId: "@ontomato/sdk:ServiceLogColumn", config: {}, inputs: {}, outputs: {},
        data: { lines: projection === projections.append ? {
          source: { type: { kind: "PlatformObjectType", id: appendType } },
          read: "tail", params: { term: { literal: "backend" } },
        } : {
          source: { type: { kind: "PlatformObjectType", id: SERVICE_LOG } },
          read: "lines", params: { source: { literal: projection === projections.workbench ? workbenchSource : projection.source } },
        } },
      },
    })) };
  });
  mocks.subscribe.mockImplementation((_id, filter, emit) => {
    const close = vi.fn();
    tails.set(filter.source[0], { emit, close });
    return close;
  });
});

afterEach(() => {
  for (const stream of streams.splice(0)) stream.disconnect();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function latch<T = void>() {
  let open!: (value: T) => void;
  const reached = new Promise<T>(resolve => { open = resolve; });
  return { open, reached };
}

function holdAdmission(stage: "placement" | "owner") {
  let allow!: () => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => { allow = resolve; fail = reject; });
  const entered = vi.fn();
  const started = latch();
  const answered = latch();
  const answer = mocks.post.getMockImplementation()!;
  mocks.post.mockImplementation(async (...args) => {
    const [, url, body] = args;
    const matches = stage === "placement"
      ? url.endsWith("/internal/workbench-panel-reads") && body.kind === "read"
      : url.endsWith("/internal/workbench-management/require");
    if (!matches) return answer(...args);
    entered();
    started.open();
    await pending;
    const result = await answer(...args);
    answered.open();
    return result;
  });
  return { entered, started: started.reached, answered: answered.reached, allow, fail };
}

it("rejects a branded workbench source without stopping the backend member", async () => {
  workbenchSource = "ontomato";
  const stream = postReads();
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.frames()).toMatchObject([{ kind: "status", index: 0, response: { status: "error" } }]);
  expect(mocks.subscribe).toHaveBeenCalledTimes(1);
  expect(mocks.subscribe).toHaveBeenCalledWith(expect.any(String), { source: ["backend"] },
    expect.any(Function), expect.any(Function), { token: "reader-token" });
});

it("streams member frames after the HTTP request body completes and releases on response abort", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  deniedProjection = projections.workbench.id;
  const admission = holdAdmission("placement");
  const requestClosed = latch<{ complete: boolean; response: Response }>();
  const responseClosed = latch();
  const closeSource = vi.fn();
  const record: ParsedLogRecord = {
    source: "backend", logId: "d5ab86a6-8011-4d89-8f82-24ea43ea2e11", message: "First backend log",
  };
  mocks.subscribe.mockImplementationOnce((_id, _filter, emit) => {
    emit(31, record);
    return closeSource;
  });

  const app = express();
  app.use((req, res, next) => {
    req.once("close", () => requestClosed.open({ complete: req.complete, response: res }));
    res.once("close", responseClosed.open);
    next();
  });
  app.use(express.json());
  app.use(router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  const client = new AbortController();
  const initialTimers = vi.getTimerCount();
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${PANEL_LIVE_READS_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", tk: "reader-token" },
      body: JSON.stringify({ reads }),
      signal: client.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const opened = latch();
    const received = latch();
    const frames: ProductPanelLiveReadFrame[] = [];
    const finished = readSseData(response, data => {
      if (data && typeof data === "object" && "ok" in data && data.ok === true) {
        opened.open();
      } else {
        frames.push(productPanelLiveReadFrameSchema.parse(data));
        if (frames.length === 2) received.open();
      }
      return false;
    }, () => true).then(completed => ({ completed }), error => ({ error }));

    const [request] = await Promise.all([requestClosed.reached, admission.started, opened.reached]);
    expect(request.complete).toBe(true);
    expect(frames).toEqual([]);
    const endedWhileWaiting = request.response.writableEnded;
    const timersWhileWaiting = vi.getTimerCount();

    admission.allow();
    await admission.answered;
    const delivery = await Promise.race([received.reached.then(() => "delivered"), finished]);
    expect(admissions).toHaveLength(1);
    expect({ endedWhileWaiting, timersWhileWaiting, delivery, frames }).toEqual({
      endedWhileWaiting: false,
      timersWhileWaiting: initialTimers + 1,
      delivery: "delivered",
      frames: [
        { kind: "status", index: 0, response: { status: "forbidden", reason: "Projection access denied" } },
        { kind: "append", index: 1, items: [record], position: 31 },
      ],
    });
    expect(mocks.subscribe).toHaveBeenCalledTimes(1);
    expect(closeSource).not.toHaveBeenCalled();

    client.abort();
    await responseClosed.reached;
    expect(await finished).toMatchObject({ error: { name: "AbortError" } });
    expect(closeSource).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(initialTimers);
  } finally {
    admission.allow();
    client.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it("resumes a same-name Java append without a Node registration and emits nothing for an empty batch", async () => {
  appendResponder = read => read.call?.position === "P"
    ? { status: "ready", items: [], next: "Q", readAfterMs: 500 }
    : { status: "ready", items: [{ message: "retained" }], next: "R", position: "R", readAfterMs: 60_000 };
  const stream = postReads([appendMember]);
  await vi.advanceTimersByTimeAsync(0);

  expect(stream.frames()).toEqual([]);
  expect(appendCalls.map(read => read.call?.position)).toEqual(["P"]);
  expect(appendAdmissions.at(-1)?.call).toMatchObject({ type: appendType, name: "tail", action: "admit" });
  expect(appendAdmissions.at(-1)?.call?.position).toBeUndefined();
  expect(admissions.map(batch => batch[0]?.call?.action)).toEqual(["admit", "append"]);
  expect(mocks.subscribe).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(500);
  expect(appendCalls.map(read => read.call?.position)).toEqual(["P", "Q"]);
  expect(stream.frames()).toEqual([
    { kind: "append", index: 0, items: [{ message: "retained" }], position: "R" },
  ]);

  stream.disconnect();
  appendCalls.length = 0;
  postReads([appendMember]);
  await vi.advanceTimersByTimeAsync(0);
  expect(appendCalls[0]?.call?.position).toBe("P");
});

it("uses owner-only admission on the fixed heartbeat, holds the in-flight Java batch, and keeps companions independent", async () => {
  appendResponder = () => ({ status: "ready", items: [{ message: "held" }], next: "Q", position: "R", readAfterMs: 60_000 });
  const responseHold = latch();
  appendResponseGate = responseHold.reached;
  const stream = postReads([reads[0]!, appendMember]);
  await vi.advanceTimersByTimeAsync(0);
  expect(appendCalls).toHaveLength(1);
  expect(admissions).toHaveLength(2);
  expect(admissions[0]).toHaveLength(2);
  expect(admissions[0]?.filter(read => read.call?.action === "admit")).toHaveLength(1);

  const admissionHold = latch();
  appendAdmissionGate = admissionHold.reached;
  await vi.advanceTimersByTimeAsync(heartbeatMs);
  expect(appendAdmissions).toHaveLength(2);
  expect(admissions).toHaveLength(3);
  expect(admissions[2]).toHaveLength(2);
  expect(admissions[2]?.filter(read => read.call?.action === "admit")).toHaveLength(1);
  responseHold.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.frames().some(frame => frame.kind === "append" && frame.index === 1)).toBe(false);

  admissionHold.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.frames()).toEqual(expect.arrayContaining([
    { kind: "append", index: 1, items: [{ message: "held" }], position: "R" },
    expect.objectContaining({ kind: "heartbeat" }) as ProductPanelLiveReadFrame,
  ]));
  appendAdmissionGate = undefined;

  appendAllowed = false;
  await vi.advanceTimersByTimeAsync(heartbeatMs);
  expect(stream.frames()).toContainEqual({
    kind: "status", index: 1, response: { status: "forbidden", reason: "Backend append access revoked" },
  });
  tails.get("ontomato")!.emit(21, { source: "ontomato", message: "companion" });
  expect(stream.frames()).toContainEqual({
    kind: "append", index: 0, items: [{ source: "ontomato", message: "companion" }], position: 21,
  });
});

it("reports an ordinary Java append failure as an error rather than permission loss", async () => {
  appendResponder = () => { throw new Error("owner store down"); };
  const stream = postReads([appendMember]);
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.frames()).toEqual([
    { kind: "status", index: 0, response: { status: "error", message: "owner store down" } },
  ]);
});

it("holds ordered appends throughout heartbeat admission and delivers them once after renewal", async () => {
  const stream = postReads();
  await vi.advanceTimersByTimeAsync(0);
  const workbench = tails.get("ontomato")!;
  const before = { source: "ontomato", message: "Before renewal" } as const;
  const duringPlacement = { ...before, message: "While placement is pending" };
  const duringOwner = { ...before, message: "While owner access is pending" };
  const after = { ...before, message: "After renewal" };
  workbench.emit(21, before);
  const previousFrames = stream.frames();
  const placement = holdAdmission("placement");
  const owner = holdAdmission("owner");

  await vi.advanceTimersByTimeAsync(heartbeatMs);
  expect(placement.entered).toHaveBeenCalledTimes(1);
  workbench.emit(22, duringPlacement);
  const whilePlacementPending = stream.frames();
  placement.allow();
  await vi.advanceTimersByTimeAsync(0);
  expect(owner.entered).toHaveBeenCalled();
  workbench.emit(23, duringOwner);
  const whileOwnerPending = stream.frames();
  owner.allow();
  await vi.advanceTimersByTimeAsync(0);
  workbench.emit(24, after);

  expect({ whilePlacementPending, whileOwnerPending }).toEqual({
    whilePlacementPending: previousFrames, whileOwnerPending: previousFrames,
  });
  expect(stream.frames().filter(frame => frame.kind === "append")).toEqual([
    { kind: "append", index: 0, items: [before], position: 21 },
    { kind: "append", index: 0, items: [duringPlacement], position: 22 },
    { kind: "append", index: 0, items: [duringOwner], position: 23 },
    { kind: "append", index: 0, items: [after], position: 24 },
  ]);
  expect(stream.frames().filter(frame => frame.kind === "heartbeat")).toHaveLength(1);
  expect(workbench.close).not.toHaveBeenCalled();
});

it("rechecks placement and owner access on fixed heartbeats and closes only the refused source", async () => {
  const stream = postReads();
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.next).not.toHaveBeenCalled();
  expect(stream.responseHeaders.get("Content-Type")).toBe("text/event-stream");
  expect(mocks.subscribe).toHaveBeenCalledTimes(2);
  expect(mocks.subscribe).toHaveBeenCalledWith(expect.any(String), { source: ["ontomato"], sinceSeq: 20 },
    expect.any(Function), expect.any(Function), { token: "reader-token" });
  expect(admissions).toHaveLength(1);
  expect(admissions[0]).toHaveLength(2);
  expect(admissions[0]!.every(item => !item.call)).toBe(true);
  const managementCheck = { operationId: workbenchManagement.opsLogsRead.id, domainId: reader.domainId };
  expect(permissionChecks).toEqual([managementCheck, managementCheck]);

  const workbench = tails.get("ontomato")!;
  const backend = tails.get("backend")!;
  deniedProjection = projections.workbench.id;
  await vi.advanceTimersByTimeAsync(5000);
  const line = { source: "ontomato", message: "Buffered output" } as const;
  workbench.emit(21, line);
  workbench.emit(22, { ...line, message: "More output" });
  await vi.advanceTimersByTimeAsync(heartbeatMs - 5001);
  expect(stream.frames().map(frame => frame.kind)).toEqual(["append", "append"]);
  expect(admissions).toHaveLength(1);
  expect(permissionChecks).toHaveLength(2);

  const renewal = holdAdmission("placement");
  await vi.advanceTimersByTimeAsync(1);
  expect(renewal.entered).toHaveBeenCalledTimes(1);
  workbench.emit(23, { ...line, message: "Pending output for a refused placement" });
  const whileRenewalPending = stream.frames();
  renewal.allow();
  await vi.advanceTimersByTimeAsync(0);
  expect(whileRenewalPending).toEqual([
    { kind: "append", index: 0, items: [line], position: 21 },
    { kind: "append", index: 0, items: [{ ...line, message: "More output" }], position: 22 },
  ]);
  expect(stream.frames()).toEqual([
    { kind: "append", index: 0, items: [line], position: 21 },
    { kind: "append", index: 0, items: [{ ...line, message: "More output" }], position: 22 },
    { kind: "status", index: 0, response: { status: "forbidden", reason: "Projection access denied" } },
    { kind: "heartbeat", at: expect.any(Number) },
  ]);
  expect(workbench.close).toHaveBeenCalledTimes(1);
  expect(backend.close).not.toHaveBeenCalled();
  expect(permissionChecks).toEqual([managementCheck, managementCheck, managementCheck]);

  const peerLine = { source: "backend", message: "Peer still streaming" } as const;
  backend.emit(40, peerLine);
  expect(stream.frames().at(-1)).toEqual({ kind: "append", index: 1, items: [peerLine], position: 40 });

  // The owner also revokes access while the remaining source is idle.
  logsPermission = false;
  const beforeOwnerRefusal = stream.frames().length;
  await vi.advanceTimersByTimeAsync(heartbeatMs);
  expect(stream.frames().slice(beforeOwnerRefusal)).toEqual([
    { kind: "status", index: 1, response: { status: "forbidden", reason: "Log access revoked" } },
  ]);
  expect(admissions).toHaveLength(3);
  expect(permissionChecks).toEqual(Array(4).fill(managementCheck));
  expect(backend.close).toHaveBeenCalledTimes(1);
  expect(workbench.close).toHaveBeenCalledTimes(1);
  expect(mocks.subscribe).toHaveBeenCalledTimes(2);
  expect(stream.next).not.toHaveBeenCalled();
});

it("ends all streaming members of an entry at the next heartbeat after entry access is revoked", async () => {
  const stream = postReads();
  await vi.advanceTimersByTimeAsync(0);
  const workbench = tails.get("ontomato")!;
  const backend = tails.get("backend")!;
  const workbenchLine = { source: "ontomato", message: "Workbench line" } as const;
  const backendLine = { source: "backend", message: "Backend line" } as const;
  workbench.emit(21, workbenchLine);
  backend.emit(31, backendLine);
  expect(stream.frames()).toEqual([
    { kind: "append", index: 0, items: [workbenchLine], position: 21 },
    { kind: "append", index: 1, items: [backendLine], position: 31 },
  ]);
  entryAllowed = false;
  await vi.advanceTimersByTimeAsync(heartbeatMs);
  const refusal = { status: "forbidden", reason: "Entry access denied" };
  expect(workbench.close).toHaveBeenCalledOnce();
  expect(backend.close).toHaveBeenCalledOnce();
  expect(stream.frames().slice(2)).toEqual([
    { kind: "status", index: 0, response: refusal },
    { kind: "status", index: 1, response: refusal },
  ]);
  workbench.emit(22, workbenchLine);
  backend.emit(32, backendLine);
  expect(stream.frames()).toHaveLength(4);
});

it("ends all affected sources with the batch admission error and sends no success heartbeat", async () => {
  const stream = postReads();
  await vi.advanceTimersByTimeAsync(0);
  const workbench = tails.get("ontomato")!;
  const backend = tails.get("backend")!;
  const renewal = holdAdmission("placement");
  await vi.advanceTimersByTimeAsync(heartbeatMs);
  expect(renewal.entered).toHaveBeenCalledTimes(1);
  const left = { source: "ontomato", message: "Workbench output during the failed check" } as const;
  const right = { source: "backend", message: "Backend output during the failed check" } as const;
  workbench.emit(21, left);
  backend.emit(40, right);
  const whileRenewalPending = stream.frames();
  renewal.fail(new HttpError(503, "Panel admission service unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  workbench.emit(22, { ...left, message: "Late workbench callback" });
  backend.emit(41, { ...right, message: "Late backend callback" });

  const response = { status: "error", message: "Panel admission service unavailable" };
  expect({
    whileRenewalPending,
    finalFrames: stream.frames(),
    closed: [workbench.close.mock.calls.length, backend.close.mock.calls.length],
  }).toEqual({
    whileRenewalPending: [],
    finalFrames: [
      { kind: "status", index: 0, response },
      { kind: "status", index: 1, response },
    ],
    closed: [1, 1],
  });
  expect(stream.next).not.toHaveBeenCalled();
});

it("returns placement refusal and owner open failure at their indices without opening either source again", async () => {
  deniedProjection = projections.workbench.id;
  mocks.subscribe.mockImplementationOnce(() => { throw new Error("Backend log source unavailable"); });
  const stream = postReads();
  await vi.advanceTimersByTimeAsync(0);

  const statuses = [
    { kind: "status", index: 0, response: { status: "forbidden", reason: "Projection access denied" } },
    { kind: "status", index: 1, response: { status: "error", message: "Backend log source unavailable" } },
  ];
  expect(stream.frames()).toEqual(statuses);
  expect(mocks.subscribe).toHaveBeenCalledTimes(1);
  expect(mocks.subscribe).toHaveBeenCalledWith(expect.any(String), { source: ["backend"] },
    expect.any(Function), expect.any(Function), { token: "reader-token" });

  await vi.advanceTimersByTimeAsync(heartbeatMs);
  expect(stream.frames().filter(frame => frame.kind === "status")).toEqual(statuses);
  expect(mocks.subscribe).toHaveBeenCalledTimes(1);
  expect(stream.next).not.toHaveBeenCalled();
});

it("uses the same candidate admission as a single read and leaves the registered source running", async () => {
  const live = postReads([reads[0]!]);
  await vi.waitFor(() => expect(tails.has("ontomato")).toBe(true));
  const unauthenticated = new HttpError(401, "Authentication required");
  authenticate.mockImplementation((req, _res, next) => {
    if (req.header("tk") !== "reader-token") return next(unauthenticated);
    Object.assign(req, { ...reader, token: "reader-token", apiKey: "", locale: "en" });
    next();
  });
  const workspace = { id: "9b168d0d-295b-4d7f-909d-8d4d195d45af", ref: "working" } as const;
  const candidate: ProductPanelLiveReadItem = { ...reads[1]!, source: { kind: "candidate", workspace } };
  const unauthenticatedSingle = postReadRequest("/product-panels/read", candidate, null);
  const unauthenticatedContinuous = postReads([candidate], null);
  await vi.waitFor(() => {
    expect(unauthenticatedSingle.next).toHaveBeenCalledWith(unauthenticated);
    expect(unauthenticatedContinuous.next).toHaveBeenCalledWith(unauthenticated);
  });
  expect(unauthenticatedContinuous.frames()).toEqual([]);
  expect(mocks.get).not.toHaveBeenCalled();

  const files = new Map([
    ["panel.html", '<projection slot="backend" />'],
    ["panel.json", JSON.stringify({ manifest: {
      state: {}, members: { backend: { target: { projectionId: projections.backend.id } } },
    } })],
  ]);
  const tree = vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async function (this: RuntimeClient, path) {
    expect(path).toBe(`/v1/workspaces/${workspace.id}/tree?`);
    expect(this).toMatchObject({ domainId: reader.domainId, workspaceOwnerId: reader.userId });
    return { files: [...files.keys()].map(path => ({ path })) };
  });
  vi.spyOn(RuntimeClient.prototype, "bytes").mockImplementation(async path =>
    Buffer.from(files.get(new URL(path, "https://runtime.test").searchParams.get("path")!)!),
  );

  mocks.get.mockResolvedValue({ text: JSON.stringify({ success: true, data: [] }) });
  const refusedSingle = postReadRequest("/product-panels/read", candidate);
  const refusedContinuous = postReads([candidate]);
  const refusal = { status: "forbidden", reason: "Application access denied" };
  await vi.waitFor(() => {
    expect(refusedSingle.json).toHaveBeenCalledTimes(1);
    expect(productPanelReadResponseSchema.parse(refusedSingle.json.mock.calls[0]![0])).toEqual(refusal);
    expect(refusedContinuous.frames()).toEqual([{ kind: "status", index: 0, response: refusal }]);
  });
  expect(authenticate).toHaveBeenCalledTimes(4);
  expect(tree).not.toHaveBeenCalled();
  expect(mocks.subscribe).toHaveBeenCalledTimes(1);

  const formalLine: ParsedLogRecord = {
    source: "ontomato", logId: "50cce867-8403-4d4a-a5df-27635e516f14", message: "Registered log is still visible",
  };
  const formalTail = tails.get("ontomato")!;
  formalTail.emit(21, formalLine);
  expect(live.frames()).toEqual([{ kind: "append", index: 0, items: [formalLine], position: 21 }]);
  expect(formalTail.close).not.toHaveBeenCalled();

  mocks.get.mockResolvedValue({ text: JSON.stringify({ success: true, data: [{
    id: "app-builder", kind: "native", names: { en: "App Builder" }, descriptions: {}, icon: "Hammer",
    rail: "apps", category: "build", sort: 1, entry: { path: "/app-builder", renderer: "app-builder" },
    scheduleAdapter: null, releaseId: null,
  }] }) });
  const acceptedContinuous = postReads([candidate]);
  await vi.waitFor(() => expect(tails.has("backend")).toBe(true));
  expect(tree).toHaveBeenCalledTimes(1);
  const candidateLine: ParsedLogRecord = {
    source: "backend", logId: "788ad837-b908-44af-a386-1c652ccb7f07", message: "Candidate log is visible after admission",
  };
  tails.get("backend")!.emit(31, candidateLine);
  expect(acceptedContinuous.frames()).toEqual([{ kind: "append", index: 0, items: [candidateLine], position: 31 }]);
});
