import { afterEach, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { EXECUTION_CONTEXT_HEADER, previewExecutionContextHeader } from "@ontomato/contracts/execution-context";
import { createAgentHostClient } from "../host";
import AgentShell from "../components/AgentShell.vue";
import { pageCounterKey } from "../page-counter";
import { servePageComposerKey, type PageComposerExpand } from "../page-composer-entry";
import { testDisplay } from "./display";
import { useAgentNav } from "../useAgentNav";
import type { ShellLabels, ShellWorkbenchDeclaration } from "../types";

/*
 * A preview's conversation entry never goes on in the conversation the reader has open: it opens one of its own, as the
 * preview's, so every run in it runs as the preview whichever composer took the entry.
 */
const agentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const openSessionId = "99999999-9999-4999-8999-999999999999";
const createdSessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const workbench: ShellWorkbenchDeclaration = { id: "agents", label: "Agent platform", features: [] };
const labels = { placeholder: "Message", send: "Send", stop: "Stop" } as unknown as ShellLabels;
const created = { id: createdSessionId, agentId, title: "", origin: "user", createdAt: new Date(0).toISOString(), latestRun: null };

let app: App | null = null;
afterEach(() => { app?.unmount(); app = null; document.body.innerHTML = ""; });

async function settle() {
  for (let index = 0; index < 4; index += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

it("opens a preview's entry as a new conversation of the preview's own, even beside an open conversation with the same agent", async () => {
  const ask = vi.fn(async () => {});
  const send = vi.fn();
  const agent = { id: agentId, name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents" };
  const request = vi.fn(async (path: string) => {
    if (path === "/agents") return Response.json({ agents: [agent] });
    if (path.startsWith("/sessions?")) return Response.json({ sessions: [], nextCursor: null });
    throw new Error(`Unexpected preview shell request: ${path}`);
  });
  const client = createAgentHostClient({ request });
  const sessionId = ref<string | null>(openSessionId);
  const shownAgent = ref<string | null>(agentId);
  const served: PageComposerExpand[] = [];
  const display = testDisplay(workbench, {});
  const Host = defineComponent({
    setup() {
      const nav = useAgentNav({
        client: () => client, agentId: () => shownAgent.value, setAgentId: (id) => (shownAgent.value = id),
        sessionId: () => sessionId.value, setSessionId: (id) => (sessionId.value = id),
      });
      void nav.loadAgents();
      return () => h(AgentShell, {
        workbench, client, labels, nav, agentId: shownAgent.value, display,
        "onUpdate:agentId": (id: string | null) => (shownAgent.value = id),
        sessionId: sessionId.value, "onUpdate:sessionId": (id: string | null) => (sessionId.value = id),
        onSend: send,
      });
    },
  });
  const root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(Host);
  app.provide(pageCounterKey, {
    ask, agents: async () => [agent], pageAgents: async () => ({ agents: [agent] }),
    preferredAgentId: shownAgent,
  });
  app.provide(servePageComposerKey, (expand: PageComposerExpand) => {
    served.push(expand);
    return () => void served.splice(served.indexOf(expand), 1);
  });
  app.mount(root);
  await settle();

  await served.at(-1)!({ target: { kind: "id", id: agentId }, prefill: "Which orders are late?", submit: true, preview: true });
  await settle();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledWith(agentId, "Which orders are late?", undefined, {
    submit: true, newSession: true, preview: true, pageSkill: undefined,
  });
  expect(send).not.toHaveBeenCalled();
  expect(sessionId.value).toBe(openSessionId);
  expect(request.mock.calls.every(([path]) => path === "/agents" || path.startsWith("/sessions?"))).toBe(true);

  await served.at(-1)!({ target: { kind: "id", id: agentId }, prefill: "And on the live page?", submit: true, newSession: true });
  await settle();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(sessionId.value).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("And on the live page?");
});

it("marks the request that opens a preview's conversation, and only that one", async () => {
  const request = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ session: created }));
  const client = createAgentHostClient({ request });
  await client.createSession(agentId, { preview: true });
  await client.createSession(agentId);
  const markers = request.mock.calls.map(([, init]) => new Headers(init.headers).get(EXECUTION_CONTEXT_HEADER));
  expect(markers).toEqual([previewExecutionContextHeader, null]);
});
