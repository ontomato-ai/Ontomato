import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { AGENT_SESSION, platformObjectTypes, platformReadResultShapes } from "@ontomato/contracts/platform-object-types";
import { assistantStore } from "../../assistant/store";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { HttpError } from "../../../utils/errors";
import { PanelReadBatchCache } from "../member-path";
import type { RegisteredDataReadContext, RegisteredDataReadRegistration } from "../registered-data-read";

const id = (value: number) => `11111111-1111-4111-8111-${String(value).padStart(12, "0")}`;
const parent = id(1), earlier = id(2), current = id(3), empty = id(4), otherSession = id(5), otherRun = id(6), missingRun = id(7);
const owner = { domainId: "artifact-test-domain", userId: "artifact-test-reader" };
const credentials = { token: "fixture-reader-token" };
const time = "2026-11-29T00:10:00.000Z";
const origin = "http://runtime.fixture";
const hostToken = "artifact-fixture-host-token";
const path = "outputs/report.md";
const artifact = (runId: string, idNumber: number, seq: number, sessionId = parent): RuntimeArtifact => ({
  id: id(idNumber), sessionId, runId, seq, path, createdAt: time, toolCallId: "produce-report",
  size: idNumber, sha256: "a".repeat(64), mediaType: "text/markdown",
});
const byRun: Readonly<Record<string, RuntimeArtifact[]>> = {
  [earlier]: [artifact(earlier, 10, 2)],
  [current]: [artifact(current, 11, 2), artifact(current, 12, 2), artifact(current, 13, 8)],
  [empty]: [],
};
let assistantService: typeof import("../../assistant/service").assistantService;
let registeredDataReads: readonly RegisteredDataReadRegistration[];

beforeAll(async () => {
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });
  ({ assistantService } = await import("../../assistant/service"));
  ({ registeredDataReads } = await import("../registered-data-reads"));
}, 30_000);

function readContext(params: Record<string, unknown> = { runId: current }, primaryKey: string | null = parent): RegisteredDataReadContext {
  return {
    owner, credentials, selection: { kind: "platform", typeId: AGENT_SESSION, method: "runArtifacts", ...(primaryKey && { primaryKey }) },
    params, inputs: {}, rowOperations: [], cache: new PanelReadBatchCache(owner, credentials),
    projection: {
      id: "run-artifacts-fixture", name: "Run artifacts", description: "", componentId: "@ontomato/sdk:AgentChat",
      config: {}, inputs: {}, outputs: {}, data: {}, visibility: "platform", domainId: null, ownerId: null,
      revision: 1, createdAt: time, updatedAt: time, editable: false,
    },
  };
}

async function read(context = readContext()) {
  const registration = registeredDataReads.find(item => item.typeId === AGENT_SESSION && item.method === "runArtifacts");
  expect(registration, "runArtifacts must be reachable from the formal session registration").toBeDefined();
  const plan = await registration!.plan(context);
  expect(plan.reads.every(item => !item.call)).toBe(true);
  return plan.present([{ status: "ready", payload: null }], context);
}

function runtimeFetch() {
  const fetch = vi.fn<Parameters<typeof globalThis.fetch>, ReturnType<typeof globalThis.fetch>>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(origin);
    expect(init?.method).toBe("GET");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${hostToken}`);
    expect(headers.get("x-domain-id")).toBe(owner.domainId);
    expect(headers.get("x-ontomato-user-id")).toBe(owner.userId);
    const run = /^\/v1\/runs\/([^/]+)\/produced-artifacts$/.exec(url.pathname)?.[1];
    expect(run && byRun[run]).toBeDefined();
    return Response.json(byRun[run!]);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

beforeEach(() => {
  vi.stubEnv("AGENT_RUNTIME_URL", origin);
  vi.stubEnv("AGENT_RUNTIME_SERVICE_TOKEN", hostToken);
  vi.spyOn(assistantStore, "turn").mockImplementation(async (run, viewer) => {
    if (viewer.domainId !== owner.domainId || viewer.userId !== owner.userId || (run !== otherRun && !(run in byRun))) {
      throw new HttpError(404, "Run not found", "NOT_FOUND");
    }
    return { id: run, session_id: run === otherRun ? otherSession : parent, request_seq: 1, retrieval_scope_id: null,
      governance_record_id: null, input_hash: "fixture", class_names: [], admitted: true, settled: true, created_at: new Date(time) };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reads the selected owned run as a direct array without deduplicating artifact paths", async () => {
  const declaration = platformObjectTypes[AGENT_SESSION].reads?.runArtifacts;
  expect(declaration).toMatchObject({ source: "object", parameterMode: "fixed", params: { runId: "runId" }, requiredParams: ["runId"] });
  const schema = platformReadResultShapes.get(declaration!.result)!.schema;
  const ownRun = vi.spyOn(assistantService, "ownRun");
  const fetch = runtimeFetch();
  for (const runId of [earlier, current, empty]) {
    const result = await read(readContext({ runId }));
    expect(result).toEqual(byRun[runId]);
    expect(schema.parse(result)).toEqual(byRun[runId]);
    expect(ownRun).toHaveBeenLastCalledWith(parent, runId, owner);
  }
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname))
    .toEqual([earlier, current, empty].map(run => `/v1/runs/${run}/produced-artifacts`));
});

it("stops before Runtime for missing or foreign ownership and absent or invalid run parameters", async () => {
  const fetch = runtimeFetch();
  await expect(read(readContext({}, parent))).rejects.toMatchObject({ name: "ZodError" });
  await expect(read(readContext({ runId: "not-a-uuid" }))).rejects.toMatchObject({ name: "ZodError" });
  await expect(read(readContext({ runId: current }, null))).rejects.toMatchObject({ status: 404 });
  await expect(read(readContext({ runId: current }, otherSession))).rejects.toMatchObject({ status: 404 });
  await expect(read(readContext({ runId: otherRun }))).rejects.toMatchObject({ status: 404 });
  await expect(read(readContext({ runId: missingRun }))).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  vi.mocked(assistantStore.turn).mockRejectedValueOnce(new HttpError(403, "Read denied", "FORBIDDEN"));
  await expect(read()).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  expect(fetch).not.toHaveBeenCalled();
});

it("propagates a Runtime failure instead of reporting an empty artifact list", async () => {
  const fetch = runtimeFetch();
  fetch.mockResolvedValueOnce(Response.json({ error: { code: "RUNTIME_FAILURE", message: "Fixture failure" } }, { status: 502 }));
  await expect(read()).rejects.toMatchObject({ status: 502, code: "RUNTIME_FAILURE" });
});
