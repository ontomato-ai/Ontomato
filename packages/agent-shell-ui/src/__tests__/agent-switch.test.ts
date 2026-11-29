import { afterEach, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import AgentShell from "../components/AgentShell.vue";
import { createAgentHostClient } from "../host";
import { servePageComposerKey, type PageComposerExpand } from "../page-composer-entry";
import { useAgentNav } from "../useAgentNav";
import type { ShellLabels, ShellWorkbenchDeclaration } from "../types";
import { testDisplay } from "./display";

const labels = { agent: "Agent", placeholder: "Message", send: "Send", stop: "Stop" } as ShellLabels;
const workbench: ShellWorkbenchDeclaration = { id: "agents", label: "Agents", features: [] };
const assistant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const analyst = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const session = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function render() {
  const agents = [
    { id: assistant, name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents" },
    { id: analyst, name: "Analyst", description: "", icon: null, enabled: true, applicationId: "agents" },
  ];
  const request = vi.fn(async (path: string) => {
    if (path === "/agents") return Response.json({ agents });
    if (path.startsWith("/sessions?")) return Response.json({ sessions: [], nextCursor: null });
    throw new Error(`Unexpected shell request: ${path}`);
  });
  const client = createAgentHostClient({ request });
  const agentId = ref<string | null>(assistant);
  const sessionId = ref<string | null>(session);
  const draft = ref("");
  const leave = vi.fn();
  const send = vi.fn();
  const error = vi.fn();
  let expand!: PageComposerExpand;
  const display = testDisplay(workbench);
  const Host = defineComponent({
    setup() {
      const nav = useAgentNav({
        client: () => client,
        agentId: () => agentId.value,
        setAgentId: id => { agentId.value = id; },
        sessionId: () => sessionId.value,
        setSessionId: id => { sessionId.value = id; },
        onLeaveConversation: leave,
      });
      void nav.loadAgents();
      return () => h(AgentShell, {
        workbench, client, display, nav, labels, agentPicker: true, conversationReady: true,
        agentId: agentId.value, sessionId: sessionId.value, draft: draft.value,
        "onUpdate:agentId": id => { agentId.value = id; },
        "onUpdate:sessionId": id => { sessionId.value = id; },
        "onUpdate:draft": text => { draft.value = text ?? ""; },
        onSend: send, onError: error,
      });
    },
  });
  app = createApp(Host);
  app.provide(servePageComposerKey, handler => {
    expand = handler;
    return () => {};
  });
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  await vi.waitFor(() => expect(root.querySelector(".switch-trigger")).toBeTruthy());
  return { root, agentId, sessionId, draft, send, error, leave, request, expand };
}

it("chooses the agent at the column's head, once, and never in the composer", async () => {
  const { root } = await render();
  expect(root.querySelectorAll(".switch-trigger")).toHaveLength(1);
  expect(root.querySelector(".shell-nav-body .switch-trigger")).not.toBeNull();
  expect(root.querySelector(".composer .switch-trigger")).toBeNull();
});

it("switches agent into a new conversation without rebinding the open one", async () => {
  const { root, agentId, sessionId, leave } = await render();
  const trigger = await vi.waitFor(() => {
    const button = root.querySelector<HTMLButtonElement>(".shell-nav-body .switch-trigger");
    expect(button?.disabled).toBe(false);
    return button!;
  });
  trigger.click();
  const option = await vi.waitFor(() => {
    const option = [...document.querySelectorAll<HTMLButtonElement>(".agent-menu .agent-option")]
      .find(button => button.textContent?.includes("Analyst"));
    expect(option).toBeTruthy();
    return option!;
  });
  option.click();
  await vi.waitFor(() => {
    expect(agentId.value).toBe(analyst);
    expect(sessionId.value).toBeNull();
    expect(leave).toHaveBeenCalled();
  });
});

it("opens a new scope for a panel entry and submits only when the entry asks", async () => {
  const view = await render();
  await view.expand({ target: { kind: "id", id: analyst }, prefill: "Analyze sales", submit: true });
  await vi.waitFor(() => {
    expect(view.agentId.value).toBe(analyst);
    expect(view.sessionId.value).toBeNull();
    expect(view.send).toHaveBeenCalledWith("Analyze sales");
  });
  await view.expand({ target: { kind: "id", id: analyst }, newSession: true, prefill: "Fresh draft" });
  await nextTick();
  expect(view.draft.value).toBe("Fresh draft");
  expect(view.send).toHaveBeenCalledTimes(1);
  expect(view.error).not.toHaveBeenCalled();
  expect(view.request.mock.calls.every(([path]) => path === "/agents" || path.startsWith("/sessions?"))).toBe(true);
});
