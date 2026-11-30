import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadFrameSchema,
  type ProductPanelLiveReadFrame,
  type ProductPanelLiveReadItem,
  type ProductPanelReadResponse,
} from "@ontomato/contracts/panel-host";
import {
  EXECUTION_CONTEXT_HEADER,
  previewExecutionContextHeader,
  type AppExecutionContext,
} from "@ontomato/contracts/execution-context";
import { invokePanelLiveCallback } from "@ontomato/contracts/panel-live-callbacks";
import { readSseData, sseReconnectDelay } from "@ontomato/contracts/sse";
import { documentVisible, onDocumentVisibility } from "@ontomato/foundation-ui/visibility";
import { nodeApiRequest } from "@ontomato/workbench-ui";

export interface PlatformLiveReadHandlers {
  append(items: readonly unknown[], position: string | number, gap?: boolean): void | Promise<void>;
  value?(response: ProductPanelReadResponse, position?: string | number): void | Promise<void>;
  end(response: ProductPanelReadResponse): void;
  /** Existing component-error path of the panel this observer belongs to. */
  reportError?(reason: unknown): void;
}

type Delivery = Extract<ProductPanelLiveReadFrame, { kind: "append" | "value" }>;
type ExecutionKind = AppExecutionContext["kind"];

interface LiveObserver {
  request: ProductPanelLiveReadItem;
  position?: string | number;
  ended: boolean;
  paused: boolean;
  handlers: PlatformLiveReadHandlers;
  pending?: Promise<void>;
  rejoinAfterAck?: boolean;
  queued: Delivery[];
}

class LiveReadContractError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause));
    this.name = "LiveReadContractError";
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function responseError(message: string, code = "PANEL_LIVE_READ_DELIVERY_INVALID"): ProductPanelReadResponse {
  return { status: "error", message: message || "Continuous read failed", code };
}

function reportObserverCallbackError(observer: LiveObserver, error: unknown) {
  if (observer.handlers.reportError) {
    observer.handlers.reportError(error);
    return;
  }
  queueMicrotask(() => { throw error; });
}

function frameIndex(data: unknown): number | undefined {
  if (!data || typeof data !== "object") return undefined;
  const index = (data as { index?: unknown }).index;
  return typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : undefined;
}

/** Page readers share a transport only with observations under the same execution context. */
function liveReadsIn(execution: ExecutionKind) {
  const observers = new Set<LiveObserver>();
  let version = 0;
  let transport: AbortController | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let followsVisibility = false;

  const activeObservers = () => [...observers].filter(observer => !observer.paused);

  function releaseTransport() {
    version += 1;
    if (reconnect !== undefined) clearTimeout(reconnect);
    reconnect = undefined;
    transport?.abort();
    transport = undefined;
    for (const observer of observers) observer.queued.length = 0;
  }

  function restart() {
    releaseTransport();
    const opening = version;
    if (!documentVisible() || activeObservers().length === 0) return;
    queueMicrotask(() => {
      if (opening === version) void open(opening);
    });
  }

  function scheduleRestart(opening: number, delay: number) {
    if (opening !== version || activeObservers().length === 0 || !documentVisible()) return;
    if (reconnect !== undefined) clearTimeout(reconnect);
    reconnect = setTimeout(() => {
      reconnect = undefined;
      if (opening === version) restart();
    }, delay);
  }

  const scheduleReconnect = (opening: number) => scheduleRestart(opening, sseReconnectDelay(attempt++));

  /** Close only this member. A terminal result never acknowledges a pending batch. */
  function endObserver(observer: LiveObserver, response: ProductPanelReadResponse) {
    if (observer.ended) return;
    observer.ended = true;
    observer.queued.length = 0;
    observers.delete(observer);
    invokePanelLiveCallback(() => observer.handlers.end(response), error => reportObserverCallbackError(observer, error));
    if (!activeObservers().some(member => !member.rejoinAfterAck)) releaseTransport();
  }

  function endObserved(observed: LiveObserver[], response: ProductPanelReadResponse) {
    for (const observer of observed) endObserver(observer, response);
  }

  function failDelivery(observer: LiveObserver, response: ProductPanelReadResponse) {
    if (observer.ended) return;
    endObserver(observer, response);
    // Local failures leave a source open on the server. Finish dispatching this SSE chunk before replacing its read set.
    if (transport && !observer.paused && !observer.rejoinAfterAck) scheduleRestart(version, 0);
  }

  function consumed(observer: LiveObserver, position: Delivery["position"]) {
    if (!observer.ended && position !== undefined) observer.position = position;
  }

  function deliver(observer: LiveObserver, frame: Delivery) {
    if (frame.kind === "value" && !observer.handlers.value) {
      failDelivery(observer, responseError("Continuous value delivery is not consumed by this member", "PANEL_LIVE_READ_UNSUPPORTED"));
      return;
    }
    const outcome = invokePanelLiveCallback(() => frame.kind === "append"
      ? observer.handlers.append(frame.items, frame.position, frame.gap)
      : observer.handlers.value!(frame.response, frame.position));
    if (!outcome.ok) {
      failDelivery(observer, responseError(errorMessage(outcome.error)));
      return;
    }
    if (!outcome.value) {
      consumed(observer, frame.position);
      return;
    }
    // A frame returns a promise completed by the component's acknowledgement. Waiting here only holds this member.
    observer.pending = outcome.value.then(
      () => consumed(observer, frame.position),
      error => failDelivery(observer, responseError(errorMessage(error))),
    ).finally(() => {
      observer.pending = undefined;
      if (observer.rejoinAfterAck) {
        observer.rejoinAfterAck = false;
        if (!observer.ended && !observer.paused) restart();
        return;
      }
      while (!observer.ended && !observer.paused && !observer.pending && observer.queued.length) {
        deliver(observer, observer.queued.shift()!);
      }
    });
  }

  async function open(opening: number) {
    // A replaced connection can replay queued frames. Only the member with a dispatched, unacknowledged
    // delivery must wait before subscribing again from its own confirmed position.
    const observed = activeObservers().filter(observer => {
      if (!observer.pending) return true;
      observer.rejoinAfterAck = true;
      return false;
    });
    if (!observed.length) return;
    const reads = observed.map(observer => ({
      ...observer.request,
      ...(observer.position !== undefined ? { position: observer.position } : {}),
    }));
    const controller = new AbortController();
    transport = controller;
    let response: Response;
    try {
      response = await nodeApiRequest(`/api${PANEL_LIVE_READS_PATH}`, {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          ...(execution === "preview" && { [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader }),
        },
        body: JSON.stringify({ reads }),
        signal: controller.signal,
      });
    } catch (error) {
      if (opening !== version || controller.signal.aborted) return;
      const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
      if (typeof status === "number") {
        const message = errorMessage(error);
        endObserved(observed, status === 403 ? { status: "forbidden", reason: message }
          : responseError(message, "PANEL_LIVE_READ_OPEN_REFUSED"));
        return;
      }
      scheduleReconnect(opening);
      return;
    } finally {
      if (!response! && transport === controller) transport = undefined;
    }
    try {
      const terminal = await readSseData(response, data => {
        if (opening !== version) return true;
        if (data && typeof data === "object" && (data as { ok?: unknown }).ok === true) return false;
        let frame: ProductPanelLiveReadFrame;
        try {
          frame = productPanelLiveReadFrameSchema.parse(data);
        } catch (error) {
          const index = frameIndex(data);
          const observer = index !== undefined ? observed[index] : undefined;
          if (!observer) throw new LiveReadContractError(error);
          failDelivery(observer, responseError(errorMessage(error)));
          return opening !== version;
        }
        if (frame.kind === "heartbeat") {
          attempt = 0;
          return false;
        }
        const observer = observed[frame.index];
        if (!observer || observer.ended || observer.paused) return false;
        if (frame.kind === "status") endObserver(observer, frame.response);
        else if (observer.pending) observer.queued.push(frame);
        else deliver(observer, frame);
        return opening !== version;
      }, () => opening === version);
      if (!terminal) scheduleReconnect(opening);
    } catch (error) {
      if (opening !== version || controller.signal.aborted) return;
      if (error instanceof SyntaxError || error instanceof LiveReadContractError) {
        endObserved(observed, responseError(errorMessage(error)));
        return;
      }
      scheduleReconnect(opening);
    } finally {
      if (transport === controller) transport = undefined;
    }
  }

  return (request: ProductPanelLiveReadItem, handlers: PlatformLiveReadHandlers) => {
    if (!followsVisibility && typeof document !== "undefined") {
      followsVisibility = true;
      onDocumentVisibility(visible => {
        if (visible) restart();
        else releaseTransport();
      });
    }
    const observer: LiveObserver = { request, handlers, position: request.position, ended: false, paused: false, queued: [] };
    observers.add(observer);
    restart();
    const stop = () => {
      if (observer.ended) return;
      observer.ended = true;
      observer.queued.length = 0;
      observers.delete(observer);
      if (!observer.paused && !observer.rejoinAfterAck) restart();
    };
    const setPaused = (paused: boolean) => {
      if (observer.ended || observer.paused === paused) return;
      observer.paused = paused;
      if (!observer.rejoinAfterAck) restart();
    };
    return Object.assign(stop, { pause: () => setPaused(true), resume: () => setPaused(false) });
  };
}

const liveReads = { live: liveReadsIn("live"), preview: liveReadsIn("preview") };

/** Registers a member with its execution context's shared page connection. */
export function observePlatformPanelLiveRead(
  request: ProductPanelLiveReadItem,
  handlers: PlatformLiveReadHandlers,
  execution: ExecutionKind = "live",
) {
  return liveReads[execution](request, handlers);
}
