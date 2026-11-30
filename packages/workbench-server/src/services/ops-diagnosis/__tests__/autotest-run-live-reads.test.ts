import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as panelCheck from "@ontomato/contracts/panel-check";
import { panelFormDescriptionSchema, panelLogEntrySchema, panelRecordSchema } from "@ontomato/contracts/panel-projection";
import {
  AUTOTEST_RUN,
  EXECUTE_DSL_QUERY,
  START_AUTOTEST_RUN,
  STOP_AUTOTEST_RUN,
} from "@ontomato/contracts/platform-object-types";
import type { RunMeta } from "@ontomato/contracts/autotest";
import type {
  ActiveRunProgressSnapshot,
  RunEventReplay,
  SequencedRunEvent,
} from "../../../platform/diagnosis/autotest/runner/run-controller";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { HttpError } from "../../../utils/errors";
import { installWorkbenchIdentity } from "../../../identity/installed";
import { saveCaseSet } from "../../../platform/diagnosis/autotest/cases/repository";
import { saveRunMeta } from "../../../platform/diagnosis/autotest/results/store";
import {
  panelServerOperation,
  type PanelOperationHost,
  type PanelWriteServerOperation,
} from "../../product-panels/server-operations";
import { ready, refusalsOf } from "../../product-panels/__tests__/availability-fixture";
import { unwrapReadDirective } from "../../product-panels/read-directive";
import type {
  RegisteredContinuousReadSink,
  RegisteredDataReadContext,
} from "../../product-panels/registered-data-read";
import type { JavaPanelReadResult } from "../../product-panels/java-panel-reads";
import { platformTypeEntries } from "../../product-panels/type-table";
import {
  autotestRunDataReadRegistrations,
  buildAutotestRunProgressRecord,
  formatAutotestRunEventToLogEntry,
  validateAutotestRunDraft,
} from "../autotest-panel-reads";
import "../panel-operations";

configureI18n({
  defaultLocale: "en",
  appTextLocale: "en",
  languageSwitchEnabled: false,
  packs: { en: { ...enLocaleMeta, messages: en } },
});

const mocks = vi.hoisted(() => ({
  assertManagement: vi.fn(),
  autotestDataDir: "",
  activeRun: null as RunMeta | null,
  activeProgress: null as ActiveRunProgressSnapshot | null,
  progressListeners: new Set<(snapshot: ActiveRunProgressSnapshot) => void>(),
  eventListeners: new Set<(event: SequencedRunEvent) => void>(),
  replayEvents: [] as SequencedRunEvent[],
  replayGap: false,
  startRun: vi.fn(),
  stopRun: vi.fn(),
}));

vi.mock("../../../identity/management", () => ({
  assertManagement: mocks.assertManagement,
}));

vi.mock("../../../content/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../content/layout")>();
  return {
    ...actual,
    knowledgeDir: () => mocks.autotestDataDir || os.tmpdir(),
    publicSkillsRoot: () => mocks.autotestDataDir || os.tmpdir(),
    domainSkillsRoot: () => mocks.autotestDataDir || os.tmpdir(),
    runtimeRoot: () => mocks.autotestDataDir || os.tmpdir(),
  };
});

vi.mock("../../../platform/diagnosis/autotest/config", () => ({
  autotestConfig: {
    concurrency: 3,
    caseTimeoutMs: 1_200_000,
    get dataDir() {
      return mocks.autotestDataDir;
    },
  },
}));

vi.mock("../../../platform/diagnosis/autotest/runner/run-controller", () => ({
  getActiveRun: () => mocks.activeRun,
  isRunActive: () => mocks.activeRun !== null,
  getActiveRunProgress: (runId: string) =>
    mocks.activeProgress && mocks.activeProgress.meta.runId === runId ? mocks.activeProgress : null,
  subscribeRunProgress: (runId: string, listener: (snapshot: ActiveRunProgressSnapshot) => void) => {
    if (!mocks.activeProgress || mocks.activeProgress.meta.runId !== runId) return () => {};
    mocks.progressListeners.add(listener);
    return () => {
      mocks.progressListeners.delete(listener);
    };
  },
  subscribeRunEvents: (
    runId: string,
    listener: (event: SequencedRunEvent) => void,
    options?: { sinceSeq?: number; onReplay?: (replay: RunEventReplay) => void },
  ) => {
    if (!mocks.activeRun || mocks.activeRun.runId !== runId) return null;
    const since = options?.sinceSeq;
    const filtered = typeof since === "number"
      ? mocks.replayEvents.filter((entry) => entry.seq > since)
      : [...mocks.replayEvents];
    options?.onReplay?.({ entries: filtered, gap: mocks.replayGap });
    mocks.eventListeners.add(listener);
    return () => {
      mocks.eventListeners.delete(listener);
    };
  },
  startRun: mocks.startRun,
  stopRun: mocks.stopRun,
}));

const DOMAIN = "domain-test";
const USER = "user-test";

function makeContext(
  primaryKey?: string,
  params: Record<string, unknown> = {},
  method = primaryKey ? "progress" : "createForm",
): RegisteredDataReadContext {
  return {
    owner: { domainId: DOMAIN, userId: USER },
    credentials: { token: "tk-test", apiKey: "", locale: "en" },
    selection: { kind: "platform", typeId: AUTOTEST_RUN, method, ...(primaryKey ? { primaryKey } : {}) },
    params,
    inputs: {},
    projection: {} as never,
    cache: { read: async () => ({ status: "empty" }) } as never,
  };
}

function makeHost(): PanelOperationHost {
  const owner = { domainId: DOMAIN, userId: USER };
  const credentials = { token: "tk-test", apiKey: "", locale: "en" };
  return {
    owner,
    credentials,
    executor: { owner, credentials },
    locale: "en",
  } as unknown as PanelOperationHost;
}

function getRegistration(readName: string) {
  const reg = autotestRunDataReadRegistrations.find(
    (item) => item.typeId === AUTOTEST_RUN && item.method === readName,
  );
  if (!reg) throw new Error(`Missing registration ${AUTOTEST_RUN}.${readName}`);
  return reg;
}

function makeRunMeta(overrides: Partial<RunMeta> = {}): RunMeta {
  return {
    runId: "run-live-1",
    domainId: DOMAIN,
    caseSetId: "set-1",
    caseSetName: "Smoke Set",
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: "2026-11-30T10:00:00.000Z",
    status: "running",
    summary: { total: 4, correct: 1, wrong: 0, abnormal: 0 },
    ...overrides,
  };
}

function makeSink() {
  const values: unknown[] = [];
  const appends: { items: readonly unknown[]; position: string | number; gap?: boolean }[] = [];
  const ends: unknown[] = [];
  const sink: RegisteredContinuousReadSink = {
    value: (v) => { values.push(v); },
    append: (items, position, gap) => {
      appends.push({ items, position, ...(gap ? { gap: true } : {}) });
    },
    end: (response) => { ends.push(response); },
  };
  return { sink, values, appends, ends };
}

describe("AutotestRun live panel reads, operations, and ops-test-run panel", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autotest-live-reads-"));
    mocks.autotestDataDir = tmpDir;
    mocks.activeRun = null;
    mocks.activeProgress = null;
    mocks.progressListeners.clear();
    mocks.eventListeners.clear();
    mocks.replayEvents = [];
    mocks.replayGap = false;
    mocks.assertManagement.mockReset().mockResolvedValue(undefined);
    mocks.startRun.mockReset();
    mocks.stopRun.mockReset();
    installWorkbenchIdentity({
      authenticate: async () => ({ domainId: DOMAIN, userId: USER, token: "tk-test", apiKey: "" }),
      assertManagement: mocks.assertManagement,
      management: {
        async authorize() {
          return { allowed: true };
        },
      },
    } as never);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("builds createForm for caseset and temporary modes and validates ranges", async () => {
    saveCaseSet({
      id: "cs-1",
      domainId: DOMAIN,
      name: "Smoke Suite",
      createdAt: "2026-11-30T09:00:00.000Z",
      updatedAt: "2026-11-30T09:00:00.000Z",
      cases: [
        { caseId: "c1", question: "Q1", expectedAnswer: "A1", judgment: "has result" },
        { caseId: "c2", question: "Q2", expectedAnswer: "A2", judgment: "has result" },
      ],
    });

    const reg = getRegistration("createForm");
    const ctx = makeContext();
    const planned = await reg.plan(ctx);
    const results: JavaPanelReadResult[] = [{ status: "ready", payload: { operation: "ops.autotest.runs.read", canReadCaseSets: true } }];
    const casesetForm = panelFormDescriptionSchema.parse(await planned.present(results, ctx));
    expect(planned.reads).toHaveLength(1);
    expect(casesetForm.values.mode).toBe("caseset");
    expect(casesetForm.values.caseSetId).toBe("cs-1");
    expect(casesetForm.fields.map((f) => f.path)).toEqual([
      "/concurrency",
      "/rounds",
      "/caseTimeoutSeconds",
      "/mode",
      "/caseSetId",
    ]);

    const tempCtx = makeContext(undefined, { values: { mode: "temporary", concurrency: 25 }, changedField: "/concurrency" });
    const tempPlanned = await reg.plan(tempCtx);
    const tempForm = panelFormDescriptionSchema.parse(await tempPlanned.present(results, tempCtx));
    expect(tempForm.fields.map((f) => f.path)).toEqual([
      "/concurrency",
      "/rounds",
      "/caseTimeoutSeconds",
      "/mode",
      "/question",
      "/expectedAnswer",
      "/judgment",
      "/expectedLogic",
      "/repeatCount",
    ]);
    expect(tempForm.errors.some((e) => e.field === "/concurrency" && e.code === "invalid_number")).toBe(true);

    const noSetsResults: JavaPanelReadResult[] = [{ status: "ready", payload: { operation: "ops.autotest.runs.read", canReadCaseSets: false } }];
    const noSetsForm = panelFormDescriptionSchema.parse(await planned.present(noSetsResults, ctx));
    const caseSetField = noSetsForm.fields.find((f) => f.path === "/caseSetId");
    expect(caseSetField?.control.kind === "select" ? caseSetField.control.options : []).toEqual([]);

    const invalidDraft = validateAutotestRunDraft(
      { mode: "temporary", concurrency: 3, rounds: 1, caseTimeoutSeconds: 0, question: "", repeatCount: 99 },
      "en",
      { requireRequiredInputs: true },
    );
    expect(invalidDraft.errors.map((e) => [e.field, e.code])).toEqual([
      ["/caseTimeoutSeconds", "invalid_number"],
      ["/question", "required"],
      ["/repeatCount", "invalid_number"],
    ]);
  });

  it("discovers active run or idle state with domain isolation", async () => {
    const reg = getRegistration("active");
    const ctx = makeContext(undefined, {}, "active");
    const planned = await reg.plan(ctx);
    const okResult: JavaPanelReadResult[] = [{ status: "ready", payload: "ops.autotest.runs.read" }];

    const idle = panelRecordSchema.parse(await planned.present(okResult, ctx));
    expect(idle.outputs).toEqual({ runId: null, active: false });

    mocks.activeRun = makeRunMeta({ runId: "run-other-domain", domainId: "other-domain" });
    const otherDomain = panelRecordSchema.parse(await planned.present(okResult, ctx));
    expect(otherDomain.outputs).toEqual({ runId: null, active: false });

    mocks.activeRun = makeRunMeta({ runId: "run-active-1", domainId: DOMAIN });
    const active = panelRecordSchema.parse(await planned.present(okResult, ctx));
    expect(active.outputs).toEqual({ runId: "run-active-1", active: true });
  });

  it("computes progress with total-case denominator, semantic tones, live updates, terminal nextRunId, and settled synthesis", async () => {
    // 2 correct out of 4 total cases (only 2 completed so far) -> accuracy = 2/4 = 50.0%
    const record = panelRecordSchema.parse(
      buildAutotestRunProgressRecord(
        makeRunMeta({
          summary: { total: 4, correct: 2, wrong: 0, abnormal: 0 },
        }),
        2,
        null,
        "en",
      ),
    );
    expect(record.fields.completedFraction).toBe("2/4");
    expect(record.fields.accuracyText).toContain("50.0%");
    expect(record.tones).toMatchObject({
      correctText: "success",
      wrongText: "warning",
      abnormalText: "danger",
    });

    const reg = getRegistration("progress");
    expect(reg.continuous?.delivery).toBe("value");

    // Admit enforces management permission
    mocks.assertManagement.mockRejectedValueOnce(new HttpError(403, "Denied", "PERMISSION_DENIED"));
    await expect(reg.continuous!.admit!(makeContext("run-live-1"))).rejects.toMatchObject({ status: 403 });

    // Live run subscription + terminal end with nextRunId
    const meta = makeRunMeta({ runId: "run-live-1", status: "running" });
    mocks.activeRun = meta;
    mocks.activeProgress = { meta, completedCount: 1, nextRunId: null, terminal: false };

    const { sink, values, ends } = makeSink();
    const release = await reg.continuous!.open(makeContext("run-live-1"), undefined, sink);
    expect(values).toHaveLength(1);
    const initialFrame = values[0] as { status: string; value: unknown };
    expect(initialFrame.status).toBe("ready");
    expect(panelRecordSchema.parse(initialFrame.value).outputs).toMatchObject({
      status: "running",
      active: true,
      running: true,
      progressPercent: 25,
      nextRunId: null,
    });

    const finishedMeta = makeRunMeta({
      runId: "run-live-1",
      status: "completed",
      summary: { total: 4, correct: 3, wrong: 1, abnormal: 0 },
    });
    for (const listener of [...mocks.progressListeners]) {
      listener({ meta: finishedMeta, completedCount: 4, nextRunId: "run-live-2", terminal: true });
    }
    expect(ends).toHaveLength(1);
    const ended = ends[0] as { status: string; value: unknown };
    expect(ended.status).toBe("ready");
    expect(panelRecordSchema.parse(ended.value).outputs).toMatchObject({
      status: "completed",
      active: false,
      running: false,
      progressPercent: 100,
      nextRunId: "run-live-2",
    });
    release();

    // Settled (persisted) run immediately terminates with final snapshot
    mocks.activeRun = null;
    mocks.activeProgress = null;
    saveRunMeta(finishedMeta);
    const settled = makeSink();
    await reg.continuous!.open(makeContext("run-live-1"), undefined, settled.sink);
    expect(settled.values).toHaveLength(0);
    expect(settled.ends).toHaveLength(1);
    const settledPayload = settled.ends[0] as { status: string; value: unknown };
    expect(panelRecordSchema.parse(settledPayload.value).outputs).toMatchObject({
      status: "completed",
      active: false,
      progressPercent: 100,
    });
  });

  it("streams append log entries with timestamp only, supports sinceSeq replay, gap notice, terminal marker, and settled synthesis", async () => {
    const reg = getRegistration("events");
    expect(reg.continuous?.delivery).toBe("append");

    // Verify formatted entry has numeric timestamp and no pre-formatted time field
    const sample = panelLogEntrySchema.parse(
      formatAutotestRunEventToLogEntry(
        { runId: "run-live-1", type: "status_change", timestamp: 1_732_900_000_000, data: { status: "stopping" } },
        "en",
      ),
    );
    expect(sample.timestamp).toBe(1_732_900_000_000);
    expect("time" in sample).toBe(false);

    // Live run with replay + gap
    mocks.activeRun = makeRunMeta({ runId: "run-live-1" });
    mocks.replayGap = true;
    mocks.replayEvents = [
      {
        seq: 10,
        event: { runId: "run-live-1", type: "case_start", timestamp: 1_732_900_001_000, data: { caseId: "c1", question: "Hello?", index: 0 } },
      },
    ];

    const live = makeSink();
    const release = await reg.continuous!.open(makeContext("run-live-1"), 2, live.sink);
    expect(live.appends).toHaveLength(1);
    expect(live.appends[0]!.gap).toBe(true);
    expect(live.appends[0]!.position).toBe(10);
    expect(live.appends[0]!.items).toHaveLength(2); // gap notice + case_start
    expect(panelLogEntrySchema.parse(live.appends[0]!.items[0]).level).toBe("warn");
    expect(panelLogEntrySchema.parse(live.appends[0]!.items[1]).timestamp).toBe(1_732_900_001_000);

    // Emit terminal run_complete event
    for (const listener of [...mocks.eventListeners]) {
      listener({
        seq: 11,
        event: {
          runId: "run-live-1",
          type: "run_complete",
          timestamp: 1_732_900_002_000,
          data: {
            summary: { total: 4, correct: 4, wrong: 0, abnormal: 0 },
            status: "completed",
          },
        },
      });
    }
    expect(live.appends).toHaveLength(2);
    const finalEntry = panelLogEntrySchema.parse(live.appends[1]!.items[0]);
    expect(finalEntry.terminal).toBe(true);
    release();

    // Settled persisted run synthesizes one terminal summary log entry
    mocks.activeRun = null;
    saveRunMeta(makeRunMeta({ runId: "run-settled", status: "cancelled" }));
    const settled = makeSink();
    await reg.continuous!.open(makeContext("run-settled"), undefined, settled.sink);
    expect(settled.appends).toHaveLength(1);
    const settledEntry = panelLogEntrySchema.parse(settled.appends[0]!.items[0]);
    expect(settledEntry.terminal).toBe(true);
    expect(settledEntry.level).toBe("warn");
  });

  it("enforces Start and Stop operation availability and executes through run-controller", async () => {
    saveCaseSet({
      id: "cs-run",
      domainId: DOMAIN,
      name: "Run Suite",
      createdAt: "2026-11-30T09:00:00.000Z",
      updatedAt: "2026-11-30T09:00:00.000Z",
      cases: [{ caseId: "c1", question: "Q1", expectedAnswer: "A1", judgment: "ok" }],
    });

    const startOp = panelServerOperation(START_AUTOTEST_RUN) as PanelWriteServerOperation;
    const stopOp = panelServerOperation(STOP_AUTOTEST_RUN) as PanelWriteServerOperation;
    expect(startOp.kind).toBe("form.save");
    expect(stopOp.kind).toBe("action");

    const availCtx = {
      context: {
        owner: { domainId: DOMAIN, userId: USER },
        credentials: { token: "tk-test", locale: "en" },
        locale: "en",
      },
    };

    // Idle: Start available, Stop unavailable
    expect((await refusalsOf(startOp, [null], () => ready("ops.autotest.runs.read"), availCtx)).refusals).toEqual([undefined]);
    expect(
      (await refusalsOf(
        stopOp,
        [{ kind: "object", objectType: AUTOTEST_RUN, primaryKey: "run-1" }],
        () => ready("ops.autotest.runs.read"),
        availCtx,
      )).refusals[0],
    ).toBeTruthy();

    // Execute Start
    mocks.startRun.mockResolvedValueOnce(makeRunMeta({ runId: "run-created-1" }));
    const started = await startOp.execute(
      makeHost(),
      { kind: "draft" } as never,
      { values: { mode: "caseset", caseSetId: "cs-run", concurrency: 2, rounds: 1, caseTimeoutSeconds: 600 } },
      "intent-start-1",
    );
    expect(started.kind).toBe("success");
    if (started.kind === "success") {
      expect(started.created).toEqual({ objectType: AUTOTEST_RUN, primaryKey: "run-created-1" });
    }
    expect(mocks.startRun).toHaveBeenCalledWith(expect.objectContaining({
      domainId: DOMAIN,
      caseSetId: "cs-run",
      concurrency: 2,
      rounds: 1,
      caseTimeoutMs: 600_000,
    }));

    // While running: Start unavailable, Stop available for active run
    mocks.activeRun = makeRunMeta({ runId: "run-created-1", status: "running" });
    saveRunMeta(mocks.activeRun);
    expect((await refusalsOf(startOp, [null], () => ready("ops.autotest.runs.read"), availCtx)).refusals[0]).toBeTruthy();
    expect(
      (await refusalsOf(
        stopOp,
        [{ kind: "object", objectType: AUTOTEST_RUN, primaryKey: "run-created-1" }],
        () => ready("ops.autotest.runs.read"),
        availCtx,
      )).refusals,
    ).toEqual([undefined]);

    // Execute Stop
    mocks.stopRun.mockReturnValueOnce(makeRunMeta({ runId: "run-created-1", status: "stopping" }));
    const stopped = await stopOp.execute(
      makeHost(),
      { kind: "object", objectType: AUTOTEST_RUN, primaryKey: "run-created-1" } as never,
      {},
      "intent-stop-1",
    );
    expect(mocks.stopRun).toHaveBeenCalledWith("run-created-1");
    expect(stopped.kind).toBe("success");
    if (stopped.kind === "success") {
      expect(stopped.affected?.objectTypes).toContain(AUTOTEST_RUN);
    }

    // While stopping: Stop unavailable
    mocks.activeRun = makeRunMeta({ runId: "run-created-1", status: "stopping" });
    expect(
      (await refusalsOf(
        stopOp,
        [{ kind: "object", objectType: AUTOTEST_RUN, primaryKey: "run-created-1" }],
        () => ready("ops.autotest.runs.read"),
        availCtx,
      )).refusals[0],
    ).toBeTruthy();
  });

  it("validates ops-test-run builtin panel source, authoring rules, and 8-locale parity", async () => {
    const repoRoot = path.resolve(__dirname, "../../../../../..");
    const { checkBuiltinPanelSource } = await import(
      path.resolve(repoRoot, "agent-skills/ontomato-app-builder/scripts/panel-check.mjs")
    );
    const typeMap = platformTypeEntries();
    const draftReadOperationIds = [...typeMap.values()].flatMap(({ operations = [] }) =>
      operations.filter((op) => op.effect === "read" && op.target.source === "draft").map((op) => op.id),
    );
    expect(draftReadOperationIds).toContain(EXECUTE_DSL_QUERY);

    const dir = path.resolve(repoRoot, "packages/platform-admin/resources/builtin-panels/ops-test-run");
    await checkBuiltinPanelSource(dir, { ...panelCheck, draftReadOperationIds });

    const mod = fs.readFileSync(path.resolve(dir, "panel.mjs"), "utf8");
    const html = fs.readFileSync(path.resolve(dir, "panel.html"), "utf8");
    const desc = JSON.parse(fs.readFileSync(path.resolve(dir, "panel.json"), "utf8"));

    expect(mod).not.toContain("usePanelState");
    expect(mod).not.toContain("localStorage");
    expect(mod).not.toContain("setInterval");
    expect(html).not.toContain("<el-");
    expect(html).not.toContain("--el-");
    expect(desc.manifest.members.runForm.config).toMatchObject({
      actions: "none",
      persistDraft: true,
    });
    expect(desc.manifest.members.runTerminal.component).toBe("LogTerminal");
    expect(desc.manifest.members.progressCard.component).toBe("MetricCard");

    const locales = ["en", "zh-CN", "zh-TW", "ja", "de", "fr", "it", "ar"];
    const messages = desc.content.messages as Record<string, Record<string, string>>;
    expect(Object.keys(messages).sort()).toEqual([...locales].sort());
    const enKeys = Object.keys(messages.en!).sort();
    for (const locale of locales) {
      expect(Object.keys(messages[locale]!).sort()).toEqual(enKeys);
    }

    // Also verify read directive helper stays intact
    expect(unwrapReadDirective({ type: AUTOTEST_RUN, name: "active", parameters: {} })).toBeDefined();
  });
});
