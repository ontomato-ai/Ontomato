import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mount } from "@vue/test-utils";
import ElementPlus from "element-plus";
import { afterEach, expect, it, vi } from "vitest";
import { defineComponent, h, type Component } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-identifiers";
import { productPanelReadBatchRequestSchema } from "@ontomato/contracts/panel-host";
import { isApplicationPanelUse, productPanelResponseSchema, type ApplicationOpenResponse } from "@ontomato/contracts/product-panels";
import { pilotPageKey, platformPageAccessKey } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { BusinessWorkbench } from "@ontomato/workbench-ui/features/workbench";
import { workbenchI18n } from "@ontomato/workbench-ui/i18n";
import { installTestTransport } from "./platform-test-transport";
import { workbenchApplications } from "../../../workbench-server/src/services/applications/builtins";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../workbench-ui/src/app/ontology-service";
import { resetApplicationCatalog } from "../catalog";
import { workbenchPages } from "../workbench-routes";

const date = "2026-11-30T00:00:00.000Z";
const knowledge = "#/ontology/knowledge?tab=terms&keyword=order";
const board = "#/dashboards?dashboardId=board-1";
const unknown = "#/nowhere/at/all";
const external = "https://example.net/ontology/knowledge";
const artifactPath = "outputs/scope.clarification.json";
const cleanup = new Set<() => void>();
afterEach(() => {
  for (const dispose of cleanup) dispose();
  cleanup.clear();
  localStorage.clear();
  sessionStorage.clear();
  resetApplicationCatalog();
  vi.restoreAllMocks();
});

function content(name: "agents-conversation" | "agents-picker") {
  const directory = join(__dirname, "../../../workbench-ui/resources/builtin-panels", name);
  const read = (file: string) => readFileSync(join(directory, file), "utf8");
  const { id, input } = JSON.parse(read("registration.json")).panels[0];
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const panel = { ...input, ...JSON.parse(read("panel.json")), ...metadata,
    id, visibility: "platform", content: { html: read("panel.html"), module: read("panel.mjs") } };
  const projections = Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
    .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }]));
  return productPanelResponseSchema.parse({ panel, projections });
}

async function nativeReply(markdown: string, failFirstArtifactRead = false) {
  const use = workbenchApplications.find(app => app.id === "agents")?.declaration.panelUses?.find(entry => entry.id === "agents");
  if (!use || !isApplicationPanelUse(use)) throw new Error("Missing the agents/agents registered entry");
  const chat = content("agents-conversation");
  const picker = content("agents-picker");
  const opened: ApplicationOpenResponse = { applicationId: "agents", use, content: chat, frame: null, allowStandalone: false,
    menu: { names: use.names, singleEntry: true, groups: [], panelUses: [use] } };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    ...workbenchPages(BusinessWorkbench),
    { ...platformRoutes.knowledge, component: { render: () => h("main", "Knowledge page") } },
    { ...platformRoutes.dashboards, component: { render: () => h("main", "Full dashboard") } },
    { path: "/:pathMatch(.*)*", redirect: use.path },
  ] });
  router.beforeEach(to => { if (to.path === use.path) to.meta.openedPanelEntry = opened; });

  const [agentId, sessionId, runId, answerId, artifactId] = Array.from({ length: 5 }, () => randomUUID());
  const agent = { id: agentId, name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents", kind: "regular" };
  const session = { id: sessionId, agentId, applicationId: "agents", title: "Recorded conversation", origin: "user",
    createdAt: date, updatedAt: date, latestRun: null };
  const artifact: RuntimeArtifact = { id: artifactId!, sessionId: sessionId!, runId: runId!, toolCallId: null, path: artifactPath,
    seq: 1, createdAt: date, size: 128, sha256: "a".repeat(64), mediaType: "application/json" };
  const rawCard = { schema: "ontomato.clarification.v1", title: "Teacher scope", questions: [{
    id: "scope", label: "Which teachers?", kind: "single",
    options: [{ value: "full-time", label: "Full-time only" }, { value: "all", label: "Include part-time" }],
  }] };
  const artifactContent = `/api/assistant/sessions/${sessionId}/artifacts/${artifactId}/content`;
  let artifactReads = 0;
  const sent = installTestTransport(router, "reader-token", request => {
    if (request.path === "/api/workbench-appearance") return Response.json({ brand: { name: "Agents" } });
    if (request.path === "/api/assistant/agents") return Response.json({ agents: [agent] });
    if (request.path === "/api/assistant/sessions") return Response.json({ sessions: [session], nextCursor: null });
    if (request.path === "/api/assistant/sessions/status") return Response.json({ sessions: [] });
    if (request.path.endsWith("/feedback")) return Response.json({ feedback: [] });
    if (request.path.startsWith("/api/panel-operation-settings/")) return Response.json({ rootSession: { providerId: "workbench", sessionId }, confirmBeforeExecute: true });
    if (request.path === "/api/assistant/sessions/run-events") return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "ready", connectionId: randomUUID() })}\n\n`));
    } }), { headers: { "content-type": "text/event-stream" } });
    if (request.path === "/api/product-panels/nested") {
      expect(request.body).toEqual({ source: { kind: "registered", applicationId: "agents", useId: "agents" }, memberPath: [{ member: "agentPicker" }] });
      const { id, revision, content, manifest } = picker.panel;
      return Response.json({ panel: { id, revision, content, manifest }, projections: picker.projections });
    }
    if (request.path.startsWith("/api/product-projections/")) {
      const id = request.path.split("/").at(-1)!;
      const item = chat.projections?.[id] ?? picker.projections?.[id];
      if (item?.status === "ready") return Response.json({ projection: item.projection });
    }
    if (request.path === "/api/product-panels/read-batch") {
      const { reads } = productPanelReadBatchRequestSchema.parse(request.body);
      const ready = (value: unknown) => ({ status: "ready", value });
      const results = reads.map(read => {
        if ("operations" in read && read.operations) return ready({});
        if ("dataName" in read) {
          if (read.dataName === "rows" || read.dataName === "candidates") return ready([
            { className: AGENT_DEFINITION, primaryKey: agentId, label: "Assistant", fields: {}, outputs: { applicationId: "agents", kind: "regular" } },
          ]);
          if (read.dataName === "taskSnapshot") return ready({ sessionId, tasks: [], queuedRuns: [], preparationFailures: [] });
          if (read.dataName === "history") return ready({
            session, pendingQuestions: [], latestRun: null, replyPosition: null,
            runs: [{ id: runId, status: "stopped", stopReason: "stop", createdAt: date, finishedAt: date, errorMessage: null,
              answerMessageId: answerId, workspaceCommit: null, process: [] }],
            messages: [{ id: answerId, runId, contextSeq: 1, messageSeq: 1,
              message: { role: "assistant", content: [{ type: "text", text: markdown }], stopReason: "stop", timestamp: 1 } }],
            page: { olderCursor: null, nextCursor: null, throughCursor: `${sessionId}:1`, messageSeq: 1 },
          });
        }
        return { status: "empty" };
      });
      return Response.json({ results });
    }
    if (request.path === "/api/product-panels/live-reads") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    if (request.path === `/api/assistant/sessions/${sessionId}/runs/${runId}/artifacts/resolve`) {
      expect(new URLSearchParams(request.search).get("path")).toBe(artifactPath);
      return Response.json({ artifact });
    }
    if (request.path === artifactContent) {
      if (++artifactReads === 1 && failFirstArtifactRead) {
        return Response.json({ error: { code: "UNAVAILABLE", message: "Content temporarily unavailable" } }, { status: 503 });
      }
      return Response.json(rawCard);
    }
    return Response.json({ error: { code: "NOT_FOUND", message: request.path } }, { status: 404 });
  });
  await router.push({ path: use.path, query: { sessionId } });
  const app = mount(defineComponent({ setup: () => () => h(RouterView, {}, {
    default: ({ Component: view }: { Component: Component }) => view && h(view, { defaultLogo: "", defaultBrandName: "Agents" }),
  }) }), { attachTo: document.body, global: {
    plugins: [router, workbenchI18n(), ElementPlus],
    provide: {
      [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
      [platformPageAccessKey as symbol]: () => true,
      [pilotPageKey as symbol]: () => (address: string) => address.split("?")[0] === platformRoutes.dashboards.path
        ? { id: "panel-application", instance: platformRoutes.dashboards.path, component: { render: () => h("div", "Paired dashboard") }, props: {} } : null,
    },
  } });
  cleanup.add(() => app.unmount());
  const reply = () => app.get(".native-conversation-panel .response-text");
  await vi.waitFor(() => expect(reply().text()).toBeTruthy());
  return { app, router, reply, sent, artifactContent, chatPath: use.path };
}

it("routes ordinary reply links through the native workbench and leaves paired links and external addresses in their own scopes", async () => {
  const native = await nativeReply(`[Knowledge terms](${knowledge}) · [Dashboard](${board}) · [External](${external}) · [Unknown](${unknown})`);
  const reply = native.reply();
  const links = () => reply.findAll("a");
  expect(links().find(link => link.text() === "External")?.attributes()).toMatchObject({ href: external, target: "_blank" });
  expect(reply.text()).toContain("Unknown");
  expect(links().some(link => link.text() === "Unknown")).toBe(false);
  const paired = links().find(link => link.text() === "Dashboard");
  expect(paired).toBeDefined();
  await paired!.trigger("click");
  await vi.waitFor(() => expect(native.router.currentRoute.value.query.page).toBe("/dashboards?dashboardId=board-1"));
  expect(native.router.currentRoute.value.path).toBe(native.chatPath);
  const ordinary = links().find(link => link.text() === "Knowledge terms");
  expect(ordinary).toBeDefined();
  await ordinary!.trigger("click");
  await vi.waitFor(() => expect(native.router.currentRoute.value.path).toBe(platformRoutes.knowledge.path));
  expect(native.router.currentRoute.value.query).toEqual({ tab: "terms", keyword: "order" });
});

it("renders an existing clarification artifact inline as the original read-only card", async () => {
  const native = await nativeReply(`Earlier clarification:\n\n![Review scope](${artifactPath})`, true);
  expect(native.reply().find("figure.inline-artifact").exists()).toBe(true);
  const card = () => native.reply().find(".clarification-card");
  await vi.waitFor(() => expect(card().text()).toContain("Unable to load clarification"));
  const reload = card().get("button");
  expect(reload.text()).toBe("Reload");
  await reload.trigger("click");
  await vi.waitFor(() => expect(card().text()).toContain("Teacher scope"));
  expect(card().text()).toContain("Which teachers?");
  expect(card().text()).toContain("Full-time only");
  expect(card().text()).toContain("Include part-time");
  expect(card().findAll("form, input, textarea, button")).toHaveLength(0);
  expect(native.sent.filter(request => request.path === native.artifactContent && request.method === "GET")).toHaveLength(2);
  expect(native.sent.filter(request => request.path === "/api/panel-operations/intents")).toEqual([]);
});
