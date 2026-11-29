import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadsRequestSchema,
  type ProductPanelLiveReadItem,
} from "@ontomato/contracts/panel-host";
import { sseReconnectDelay } from "@ontomato/contracts/sse";
import { observePlatformPanelLiveRead, type PlatformLiveReadHandlers } from "../panel-live-reads";

const { request } = vi.hoisted(() => ({
  request: vi.fn<[string, RequestInit], Promise<Response>>(),
}));
vi.mock("@ontomato/workbench-ui", () => ({ nodeApiRequest: request }));

const stops: (() => void)[] = [];

beforeEach(() => {
  request.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

function member(member: string, dataName: string, position?: string | number): ProductPanelLiveReadItem {
  return {
    source: { kind: "registered", applicationId: "operations", useId: "logs" },
    memberPath: [{ member }], dataName, inputs: {},
    ...(position !== undefined ? { position } : {}),
  };
}

function observe(item: ProductPanelLiveReadItem, handlers: Partial<PlatformLiveReadHandlers> = {}) {
  const observer = { append: vi.fn(), value: vi.fn(), end: vi.fn(), ...handlers };
  stops.push(observePlatformPanelLiveRead(item, observer));
  return observer;
}

function eventStream() {
  const encoder = new TextEncoder();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; } });
  request.mockResolvedValueOnce(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
  return {
    send: (...frames: unknown[]) => body.enqueue(encoder.encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""))),
    interrupt: () => body.error(new Error("Socket reset")),
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

it("shares one page stream and resumes mixed members from their last consumed positions", async () => {
  const first = eventStream();
  const logs = member("logs", "lines", 2);
  const reply = member("reply", "turn", "started");
  const delivered: unknown[] = [];
  const append = vi.fn<Parameters<PlatformLiveReadHandlers["append"]>, void>((items, position) => {
    delivered.push(["logs", items, position]);
  });
  const value = vi.fn<Parameters<NonNullable<PlatformLiveReadHandlers["value"]>>, void>((response, position) => {
    delivered.push(["reply", response, position]);
  });
  const logObserver = observe(logs, { append });
  const replyObserver = observe(reply, { value });
  await flush();

  expect(request).toHaveBeenCalledTimes(1);
  const [path, init] = request.mock.calls[0]!;
  expect(path).toBe(`/api${PANEL_LIVE_READS_PATH}`);
  expect(init).toMatchObject({ method: "POST", headers: { Accept: "text/event-stream" } });
  expect(productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init.body))).reads).toEqual([logs, reply]);

  const received = { status: "ready", value: { text: "Working" } };
  first.send(
    { ok: true },
    { kind: "append", index: 0, items: ["three", "four"], position: 4 },
    { kind: "value", index: 1, response: received, position: "working" },
    { kind: "append", index: 0, items: ["five"], position: 5 },
  );
  await flush();
  expect(delivered).toEqual([
    ["logs", ["three", "four"], 4],
    ["reply", received, "working"],
    ["logs", ["five"], 5],
  ]);
  expect(request).toHaveBeenCalledTimes(1);

  const resumed = eventStream();
  first.interrupt();
  await vi.advanceTimersByTimeAsync(sseReconnectDelay(0));
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(request.mock.calls[1]![1].body)).reads).toEqual([
    { ...logs, position: 5 }, { ...reply, position: "working" },
  ]);
  resumed.send(
    { kind: "value", index: 1, response: { status: "ready", value: { text: "Done" } }, position: "done" },
    { kind: "append", index: 0, items: ["six"], position: 6 },
  );
  await flush();
  expect(delivered.slice(3)).toEqual([
    ["reply", { status: "ready", value: { text: "Done" } }, "done"],
    ["logs", ["six"], 6],
  ]);
  expect(logObserver.end).not.toHaveBeenCalled();
  expect(replyObserver.end).not.toHaveBeenCalled();
});

it("isolates a throwing consumer and a malformed indexed frame from a healthy member", async () => {
  const wire = eventStream();
  const broken = observe(member("broken", "lines", 1), {
    append: vi.fn(() => { throw new Error("Cannot apply log batch"); }),
  });
  const malformed = observe(member("malformed", "lines"));
  const healthyRead = member("healthy", "turn");
  const value = vi.fn<Parameters<NonNullable<PlatformLiveReadHandlers["value"]>>, void>();
  const healthy = observe(healthyRead, { value });
  await flush();
  expect(request).toHaveBeenCalledTimes(1);
  const original = request.mock.calls[0]![1];
  const resumed = eventStream();

  const available = { status: "ready", value: "Still streaming" };
  const failure = { status: "error", code: "OWNER_FAILED", message: "Source unavailable" };
  wire.send(
    { kind: "append", index: 0, items: ["broken"], position: 2 },
    { kind: "append", index: 1, items: [], position: 3 },
    { kind: "value", index: 2, response: available, position: "working" },
    { kind: "append", index: 0, items: ["do not deliver"], position: 4 },
    { kind: "append", index: 1, items: ["do not deliver"], position: 5 },
  );
  await vi.advanceTimersByTimeAsync(sseReconnectDelay(0));

  expect(broken.append).toHaveBeenCalledTimes(1);
  expect(malformed.append).not.toHaveBeenCalled();
  expect(broken.end).toHaveBeenCalledTimes(1);
  expect(broken.end).toHaveBeenCalledWith({
    status: "error", code: "PANEL_LIVE_READ_DELIVERY_INVALID", message: "Cannot apply log batch",
  });
  expect(malformed.end).toHaveBeenCalledTimes(1);
  expect(malformed.end).toHaveBeenCalledWith(expect.objectContaining({
    status: "error", code: "PANEL_LIVE_READ_DELIVERY_INVALID",
  }));
  expect(value.mock.calls).toEqual([[available, "working"]]);
  expect(healthy.end).not.toHaveBeenCalled();
  expect(original.signal?.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
  const replacement = request.mock.calls[1]![1];
  expect(productPanelLiveReadsRequestSchema.parse(JSON.parse(String(replacement.body))).reads).toEqual([
    { ...healthyRead, position: "working" },
  ]);

  const nextValue = { status: "ready", value: "Next update" };
  resumed.send(
    { kind: "value", index: 0, response: nextValue, position: "updated" },
    { kind: "status", index: 0, response: failure },
  );
  await vi.advanceTimersByTimeAsync(sseReconnectDelay(0));
  expect(value.mock.calls).toEqual([[available, "working"], [nextValue, "updated"]]);
  expect(healthy.end).toHaveBeenCalledTimes(1);
  expect(healthy.end).toHaveBeenCalledWith(failure);
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps the peer on the same connection when a refused member's end callback throws", async () => {
  const wire = eventStream();
  const endFailure = new Error("Member teardown failed");
  const reportError = vi.fn();
  const refused = observe(member("refused", "lines"), {
    end: vi.fn(() => { throw endFailure; }),
    reportError,
  });
  const peer = observe(member("peer", "lines"));
  await flush();

  const forbidden = { status: "forbidden", reason: "Access revoked" };
  wire.send(
    { kind: "status", index: 0, response: forbidden },
    { kind: "append", index: 1, items: ["peer line"], position: 9 },
    { kind: "status", index: 0, response: forbidden },
  );
  await vi.advanceTimersByTimeAsync(sseReconnectDelay(0));

  expect(refused.end).toHaveBeenCalledTimes(1);
  expect(refused.end).toHaveBeenCalledWith(forbidden);
  expect(peer.append).toHaveBeenCalledWith(["peer line"], 9, undefined);
  expect(peer.end).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
  expect(reportError.mock.calls).toEqual([[endFailure]]);
});

it("ends an HTTP refusal without retrying to open the page stream", async () => {
  request.mockRejectedValueOnce(Object.assign(new Error("Access denied"), { status: 403 }));
  const observer = observe(member("private", "lines"));

  await vi.advanceTimersByTimeAsync(sseReconnectDelay(0));

  expect(observer.end).toHaveBeenCalledTimes(1);
  expect(observer.end).toHaveBeenCalledWith(expect.objectContaining({
    status: "error", code: "PANEL_LIVE_READ_OPEN_REFUSED",
  }));
  expect(request).toHaveBeenCalledTimes(1);
});

it("reconnects a healthy member while its iframe peer is awaiting acknowledgement", async () => {
  const first = eventStream();
  const replyOnly = eventStream();
  const rejoined = eventStream();
  const iframe = member("iframe", "lines", 0);
  const reply = member("reply", "turn", "start");
  let acknowledge!: () => void;
  const slow = observe(iframe, { append: vi.fn().mockImplementationOnce(() => new Promise<void>(done => { acknowledge = done; })) });
  const healthy = observe(reply);
  const reads = (call: number) => productPanelLiveReadsRequestSchema.parse(JSON.parse(String(request.mock.calls[call]![1].body))).reads;
  await flush();
  first.send(
    { kind: "heartbeat", at: 1 },
    { kind: "append", index: 0, items: ["one"], position: 1 },
    { kind: "append", index: 0, items: ["two"], position: 2 },
    { kind: "append", index: 1, items: ["A"], position: "a" },
  );
  await flush();
  first.interrupt();
  await flush();
  await vi.advanceTimersByTimeAsync(sseReconnectDelay(0));
  expect(request).toHaveBeenCalledTimes(2);
  expect(reads(1)).toEqual([{ ...reply, position: "a" }]);
  replyOnly.send({ kind: "append", index: 0, items: ["B"], position: "b" });
  await flush();
  expect(healthy.append).toHaveBeenCalledWith(["B"], "b", undefined);
  expect(slow.append).toHaveBeenCalledTimes(1);

  acknowledge();
  await flush();
  expect(request).toHaveBeenCalledTimes(3);
  expect(reads(2)).toEqual([{ ...iframe, position: 1 }, { ...reply, position: "b" }]);
  rejoined.send(
    { kind: "append", index: 0, items: ["two"], position: 2 },
    { kind: "append", index: 1, items: ["C"], position: "c" },
  );
  await flush();
  expect(vi.mocked(slow.append).mock.calls.map(([items]) => items)).toEqual([["one"], ["two"]]);
  expect(vi.mocked(healthy.append).mock.calls.map(([items]) => items)).toEqual([["A"], ["B"], ["C"]]);
});

it("does not apply a departed iframe's late acknowledgement to its replacement", async () => {
  const original = eventStream();
  eventStream();
  eventStream();
  const next = eventStream();
  const item = member("iframe", "lines", 2);
  let acknowledge!: () => void;
  const stop = observePlatformPanelLiveRead(item, {
    append: () => new Promise<void>(done => { acknowledge = done; }), end: vi.fn(),
  });
  await flush();
  original.send({ kind: "append", index: 0, items: ["old"], position: 5 });
  await flush();
  observe(member("peer", "reply"));
  await flush(); // The old iframe is waiting alone for its acknowledgement.
  stop();
  await flush();
  expect(request).toHaveBeenCalledTimes(2);
  const replacement = observe(item);
  await flush();
  acknowledge();
  await flush();
  expect(request).toHaveBeenCalledTimes(3);

  observe(member("other", "reply"));
  await flush();
  const reads = productPanelLiveReadsRequestSchema.parse(JSON.parse(String(request.mock.calls[3]![1].body))).reads;
  expect(reads[1]).toEqual(item);
  next.send({ kind: "append", index: 1, items: ["new"], position: 3 });
  await flush();
  expect(replacement.append).toHaveBeenCalledWith(["new"], 3, undefined);
});

it("releases the stream when its last subscribed member ends while another waits for an ACK", async () => {
  const first = eventStream();
  const peerStream = eventStream();
  eventStream();
  const iframe = member("iframe", "lines");
  let acknowledge!: () => void;
  observe(iframe, { append: () => new Promise<void>(done => { acknowledge = done; }) });
  await flush();
  first.send({ kind: "append", index: 0, items: ["held"], position: 1 });
  await flush();
  observe(member("peer", "turn"));
  await flush();
  peerStream.send({ kind: "status", index: 0, response: { status: "empty" } });
  await flush();
  expect(request.mock.calls[1]![1].signal?.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);

  acknowledge();
  await flush();
  expect(request).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(request.mock.calls[2]![1].body)).reads).toEqual([{ ...iframe, position: 1 }]);
});
