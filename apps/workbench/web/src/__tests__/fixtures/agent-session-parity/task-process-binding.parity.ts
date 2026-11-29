import { computed, createApp, defineComponent, h } from "vue";
import { expect, it, vi } from "vitest";
import { agentSessionTaskProcessItemSchema, encodeAgentSessionRunPosition, type AgentSessionTaskProcessSnapshot } from "@ontomato/contracts/agent-session-read-values";
import type { AgentHostRunSnapshot } from "@ontomato/contracts/agent-host";
import { PANEL_LIVE_READS_PATH, productPanelLiveReadsRequestSchema, type ProductPanelLiveReadFrame } from "@ontomato/contracts/panel-host";
import { definePanel, type DirectPanelManifest } from "@ontomato/contracts/panel-manifest";
import { AGENT_SESSION } from "@ontomato/contracts/platform-object-types";
import type { DirectProjection } from "@ontomato/contracts/product-panels";
import { createAgentSessionReadState } from "../../../../../../../packages/apps-sdk/src/chat/session-read";
import { createDirectPanelInstance, type PanelObservePort } from "../../../../../../../packages/apps-sdk/src/panel/direct";
import { frameMemberData } from "../../../../../../../packages/apps-sdk/src/panel/frame-member";
import { createPanelInstance, type PanelInstanceOptions } from "../../../../../../../packages/apps-sdk/src/panel/instance";
import { observeMemberData, panelMemberKey, type PanelMemberContext } from "../../../../../../../packages/apps-sdk/src/panel/member";
import { observePlatformPanelLiveRead } from "../../../../../../../packages/platform-web/src/panel-live-reads";
import { noOperations } from "../../panel-frame";
import { loadTaskProcessRecording } from "./task-process-recording";
import { sdkTaskCard } from "./task-process-visible";

const request = vi.hoisted(() => vi.fn());
vi.mock("@ontomato/workbench-ui", async original => ({
  ...await original<typeof import("@ontomato/workbench-ui")>(), nodeApiRequest: request,
}));

const projection: DirectProjection = {
  domainId: "test", ownerId: "test", revision: 1, createdAt: "", updatedAt: "", editable: false,
  visibility: "domain", description: "", id: "task-process-parity", name: "Inline task process", componentId: "@ontomato/sdk:PanelData",
  inputs: { session: { kind: "object", objectType: AGENT_SESSION } }, outputs: {}, config: {},
  data: { process: { source: { object: { input: "session" } }, read: "taskProcess", params: {} } },
};
const manifest: DirectPanelManifest = {
  state: { selected: { type: { kind: "object", objectType: AGENT_SESSION }, deepLink: true, personal: false, external: false } },
  members: { inline: { target: { projectionId: projection.id }, inputs: { session: { state: "selected" } } } },
};

async function memberContext(mode: "direct" | "frame", parentSessionId: string, observe: PanelObservePort): Promise<PanelMemberContext> {
  const selected = { className: AGENT_SESSION, primaryKey: parentSessionId };
  const options = {
    ...noOperations, pageKey: "task-process-parity", url: () => "/task-process-parity", label: () => "Inline task parity",
    initial: { selected }, text: key => key, readProjection: async () => projection,
  } satisfies PanelInstanceOptions;
  const unusedRead = async () => { throw new Error("Card data uses its append observation"); };
  if (mode === "direct") {
    const instance = createDirectPanelInstance(manifest, { ...options, read: unusedRead, observe });
    const placement = await instance.placing("inline");
    if (placement.kind !== "projection") throw new Error("The real direct task placement did not resolve");
    return placement.context;
  }
  const instance = createPanelInstance(definePanel(manifest), options);
  const inputs = computed(() => ({ session: selected }));
  return {
    key: "inline", projection, inputs,
    data: frameMemberData(projection, "inline", instance, () => inputs.value, unusedRead, observe),
    operations: computed(() => ({ status: "loading" })),
  };
}

function liveTransport() {
  const requests: Array<{
    reads: ReturnType<typeof productPanelLiveReadsRequestSchema.parse>["reads"];
    signal: AbortSignal;
    send(frame: ProductPanelLiveReadFrame): void;
  }> = [];
  request.mockReset().mockImplementation(async (path: string, init: globalThis.RequestInit) => {
    expect(path).toBe(`/api${PANEL_LIVE_READS_PATH}`);
    expect(init.method).toBe("POST");
    const { reads } = productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init.body)));
    const signal = init.signal!;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        requests.push({ reads, signal, send(frame) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`)); } });
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });
  return requests;
}

function snapshotFrame(index: number, snapshot: AgentSessionTaskProcessSnapshot): ProductPanelLiveReadFrame {
  return { kind: "append", index, position: encodeAgentSessionRunPosition(snapshot.cursor), items: [{ type: "snapshot", snapshot }] };
}

// This transport probe uses deliberate author-facing values at fixed recorded coordinates. The separate parity file
// drives the real owner projection. A second live child and private Runtime metadata are not inferred from this fixture.
function cardSnapshot(recorded: AgentHostRunSnapshot, text: string): AgentSessionTaskProcessSnapshot {
  const { id, status, stopReason } = recorded.run;
  const messageId = `ac106c00-0000-4000-8000-${String(recorded.cursor.seq).padStart(12, "0")}`;
  const terminal = status === "stopped";
  return {
    cursor: recorded.cursor,
    run: { id, status, stopReason, answerMessageId: terminal ? messageId : null,
      process: terminal ? [] : [{ kind: "note", key: messageId, runId: id, messageId, text, final: false, order: 0 }] },
    messages: terminal ? [{ id: messageId, runId: id, messageSeq: 1, contextSeq: 1,
      message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1 } }] : [],
    pendingMessages: [],
  };
}

it.each(["direct", "frame"] as const)("%s task cards send their own fixed taskId and release only after terminal consumption", async mode => {
  const capture = loadTaskProcessRecording();
  const { taskId, initial, final } = capture;
  const peerTaskId = "ac106c00-0000-4000-8000-000000000002";
  const requests = liveTransport();
  const observe: PanelObservePort = (request, handlers) => observePlatformPanelLiveRead({
    ...request, source: { kind: "registered", applicationId: "task-process-parity", useId: "inline" },
  }, handlers);
  const context = await memberContext(mode, capture.parentSessionId, observe);
  const cuts = {
    initial: cardSnapshot(initial, "First card is running"),
    terminal: cardSnapshot(final, "First card's final answer"),
    peer: {
      S: cardSnapshot(capture.replacement("S").snapshot, "Second card is running"),
      T: cardSnapshot(capture.replacement("T").snapshot, "Second card continued"),
    },
  };
  const views = new Map<string, AgentSessionTaskProcessSnapshot>();
  const ends = vi.fn();
  const trace: Array<{ key: string; step: "consume" | "release"; seq: number }> = [];
  const Card = defineComponent({
    props: { taskId: { type: String, required: true } },
    setup(props) {
      const key = props.taskId;
      let reader: { value: AgentSessionTaskProcessSnapshot; apply: (item: ReturnType<typeof agentSessionTaskProcessItemSchema.parse>) => unknown } | undefined;
      const stop = observeMemberData("process", (items, { position }) => {
        for (const raw of items) {
          const item = agentSessionTaskProcessItemSchema.parse(raw);
          if (reader) reader.apply(item);
          else if (item.type === "snapshot") reader = createAgentSessionReadState(item.snapshot);
          else throw new Error("A card must receive its first snapshot before any child events");
        }
        const value = reader!.value;
        expect(position).toBe(encodeAgentSessionRunPosition(value.cursor));
        views.set(key, value);
        trace.push({ key, step: "consume", seq: value.cursor.seq });
        if (value.run.status === "stopped") queueMicrotask(() => {
          trace.push({ key, step: "release", seq: value.cursor.seq });
          stop();
        });
      }, { fixedParams: { taskId: key }, onEnd: ends });
      return () => null;
    },
  });
  const app = createApp({ render: () => [h(Card, { taskId }), h(Card, { taskId: peerTaskId })] });
  app.provide(panelMemberKey, () => context);
  app.mount(document.createElement("div"));
  try {
    const first = await vi.waitFor(() => {
      const wire = requests.find(item => !item.signal.aborted && item.reads.length === 2);
      expect(wire).toBeDefined();
      return wire!;
    });
    expect(first.reads.map(read => read.runtimeParams)).toEqual([{ taskId }, { taskId: peerTaskId }]);
    for (const read of first.reads) expect(read).toMatchObject({
      memberPath: [{ member: "inline" }], dataName: "process",
      inputs: { session: { className: AGENT_SESSION, primaryKey: capture.parentSessionId } },
    });
    first.send(snapshotFrame(0, cuts.initial));
    first.send(snapshotFrame(1, cuts.peer.S));
    await vi.waitFor(() => {
      expect(views.get(taskId)?.cursor).toEqual(initial.cursor);
      expect(views.get(peerTaskId)?.cursor).toEqual(cuts.peer.S.cursor);
    });
    first.send(snapshotFrame(0, cuts.terminal));
    const second = await vi.waitFor(() => {
      const wire = requests.find(item => !item.signal.aborted && item.reads.length === 1);
      expect(wire).toBeDefined();
      return wire!;
    });
    expect(first.signal.aborted).toBe(true);
    expect(second.reads).toEqual([{ ...first.reads[1], position: encodeAgentSessionRunPosition(cuts.peer.S.cursor) }]);
    expect(trace.filter(entry => entry.key === taskId)).toEqual([
      { key: taskId, step: "consume", seq: initial.cursor.seq },
      { key: taskId, step: "consume", seq: final.cursor.seq },
      { key: taskId, step: "release", seq: final.cursor.seq },
    ]);
    expect(sdkTaskCard(views.get(taskId)!)?.answer).toBe("First card's final answer");
    second.send(snapshotFrame(0, cuts.peer.T));
    await vi.waitFor(() => expect(views.get(peerTaskId)?.cursor).toEqual(cuts.peer.T.cursor));
    expect(views.get(peerTaskId)?.run.status).toBe("running");
    expect(sdkTaskCard(views.get(peerTaskId)!)?.process).toContainEqual({ kind: "note", text: "Second card continued", final: false });
    expect(views.get(taskId)?.cursor).toEqual(final.cursor);
    expect(ends).not.toHaveBeenCalled();
    console.info(`[06c ${mode} member] same projection, two separate fixed taskIds; terminal ${final.cursor.seq} consumed and released; peer resumed from ${cuts.peer.S.cursor.seq} and received ${cuts.peer.T.cursor.seq} without a status frame.`);
  } finally {
    app.unmount();
  }
});
