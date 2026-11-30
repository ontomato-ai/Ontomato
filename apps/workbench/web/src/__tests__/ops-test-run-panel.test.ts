import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { h, nextTick, ref } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { appsSdkComponentCatalogEntrySchema } from "@ontomato/contracts/apps-sdk";
import { expandPanelAuthoringMember } from "@ontomato/contracts/panel-authoring-expansion";
import { panelAuthoringManifestSchema } from "@ontomato/contracts/panel-authoring";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadFrameSchema,
  productPanelLiveReadsRequestSchema,
  type ProductPanelLiveReadFrame,
  type ProductPanelLiveReadsRequest,
  type ProductPanelReadRequest,
} from "@ontomato/contracts/panel-host";
import type { PanelOwnerOperationDescriptor } from "@ontomato/contracts/panel-operations";
import {
  panelLogEntrySchema,
  type PanelFormDescription,
  type PanelLogEntry,
  type PanelRecord,
} from "@ontomato/contracts/panel-projection";
import { currentPanelRecordSchema, type ProductProjection } from "@ontomato/contracts/product-panels";
import {
  AUTOTEST_CASE_SET,
  AUTOTEST_RUN,
  START_AUTOTEST_RUN,
  STOP_AUTOTEST_RUN,
  platformObjectTypes,
} from "@ontomato/contracts/platform-object-types";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import { components } from "../../../../../packages/apps-sdk/src/catalogue";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import { clearPanelDefinitionCache } from "../../../../../packages/platform-web/src/panel-definition-cache";
import PanelApplicationRoute from "../../../../../packages/platform-web/src/pages/PanelApplicationRoute.vue";
import registration from "../../../../../packages/platform-admin/resources/builtin-panels/ops-test-run/registration.json";
import testRunSource from "../../../../../packages/platform-admin/resources/builtin-panels/ops-test-run/panel.json";
import testRunHtml from "../../../../../packages/platform-admin/resources/builtin-panels/ops-test-run/panel.html?raw";
import testRunModule from "../../../../../packages/platform-admin/resources/builtin-panels/ops-test-run/panel.mjs?raw";
import {
  humanIntents,
  installPlatform,
  leaveFrame,
  mountPlatformPage,
  nothingAt,
  panelAnswer,
  panelRecord,
  panelSnapshot,
  panelUse,
  READER,
  warmPanelComponents,
  type Sent,
} from "./panel-frame";

const livePath = `/api${PANEL_LIVE_READS_PATH}`;
const appId = "operations";
const registeredPanel = registration.panels[0]!;
const testRunUse = panelUse("ops-test-run", "ops-test-run", registeredPanel.id, "/ops/test");

const objectTypes = Object.fromEntries(
  Object.entries(platformObjectTypes).map(([type, entry]) => [
    type,
    platformTypeTableEntrySchema.parse({
      ...entry,
      operations: entry.operations?.map((id) => {
        if (id === START_AUTOTEST_RUN) {
          return {
            id,
            kind: "form.save",
            effect: "write",
            batch: false,
            inputSchema: {},
            target: { source: "none" },
          };
        }
        if (id === STOP_AUTOTEST_RUN) {
          return {
            id,
            kind: "action",
            effect: "write",
            batch: false,
            inputSchema: {},
            target: { source: "input", input: "run" },
          };
        }
        return {
          id,
          kind: "action",
          effect: "write",
          batch: false,
          inputSchema: {},
          target: { source: "input", input: "target" },
        };
      }),
    }),
  ]),
);

const catalogue = components.map((component) =>
  appsSdkComponentCatalogEntrySchema.parse({
    ...component,
    ...(component.componentId === "OperationButton"
      ? { config: [{ name: "operation", type: "string", required: true, description: "Operation local name" }] }
      : {}),
    ports: { props: [], events: [], slots: [] },
  }),
);

function expandTestRunPanel() {
  const { members: authoring, ...manifest } = panelAuthoringManifestSchema.parse(testRunSource.manifest);
  const projections: Record<string, ProductProjection> = {};
  const members = Object.fromEntries(
    Object.entries(authoring).map(([memberName, definition]) => {
      if (!("component" in definition)) throw new Error(`Expected authored projection for ${memberName}`);
      const { projection, placement } = expandPanelAuthoringMember(memberName, definition, {
        state: manifest.state,
        typeTable: { objectTypes },
        components: catalogue,
      });
      projections[definition.id!] = {
        ...projection,
        id: definition.id!,
        name: memberName,
        description: memberName,
        visibility: "platform",
        domainId: null,
        ownerId: null,
        editable: false,
        revision: 1,
        createdAt: "2026-11-30T00:00:00Z",
        updatedAt: "2026-11-30T00:00:00Z",
      };
      return [memberName, { ...placement, target: { projectionId: definition.id! } }];
    }),
  );
  return {
    panel: currentPanelRecordSchema.parse({
      ...panelRecord(registeredPanel.id, registeredPanel.input.name, definePanel({ ...manifest, members })),
      ...registeredPanel.input,
      visibility: "platform" as const,
      domainId: null,
      ownerId: null,
      editable: false,
      content: { ...testRunSource.content, html: testRunHtml, module: testRunModule },
    }),
    projections,
  };
}

function makeCreateForm(values?: Record<string, unknown>): PanelFormDescription {
  const mode = values?.mode === "temporary" ? "temporary" : "caseset";
  const merged = {
    concurrency: 3,
    rounds: 1,
    caseTimeoutSeconds: 1200,
    mode,
    caseSetId: "cs-1",
    question: "",
    expectedAnswer: "",
    judgment: "Has result",
    expectedLogic: "",
    repeatCount: 1,
    ...values,
  };
  return {
    save: { method: "POST", path: "/api/observe/autotest/runs", bodySchema: {} },
    values: merged,
    errors: [],
    fields: [
      {
        path: "/concurrency",
        label: "Concurrency",
        required: true,
        readOnly: false,
        valueSchema: { type: "integer", minimum: 1, maximum: 20 },
        control: { kind: "number", min: 1, max: 20, step: 1, precision: 0, presentation: "stepper" },
      },
      {
        path: "/rounds",
        label: "Rounds",
        required: true,
        readOnly: false,
        valueSchema: { type: "integer", minimum: 1, maximum: 20 },
        control: { kind: "number", min: 1, max: 20, step: 1, precision: 0, presentation: "stepper" },
      },
      {
        path: "/caseTimeoutSeconds",
        label: "Case timeout (seconds)",
        required: true,
        readOnly: false,
        valueSchema: { type: "integer", minimum: 1 },
        control: { kind: "number", min: 1, step: 60, precision: 0, presentation: "stepper" },
      },
      {
        path: "/mode",
        label: "Mode",
        required: true,
        readOnly: false,
        refreshOnChange: true,
        valueSchema: { type: "string", enum: ["caseset", "temporary"] },
        control: {
          kind: "select",
          presentation: "radio",
          options: [
            { value: "caseset", label: "Case Set Test", description: null, disabled: false, disabledReason: null },
            { value: "temporary", label: "Temporary Test", description: null, disabled: false, disabledReason: null },
          ],
        },
      },
      ...(mode === "caseset"
        ? [
            {
              path: "/caseSetId",
              label: "Case Set",
              required: true,
              readOnly: false,
              valueSchema: { type: "string", minLength: 1 },
              control: {
                kind: "select" as const,
                presentation: "dropdown" as const,
                placeholder: "Select Case Set",
                options: [
                  { value: "cs-1", label: "Smoke Suite (2)", description: null, disabled: false, disabledReason: null },
                ],
              },
            },
          ]
        : [
            {
              path: "/question",
              label: "Question",
              required: true,
              readOnly: false,
              valueSchema: { type: "string", minLength: 1 },
              control: { kind: "text" as const, multiline: true, rows: 3, placeholder: "Enter test question" },
            },
            {
              path: "/repeatCount",
              label: "Repeat Count",
              required: false,
              readOnly: false,
              valueSchema: { type: "integer", minimum: 1, maximum: 20 },
              control: { kind: "number" as const, min: 1, max: 20, step: 1, precision: 0, presentation: "stepper" as const },
            },
          ]),
    ],
  };
}

function makeProgressRecord(
  runId: string,
  opts: {
    status: "running" | "stopping" | "completed" | "stopped" | "failed";
    completed: number;
    total: number;
    correct: number;
    wrong: number;
    abnormal: number;
    nextRunId?: string | null;
  },
): PanelRecord {
  const active = opts.status === "running" || opts.status === "stopping";
  const pct = opts.total > 0 ? Math.round((opts.completed / opts.total) * 100) : 0;
  const accuracy = opts.total > 0 ? ((opts.correct / opts.total) * 100).toFixed(1) : "0.0";
  const labels = {
    running: "Running",
    stopping: "Stopping...",
    completed: "Completed",
    stopped: "Stopped",
    failed: "Failed",
  };
  return {
    className: AUTOTEST_RUN,
    primaryKey: runId,
    label: runId,
    fields: {
      status: opts.status,
      statusLabel: labels[opts.status],
      progressPercent: pct,
      completedFraction: `${opts.completed}/${opts.total}`,
      correctText: `${opts.correct} Correct`,
      wrongText: `${opts.wrong} Wrong`,
      abnormalText: `${opts.abnormal} Abnormal`,
      accuracyText: `Accuracy ${accuracy}%`,
    },
    tones: {
      correctText: "success",
      wrongText: "warning",
      abnormalText: "danger",
    },
    outputs: {
      status: opts.status,
      statusLabel: labels[opts.status],
      active,
      running: opts.status === "running",
      progressPercent: pct,
      nextRunId: opts.nextRunId ?? null,
    },
  };
}

type LiveReadSpec = ProductPanelLiveReadsRequest["reads"][number];
interface CapturedLiveStream {
  reads: LiveReadSpec[];
  signal: AbortSignal;
  pushValue(member: string, record: PanelRecord): void;
  endValue(member: string, record: PanelRecord): void;
  appendLog(member: string, position: number, entries: readonly [PanelLogEntry, ...PanelLogEntry[]]): void;
  endStatus(member: string, response: Extract<ProductPanelLiveReadFrame, { kind: "status" }>["response"]): void;
}

function captureLiveStreams() {
  const fetchMock = vi.mocked(globalThis.fetch);
  const fallback = fetchMock.getMockImplementation()!;
  const streams: CapturedLiveStream[] = [];
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input), window.location.href).pathname !== livePath) return fallback(input, init);
    const headers = new Headers(init?.headers);
    expect(headers.get("tk")).toBe(READER);
    const { reads } = productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init?.body)));
    const signal = init!.signal!;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => {
          try { controller.error(signal.reason); } catch { /* already closed */ }
        }, { once: true });
        const findIndex = (member: string) => {
          const idx = reads.findIndex((read) => read.memberPath[0]?.member === member);
          expect(idx).toBeGreaterThanOrEqual(0);
          return idx;
        };
        const send = (frame: ProductPanelLiveReadFrame) => {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(productPanelLiveReadFrameSchema.parse(frame))}\n\n`));
        };
        streams.push({
          reads,
          signal,
          pushValue(member, record) {
            send({ kind: "value", index: findIndex(member), response: { status: "ready", value: record } });
          },
          endValue(member, record) {
            send({ kind: "status", index: findIndex(member), response: { status: "ready", value: record } });
          },
          appendLog(member, position, [first, ...rest]) {
            send({
              kind: "append",
              index: findIndex(member),
              position,
              items: [panelLogEntrySchema.parse(first), ...rest.map((entry) => panelLogEntrySchema.parse(entry))],
            });
          },
          endStatus(member, response) {
            send({ kind: "status", index: findIndex(member), response });
          },
        });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  return {
    streams,
    active: () => streams.filter((stream) => !stream.signal.aborted),
    findActive(member: string, runId?: string) {
      return [...streams].reverse().find((stream) =>
        !stream.signal.aborted
        && stream.reads.some((read) =>
          read.memberPath[0]?.member === member
          && (runId === undefined || (read.inputs.target as { primaryKey?: string } | undefined)?.primaryKey === runId),
        ),
      );
    },
  };
}

describe("ops-test-run builtin panel, LogTerminal, and ObjectForm.disabled", () => {
  let unmount: (() => void) | undefined;

  beforeAll(async () => {
    await warmPanelComponents("LogTerminal", "MetricCard", "OperationButton");
  });

  beforeEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  afterEach(async () => {
    unmount?.();
    unmount = undefined;
    useApplicationCatalog().applications.value = [];
    clearPanelDefinitionCache();
    await leaveFrame();
    window.dispatchEvent(new Event("pageshow"));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  async function mountTestRunPanel(options: {
    initialActiveRunId?: string | null;
    createdRunId?: string;
  } = {}) {
    const { panel, projections } = expandTestRunPanel();
    const objectRefresh = ref<{ seq: number; target: null } | undefined>(undefined);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{
        path: testRunUse.path,
        component: PanelApplicationRoute,
        props: () => ({ applicationId: appId, objectRefresh: objectRefresh.value }),
      }],
    });
    const application = {
      id: appId,
      kind: "native" as const,
      rail: "apps" as const,
      category: "admin" as const,
      sort: 30,
      names: { en: "Operations diagnosis" },
      descriptions: {},
      icon: "activity",
      entry: { path: "/ops", renderer: "operations" },
      scheduleAdapter: null,
      releaseId: null,
      panelUses: [testRunUse],
    };

    let serverActiveRunId: string | null = options.initialActiveRunId ?? null;
    let createFormCalls = 0;
    const createFormRequestValues: (Record<string, unknown> | undefined)[] = [];
    let startOperationReads = 0;
    const dispatchedStarts: unknown[] = [];

    const startDescriptor = (): PanelOwnerOperationDescriptor => ({
      handlerRef: START_AUTOTEST_RUN,
      kind: "form.save",
      label: "Start",
      effect: "write",
      target: { source: "draft", slot: "runForm" },
      inputSchema: {},
      resultSchema: {},
      batch: false,
      ...(serverActiveRunId ? { unavailable: { reason: "Another run is active" } } : {}),
    });

    const stopDescriptor = (targetRunId?: string): PanelOwnerOperationDescriptor => ({
      handlerRef: STOP_AUTOTEST_RUN,
      kind: "action",
      label: "Stop",
      effect: "write",
      target: { source: "input", input: "run" },
      inputSchema: {},
      resultSchema: {},
      batch: false,
      ...(!serverActiveRunId || (targetRunId && targetRunId !== serverActiveRunId)
        ? { unavailable: { reason: "No active run to stop" } }
        : {}),
    });

    const intentHandler = humanIntents((operationId, call) => {
      if (operationId === "startRun.start") {
        dispatchedStarts.push(call.input);
        const createdId = options.createdRunId ?? "run-1";
        serverActiveRunId = createdId;
        return {
          kind: "success",
          message: `Started ${createdId}`,
          data: { runId: createdId, status: "running" },
          affected: { objectTypes: [AUTOTEST_RUN], objects: [{ objectType: AUTOTEST_RUN, primaryKey: createdId }] },
          created: { objectType: AUTOTEST_RUN, primaryKey: createdId },
        };
      }
      return {
        kind: "success",
        affected: { objectTypes: [AUTOTEST_RUN], objects: [] },
      };
    });

    const handleReadPayload = (body: ProductPanelReadRequest): Record<string, unknown> => {
      const memberName = body.memberPath[0]?.member;
      if ("operations" in body && body.operations) {
        if (memberName === "startRun") {
          startOperationReads += 1;
          return { status: "ready", value: { start: startDescriptor() } };
        }
        if (memberName === "stopRun") {
          const runInput = body.inputs.run as { primaryKey?: string } | null | undefined;
          return { status: "ready", value: { stop: stopDescriptor(runInput?.primaryKey) } };
        }
        return { status: "ready", value: {} };
      }
      if ("dataName" in body) {
        if (memberName === "runForm" && body.dataName === "createForm") {
          createFormCalls += 1;
          const values = body.runtimeParams?.values as Record<string, unknown> | undefined;
          createFormRequestValues.push(values);
          return { status: "ready", value: makeCreateForm(values) };
        }
        if (memberName === "activeCheck" && body.dataName === "record") {
          return {
            status: "ready",
            value: {
              className: AUTOTEST_RUN,
              primaryKey: serverActiveRunId ?? "idle",
              label: serverActiveRunId ?? "",
              fields: { active: Boolean(serverActiveRunId), ...(serverActiveRunId ? { runId: serverActiveRunId } : {}) },
              outputs: { runId: serverActiveRunId, active: Boolean(serverActiveRunId) },
            },
          };
        }
        if (memberName === "caseSetSummary" && body.dataName === "record") {
          return {
            status: "ready",
            value: {
              className: AUTOTEST_CASE_SET,
              primaryKey: "cs-1",
              label: "Smoke Suite",
              fields: { caseCount: 2 },
              outputs: { caseCount: 2 },
            },
          };
        }
      }
      return { status: "empty" };
    };

    installPlatform((request: Sent) => {
      if (request.path === "/api/data-query/platform/applications") return Response.json({ data: [application] });
      if (request.path === `/api/data-query/platform/applications/${appId}/panel-uses`) {
        return Response.json({ data: { applicationId: appId, entry: application.entry, panelUses: [testRunUse] } });
      }
      if (request.path === `/api/product-panels/${panel.id}`) return panelAnswer(panel, request);
      if (request.path === `/api/product-panels/${panel.id}/snapshot`) return panelSnapshot(panel, projections, request);
      if (request.path.startsWith("/api/product-projections/")) {
        const proj = projections[decodeURIComponent(request.path.split("/").at(-1)!)];
        if (proj) return Response.json({ projection: proj });
      }
      if (request.path === "/api/product-panels/read") {
        return Response.json(handleReadPayload(request.body as ProductPanelReadRequest));
      }
      if (request.path === "/api/product-panels/read-batch") {
        const { reads } = request.body as { reads: ProductPanelReadRequest[] };
        return Response.json({ results: reads.map((req) => handleReadPayload(req)) });
      }
      if (request.path === "/api/product-panels/page-skill") {
        return Response.json({
          pageKey: testRunUse.pageKey,
          applicationId: appId,
          useId: testRunUse.id,
          panelId: testRunUse.panelId,
          skills: [],
        });
      }
      const handledIntent = intentHandler(request);
      if (handledIntent) return handledIntent;
      return nothingAt(request);
    }, router);

    const live = captureLiveStreams();
    useApplicationCatalog().applications.value = [application];
    await router.push(testRunUse.path);
    await router.isReady();
    const mounted = mountPlatformPage(() => h(RouterView), router);
    unmount = () => {
      mounted.app.unmount();
      mounted.element.remove();
    };
    await vi.waitFor(() => expect(document.querySelector(".ops-test-page")).not.toBeNull());
    return {
      live,
      setServerActiveRunId(id: string | null) { serverActiveRunId = id; },
      triggerRefreshAll() {
        objectRefresh.value = { seq: (objectRefresh.value?.seq ?? 0) + 1, target: null };
      },
      getCreateFormCalls: () => createFormCalls,
      createFormRequestValues,
      getStartOperationReads: () => startOperationReads,
      dispatchedStarts,
    };
  }

  it("renders idle state with zero SSE, starts a run, disables ObjectForm without reloading, streams LogTerminal + progress, chains multi-round, and closes cleanly on terminal", async () => {
    const ctx = await mountTestRunPanel({ createdRunId: "run-1" });

    // Idle: 0/2 preview in caseset mode, waiting terminal, zero live SSE connections
    await vi.waitFor(() => {
      expect(document.querySelector(".ops-test-progress-metrics")?.textContent).toContain("0/2");
    });
    expect(document.querySelector(".sdk-log-terminal-empty-title")?.textContent).toContain("Waiting for Logs");
    expect(ctx.live.streams).toHaveLength(0);

    // Start enabled, Stop disabled
    const startBtn = () => document.querySelector<HTMLButtonElement>(".ops-test-actions .ops-test-action-slot:first-child button")!;
    const stopBtn = () => document.querySelector<HTMLButtonElement>(".ops-test-stop-slot button")!;
    await vi.waitFor(() => {
      expect(startBtn().disabled).toBe(false);
      expect(stopBtn().disabled).toBe(true);
    });

    const createFormCallsBeforeStart = ctx.getCreateFormCalls();

    // Click Start -> dispatches autotestRun.start, attaches activeRun="run-1", opens live progress + events streams
    startBtn().click();
    await vi.waitFor(() => expect(ctx.dispatchedStarts).toHaveLength(1));
    await vi.waitFor(() => {
      expect(ctx.live.findActive("progressCard", "run-1")).toBeDefined();
      expect(ctx.live.findActive("runTerminal", "run-1")).toBeDefined();
    });

    const progressStream1 = ctx.live.findActive("progressCard", "run-1")!;
    const logStream1 = ctx.live.findActive("runTerminal", "run-1")!;

    // Deliver live running progress + timestamped and untimestamped log lines
    progressStream1.pushValue("progressCard", makeProgressRecord("run-1", {
      status: "running",
      completed: 1,
      total: 2,
      correct: 1,
      wrong: 0,
      abnormal: 0,
    }));

    const ts = new Date(2026, 10, 30, 9, 5, 7).getTime();
    logStream1.appendLog("runTerminal", 1, [
      { timestamp: ts, level: "info", message: "Starting round 1" },
      { level: "warn", message: "No timestamp line" },
    ]);

    // Progress card & form disabled state & LogTerminal lines update
    await vi.waitFor(() => {
      expect(document.querySelector(".ops-test-percent")?.textContent?.trim()).toBe("50%");
      expect(document.querySelector(".ops-test-progress-metrics")?.textContent).toContain("1/2");
      expect(document.querySelector(".sdk-log-terminal-dot")?.classList.contains("is-active")).toBe(true);
      expect(document.querySelector(".sdk-log-terminal-cursor")).not.toBeNull();
      expect(document.querySelectorAll(".sdk-log-terminal-line")).toHaveLength(2);
    });

    const renderedLines = [...document.querySelectorAll(".sdk-log-terminal-line")];
    expect(renderedLines[0]!.querySelector(".sdk-log-terminal-time")?.textContent).toBe("09:05:07");
    expect(renderedLines[0]!.textContent).toContain("Starting round 1");
    expect(renderedLines[1]!.querySelector(".sdk-log-terminal-time")).toBeNull();
    expect(renderedLines[1]!.textContent).toContain("No timestamp line");

    // ObjectForm is disabled while active (inputs disabled, no createForm reload)
    const stepperInputs = [...document.querySelectorAll<HTMLInputElement>(".ops-test-opt-stepper input")];
    expect(stepperInputs.length).toBeGreaterThan(0);
    expect(stepperInputs.every((input) => input.disabled)).toBe(true);
    expect(ctx.getCreateFormCalls()).toBe(createFormCallsBeforeStart);

    // Clear button clears lines without stopping active observation
    const clearBtn = [...document.querySelectorAll<HTMLButtonElement>(".sdk-log-terminal-bar-actions button")][0]!;
    clearBtn.click();
    await nextTick();
    expect(document.querySelectorAll(".sdk-log-terminal-line")).toHaveLength(0);
    expect(logStream1.signal.aborted).toBe(false);

    // Multi-round chaining: terminal progress with nextRunId="run-2" switches activeRun to run-2
    ctx.setServerActiveRunId("run-2");
    progressStream1.endValue("progressCard", makeProgressRecord("run-1", {
      status: "completed",
      completed: 2,
      total: 2,
      correct: 2,
      wrong: 0,
      abnormal: 0,
      nextRunId: "run-2",
    }));

    await vi.waitFor(() => {
      expect(ctx.live.findActive("progressCard", "run-2")).toBeDefined();
      expect(ctx.live.findActive("runTerminal", "run-2")).toBeDefined();
    });

    const progressStream2 = ctx.live.findActive("progressCard", "run-2")!;
    const logStream2 = ctx.live.findActive("runTerminal", "run-2")!;

    // Round 2 emits running progress first, then finishes
    progressStream2.pushValue("progressCard", makeProgressRecord("run-2", {
      status: "running",
      completed: 1,
      total: 2,
      correct: 1,
      wrong: 0,
      abnormal: 0,
    }));
    await vi.waitFor(() => {
      expect(document.querySelector(".ops-test-percent")?.textContent?.trim()).toBe("50%");
    });

    const readsBeforeComplete = ctx.getStartOperationReads();

    // Terminal progress + terminal log line close both streams while preserving displayed lines and refreshing Start/Stop
    ctx.setServerActiveRunId(null);
    progressStream2.endValue("progressCard", makeProgressRecord("run-2", {
      status: "completed",
      completed: 2,
      total: 2,
      correct: 2,
      wrong: 0,
      abnormal: 0,
    }));
    logStream2.appendLog("runTerminal", 1, [
      { timestamp: ts, level: "info", message: "Round 2 finished", terminal: true },
    ]);

    await vi.waitFor(() => {
      expect(logStream2.signal.aborted).toBe(true);
      expect(document.querySelectorAll(".sdk-log-terminal-line")).toHaveLength(1);
      expect(document.querySelector(".sdk-log-terminal-line")?.textContent).toContain("Round 2 finished");
      expect(document.querySelector(".ops-test-percent")?.textContent?.trim()).toBe("100%");
      expect(document.querySelector(".sdk-log-terminal-cursor")).toBeNull();
      expect(stepperInputs.every((input) => !input.disabled)).toBe(true);
      expect(ctx.getStartOperationReads()).toBeGreaterThan(readsBeforeComplete);
      expect(startBtn().disabled).toBe(false);
      expect(stopBtn().disabled).toBe(true);
    });
    expect(ctx.getCreateFormCalls()).toBe(createFormCallsBeforeStart);
  });

  it("discovers an already-active run on idle open and clears LogTerminal on forbidden termination", async () => {
    const ctx = await mountTestRunPanel({ initialActiveRunId: "run-existing" });

    await vi.waitFor(() => {
      expect(ctx.live.findActive("progressCard", "run-existing")).toBeDefined();
      expect(ctx.live.findActive("runTerminal", "run-existing")).toBeDefined();
    });

    const logStream = ctx.live.findActive("runTerminal", "run-existing")!;
    logStream.appendLog("runTerminal", 1, [
      { level: "info", message: "Restored live output" },
    ]);
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".sdk-log-terminal-line")).toHaveLength(1);
    });

    // Mid-stream permission loss clears terminal lines and renders refusal alert
    logStream.endStatus("runTerminal", { status: "forbidden", reason: "Access revoked" });
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".sdk-log-terminal-line")).toHaveLength(0);
      expect(document.querySelector(".sdk-log-terminal-end")?.textContent).toContain("Access revoked");
    });
  });

  it("defers untargeted ObjectForm refreshes while disabled and preserves submitted temporary draft values on unlock", async () => {
    const ctx = await mountTestRunPanel({ createdRunId: "run-temp-1" });

    // Switch to Temporary Test mode and fill question
    await vi.waitFor(() => {
      expect(document.querySelector(".ops-test-mode-row")).not.toBeNull();
    });
    const tempRadio = [...document.querySelectorAll<HTMLElement>(".ops-test-mode-row label")].find(
      (label) => label.textContent?.includes("Temporary Test"),
    )!;
    tempRadio.click();

    await vi.waitFor(() => {
      expect(document.querySelector<HTMLTextAreaElement>(".ops-test-fields-scroll textarea")).not.toBeNull();
    });
    const textarea = () => document.querySelector<HTMLTextAreaElement>(".ops-test-fields-scroll textarea")!;
    textarea().value = "Keep my temporary question";
    textarea().dispatchEvent(new Event("input", { bubbles: true }));

    const startBtn = () => document.querySelector<HTMLButtonElement>(".ops-test-actions .ops-test-action-slot:first-child button")!;
    await vi.waitFor(() => expect(startBtn().disabled).toBe(false));
    startBtn().click();

    await vi.waitFor(() => {
      expect(ctx.dispatchedStarts).toHaveLength(1);
      expect(ctx.live.findActive("progressCard", "run-temp-1")).toBeDefined();
    });

    const progressStream = ctx.live.findActive("progressCard", "run-temp-1")!;
    progressStream.pushValue("progressCard", makeProgressRecord("run-temp-1", {
      status: "running",
      completed: 0,
      total: 1,
      correct: 0,
      wrong: 0,
      abnormal: 0,
    }));

    await vi.waitFor(() => {
      expect(textarea().disabled).toBe(true);
      expect(textarea().value).toBe("Keep my temporary question");
    });

    // Simulate an untargeted panel refresh (e.g., background tab return after an unseen session notice) while disabled
    const callsWhileRunning = ctx.getCreateFormCalls();
    ctx.triggerRefreshAll();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(ctx.getCreateFormCalls()).toBe(callsWhileRunning);
    expect(textarea().value).toBe("Keep my temporary question");

    // Once the run finishes and ObjectForm unlocks, deferred reread sends preserved draft values instead of resetting
    ctx.setServerActiveRunId(null);
    progressStream.endValue("progressCard", makeProgressRecord("run-temp-1", {
      status: "completed",
      completed: 1,
      total: 1,
      correct: 1,
      wrong: 0,
      abnormal: 0,
    }));

    await vi.waitFor(() => {
      expect(ctx.getCreateFormCalls()).toBe(callsWhileRunning + 1);
      expect(textarea().disabled).toBe(false);
    });
    expect(ctx.createFormRequestValues.at(-1)).toMatchObject({
      mode: "temporary",
      question: "Keep my temporary question",
    });
    expect(textarea().value).toBe("Keep my temporary question");
  });
});
