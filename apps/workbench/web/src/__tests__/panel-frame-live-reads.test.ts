import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  appBridgeLiveReadCompleteSchema, appBridgeRequestSchema, type AppBridgeLiveReadComplete,
} from "@ontomato/contracts/app-bridge";
import { EXECUTION_CONTEXT_HEADER, previewExecutionContextHeader } from "@ontomato/contracts/execution-context";
import { parsedLogRecordSchema, type ParsedLogSource } from "@ontomato/contracts/observe";
import type { ServiceLogSourceRole } from "@ontomato/contracts/panel-projection";
import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadFrameSchema,
  productPanelLiveReadsRequestSchema,
  type ProductPanelLiveReadFrame,
} from "@ontomato/contracts/panel-host";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import { connectAppBridge, type PanelBridgeHost } from "../../../../../packages/apps-sdk/src/bridge";
import { observePanelData } from "../../../../../packages/apps-sdk/src/panel/platform-requests";
import { registerCandidateFrame, registerPanelFrame } from "../../../../../packages/platform-web/src/app-host";
import logsPanel from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.json";
import { inside, installPlatform, leaveFrame, nothingAt, panelFrame, READER } from "./panel-frame";

const use = { applicationId: "operations", useId: "ops-live-logs" };
const previewWorkspace = { id: "9b168d0d-295b-4d7f-909d-8d4d195d45af", ref: "working" };
const manifest = definePanel({
  state: logsPanel.manifest.state,
  members: Object.fromEntries(Object.entries(logsPanel.manifest.members)
    .map(([name, member]) => [name, { target: { projectionId: member.id } }])),
});
const panel = { pageKey: "ops-live-logs", manifest };

type Append = Extract<ProductPanelLiveReadFrame, { kind: "append" }>;

function wireFrames(message: { event?: string; result?: unknown }) {
  if (message.event !== "chunk" || !ArrayBuffer.isView(message.result)) return [];
  const text = new TextDecoder().decode(message.result);
  return text.split("\n").filter(line => line.startsWith("data: ")).map(line =>
    productPanelLiveReadFrameSchema.parse(JSON.parse(line.slice("data: ".length))),
  );
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  leaveFrame();
  // A new page starts in the foreground after the previous fixture dispatched pagehide.
  window.dispatchEvent(new Event("pageshow"));
});

async function openFrame(kind: "live" | "preview") {
  const frame = panelFrame();
  const registered = kind === "preview"
    ? registerCandidateFrame(frame, previewWorkspace, panel, true)
    : registerPanelFrame(frame, use, panel, true, () => {});
  cleanup.push(() => registered.dispose());

  const channel = new MessageChannel();
  const posted: ProductPanelLiveReadFrame[] = [];
  const completions: AppBridgeLiveReadComplete[] = [];
  const request = channel.port1.postMessage.bind(channel.port1);
  vi.spyOn(channel.port1, "postMessage").mockImplementation((...args) => {
    const command = appBridgeRequestSchema.parse(args[0]);
    if (command.operation === "live-read-complete") {
      completions.push(appBridgeLiveReadCompleteSchema.parse(command.payload));
    }
    Reflect.apply(request, undefined, args);
  });
  const send = channel.port2.postMessage.bind(channel.port2);
  const held: (() => void)[] = [];
  let holdAt: number | undefined;
  vi.spyOn(channel.port2, "postMessage").mockImplementation((...args) => {
    const frames = wireFrames(args[0]);
    posted.push(...frames);
    const forward = () => Reflect.apply(send, undefined, args);
    // Delay delivery on this one port, preserving its FIFO order like a backgrounded frame.
    if (held.length || frames.some(frame => frame.kind === "append" && frame.position === holdAt)) held.push(forward);
    else forward();
  });

  inside(frame);
  const constructor = vi.spyOn(globalThis, "MessageChannel").mockImplementationOnce(() => channel);
  let host: PanelBridgeHost;
  try {
    host = await connectAppBridge();
  } finally {
    constructor.mockRestore();
  }
  return {
    host, frame, posted, completions,
    hold(position: number) { holdAt = position; },
    pending: () => held.length,
    release() {
      holdAt = undefined;
      for (const forward of held.splice(0)) forward();
    },
  };
}

type Frame = Awaited<ReturnType<typeof openFrame>>;
function observe(frame: Frame, member: "workbenchLogs" | "backendLogs", source: ServiceLogSourceRole, consume = vi.fn()) {
  const append = (items: readonly unknown[], position: string | number) => {
    consume(items.map(item => parsedLogRecordSchema.parse(item).message), position);
  };
  const end = vi.fn();
  const release = observePanelData(
    { request: (path, init, service) => frame.host.request!(frame.frame, path, init, service) },
    { memberPath: [{ member }], dataName: "lines", inputs: {}, runtimeParams: { source } },
    { append, end },
  );
  cleanup.push(release);
  return { consume, end };
}

function network() {
  installPlatform(nothingAt);
  const fetchMock = vi.mocked(globalThis.fetch);
  const other = fetchMock.getMockImplementation()!;
  const streams: {
    reads: ReturnType<typeof productPanelLiveReadsRequestSchema.parse>["reads"];
    execution: string | null;
    signal: AbortSignal;
    send: (...frames: Append[]) => void;
  }[] = [];
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input), window.location.href).pathname !== `/api${PANEL_LIVE_READS_PATH}`) return other(input, init);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("tk")).toBe(READER);
    const { reads } = productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init?.body)));
    const signal = init!.signal!;
    const execution = headers.get(EXECUTION_CONTEXT_HEADER);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        streams.push({
          reads, execution, signal,
          send(...frames) {
            const data = frames.map(frame => `data: ${JSON.stringify(productPanelLiveReadFrameSchema.parse(frame))}\n\n`).join("");
            controller.enqueue(new TextEncoder().encode(data));
          },
        });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  return { active: () => streams.filter(stream => !stream.signal.aborted) };
}

function line(index: number, source: ParsedLogSource, position: number): Append {
  return { kind: "append", index, items: [{ source, logId: randomUUID(), message: `line ${position}` }], position };
}

it("waits for iframe consumption and resumes only the healthy frame after a member throws", async () => {
  const wire = network();
  const failingFrame = await openFrame("live");
  const healthyFrame = await openFrame("live");
  const failing = observe(failingFrame, "workbenchLogs", "workbench", vi.fn((_items, position) => {
    if (position === 6) throw new Error("Frame cannot apply batch 6");
  }));
  const healthy = observe(healthyFrame, "backendLogs", "backend");
  const first = await vi.waitFor(() => {
    const active = wire.active();
    expect(active).toHaveLength(1);
    expect(active[0]?.reads).toHaveLength(2);
    return active[0]!;
  }, { timeout: 3000 });
  const failingIndex = first.reads.findIndex(read => read.memberPath[0]?.member === "workbenchLogs");
  const healthyIndex = first.reads.findIndex(read => read.memberPath[0]?.member === "backendLogs");
  expect(first.reads[failingIndex]?.memberPath).toEqual([{ member: "workbenchLogs" }]);
  expect(first.reads[healthyIndex]?.memberPath).toEqual([{ member: "backendLogs" }]);

  first.send(line(failingIndex, "ontomato", 5), line(healthyIndex, "backend", 20));
  await vi.waitFor(() => expect(failing.consume.mock.calls).toEqual([[["line 5"], 5]]));
  await vi.waitFor(() => expect(healthy.consume.mock.calls).toEqual([[["line 20"], 20]]));

  failingFrame.hold(6);
  first.send(line(failingIndex, "ontomato", 6), line(failingIndex, "ontomato", 7), line(healthyIndex, "backend", 21));
  await vi.waitFor(() => expect(healthy.consume.mock.calls).toEqual([[["line 20"], 20], [["line 21"], 21]]));
  const ahead = failingFrame.posted.filter(frame => frame.kind === "append").map(frame => frame.position);
  const sawFailureBatch = failingFrame.pending();
  await vi.waitFor(() => expect(healthyFrame.completions.at(-1)).toMatchObject({ position: 21 }), { timeout: 1500 });
  failingFrame.release();
  await vi.waitFor(() => expect(failing.end).toHaveBeenCalledWith(expect.objectContaining({
    status: "error", message: "Frame cannot apply batch 6",
  })));
  expect(sawFailureBatch).toBe(1);
  expect(ahead).toEqual([5, 6]);
  expect(failing.consume.mock.calls).toEqual([[["line 5"], 5], [["line 6"], 6]]);
  expect(failingFrame.completions.map(({ requestId: _requestId, ...receipt }) => receipt)).toEqual([
    { index: 0, memberPath: [{ member: "workbenchLogs" }], position: 5 },
    { index: 0, memberPath: [{ member: "workbenchLogs" }], position: 6, error: "Frame cannot apply batch 6" },
  ]);

  const reopened = await vi.waitFor(() => {
    const active = wire.active();
    expect(active).toHaveLength(1);
    expect(active[0]?.reads).toEqual([{ ...first.reads[healthyIndex], position: 21 }]);
    return active[0]!;
  }, { timeout: 3000 });
  expect(reopened).not.toBe(first);
  expect(first.signal.aborted).toBe(true);
  reopened.send(line(0, "backend", 22));
  await vi.waitFor(() => expect(healthy.consume.mock.calls).toEqual([
    [["line 20"], 20], [["line 21"], 21], [["line 22"], 22],
  ]));
  expect(healthy.end).not.toHaveBeenCalled();
});

it("carries the registered source and separates live and preview iframe observations by trusted context", async () => {
  const wire = network();
  const liveFrame = await openFrame("live");
  const previewFrame = await openFrame("preview");
  expect(liveFrame.host.executionContext(liveFrame.frame)).toEqual({ kind: "live" });
  expect(previewFrame.host.executionContext(previewFrame.frame)).toEqual({ kind: "preview" });
  const live = observe(liveFrame, "workbenchLogs", "workbench");
  const preview = observe(previewFrame, "backendLogs", "backend");

  const active = await vi.waitFor(() => {
    const streams = wire.active();
    expect(streams).toHaveLength(2);
    return streams;
  }, { timeout: 3000 });
  const liveStream = active.find(stream => stream.execution === null)!;
  const previewStream = active.find(stream => stream.execution === previewExecutionContextHeader)!;
  expect(liveStream?.reads).toEqual([{
    source: { kind: "registered", ...use },
    memberPath: [{ member: "workbenchLogs" }], dataName: "lines", inputs: {}, runtimeParams: { source: "workbench" },
  }]);
  expect(previewStream?.reads).toEqual([{
    source: { kind: "candidate", workspace: previewWorkspace },
    memberPath: [{ member: "backendLogs" }], dataName: "lines", inputs: {}, runtimeParams: { source: "backend" },
  }]);
  liveStream.send(line(0, "ontomato", 30));
  previewStream.send(line(0, "backend", 40));
  await vi.waitFor(() => {
    expect(live.consume.mock.calls).toEqual([[["line 30"], 30]]);
    expect(preview.consume.mock.calls).toEqual([[["line 40"], 40]]);
  });
});
