import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { parsedLogRecordSchema } from "@ontomato/contracts/observe";
import { productPanelLiveReadFrameSchema } from "@ontomato/contracts/panel-host";
import type { ServiceLogSourceRole } from "@ontomato/contracts/panel-projection";
import { SERVICE_LOG } from "@ontomato/contracts/platform-object-types";
import type { ServiceLogEvent } from "@ontomato/contracts/service-logging";
import { formatLine } from "@ontomato/service-logging";
import type { WorkbenchProduct } from "../../../product/types";
import type { RegisteredContinuousReadSink, RegisteredDataReadContext } from "../../product-panels/registered-data-read";

type WorkbenchEvent = ServiceLogEvent & { line: string };
type LogContext = Pick<ServiceLogEvent, "kind" | "correlationId" | "domainId" | "runId" | "sessionId" | "durationMs" | "stack">;
const { listeners, product } = vi.hoisted(() => ({
  product: { logSource: "ontomato" } as Pick<WorkbenchProduct, "logSource">,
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
  workbenchProduct: () => product,
}));

function serviceLogEvent(service: string, message: string, context?: LogContext): WorkbenchEvent {
  const record: ServiceLogEvent = {
    id: randomUUID(),
    time: "2026-11-29T00:00:00.000Z",
    level: "INFO",
    module: "test",
    instanceId: "workbench-test",
    correlationId: null,
    domainId: null,
    userId: null,
    runId: null,
    sessionId: null,
    service,
    kind: "app",
    ...context,
    message,
  };
  return { ...record, line: formatLine(record) };
}

function publishWorkbenchLog(message: string, context?: LogContext) {
  const event = serviceLogEvent("workbench", message, context);
  for (const listener of listeners) listener(event);
  return event.id;
}

afterEach(async () => {
  const { shutdownLiveLogs } = await import("../../../platform/diagnosis/observe/live-logs");
  shutdownLiveLogs();
  product.logSource = "ontomato";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

async function openLogs(source: ServiceLogSourceRole = "workbench", position?: string | number) {
  const { liveLogDataReadRegistrations } = await import("../live-log-reads");
  const { PanelReadBatchCache } = await import("../../product-panels/member-path");
  const { open } = liveLogDataReadRegistrations[0]!.continuous!;
  const owner = { userId: "reader", domainId: "domain" };
  const credentials = { token: "fixture" };
  const context: RegisteredDataReadContext = {
    owner, credentials,
    selection: { kind: "platform", typeId: SERVICE_LOG, method: "workbenchLines" },
    params: { source },
    inputs: {},
    projection: {
      id: `builtin-product-ops-live-logs-${source}`,
      name: "Service logs",
      description: "",
      componentId: "@ontomato/sdk:ServiceLogColumn",
      config: { source },
      inputs: {},
      outputs: {},
      data: {
        lines: { source: { type: { kind: "PlatformObjectType", id: SERVICE_LOG } }, read: "workbenchLines", params: {} },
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
  const end = vi.fn<Parameters<RegisteredContinuousReadSink["end"]>, void>();
  const stop = await open(context, position, { append, value: vi.fn(), end });
  return { append, end, stop };
}

it("registers only the workbench owner read and rejects the backend source instead of rerouting it", async () => {
  const { liveLogDataReadRegistrations } = await import("../live-log-reads");
  expect(liveLogDataReadRegistrations).toHaveLength(1);
  expect(liveLogDataReadRegistrations[0]).toMatchObject({ typeId: SERVICE_LOG, method: "workbenchLines" });
  await expect(openLogs("backend")).rejects.toMatchObject({
    status: 422, code: "PANEL_READ_INPUT_INVALID",
  });
  expect(listeners.size).toBe(0);
});

it("retains workbench logs without a gap when a reader returns within five seconds", async () => {
  vi.useFakeTimers();
  const reader = await openLogs();
  publishWorkbenchLog("line before disconnecting");
  const position = reader.append.mock.calls[0]![1];
  reader.stop();

  await vi.advanceTimersByTimeAsync(4_999);
  publishWorkbenchLog("retained during the stop grace");
  const resumed = await openLogs("workbench", position);
  expect(logMessages(resumed)).toEqual(["retained during the stop grace"]);
  expect(gapFrames(resumed)).toHaveLength(0);

  await vi.advanceTimersByTimeAsync(2);
  publishWorkbenchLog("after the original stop deadline");
  expect(logMessages(resumed)).toEqual(["retained during the stop grace", "after the original stop deadline"]);
});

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
  const initial = await openLogs();
  publishWorkbenchLog("last line seen by reader", context);
  const position = Number(initial.append.mock.calls[0]![1]);
  for (let i = 0; i < 2001; i++) publishWorkbenchLog(`later line ${i}`, context);
  initial.stop();

  const resumed = await openLogs("workbench", position);
  const replayCount = resumed.append.mock.calls.length;
  publishWorkbenchLog("new live line after the gap", context);
  const frames = resumed.append.mock.calls.map(([items, next, gap]) => ({
    kind: "append", index: 0, items, position: next, ...(gap ? { gap } : {}),
  }));
  expect(frames[0]).toMatchObject({ gap: true });
  expect(frames.filter(frame => frame.gap)).toHaveLength(1);
  expect(frames[0]?.items).toEqual([{ source: "ontomato", level: "warn", message: GAP_MESSAGE }]);
  const invalidGap = productPanelLiveReadFrameSchema.safeParse(frames[0]).success ? undefined : frames[0]?.position;
  const invalidReplay = frames.slice(1).find(frame => !productPanelLiveReadFrameSchema.safeParse(frame).success)?.position;
  const backward = frames.find((frame, i) => Number(frame.position) < Number(frames[i - 1]?.position ?? position))?.position;
  expect({ gapPosition: frames[0]?.position, invalidGap, invalidReplay, backward }).toEqual({
    gapPosition: position, invalidGap: undefined, invalidReplay: undefined, backward: undefined,
  });
  expect(frames[replayCount - 1]?.items).toMatchObject([{ message: "later line 2000" }]);
  expect(frames.at(-1)?.items).toMatchObject([{ message: "new live line after the gap" }]);
});

it.each(["ontomato", "data-agent"] as const)("delivers a workbench UUID log with the configured %s source", async source => {
  product.logSource = source;
  const reader = await openLogs();
  const logId = publishWorkbenchLog("plain workbench line");
  expect(reader.append).toHaveBeenCalledTimes(1);
  const [items, position] = reader.append.mock.calls[0]!;
  const frame = productPanelLiveReadFrameSchema.parse({ kind: "append", index: 0, items, position });
  expect(frame).toMatchObject({
    kind: "append", items: [{ source, message: "plain workbench line", logId }],
  });
  expect(items[0]).not.toHaveProperty("correlationId");
  expect(items[0]).not.toHaveProperty("durationMs");
});

function logMessages(reader: Awaited<ReturnType<typeof openLogs>>) {
  return reader.append.mock.calls.flatMap(([lines]) => lines.map(line => parsedLogRecordSchema.parse(line).message));
}

const GAP_MESSAGE = "live log history is incomplete; some lines may be missing";

function gapFrames(reader: Awaited<ReturnType<typeof openLogs>>) {
  return reader.append.mock.calls.filter(([, , gap]) => gap);
}

function frameAt(reader: Awaited<ReturnType<typeof openLogs>>, index: number) {
  const [items, position, gap] = reader.append.mock.calls[index]!;
  return { items, position, gap: gap ?? false };
}

it("resumes two UUID log observers independently from their own delivered positions", async () => {
  const left = await openLogs();
  const right = await openLogs();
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

  // An independent observer must overlap the disconnection so collection never actually stops:
  // a fully closed reader set is a real zero-collection interval, not a continuous-collection control.
  const collector = await openLogs();
  left.stop();
  publishWorkbenchLog("retained while both disconnected");

  const resumedLeft = await openLogs("workbench", leftPosition);
  const resumedRight = await openLogs("workbench", rightPosition);
  expect(logMessages(resumedLeft)).toEqual(["retained while both disconnected"]);
  expect(logMessages(resumedRight)).toEqual(["seen only by left", "retained while both disconnected"]);
  publishWorkbenchLog("next live event");
  expect(logMessages(resumedLeft)).toEqual(["retained while both disconnected", "next live event"]);
  expect(logMessages(resumedRight)).toEqual([
    "seen only by left", "retained while both disconnected", "next live event",
  ]);
  const gaps = (reader: Awaited<ReturnType<typeof openLogs>>) => reader.append.mock.calls.filter(([, , gap]) => gap).length;
  expect({ leftGaps: gaps(resumedLeft), rightGaps: gaps(resumedRight) }).toEqual({ leftGaps: 0, rightGaps: 0 });
  collector.stop();
});

it("detaches the workbench listener five seconds after the last reader and reports a gap on resume", async () => {
  vi.useFakeTimers();
  const reader = await openLogs();
  publishWorkbenchLog("last line before everyone left");
  const position = reader.append.mock.calls[0]![1];
  reader.stop();
  expect(listeners.size).toBe(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listeners.size).toBe(0);
  // No records enter the buffer after collection stops, so the sequence stays at the reader position.

  const resumed = await openLogs("workbench", position);
  const gapFrame = frameAt(resumed, 0);
  expect({ gap: gapFrame.gap, position: Number(gapFrame.position) }).toEqual({ gap: true, position: Number(position) });
  expect(gapFrame.items[0]).toEqual({ source: "ontomato", level: "warn", message: GAP_MESSAGE });

  publishWorkbenchLog("first line after reopening");
  const liveFrame = frameAt(resumed, 1);
  expect(liveFrame.gap).toBe(false);
  expect(Number(liveFrame.position)).toBeGreaterThan(Number(position));
  expect(parsedLogRecordSchema.parse(liveFrame.items[0]).message).toBe("first line after reopening");
  expect(gapFrames(resumed)).toHaveLength(1);
});

it("formats the warning row with the edition workbench source of the read", async () => {
  vi.useFakeTimers();
  product.logSource = "data-agent";
  const reader = await openLogs();
  publishWorkbenchLog("enterprise line before everyone left");
  const position = reader.append.mock.calls[0]![1];
  reader.stop();
  await vi.advanceTimersByTimeAsync(5_000);

  const resumed = await openLogs("workbench", position);
  expect(frameAt(resumed, 0).items[0]).toEqual({ source: "data-agent", level: "warn", message: GAP_MESSAGE });
  expect(gapFrames(resumed)).toHaveLength(1);
});

it("reports the collection gap again only after collection stops again past the reader position", async () => {
  vi.useFakeTimers();
  const reader = await openLogs();
  publishWorkbenchLog("line before the first stop");
  const firstPosition = reader.append.mock.calls[0]![1];
  reader.stop();
  await vi.advanceTimersByTimeAsync(5_000);

  const anchor = await openLogs();
  const firstResume = await openLogs("workbench", firstPosition);
  expect(frameAt(firstResume, 0).gap).toBe(true);
  publishWorkbenchLog("line after the first reopening");
  const laterPosition = firstResume.append.mock.calls[1]![1];
  firstResume.stop();

  // The reader position is past the first stop, so resuming within the same collection period reports no gap.
  const secondResume = await openLogs("workbench", laterPosition);
  expect(secondResume.append.mock.calls.filter(([, , gap]) => gap)).toEqual([]);
  publishWorkbenchLog("line before the second stop");
  const lastPosition = secondResume.append.mock.calls[0]![1];
  secondResume.stop();
  anchor.stop();
  await vi.advanceTimersByTimeAsync(5_000);

  // Every reader left again past the stop grace, so the same resume position forms a second real zero-collection interval.
  const thirdResume = await openLogs("workbench", lastPosition);
  const gapFrame = frameAt(thirdResume, 0);
  expect({ gap: gapFrame.gap, position: Number(gapFrame.position) }).toEqual({ gap: true, position: Number(lastPosition) });
  expect(gapFrame.items[0]).toEqual({ source: "ontomato", level: "warn", message: GAP_MESSAGE });
  expect(gapFrames(thirdResume)).toHaveLength(1);
  expect(gapFrames(secondResume)).toHaveLength(0);
});

it.each([
  { boundary: "below the new process start", timeShift: 1_000 },
  { boundary: "ahead of the new process after clock rollback", timeShift: -1_000 },
])("resumes a pre-restart position $boundary with one gap and the retained rows in order", async ({ timeShift }) => {
  vi.useFakeTimers();
  const oldProcessStarted = new Date("2026-11-29T00:00:01.000Z");
  vi.setSystemTime(oldProcessStarted);
  const oldLeft = await openLogs();
  publishWorkbenchLog("old process line before restart");
  publishWorkbenchLog("old process last line before restart");
  const restartPosition = oldLeft.append.mock.calls.at(-1)![1];
  const { shutdownLiveLogs } = await import("../../../platform/diagnosis/observe/live-logs");
  shutdownLiveLogs();
  vi.resetModules();
  vi.setSystemTime(new Date(oldProcessStarted.getTime() + timeShift));

  const workbenchObserver = await openLogs();
  publishWorkbenchLog("retained before the left column reconnects");
  const resumedLeft = await openLogs("workbench", restartPosition);
  publishWorkbenchLog("new workbench line after reconnecting");

  expect({
    messages: logMessages(resumedLeft),
    gaps: gapFrames(resumedLeft).map(([, position]) => position),
  }).toEqual({
    messages: [
      GAP_MESSAGE,
      "retained before the left column reconnects",
      "new workbench line after reconnecting",
    ],
    gaps: [restartPosition],
  });
  workbenchObserver.stop();
});
