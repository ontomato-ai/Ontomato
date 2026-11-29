import { afterEach, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import AgentShell from "../components/AgentShell.vue";
import { createAgentHostClient } from "../host";
import { useAgentNav } from "../useAgentNav";
import type { ShellLabels, ShellWorkbenchDeclaration } from "../types";
import { testDisplay } from "./display";

const agentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const runId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const url = "/dashboards?dashboardId=board-a";
const workbench: ShellWorkbenchDeclaration = {
  id: "agents", label: "Agent platform",
  features: [{ id: "dashboards", label: "Dashboards", icon: "dashboard", availability: "page", withConversation: true }],
};
const labels = {
  placeholder: "Message", send: "Send", stop: "Stop", more: "More", close: "Close",
  filterColumn: (column: string) => `Filter ${column}`, filterSearch: "Search", filterAll: "All", filterEmpty: "Empty",
} as unknown as ShellLabels;

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

// Send, carry and report-action receipts are exercised through the registered platform-web mounts.
it("keeps a report mounted while its linked file is previewed, and restores it on close", async () => {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const request = vi.fn(async (path: string) => {
    if (path.endsWith("/artifacts/resolve") || path.includes("/artifacts/resolve?"))
      return Response.json({ artifact: { id: "sample", sessionId, runId, path: "outputs/sample.csv" } });
    if (path.endsWith("/artifacts/report/content")) return new Response("# Report\n\n[Source data](outputs/sample.csv)");
    if (path.endsWith("/artifacts/sample/content")) return new Response("name,value\nExample,1");
    throw new Error(`Unexpected artifact request: ${path}`);
  });
  const client = createAgentHostClient({ request });
  const display = testDisplay(workbench, {
    initial: { page: { featureId: "dashboards", address: url, instance: "dashboards" }, view: "side" },
    context: () => ({ url, label: "Dashboards", selection: [] }),
  });
  const Host = defineComponent({
    setup() {
      const agent = ref<string | null>(agentId);
      const session = ref<string | null>(sessionId);
      const nav = useAgentNav({
        client: () => client, agentId: () => agent.value, setAgentId: id => { agent.value = id; },
        sessionId: () => session.value, setSessionId: id => { session.value = id; },
      });
      return () => h(AgentShell, { workbench, display, client, labels, nav, agentId: agent.value, sessionId: session.value, inlineArtifacts: true });
    },
  });
  app = createApp(Host);
  app.mount(root);
  const report = { id: "report", sessionId, runId, path: "outputs/reports/test/report.md", createdAt: "2026-11-30T00:00:00.000Z",
    toolCallId: null, mediaType: "text/markdown", sha256: "f".repeat(64), size: 41, seq: 1 };
  await display.openArtifact({ key: "report", artifact: report, title: "Report" });
  const data = await vi.waitFor(() => {
    const card = [...root.querySelectorAll<HTMLButtonElement>(".side-panel .artifact-card")]
      .find(button => button.textContent?.includes("Source data"));
    expect(card?.disabled).toBe(false);
    return card!;
  });
  const reportBody = root.querySelector<HTMLElement>(".side-panel .panel-body")!;
  reportBody.scrollTop = 120;
  data.click();
  await vi.waitFor(() => expect(display.artifacts.value.map(item => item.artifact.path)).toEqual([report.path, "outputs/sample.csv"]));
  expect(root.querySelectorAll(".side-panel")).toHaveLength(2);
  const child = [...root.querySelectorAll<HTMLElement>(".side-panel")].find(panel => panel.style.display !== "none")!;
  child.querySelector<HTMLButtonElement>(".panel-header > button:last-child")!.click();
  await nextTick();
  await vi.waitFor(() => expect(display.target.value).toMatchObject({ kind: "artifact", open: { key: "report" } }));
  expect(root.querySelector(".side-panel .panel-body")).toBe(reportBody);
  expect(reportBody.scrollTop).toBe(120);
  expect(request.mock.calls.filter(([path]) => path.endsWith("/artifacts/report/content"))).toHaveLength(1);
});
