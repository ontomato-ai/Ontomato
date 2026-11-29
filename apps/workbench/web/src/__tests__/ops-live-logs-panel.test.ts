import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { h, nextTick } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { appsSdkComponentCatalogEntrySchema } from "@ontomato/contracts/apps-sdk";
import { parsedLogRecordSchema, type ParsedLogSource } from "@ontomato/contracts/observe";
import { panelAuthoringManifestSchema } from "@ontomato/contracts/panel-authoring";
import { expandPanelAuthoringMember } from "@ontomato/contracts/panel-authoring-expansion";
import {
  PANEL_LIVE_READS_PATH,
  productPanelLiveReadFrameSchema,
  productPanelLiveReadsRequestSchema,
  type ProductPanelLiveReadFrame,
  type ProductPanelLiveReadsRequest,
} from "@ontomato/contracts/panel-host";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import { currentPanelRecordSchema, type ProductProjection } from "@ontomato/contracts/product-panels";
import { SERVICE_LOG, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { components } from "../../../../../packages/apps-sdk/src/catalogue";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import PanelApplicationRoute from "../../../../../packages/platform-web/src/pages/PanelApplicationRoute.vue";
import registration from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/registration.json";
import source from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.json";
import html from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.html?raw";
import module from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.mjs?raw";
import {
  installPlatform, leaveFrame, mountPlatformPage, nothingAt, panelAnswer, panelRecord, panelSnapshot, panelUse, READER,
} from "./panel-frame";

const applicationId = "operations";
const registeredPanel = registration.panels[0]!;
const use = panelUse("ops-live-logs", "ops-live-logs", registeredPanel.id, "/ops/live-logs");
const livePath = `/api${PANEL_LIVE_READS_PATH}`;

function expandLogsPanel() {
  const { members: authored, ...manifest } = panelAuthoringManifestSchema.parse(source.manifest);
  const objectTypes = { [SERVICE_LOG]: platformTypeTableEntrySchema.parse(platformObjectTypes[SERVICE_LOG]) };
  const catalogue = components.filter(({ componentId }) => componentId === "ServiceLogColumn").map(component =>
    appsSdkComponentCatalogEntrySchema.parse({ ...component, ports: { props: [], events: [], slots: [] } }),
  );
  const projections: Record<string, ProductProjection> = {};
  const members = Object.fromEntries(Object.entries(authored).map(([slot, definition]) => {
    if (!("component" in definition)) throw new Error(`Expected an authored projection for ${slot}`);
    const id = definition.id!;
    const { projection, placement } = expandPanelAuthoringMember(slot, definition, {
      state: manifest.state, typeTable: { objectTypes }, components: catalogue,
    });
    projections[id] = {
      ...projection,
      id,
      name: slot,
      description: "",
      visibility: "platform",
      domainId: null,
      ownerId: null,
      editable: false,
      revision: 1,
      createdAt: "2026-11-25T00:00:00Z",
      updatedAt: "2026-11-25T00:00:00Z",
    };
    return [slot, { ...placement, target: { projectionId: id } }];
  }));
  return {
    panel: currentPanelRecordSchema.parse({
      ...panelRecord(registeredPanel.id, registeredPanel.input.name, definePanel({ ...manifest, members })),
      ...registeredPanel.input,
      visibility: "platform",
      domainId: null,
      ownerId: null,
      content: { ...source.content, html, module },
    }),
    projections,
  };
}

type LiveRequest = ProductPanelLiveReadsRequest["reads"][number];
type LogMember = "workbenchLogs" | "backendLogs";
type TerminalResponse = Extract<ProductPanelLiveReadFrame, { kind: "status" }>["response"];
interface LogStream {
  reads: LiveRequest[];
  signal: AbortSignal;
  append(member: LogMember, source: ParsedLogSource, position: number, messages: readonly [string, ...string[]]): void;
  end(member: LogMember, response: TerminalResponse): void;
}

/** Only the fetch response is replaced. The real host opens, cancels and restores the member stream. */
function captureLogStreams() {
  const fetchMock = vi.mocked(globalThis.fetch);
  const answer = fetchMock.getMockImplementation()!;
  const streams: LogStream[] = [];
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input), window.location.href).pathname !== livePath) return answer(input, init);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("tk")).toBe(READER);
    expect(headers.get("accept")).toBe("text/event-stream");
    const { reads } = productPanelLiveReadsRequestSchema.parse(JSON.parse(String(init?.body)));
    const signal = init!.signal!;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        function memberIndex(member: LogMember) {
          const index = reads.findIndex(read => read.memberPath[0]?.member === member);
          expect(index).toBeGreaterThanOrEqual(0);
          return index;
        }
        function send(frame: ProductPanelLiveReadFrame) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(productPanelLiveReadFrameSchema.parse(frame))}\n\n`));
        }
        streams.push({
          reads,
          signal,
          append(member, source, position, [first, ...rest]) {
            const parseMessage = (message: string) => parsedLogRecordSchema.parse({ source, level: "info", message });
            send({
              kind: "append", index: memberIndex(member), position,
              items: [parseMessage(first), ...rest.map(parseMessage)],
            });
          },
          end(member, response) {
            send({ kind: "status", index: memberIndex(member), response });
          },
        });
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  return { active: () => streams.filter(stream => !stream.signal.aborted), streams };
}

let unmount: (() => void) | undefined;
let originalVisibility: PropertyDescriptor | undefined;
const columns = () => [...document.querySelectorAll<HTMLElement>(".sdk-service-log-column")];
const lines = (column: HTMLElement) => [...column.querySelectorAll(".log-line")];
const button = (column: HTMLElement, label: string) =>
  [...column.querySelectorAll("button")].find(button => button.textContent?.trim() === workbenchI18n().global.t(label));

async function click(column: HTMLElement, label: string) {
  const target = button(column, label);
  expect(target).toBeDefined();
  target!.click();
  await nextTick();
}

async function reportVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();
}

beforeEach(() => {
  originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
});

afterEach(async () => {
  unmount?.();
  unmount = undefined;
  useApplicationCatalog().applications.value = [];
  await leaveFrame();
  await reportVisibility("visible");
  if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
  else Reflect.deleteProperty(document, "visibilityState");
  vi.restoreAllMocks();
});

async function openLogsPanel() {
  const { panel, projections } = expandLogsPanel();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: use.path, component: PanelApplicationRoute, props: { applicationId } }],
  });
  const application = {
    id: applicationId, kind: "native" as const, rail: "apps" as const, category: "admin" as const, sort: 30,
    names: { en: "Operations diagnosis" }, descriptions: {}, icon: "activity",
    entry: { path: "/ops", renderer: "operations" }, scheduleAdapter: null, releaseId: null,
    panelUses: [use],
  };
  installPlatform((request) => {
    if (request.path === "/api/data-query/platform/applications") {
      return Response.json({ data: [application] });
    }
    if (request.path === `/api/data-query/platform/applications/${applicationId}/panel-uses`) {
      return Response.json({ data: { applicationId, entry: application.entry, panelUses: [use] } });
    }
    if (request.path === `/api/product-panels/${panel.id}`) return panelAnswer(panel, request);
    if (request.path === `/api/product-panels/${panel.id}/snapshot`) return panelSnapshot(panel, projections, request);
    if (request.path.startsWith("/api/product-projections/")) {
      const projection = projections[decodeURIComponent(request.path.split("/").at(-1)!)];
      if (projection) return Response.json({ projection });
    }
    return nothingAt(request);
  }, router);
  const stream = captureLogStreams();
  useApplicationCatalog().applications.value = [application];
  await router.push(use.path);
  await router.isReady();
  const mounted = mountPlatformPage(() => h(RouterView), router);
  unmount = () => {
    mounted.app.unmount();
    mounted.element.remove();
  };
  await vi.waitFor(() => expect(columns()).toHaveLength(2), { timeout: 5000 });
  const [left, right] = columns() as [HTMLElement, HTMLElement];
  return { left, right, ...stream };
}

async function connectBoth() {
  const panel = await openLogsPanel();
  await click(panel.left, "common.connect");
  await click(panel.right, "common.connect");
  const stream = await vi.waitFor(() => {
    const [active] = panel.active();
    expect(active?.reads).toHaveLength(2);
    return active!;
  });
  return { ...panel, stream };
}

it("mounts the registered logs panel and routes each source only to its own column", async () => {
  const { left, right, stream } = await connectBoth();
  expect(stream.reads).toEqual([
    { source: { kind: "registered", applicationId, useId: use.id }, memberPath: [{ member: "workbenchLogs" }], dataName: "lines", inputs: {}, runtimeParams: { source: "workbench" } },
    { source: { kind: "registered", applicationId, useId: use.id }, memberPath: [{ member: "backendLogs" }], dataName: "lines", inputs: {}, runtimeParams: { source: "backend" } },
  ]);
  stream.append("workbenchLogs", "ontomato", 11, ["workbench only"]);
  stream.append("backendLogs", "backend", 21, ["ontology only"]);
  await vi.waitFor(() => expect(lines(right).map(line => line.textContent)).toEqual(["[INFO] [backend] ontology only"]));
  expect(lines(left).map(line => line.textContent)).toEqual(["[INFO] [ontomato] workbench only"]);
});

it("restores both log positions after hiding and keeps the paused column paused", async () => {
  const { left, right, active, stream } = await connectBoth();
  stream.append("workbenchLogs", "ontomato", 11, ["left before hiding"]);
  stream.append("backendLogs", "backend", 12, ["right before hiding"]);
  await vi.waitFor(() => expect(right.textContent).toContain("right before hiding"));
  await click(right, "common.pause");
  stream.append("backendLogs", "backend", 13, ["right delivered while paused"]);
  // A visible line after the paused batch proves the live reader handled that batch before hiding.
  stream.append("workbenchLogs", "ontomato", 14, ["left after paused batch"]);
  await vi.waitFor(() => expect(left.textContent).toContain("left after paused batch"));

  await reportVisibility("hidden");
  expect(active()).toHaveLength(0);
  await reportVisibility("visible");
  const resumed = await vi.waitFor(() => {
    const [current] = active();
    expect(current?.reads.map(read => [read.runtimeParams?.source, read.position])).toEqual([["workbench", 14], ["backend", 13]]);
    return current!;
  });
  expect(button(right, "common.continue")).toBeDefined();
  resumed.append("backendLogs", "backend", 15, ["right after showing"]);
  resumed.append("workbenchLogs", "ontomato", 16, ["left after showing"]);
  await vi.waitFor(() => expect(left.textContent).toContain("left after showing"));
  expect(left.textContent).toContain("left before hiding");
  expect(lines(right).map(line => line.textContent)).toEqual(["[INFO] [backend] right before hiding"]);
  await click(right, "common.continue");
  resumed.append("backendLogs", "backend", 17, ["right after resuming"]);
  await vi.waitFor(() => expect(lines(right).map(line => line.textContent)).toEqual([
    "[INFO] [backend] right before hiding", "[INFO] [backend] right after resuming",
  ]));
});

it("leaves a user-disconnected column off after hiding and showing", async () => {
  const { left, right, active, streams, stream } = await connectBoth();
  stream.append("backendLogs", "backend", 17, ["shown before manual disconnect"]);
  await vi.waitFor(() => expect(lines(right)).toHaveLength(1));
  const pause = button(right, "common.pause")!;
  const clear = button(right, "common.clear");
  expect([...right.querySelectorAll(".panel-toolbar > button")]).toEqual([button(right, "common.disconnect"), pause, clear]);
  expect(pause.disabled).toBe(false);
  await click(right, "common.disconnect");
  expect([...right.querySelectorAll(".panel-toolbar > button")]).toEqual([button(right, "common.connect"), pause, clear]);
  expect(pause.disabled).toBe(true);
  await vi.waitFor(() => expect(active()[0]?.reads.map(read => read.runtimeParams?.source)).toEqual(["workbench"]));
  await reportVisibility("hidden");
  expect(active()).toHaveLength(0);

  const beforeShowing = streams.length;
  await reportVisibility("visible");
  await vi.waitFor(() => expect(active()[0]?.reads.map(read => read.runtimeParams?.source)).toEqual(["workbench"]));
  expect(streams.slice(beforeShowing).flatMap(stream => stream.reads.map(read => read.runtimeParams?.source))).toEqual(["workbench"]);
  expect(button(right, "common.connect")).toBeDefined();
  active()[0]!.append("workbenchLogs", "ontomato", 11, ["connected after showing"]);
  await vi.waitFor(() => expect(left.textContent).toContain("connected after showing"));
  expect(lines(right).map(line => line.textContent)).toEqual(["[INFO] [backend] shown before manual disconnect"]);
});

it("keeps displayed rows on a source error, clears them on refusal, and shows both terminal reasons", async () => {
  const { left, right, active, streams, stream } = await connectBoth();
  stream.append("workbenchLogs", "ontomato", 11, ["workbench before source error"]);
  stream.append("backendLogs", "backend", 21, ["ontology before denial"]);
  await vi.waitFor(() => {
    expect(lines(left)).toHaveLength(1);
    expect(lines(right)).toHaveLength(1);
  });
  const opens = streams.length;
  stream.end("workbenchLogs", { status: "error", message: "Workbench log source ended" });
  stream.end("backendLogs", { status: "forbidden", reason: "Log access revoked" });
  await vi.waitFor(() => {
    expect(left.textContent).toContain("Workbench log source ended");
    expect(right.textContent).toContain("Log access revoked");
    expect(button(left, "common.connect")).toBeDefined();
    expect(button(right, "common.connect")).toBeDefined();
  });
  expect(lines(right)).toHaveLength(0);
  expect(lines(left).map(line => line.textContent)).toEqual(["[INFO] [ontomato] workbench before source error"]);
  expect(left.querySelector('[role="status"]')?.textContent?.trim()).toBe("Workbench log source ended");
  expect(active()).toHaveLength(0);
  expect(streams).toHaveLength(opens);
});

it("applies each column's keyword only on Enter or input change", async () => {
  const { left, right, active, streams } = await connectBoth();
  const leftInput = left.querySelector<HTMLInputElement>(".keyword-input input")!;
  const rightInput = right.querySelector<HTMLInputElement>(".keyword-input input")!;
  async function typeKeyword(input: HTMLInputElement, keyword: string) {
    const opens = streams.length;
    for (let length = 1; length <= keyword.length; length++) {
      input.value = keyword.slice(0, length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(streams).toHaveLength(opens);
    }
  }
  const keywords = () => Object.fromEntries((active()[0]?.reads ?? []).map(read => [read.memberPath[0]?.member, read.runtimeParams?.keyword]));

  await typeKeyword(leftInput, "error");
  leftInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(keywords()).toEqual({ workbenchLogs: "error", backendLogs: undefined }));
  await typeKeyword(rightInput, "query");
  rightInput.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(keywords()).toEqual({ workbenchLogs: "error", backendLogs: "query" }));
});

it("follows appended log lines only when the viewport was at the bottom", async () => {
  const { left, stream } = await connectBoth();
  const viewport = left.querySelector<HTMLElement>(".log-content")!;
  Object.defineProperties(viewport, {
    scrollHeight: { value: 100 },
    clientHeight: { value: 20 },
  });
  viewport.scrollTop = 77;
  stream.append("workbenchLogs", "ontomato", 11, ["while reading older lines"]);
  await vi.waitFor(() => expect(left.textContent).toContain("while reading older lines"));
  expect(viewport.scrollTop).toBe(77);

  viewport.scrollTop = 78;
  stream.append("workbenchLogs", "ontomato", 12, ["while following the end"]);
  await vi.waitFor(() => expect(left.textContent).toContain("while following the end"));
  await nextTick();
  expect(viewport.scrollTop).toBeGreaterThan(78);
});

it("keeps the latest log window in arrival order when an append crosses the buffer limit", async () => {
  const { left, stream } = await connectBoth();
  const firstBatch: [string, ...string[]] = [
    "line 1", ...Array.from({ length: 4999 }, (_, index) => `line ${index + 2}`),
  ];
  const lastMessage = "line 5001";
  const messages = [...firstBatch, lastMessage];
  stream.append("workbenchLogs", "ontomato", 5000, firstBatch);
  await vi.waitFor(() => expect(lines(left)).toHaveLength(5000), { timeout: 5000 });
  stream.append("workbenchLogs", "ontomato", 5001, [lastMessage]);
  await vi.waitFor(() => {
    const visible = lines(left);
    expect(visible).toHaveLength(4000);
    expect(visible[0]?.textContent).toContain("line 1002");
    expect(visible.at(-1)?.textContent).toContain("line 5001");
    expect(visible.map(line => line.textContent?.match(/line (\d+)$/)?.[1])).toEqual(
      messages.slice(-4000).map(message => message.slice("line ".length)),
    );
  }, { timeout: 5000 });
});
