import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadFrameSchema,
  type ProductPanelLiveReadItem,
  type ProductPanelReadResponse,
} from "@ontomato/contracts/panel-host";
import { invokePanelLiveCallback } from "@ontomato/contracts/panel-live-callbacks";
import { readSseData, sseReconnectDelay } from "@ontomato/contracts/sse";
import { documentVisible, onDocumentVisibility } from "@ontomato/foundation-ui/visibility";
import { nodeApiRequest } from "@ontomato/workbench-ui";

export interface PlatformLiveReadHandlers {
  append(items: readonly unknown[], position: string | number, gap?: boolean): void;
  value?(response: ProductPanelReadResponse, position?: string | number): void;
  end(response: ProductPanelReadResponse): void;
  /** Existing component-error path of the panel this observer belongs to. */
  reportError?(reason: unknown): void;
}

interface LiveObserver {
  id: number;
  request: ProductPanelLiveReadItem;
  position?: string | number;
  ended: boolean;
  handlers: PlatformLiveReadHandlers;
}

const observers = new Map<number, LiveObserver>();
let nextObserverId = 1;
let version = 0;
let transport: { version: number; controller: AbortController } | undefined;
let reconnect: ReturnType<typeof setTimeout> | undefined;
let attempt = 0;
let followsVisibility = false;


class LiveReadContractError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "LiveReadContractError";
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function responseError(message: string, code = "PANEL_LIVE_READ_DELIVERY_INVALID"): ProductPanelReadResponse {
  return { status: "error", message, code };
}

function reportObserverCallbackError(observer: LiveObserver, error: unknown) {
  if (observer.handlers.reportError) {
    observer.handlers.reportError(error);
    return;
  }
  queueMicrotask(() => { throw error; });
}

/** End one member in place. Its position is deliberately not advanced by a failed batch. */
function endObserver(observer: LiveObserver, response: ProductPanelReadResponse) {
  if (observer.ended) return;
  observer.ended = true;
  observers.delete(observer.id);
  invokePanelLiveCallback(() => observer.handlers.end(response), error => reportObserverCallbackError(observer, error));
}

function endAll(response: ProductPanelReadResponse) {
  for (const observer of activeObservers()) endObserver(observer, response);
}

function frameIndex(data: unknown): number | undefined {
  if (!data || typeof data !== "object") return undefined;
  const index = (data as { index?: unknown }).index;
  return typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : undefined;
}

function activeObservers() {
  return [...observers.values()].filter(observer => !observer.ended);
}

function clearReconnect() {
  if (reconnect !== undefined) clearTimeout(reconnect);
  reconnect = undefined;
}

function releaseTransport() {
  version += 1;
  clearReconnect();
  transport?.controller.abort();
  transport = undefined;
}

function restart() {
  releaseTransport();
  const opening = version;
  if (!documentVisible() || activeObservers().length === 0) return;
  queueMicrotask(() => {
    if (opening === version) void open(opening);
  });
}

function followVisibility() {
  if (followsVisibility || typeof document === "undefined") return;
  followsVisibility = true;
  onDocumentVisibility(visible => {
    if (visible) restart();
    else releaseTransport();
  });
}

function scheduleReconnect(opening: number) {
  if (opening !== version || activeObservers().length === 0 || !documentVisible()) return;
  clearReconnect();
  reconnect = setTimeout(() => {
    reconnect = undefined;
    if (opening === version) restart();
  }, sseReconnectDelay(attempt++));
}

async function open(opening: number) {
  const observed = activeObservers();
  if (!observed.length) return;
  const indices = new Map<number, LiveObserver>();
  const reads = observed.map((observer, index) => {
    indices.set(index, observer);
    return {
      ...observer.request,
      ...(observer.position !== undefined ? { position: observer.position } : {}),
    };
  });
  const controller = new AbortController();
  transport = { version: opening, controller };
  let response: Response;
  try {
    response = await nodeApiRequest(`/api${PANEL_LIVE_READS_PATH}`, {
      method: "POST",
      headers: { Accept: "text/event-stream" },
      body: JSON.stringify({ reads }),
      signal: controller.signal,
    });
  } catch (error) {
    if (opening !== version || controller.signal.aborted) return;
    // An answered HTTP refusal is terminal; only failing to establish the transport may be retried.
    if (error && typeof error === "object" && typeof (error as { status?: unknown }).status === "number") {
      endAll(responseError(errorMessage(error), "PANEL_LIVE_READ_OPEN_REFUSED"));
      return;
    }
    scheduleReconnect(opening);
    return;
  } finally {
    if (!response! && transport?.version === opening) transport = undefined;
  }
  try {
    const terminal = await readSseData(response, data => {
      if (data && typeof data === "object" && (data as { ok?: unknown }).ok === true) return false;
      let frame: ReturnType<typeof productPanelLiveReadFrameSchema.parse>;
      try {
        frame = productPanelLiveReadFrameSchema.parse(data);
      } catch (error) {
        const observer = frameIndex(data) !== undefined ? indices.get(frameIndex(data)!) : undefined;
        if (!observer) throw new LiveReadContractError(error);
        endObserver(observer, responseError(errorMessage(error)));
        return activeObservers().length === 0;
      }
      if (frame.kind === "heartbeat") {
        attempt = 0;
        return false;
      }
      const observer = indices.get(frame.index);
      if (!observer || observer.ended) return false;
      if (frame.kind === "append") {
        const failure = invokePanelLiveCallback(() => observer.handlers.append(frame.items, frame.position, frame.gap));
        if (failure !== undefined) endObserver(observer, responseError(errorMessage(failure)));
        // The position moves only after the member consumed the whole batch successfully.
        else observer.position = frame.position;
        return activeObservers().length === 0;
      }
      if (frame.kind === "status") {
        endObserver(observer, frame.response);
        return activeObservers().length === 0;
      }
      if (!observer.handlers.value) {
        endObserver(observer, responseError("Continuous value delivery is not consumed by this member", "PANEL_LIVE_READ_UNSUPPORTED"));
        return activeObservers().length === 0;
      }
      const failure = invokePanelLiveCallback(() => observer.handlers.value!(frame.response, frame.position));
      if (failure !== undefined) endObserver(observer, responseError(errorMessage(failure)));
      else if (frame.position !== undefined) observer.position = frame.position;
      return activeObservers().length === 0;
    }, () => opening === version);
    if (opening !== version) return;
    // A clean but unexpected end of the transport is interruption; a terminal true means every member ended explicitly.
    if (!terminal && activeObservers().length > 0) scheduleReconnect(opening);
  } catch (error) {
    if (opening !== version || controller.signal.aborted) return;
    // Malformed SSE JSON or a frame without an accountable member is a delivery contract failure, not interruption.
    if (error instanceof SyntaxError || error instanceof LiveReadContractError) {
      endAll(responseError(errorMessage(error)));
      return;
    }
    scheduleReconnect(opening);
  } finally {
    if (transport?.version === opening) transport = undefined;
  }
}

/** Registers one continuous member observation in the page's one shared server transport. */
export function observePlatformPanelLiveRead(
  request: ProductPanelLiveReadItem,
  handlers: PlatformLiveReadHandlers,
): () => void {
  followVisibility();
  const observer: LiveObserver = {
    id: nextObserverId++,
    request,
    ended: false,
    handlers,
    ...(request.position !== undefined ? { position: request.position } : {}),
  };
  observers.set(observer.id, observer);
  restart();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    observer.ended = true;
    if (observers.delete(observer.id)) restart();
  };
}
