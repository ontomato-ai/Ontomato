import { liveReadCompletion, type BridgeLiveReadResponse } from "../bridge";
import { productProjectionRenderResponseSchema } from "@ontomato/contracts/product-panels";
import { COMPONENT_PACKAGES_PATH, componentPackageResponseSchema, type ComponentPackageResponse } from "@ontomato/contracts/component-packages";
import { PanelMemberUnavailable } from "./direct";
import type { PlatformRequests } from "./platform-objects";
import {
  PANEL_LIVE_READS_PATH, PANEL_MEMBER_RENDER_HEADER, productPanelLiveReadFrameSchema, productPanelReadResponseSchema,
  type ProductPanelReadRequest, type ProductPanelReadResponse,
} from "@ontomato/contracts/panel-host";
import { invokePanelLiveCallback } from "@ontomato/contracts/panel-live-callbacks";
import { readSseData } from "@ontomato/contracts/sse";
import type { PanelMemberLiveReadRequest, PanelObserveHandlers } from "./direct";

/*
 * The platform requests a panel instance makes for itself, as the reader, whether it runs in a frame (over the bridge)
 * or in the platform's own document (over the platform's request path): one implementation of each.
 */

/**
 * Reads one named datum of one of the panel's members through the platform's read entry, as the reader. The frame says
 * which member and datum and with what values; the host fills in which panel this is, and the owner's answer comes back
 * as the read entry gives it (ready, empty, forbidden or an error).
 */
export async function readPanelData(requests: PlatformRequests, request: Omit<ProductPanelReadRequest, "source">): Promise<ProductPanelReadResponse> {
  const response = await requests.request("/product-panels/read", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request),
  }, "");
  const body = await response.json();
  if (!response.ok) {
    const error = new Error(body.error?.message ?? body.message ?? "The panel's data could not be read") as Error & {
      code?: string;
      status?: number;
    };
    const code = body.error?.code ?? body.code;
    if (typeof code === "string" && code.length > 0) error.code = code;
    error.status = response.status;
    throw error;
  }
  return productPanelReadResponseSchema.parse(body);
}


/** Observes one append-delivered member datum through the host's continuous-read entry. */
export function observePanelData(
  requests: PlatformRequests,
  request: PanelMemberLiveReadRequest,
  handlers: PanelObserveHandlers,
  reportError?: (reason: unknown) => void,
): () => void {
  const controller = new AbortController();
  let closed = false;
  let finished = false;
  const report = (reason: unknown) => {
    if (reportError) reportError(reason);
    else queueMicrotask(() => { throw reason; });
  };
  const end = (response: ProductPanelReadResponse) => {
    if (finished) return;
    finished = true;
    closed = true;
    controller.abort();
    invokePanelLiveCallback(() => handlers.end(response), report);
  };
  void (async () => {
    const response = await requests.request(PANEL_LIVE_READS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ reads: [request] }),
      signal: controller.signal,
    }, "");
    if (!response.ok) {
      const body = await response.json().catch(() => undefined);
      throw new Error(body?.error?.message ?? body?.message ?? "The panel's continuous read could not be opened");
    }
    const complete = (response as BridgeLiveReadResponse)[liveReadCompletion];
    if (!complete) throw new Error("The frame bridge does not support reporting live read consumption");
    await readSseData(response, async (data) => {
      if (data && typeof data === "object" && (data as { ok?: unknown }).ok === true) return false;
      const frame = productPanelLiveReadFrameSchema.parse(data);
      if (frame.kind === "heartbeat") return false;
      if (frame.index !== 0) throw new Error("Continuous read frame does not belong to this observation");
      if (frame.kind === "status") {
        end(frame.response);
        return true;
      }
      const result = invokePanelLiveCallback(() => frame.kind === "append"
        ? handlers.append(frame.items, frame.position, frame.gap)
        : handlers.value?.(frame.response, frame.position));
      await complete({
        memberPath: request.memberPath, index: frame.index,
        ...(frame.position !== undefined && { position: frame.position }),
        ...(!result.ok && { error: result.error instanceof Error ? result.error.message : String(result.error) }),
      });
      return false;
    }, () => !closed);
  })().catch((reason: unknown) => {
    if (!closed && !controller.signal.aborted) {
      end({ status: "error", message: reason instanceof Error ? reason.message : String(reason) });
    }
  });
  return () => {
    closed = true;
    controller.abort();
  };
}

/** Reads a projection's current record by ID; the caller checks it as the record it expects. */
async function requestProjection(requests: PlatformRequests, id: string, rendering: boolean) {
  const response = await requests.request(`/product-projections/${encodeURIComponent(id)}`, {
    ...(rendering && { headers: { [PANEL_MEMBER_RENDER_HEADER]: "1" } }),
  }, "");
  const body = await response.json();
  if (!response.ok) {
    const message = body.error?.message ?? `Projection ${id} is unavailable`;
    // The reader may not use it, or it is not there: the member that places it says so in its own place.
    if (response.status === 403 || response.status === 404) throw new PanelMemberUnavailable(response.status, message);
    throw new Error(message);
  }
  return body;
}

export async function readProjectionRecord(requests: PlatformRequests, id: string): Promise<unknown> {
  return (await requestProjection(requests, id, false)).projection;
}

export async function readProjectionForRender(requests: PlatformRequests, id: string) {
  return productProjectionRenderResponseSchema.parse(await requestProjection(requests, id, true));
}

/** An installed component package's current release and declarations, as the reader may read them. */
export async function readComponentPackage(requests: PlatformRequests, name: string): Promise<ComponentPackageResponse> {
  const response = await requests.request(`${COMPONENT_PACKAGES_PATH.replace(/^\/api/u, "")}/${encodeURIComponent(name)}`, {}, "");
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message ?? `Component package ${name} is unavailable`);
  return componentPackageResponseSchema.parse(body);
}
