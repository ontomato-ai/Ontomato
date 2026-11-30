import type { SseOpenData } from "@ontomato/contracts/sse";
import type { SseErrorEvent } from "@ontomato/contracts/errors";
import type { AgentResponseEvent } from "@ontomato/contracts/agent-chat";
import type { Response } from "express";
import { toErrorMessage } from "./errors";
import { createLogger } from "../logging/logger";

const logger = createLogger("sse");

export function createSseErrorEvent(error: unknown, timestamp: number = Date.now()): SseErrorEvent {
  return {
    type: "error",
    error: toErrorMessage(error),
    timestamp,
  };
}

export function initializeSse(res: Response): void {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  try {
    (res as Response & { flushHeaders?: () => void }).flushHeaders?.();
  } catch {
    // flushHeaders may fail in some environments, ignore
  }

  res.write("event: open\n");
  res.write(`data: ${JSON.stringify({ ok: true } satisfies SseOpenData)}\n\n`);
}

export function writeSseError(res: Response, error: unknown): void {
  res.write(`data: ${JSON.stringify(createSseErrorEvent(error))}\n\n`);
}

/** The HTTP response owns the lifetime of its periodic work and sources. */
export function openSseResponse(
  res: Response,
  { intervalMs, onInterval, release }: { intervalMs: number; onInterval(): void; release(): void },
) {
  initializeSse(res);
  let closed = false;
  const timer = setInterval(onInterval, intervalMs);
  timer.unref();
  res.once("close", () => {
    closed = true;
    clearInterval(timer);
    release();
  });
  return { get closed() { return closed; } };
}

/** Tell a subscriber that no response tail is held, so it reads the settled history. */
export function writeUnavailableStream(res: Response): void {
  initializeSse(res);
  try {
    res.write(
      `data: ${JSON.stringify({ type: "response_unavailable" } satisfies AgentResponseEvent)}\n\n`
    );
    res.end();
  } catch (error) {
    logger.debug("Failed to close unavailable response stream", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
