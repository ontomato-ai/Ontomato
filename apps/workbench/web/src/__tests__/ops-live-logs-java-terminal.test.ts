import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transferableAbortController } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import {
  PANEL_LIVE_READS_PATH, productPanelLiveReadFrameSchema, productPanelLiveReadsRequestSchema,
  type ProductPanelLiveReadFrame,
} from "@ontomato/contracts/panel-host";
import { readSseData } from "@ontomato/contracts/sse";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { ossProduct } from "../../../src/product";
import { writeBundledAppSdkFixture } from "../../../../../packages/workbench-server/src/__tests__/fixtures/bundled-app-sdk";
import { openPanelLiveReadLoopback } from "../../../../../packages/workbench-server/src/__tests__/fixtures/panel-live-read-loopback";
import { config } from "../../../../../packages/workbench-server/src/config/application";
import { installContentLayout } from "../../../../../packages/workbench-server/src/content/layout";
import { configureI18n } from "../../../../../packages/workbench-server/src/i18n";
import { appTextEn } from "../../../../../packages/workbench-server/src/i18n/app-text-en";
import { en, enLocaleMeta } from "../../../../../packages/workbench-server/src/i18n/locales/en";
import { workbenchLogging } from "../../../../../packages/workbench-server/src/logging/logger";
import { installWorkbenchProduct } from "../../../../../packages/workbench-server/src/product/installed";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import { applicationId, expandLogsPanel, logColumns, mountLogsPanel, use } from "./ops-live-logs-fixture";
import { leaveFrame, READER, warmPanelComponents } from "./panel-frame";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../../../../../packages/workbench-server/src/infrastructure/postgres", async original => ({
  ...await original<typeof import("../../../../../packages/workbench-server/src/infrastructure/postgres")>(),
  getPostgresPool: () => ({ query }),
}));

const nativeFetch = globalThis.fetch;

// Happy DOM and Node expose different AbortSignal brands at the real HTTP boundary.
function fetchFromLoopback(url: string, init?: globalThis.RequestInit) {
  const controller = transferableAbortController();
  const signal = init?.signal;
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  return nativeFetch(url, { ...init, signal: controller.signal });
}
const viewer = { userId: "live-log-reader", domainId: "live-log-test-domain" };
const javaRightLine = "Ontology log before the source stopped";
const previousQueryBase = config.dataQuery.baseUrl;
let loopback: Awaited<ReturnType<typeof openPanelLiveReadLoopback>> | undefined;
let unmount: (() => void) | undefined;
let testEpoch = 0;
let runtimeRoot: string;
const responses: Promise<{ error: unknown } | undefined>[] = [];

beforeAll(async () => {
  installWorkbenchProduct(ossProduct);
  configureI18n({
    defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false,
    packs: { en: { ...enLocaleMeta, messages: { ...en, ...appTextEn } } },
  });
  runtimeRoot = await mkdtemp(join(tmpdir(), "live-log-terminal-"));
  installContentLayout({ runtimeRoot, publicSkillsRoot: runtimeRoot, prompts: [], knowledgeRoot: runtimeRoot, runtimeResources: [] });
  await writeBundledAppSdkFixture(runtimeRoot);
  await warmPanelComponents("ServiceLogColumn");
});

afterAll(() => rm(runtimeRoot, { recursive: true, force: true }));

afterEach(async () => {
  testEpoch += 1;
  unmount?.();
  unmount = undefined;
  useApplicationCatalog().applications.value = [];
  await leaveFrame();
  window.dispatchEvent(new Event("pageshow"));
  await loopback?.close();
  loopback = undefined;
  const outcomes = await Promise.all(responses.splice(0));
  config.dataQuery.baseUrl = previousQueryBase;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(outcomes.filter(outcome => outcome !== undefined)).toEqual([]);
});

type Frame = ProductPanelLiveReadFrame;
type TerminalFrame = Extract<Frame, { kind: "status" }>;
interface ObservedStream {
  reads: ReturnType<typeof productPanelLiveReadsRequestSchema.parse>["reads"];
  frames: Frame[];
  signal: AbortSignal;
}
const logPath = `/api${PANEL_LIVE_READS_PATH}`;
const logTexts = (column: HTMLElement) => [...column.querySelectorAll(".log-line")].map(line => line.textContent?.trim());
const button = (column: HTMLElement, key: string) =>
  [...column.querySelectorAll("button")].find(candidate => candidate.textContent?.trim() === workbenchI18n().global.t(key));

function followLoopback(origin: string) {
  const fetchMock = vi.mocked(globalThis.fetch);
  const answer = fetchMock.getMockImplementation()!;
  const streams: ObservedStream[] = [];
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    if (url.origin === origin) return fetchFromLoopback(url.href, init);
    if (url.pathname !== logPath) return answer(input, init);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("tk")).toBe(READER);

    const request = productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init?.body)));
    const stream: ObservedStream = { ...request, frames: [], signal: init!.signal! };
    streams.push(stream);
    const response = await fetchFromLoopback(origin + logPath, init);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const [forPage, forEvidence] = response.body!.tee();
    responses.push(readSseData(new Response(forEvidence), data => {
      if (data && typeof data === "object" && "ok" in data && data.ok === true) return false;
      stream.frames.push(productPanelLiveReadFrameSchema.parse(data));
      return false;
    }, () => !stream.signal.aborted).then(
      () => undefined,
      error => stream.signal.aborted ? undefined : { error },
    ));
    return new Response(forPage, { status: response.status, headers: response.headers });
  });
  return streams;
}

const deniedMessage = "Ontology log access revoked";
const storeError = { code: "LOG_STORE_UNAVAILABLE", message: "Service log store is unavailable" };

it.each([
  {
    status: 403,
    response: { status: "forbidden", reason: deniedMessage },
    oldRows: 0,
  },
  {
    status: 503,
    response: { status: "error", ...storeError },
    oldRows: 1,
  },
] as const)("delivers Java HTTP $status only to the right column", async ({ status, response, oldRows }) => {
  const reason = response.status === "forbidden" ? response.reason : response.message;
  const { panel, projections } = expandLogsPanel();
  const definitions = { ...projections, [panel.id]: panel };
  query.mockImplementation(async (_sql: string, [fields]: [string | string[]]) => ({
    rows: [fields].flat().map(id => {
      const definition = definitions[id]!;
      return {
        ...definition, definition, createdAt: new Date(definition.createdAt), updatedAt: new Date(definition.updatedAt),
        storageVersion: "1",
      };
    }),
  }));

  const first = {
    id: randomUUID(), time: new Date().toISOString(), level: "INFO" as const, module: "java-fixture", instanceId: null,
    correlationId: null, domainId: null, userId: null, runId: null, sessionId: null,
  };
  const javaRow = {
    source: "backend", level: "info", message: javaRightLine, logId: first.id, time: first.time,
  };
  let javaStatus = 200;
  const javaReads: number[] = [];
  const server = await openPanelLiveReadLoopback((req, res) => {
    expect(req.header("tk")).toBe(READER);
    switch (req.path) {
      case "/internal/workbench-panel-reads":
        if (req.body.kind === "locate") {
          return res.json({ viewer, entries: req.body.entries.map(() => ({
            kind: "ready", entry: { applicationId, use },
          })) });
        }
        expect(req.body.kind).toBe("read");
        expect(req.body.viewer).toEqual(viewer);
        return res.json({ viewer, results: req.body.reads.map((read: any) => {
          javaReads.push(javaStatus);
          if (read.call?.action === "admit") {
            if (javaStatus === 403) return { status: "forbidden", error: deniedMessage };
            return { status: "ready" };
          }
          if (read.call?.action !== "append") return { status: "ready" };
          if (javaStatus === 403) return { status: "forbidden", error: deniedMessage };
          if (javaStatus === 503) return { status: "error", code: storeError.code, error: storeError.message };
          if (javaStatus !== 200) return { status: "error", message: `Unexpected fixture status ${javaStatus}` };
          return read.call.position === undefined
            ? { status: "ready", items: [javaRow], next: "scan-1", position: "consume-1", readAfterMs: 20 }
            : { status: "ready", items: [], next: read.call.position, readAfterMs: 20 };
        }) });
      case "/internal/workbench-management/require":
        expect(req.body).toEqual({ domainId: viewer.domainId, operationId: workbenchManagement.opsLogsRead.id });
        return res.status(204).end();
      default:
        return res.status(404).end();
    }
  });
  loopback = server;
  const java = server.origin + "/java";
  config.dataQuery.baseUrl = java;
  vi.stubEnv("DATA_QUERY_BASE_URL", java);
  vi.stubEnv("ONTOMATO_QUERY_SERVICE_TOKEN", "loopback-workbench-fixture");

  const epoch = testEpoch;
  const mounted = await mountLogsPanel(() => followLoopback(server.origin));
  if (epoch !== testEpoch) {
    mounted.unmount();
    return;
  }
  unmount = mounted.unmount;
  const [left, right] = await logColumns();
  if (epoch !== testEpoch) return;
  button(left, "common.connect")!.click();
  await nextTick();
  button(right, "common.connect")!.click();
  const shared = await vi.waitFor(() => {
    const stream = mounted.transport.find(item => !item.signal.aborted && item.reads.length === 2);
    expect(stream).toBeDefined();
    return stream!;
  });
  expect(shared.reads.map(read => read.runtimeParams?.source)).toEqual(["workbench", "backend"]);
  await vi.waitFor(() => expect(logTexts(right)).toEqual([expect.stringContaining(javaRightLine)]));
  const before = logTexts(right);
  const leftBefore = "Workbench log before the Java source stopped";
  workbenchLogging.logger.info(leftBefore);
  await vi.waitFor(() => expect(logTexts(left)).toContainEqual(expect.stringContaining(leftBefore)));
  const rightIndex = shared.reads.findIndex(read => read.memberPath[0]?.member === "backendLogs");

  javaStatus = status;
  const statusFrames = () => shared.frames.filter((frame): frame is TerminalFrame => frame.kind === "status");
  await vi.waitFor(() => expect(statusFrames()).toHaveLength(1));
  expect(statusFrames()).toEqual([{ kind: "status", index: rightIndex, response }]);
  expect(javaReads).toContain(status);
  await vi.waitFor(() => {
    expect(button(right, "common.connect")).toBeDefined();
    expect(right.querySelector('[role="status"]')?.textContent).toContain(reason);
    expect(logTexts(right)).toHaveLength(oldRows);
  });
  expect(logTexts(right)).toEqual(response.status === "forbidden" ? [] : before);
  expect(button(left, "common.disconnect")).toBeDefined();

  const next = "Workbench continued after the Java source stopped";
  workbenchLogging.logger.info(next);
  await vi.waitFor(() => expect(logTexts(left)).toEqual(expect.arrayContaining([
    expect.stringContaining(leftBefore), expect.stringContaining(next),
  ])));
  expect(right.textContent).not.toContain(next);
});
