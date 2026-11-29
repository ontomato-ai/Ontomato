import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { parsedLogRecordSchema } from "@ontomato/contracts/observe";
import { productPanelLiveReadFrameSchema } from "@ontomato/contracts/panel-host";
import { SERVICE_LOG } from "@ontomato/contracts/platform-object-types";
import type { ServiceLogEvent } from "@ontomato/contracts/service-logging";
import { formatLine } from "@ontomato/service-logging";
import type { RegisteredContinuousReadSink, RegisteredDataReadContext } from "../../product-panels/registered-data-read";

type WorkbenchEvent = ServiceLogEvent & { line: string };
type LogContext = Pick<ServiceLogEvent, "kind" | "correlationId" | "domainId" | "runId" | "sessionId" | "durationMs" | "stack">;
const { listeners } = vi.hoisted(() => ({
  listeners: new Set<(record: WorkbenchEvent) => void>(),
}));
vi.mock("../../../logging/logger", async (original) => {
  const actual = await original<typeof import("../../../logging/logger")>();
  return {
    ...actual,
    workbenchLogging: {
      ...actual.workbenchLogging,
      subscribe(listener: (record: WorkbenchEvent) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});
vi.mock("../../../product/installed", () => ({
  workbenchProduct: () => ({ logSource: "ontomato" }),
}));

function publishWorkbenchLog(message: string, context?: LogContext) {
  const id = randomUUID();
  const record: ServiceLogEvent = {
    id,
    time: "2026-11-29T00:00:00.000Z",
    level: "INFO",
    module: "test",
    instanceId: "workbench-test",
    correlationId: null,
    domainId: null,
    userId: null,
    runId: null,
    sessionId: null,
    service: "workbench",
    kind: "app",
    ...context,
    message,
  };
  const event = { ...record, line: formatLine(record) };
  for (const listener of listeners) listener(event);
  return id;
}

afterEach(async () => {
  const { shutdownLiveLogs } = await import("../../../platform/diagnosis/observe/live-logs");
  shutdownLiveLogs();
  vi.resetModules();
});

async function openWorkbenchLogs(position?: string | number) {
  const { liveLogDataReadRegistrations } = await import("../live-log-reads");
  const { PanelReadBatchCache } = await import("../../product-panels/member-path");
  const { open } = liveLogDataReadRegistrations[0]!.continuous!;
  const owner = { userId: "reader", domainId: "domain" };
  const credentials = { token: "fixture" };
  const context: RegisteredDataReadContext = {
    owner, credentials,
    selection: { kind: "platform", typeId: SERVICE_LOG, method: "lines" },
    params: { source: "ontomato" },
    inputs: {},
    projection: {
      id: "builtin-product-ops-live-logs-workbench",
      name: "Workbench logs",
      description: "",
      componentId: "@ontomato/sdk:ServiceLogColumn",
      config: { source: "ontomato" },
      inputs: {},
      outputs: {},
      data: {
        lines: { source: { type: { kind: "PlatformObjectType", id: SERVICE_LOG } }, read: "lines", params: {} },
      },
      visibility: "platform",
      domainId: null,
      ownerId: null,
      editable: false,
      revision: 1,
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    },
    cache: new PanelReadBatchCache(owner, credentials),
    rowOperations: [],
  };
  const append = vi.fn<Parameters<RegisteredContinuousReadSink["append"]>, void>();
  const stop = await open(context, position, { append, value: vi.fn(), end: vi.fn() });
  return { append, stop };
}

it("delivers a retention gap as a valid append without moving the reader position backwards", async () => {
  // Fill the optional fields so the gap check does not depend on how ordinary rows omit missing values.
  const context: LogContext = {
    kind: "http",
    correlationId: "gap-test",
    domainId: "domain",
    runId: "run",
    sessionId: "session",
    durationMs: 0,
    stack: "fixture stack",
  };
  const initial = await openWorkbenchLogs();
  publishWorkbenchLog("last line seen by reader", context);
  const position = Number(initial.append.mock.calls[0]![1]);
  for (let i = 0; i < 2001; i++) publishWorkbenchLog(`later line ${i}`, context);
  initial.stop();

  const resumed = await openWorkbenchLogs(position);
  const replayCount = resumed.append.mock.calls.length;
  publishWorkbenchLog("new live line after the gap", context);
  const frames = resumed.append.mock.calls.map(([items, next, gap]) => ({
    kind: "append", index: 0, items, position: next, ...(gap ? { gap } : {}),
  }));
  expect(frames[0]).toMatchObject({ gap: true });
  const invalidGap = productPanelLiveReadFrameSchema.safeParse(frames[0]).success ? undefined : frames[0]?.position;
  const invalidReplay = frames.slice(1).find(frame => !productPanelLiveReadFrameSchema.safeParse(frame).success)?.position;
  const backward = frames.find((frame, i) => Number(frame.position) < Number(frames[i - 1]?.position ?? position))?.position;
  expect({ gapPosition: frames[0]?.position, invalidGap, invalidReplay, backward }).toEqual({
    gapPosition: position, invalidGap: undefined, invalidReplay: undefined, backward: undefined,
  });
  expect(frames[replayCount - 1]?.items).toMatchObject([{ message: "later line 2000" }]);
  expect(frames.at(-1)?.items).toMatchObject([{ message: "new live line after the gap" }]);
});

it("delivers an ordinary UUID log without optional context as a valid append frame", async () => {
  const reader = await openWorkbenchLogs();
  const logId = publishWorkbenchLog("plain workbench line");
  expect(reader.append).toHaveBeenCalledTimes(1);
  const [items, position] = reader.append.mock.calls[0]!;
  const frame = productPanelLiveReadFrameSchema.parse({ kind: "append", index: 0, items, position });
  expect(frame).toMatchObject({
    kind: "append", items: [{ source: "ontomato", message: "plain workbench line", logId }],
  });
  expect(items[0]).not.toHaveProperty("correlationId");
  expect(items[0]).not.toHaveProperty("durationMs");
});

function logMessages(reader: Awaited<ReturnType<typeof openWorkbenchLogs>>) {
  return reader.append.mock.calls.flatMap(([lines]) => lines.map(line => parsedLogRecordSchema.parse(line).message));
}

it("resumes two UUID log observers independently from their own delivered positions", async () => {
  const left = await openWorkbenchLogs();
  const right = await openWorkbenchLogs();
  const sharedId = publishWorkbenchLog("one shared event");
  expect(left.append).toHaveBeenCalledTimes(1);
  expect(right.append).toHaveBeenCalledTimes(1);
  expect(parsedLogRecordSchema.parse(left.append.mock.calls[0]![0][0]).logId).toBe(sharedId);
  const rightPosition = right.append.mock.calls[0]![1];
  expect(left.append.mock.calls[0]![1]).toBe(rightPosition);
  right.stop();

  publishWorkbenchLog("seen only by left");
  expect(logMessages(left)).toEqual(["one shared event", "seen only by left"]);
  const leftPosition = left.append.mock.calls[1]![1];
  expect(Number(leftPosition)).toBeGreaterThan(Number(rightPosition));
  left.stop();

  // An independent observer keeps collection active while both readers are disconnected.
  const collector = await openWorkbenchLogs();
  publishWorkbenchLog("retained while both disconnected");
  collector.stop();

  const resumedLeft = await openWorkbenchLogs(leftPosition);
  const resumedRight = await openWorkbenchLogs(rightPosition);
  expect(logMessages(resumedLeft)).toEqual(["retained while both disconnected"]);
  expect(logMessages(resumedRight)).toEqual(["seen only by left", "retained while both disconnected"]);
  publishWorkbenchLog("next live event");
  expect(logMessages(resumedLeft)).toEqual(["retained while both disconnected", "next live event"]);
  expect(logMessages(resumedRight)).toEqual([
    "seen only by left", "retained while both disconnected", "next live event",
  ]);
});
