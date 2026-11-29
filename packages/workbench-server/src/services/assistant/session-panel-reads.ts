import {
  decodeAgentSessionRunPosition,
  encodeAgentSessionRunPosition,
} from "@ontomato/contracts/agent-session-read-values";
import type { RuntimeCursor } from "@ontomato/contracts/agent-runtime-events";
import { sessionHistoryQuerySchema } from "@ontomato/contracts/session-history";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { publicFrame, publicSnapshot } from "../../platform/agent-runtime/projection";
import { HttpError } from "../../utils/errors";
import type { ProductOwner } from "../product-governance/service-authentication";
import {
  continuousErrorResponse,
  type RegisteredContinuousReadSink,
  type RegisteredDataReadContext,
} from "../product-panels/registered-data-read";
import { assistantStore } from "./store";

/** Read one authorized history page through the same service and public projection as the formal session host. */
export async function readAgentSessionHistory(
  owner: ProductOwner,
  sessionId: string,
  params: Record<string, unknown>,
) {
  const query = sessionHistoryQuerySchema.parse({
    ...(params.before !== undefined ? { before: params.before } : {}),
  });
  const { assistantService } = await import("./service");
  return assistantService.history(sessionId, owner, query);
}

/** Admission is session ownership; the run named by each position is tied to that session when the source opens. */
export async function admitAgentSessionReply(context: RegisteredDataReadContext) {
  const sessionId = context.selection.primaryKey;
  if (!sessionId) throw new HttpError(400, "Select an agent session before observing its reply", "PANEL_SELECTION_REQUIRED");
  await assistantStore.session(sessionId, context.owner);
}

function requiredRunPosition(position: string | number | undefined): RuntimeCursor {
  if (position === undefined) {
    throw new HttpError(400, "Agent session reply delivery requires the position supplied by its history snapshot", "AGENT_SESSION_RUN_POSITION_REQUIRED");
  }
  if (typeof position !== "string") {
    throw new HttpError(400, "Agent session reply position is invalid", "AGENT_SESSION_RUN_POSITION_INVALID");
  }
  try {
    return decodeAgentSessionRunPosition(position);
  } catch {
    throw new HttpError(400, "Agent session reply position is invalid", "AGENT_SESSION_RUN_POSITION_INVALID");
  }
}

async function deliverRun(
  client: RuntimeClient,
  initial: RuntimeCursor,
  sink: RegisteredContinuousReadSink,
  signal: AbortSignal,
) {
  let current = initial;
  for (;;) {
    let snapshotRequired = false;
    await client.stream(current, async raw => {
      const frame = publicFrame(raw);
      if (!frame) return;
      if (frame.type === "snapshot_required") {
        snapshotRequired = true;
        return;
      }
      current = frame.envelope.cursor;
      sink.append([{ type: "event", envelope: frame.envelope }], encodeAgentSessionRunPosition(current));
    }, signal);
    if (!snapshotRequired || signal.aborted) return;

    // The runtime ended this stream at snapshot_required. Replace the volatile cut, then subscribe after its cursor.
    const snapshot = publicSnapshot(await client.run(initial.runId));
    if (signal.aborted) return;
    snapshot.pendingMessages = snapshot.pendingMessages.filter(entry => entry.message.role !== "system");
    current = snapshot.cursor;
    sink.append([{ type: "snapshot", snapshot }], encodeAgentSessionRunPosition(current));
  }
}

/** Open the runtime stream exactly at the consumer's last acknowledged runtime cursor; no workbench sequence is added. */
export async function openAgentSessionReply(
  context: RegisteredDataReadContext,
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  const sessionId = context.selection.primaryKey;
  if (!sessionId) throw new HttpError(400, "Select an agent session before observing its reply", "PANEL_SELECTION_REQUIRED");
  const cursor = requiredRunPosition(position ?? context.params.position as string | number | undefined);
  const { assistantService } = await import("./service");
  await assistantService.ownRun(sessionId, cursor.runId, context.owner);

  const client = new RuntimeClient(context.owner.domainId, undefined, context.owner.userId);
  const controller = new AbortController();
  void deliverRun(client, cursor, sink, controller.signal).catch(error => {
    if (!controller.signal.aborted) sink.end(continuousErrorResponse(error));
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    controller.abort();
  };
}
