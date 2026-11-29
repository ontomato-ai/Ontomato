import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { EXECUTION_CONTEXT_HEADER, previewExecutionContextHeader } from "@ontomato/contracts/execution-context";
import type { AppCandidatePanelSource, CandidatePanelSource } from "@ontomato/contracts/panel-host";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import type { PanelHumanOperationPreparation } from "@ontomato/contracts/panel-agent";
import { AGENT_SESSION, SEND_AGENT_SESSION } from "@ontomato/contracts/platform-object-types";
import { connectAppBridge } from "../../../../../packages/apps-sdk/src/bridge";
import { appCandidatePanelHost, candidatePanelHost } from "../../../../../packages/platform-web/src/panel-host";
import { projectionRecord } from "./host-bridge-records";
import { directRun, inside, installPlatform, leaveFrame, nothingAt, panelFrame, READER, writeFrameDocument, type Sent } from "./panel-frame";

const workspace = { id: "11111111-1111-4111-8111-111111111111", ref: "working" };
const application = { id: "draft-chat", ref: "a".repeat(40), entryId: "conversation" };
const workspaceSource = { kind: "candidate", workspace } as const;
const applicationSource = { kind: "app-candidate", app: application } as const;
const projection = projectionRecord({
  id: "chat-send", componentId: "@ontomato/sdk:OperationButton", data: {},
  inputs: { session: { kind: "object", objectType: AGENT_SESSION } },
  config: { operation: "send" },
  operations: { send: {
    operation: { kind: "PlatformOperation", id: SEND_AGENT_SESSION }, target: { input: "session" },
    params: { message: { literal: "Send from the candidate" } },
  } },
});
const manifest = definePanel({
  state: { session: { type: { kind: "object", objectType: AGENT_SESSION } } },
  members: { composer: { target: { projectionId: projection.id }, inputs: { session: { state: "session" } } } },
});
const sessionId = "22222222-2222-4222-8222-222222222222";
const identity = { objectType: AGENT_SESSION, primaryKey: sessionId };
const target = { kind: "object", ...identity };
const state = { session: { className: AGENT_SESSION, primaryKey: sessionId } };
const template = `<div>
  <Projection slot="composer" :values="{ notifySuccess: false }" @done="receipt = $event.message" />
  <output>{{ receipt }}</output>
</div>`;
const panel = { manifest, content: {
  html: `<div id="app">${template}</div>`,
  module: 'export default { data() { return { receipt: "" }; } };',
} };
const context = { previewContext: { kind: "preview" as const }, panel };
const workspaceCandidate: CandidatePanelSource = { ...workspaceSource, ...context };
const appCandidate: AppCandidatePanelSource = { ...applicationSource, ...context };
const descriptor = {
  kind: "action", handlerRef: SEND_AGENT_SESSION, label: "Send message", effect: "write",
  target: { source: "input", input: "session" }, batch: false,
  inputSchema: {}, resultSchema: {},
};
const successMessage = "The preview operation was accepted.";
const refusalMessage = "Permission for this draft was withdrawn.";
const impact = { summary: "Send the prepared message to the selected conversation.", total: 1,
  objects: [{ target: identity, label: "Preview conversation" }] };

function openCoordinator() {
  const intents = new Map<string, PanelHumanOperationPreparation>();
  let refuse = false;
  const sent = installPlatform(request => {
    if (request.path === `/api/product-projections/${projection.id}`) return Response.json({ projection });
    if (request.path === "/api/product-panels/read")
      return Response.json({ status: "ready", value: { send: descriptor } });
    if (request.path === "/api/panel-operations/descriptor") return Response.json(descriptor);
    if (request.path === "/api/panel-operations/intents") {
      const intentId = randomUUID();
      const preparation: PanelHumanOperationPreparation = {
        intentId, operationId: "composer.send", label: descriptor.label, confirmation: { kind: "impact", impact },
      };
      intents.set(intentId, preparation);
      return Response.json(preparation);
    }
    const confirmation = /^\/api\/panel-operation-intents\/([^/]+)$/.exec(request.path);
    if (confirmation) return Response.json(intents.get(confirmation[1]!));
    const dispatch = /^\/api\/panel-operations\/intents\/([^/]+)\/dispatch$/.exec(request.path);
    if (dispatch) return Response.json({ kind: "dispatched", intentId: dispatch[1], outcome: refuse
      ? { kind: "refusal", code: "FORBIDDEN", message: refusalMessage }
      : { kind: "success", data: {}, message: successMessage },
    });
    return nothingAt(request);
  });
  return { sent, refuseDispatch() { refuse = true; } };
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  document.querySelectorAll(".el-message-box__wrapper, .el-overlay").forEach(element => element.remove());
  leaveFrame();
});

async function openDirect(kind: "candidate" | "app-candidate") {
  const element = document.createElement("div");
  document.body.append(element);
  const run = directRun({ pageKey: "preview", url: () => "/preview", label: () => "Preview", initial: state });
  const target = { element, template };
  const mount = kind === "candidate"
    ? await candidatePanelHost({ ...workspace, pageKey: "preview" }).coded!(workspaceCandidate, run, target)
    : await appCandidatePanelHost(appCandidate, "preview").coded!(appCandidate, run, target);
  cleanup.push(() => mount.dispose());
  return element;
}

function openFrameWindow(kind: "candidate" | "app-candidate") {
  const frame = panelFrame();
  const registration = kind === "candidate"
    ? candidatePanelHost({ ...workspace, pageKey: "preview" }).frame(frame, workspaceCandidate, true)
    : appCandidatePanelHost(appCandidate, "preview").frame(frame, appCandidate, true);
  cleanup.push(() => registration.dispose());
  inside(frame);
  return frame;
}

async function openFrame(kind: "candidate" | "app-candidate") {
  openFrameWindow(kind);
  writeFrameDocument({ kind: "panel-host-message", panel, pageKey: "preview", use: null, url: "/preview", label: "Preview", state });
  const { mountPanel } = await import("../../../../../packages/apps-sdk/src/panel/mount");
  await mountPanel({ template, data: () => ({ receipt: "" }) });
  return document.getElementById("app")!;
}

async function press(element: HTMLElement) {
  const button = await vi.waitFor(() => {
    const button = element.querySelector<HTMLButtonElement>(".sdk-operation-button button");
    expect(button?.disabled).toBe(false);
    return button!;
  });
  button.click();
}

function dialog() {
  return vi.waitFor(() => {
    const box = document.querySelector<HTMLElement>(".el-message-box");
    expect(box).not.toBeNull();
    return box!;
  });
}

function choose(box: HTMLElement, confirm: boolean) {
  const button = box.querySelector<HTMLButtonElement>(`.el-message-box__btns button${confirm ? ".el-button--danger" : ":not(.el-button--danger)"}`);
  expect(button).not.toBeNull();
  button!.click();
}

const prepares = (sent: Sent[]) => sent.filter(request => request.path === "/api/panel-operations/intents");
const confirmations = (sent: Sent[]) => sent.filter(request => request.path.startsWith("/api/panel-operation-intents/"));
const dispatches = (sent: Sent[]) => sent.filter(request => request.path.endsWith("/dispatch"));

function expectSource(sent: Sent[], source: typeof workspaceSource | typeof applicationSource) {
  for (const request of prepares(sent)) {
    expect(request.credential).toBe(READER);
    expect(request.body).toMatchObject({ source, memberPath: [{ member: "composer" }], operationId: "send", call: { target } });
    for (const field of ["applicationId", "useId", "root"]) expect(request.body).not.toHaveProperty(field);
  }
  for (const request of confirmations(sent)) {
    expect(request.credential).toBe(READER);
    const query = new URLSearchParams(request.search);
    expect(query.get("source")).toBe(JSON.stringify(source));
    for (const field of ["applicationId", "useId", "root"]) expect(query.has(field)).toBe(false);
  }
  for (const request of dispatches(sent)) {
    expect(request.credential).toBe(READER);
    expect(request.body).toEqual({ source });
  }
}

it.each([
  { kind: "candidate", source: workspaceSource, mount: "direct", open: openDirect },
  { kind: "app-candidate", source: applicationSource, mount: "direct", open: openDirect },
  { kind: "candidate", source: workspaceSource, mount: "iframe", open: openFrame },
  { kind: "app-candidate", source: applicationSource, mount: "iframe", open: openFrame },
] as const)("uses the mounted $kind source through $mount preparation, confirmation and dispatch", async ({ kind, source, open }) => {
  const { sent } = openCoordinator();
  const element = await open(kind);
  await press(element);
  const cancelled = await dialog();
  expect(cancelled.textContent).toContain(impact.summary);
  expect(cancelled.textContent).toContain(impact.objects[0]!.label);
  expect(dispatches(sent)).toEqual([]);
  choose(cancelled, false);
  await vi.waitFor(() => expect(document.querySelector(".el-message-box")).toBeNull());
  expect(dispatches(sent)).toEqual([]);

  await press(element);
  choose(await dialog(), true);
  await vi.waitFor(() => expect(element.querySelector("output")?.textContent).toBe(successMessage));
  expect(dispatches(sent)).toHaveLength(1);
  expect(prepares(sent)).toHaveLength(2);
  expect(confirmations(sent)).toHaveLength(2);
  const confirmedId = confirmations(sent)[1]!.path.split("/").at(-1);
  expect(dispatches(sent)[0]!.path).toBe(`/api/panel-operations/intents/${confirmedId}/dispatch`);
  expectSource(sent, source);
});

it("shows the owner refusal beside the frame's operation", async () => {
  const coordinator = openCoordinator();
  coordinator.refuseDispatch();
  const element = await openFrame("app-candidate");
  await press(element);
  choose(await dialog(), true);
  await vi.waitFor(() => expect(element.textContent).toContain(refusalMessage));
  expect(dispatches(coordinator.sent)).toHaveLength(1);
  expectSource(coordinator.sent, applicationSource);
});

it("refuses a frame trying to submit the other candidate or a registered use over its message port", async () => {
  const { sent } = openCoordinator();
  const frame = openFrameWindow("candidate");
  const host = await connectAppBridge();
  const body = { operationId: "send", memberPath: [{ member: "composer" }], call: { target, input: {} } };
  const headers = { tk: "child-supplied", [EXECUTION_CONTEXT_HEADER]: "live" };
  for (const misplaced of [{ source: applicationSource }, { applicationId: "live-chat", useId: "conversation" }]) {
    await expect(host.request!(frame, "/panel-operations/intents", {
      method: "POST", headers, body: JSON.stringify({ ...body, ...misplaced }),
    }, "")).rejects.toThrow();
  }
  expect(prepares(sent)).toEqual([]);

  const response = await host.request!(frame, "/panel-operations/intents", {
    method: "POST", headers, body: JSON.stringify(body),
  }, "");
  expect(response.ok).toBe(true);
  expect(prepares(sent)).toHaveLength(1);
  expectSource(sent, workspaceSource);
  expect(prepares(sent)[0]?.execution).toBe(previewExecutionContextHeader);
});
