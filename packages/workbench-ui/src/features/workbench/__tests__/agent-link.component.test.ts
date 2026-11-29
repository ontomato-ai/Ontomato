import { platformRoutes } from "@ontomato/platform-shell/routes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { mount } from "@vue/test-utils";
import ElementPlus, { ElMessage } from "element-plus";
import { createPinia } from "pinia";
import { workbenchI18n } from "../../../i18n";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../app/ontology-service";
import { pilotPageKey, platformPageAccessKey } from "@ontomato/platform-shell";
import BusinessWorkbench from "../components/BusinessWorkbench.vue";

/*
 * The platform home links into the agent platform by agent: `?agentId=<id>` for a new conversation with it, `&prompt=`
 * to start that conversation with a question, `&sessionId=` to reopen one of its conversations. The agent is chosen over
 * the remembered one. The contract lives between two packages, so it is checked here, on the page that reads it.
 */
const i18n = workbenchI18n();
const agents = vi.hoisted(() => [
  { id: "11111111-1111-4111-8111-111111111111", name: "Sales", description: "", icon: null, enabled: true, applicationId: "agents" },
  { id: "22222222-2222-4222-8222-222222222222", name: "Retired", description: "", icon: null, enabled: false, applicationId: "agents" },
  { id: "55555555-5555-4555-8555-555555555555", name: "Operations diagnosis", description: "", icon: "wrench", enabled: true, kind: "test-agent", applicationId: "agents" },
]);
const [sales, retired, opsDiagnosis] = agents;
const sent = vi.hoisted(() => [] as string[]);
const filled = vi.hoisted(() => [] as string[]);
const directory = vi.hoisted(() => ({
  listAgents: async () => agents,
  sessionAgent: agents[0].id,
  sessionApplication: "agents" as string | null,
}));

vi.mock("@ontomato/agent-shell-ui", async (importOriginal) => {
  const { defineComponent, h } = await import("vue");
  return {
    ...(await importOriginal<typeof import("@ontomato/agent-shell-ui")>()),
    AgentShell: defineComponent({
      name: "AgentShell",
      props: ["agentId", "sessionId", "display"],
      emits: ["update:sessionId"],
      setup(props, { expose, slots }) {
        expose({ reloadAgents: async () => {}, send: async (text: string) => { sent.push(text); }, fill: (text: string) => { filled.push(text); } });
        return () => h("div", [
          props.sessionId ? slots["artifact-actions"]?.({}) : undefined,
          props.display.page.value ? slots.feature?.({ featureId: props.display.page.value.featureId }) : undefined,
        ]);
      },
    }),
    ShellNavBody: { name: "ShellNavBody", template: "<div />" },
    ShellColumn: { name: "ShellColumn", template: "<div><slot /></div>" },
    useSessionRunFeed: () => {},
  };
});
vi.mock("../api", () => ({ getWorkbenchAppearance: async () => ({ brand: { name: "", logo: "", subtitle: "" } }) }));
vi.mock("../assistant-host", () => ({
  createAssistantClient: () => ({
    listAgents: () => directory.listAgents(),
    listSessions: async () => ({ sessions: [], nextCursor: null }),
    readHistory: async (sessionId: string) => ({ session: { id: sessionId, agentId: directory.sessionAgent, applicationId: directory.sessionApplication, title: "", createdAt: "", updatedAt: "", latestRun: null }, messages: [], pendingQuestions: [], runs: [], latestRun: null, page: {} }),
  }),
  createAssistantFeedback: () => ({}),
  createPanelOperationSettings: () => ({ read: async () => null }),
}));
vi.mock("../components/DatasetActions.vue", () => ({ default: { template: "<div />" } }));
vi.mock("../components/ChartFileActions.vue", () => ({
  default: {
    emits: ["openDashboard"],
    template: '<button class="open-chart-dashboard" @click="$emit(\'openDashboard\', \'new-dashboard\')">Open dashboard</button>',
  },
}));
vi.mock("../components/WorkbenchAppearanceDialog.vue", () => ({ default: { template: "<div />" } }));
vi.mock("../../diagnosis/components/TurnDiagnoseButton.vue", () => ({ default: { template: "<div />" } }));

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  localStorage.clear();
  sessionStorage.clear();
  sent.splice(0);
  filled.splice(0);
  directory.listAgents = async () => agents;
  directory.sessionAgent = agents[0].id;
  directory.sessionApplication = "agents";
  vi.restoreAllMocks();
});

async function flush(turns = 4) {
  for (let index = 0; index < turns; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function openChat(query: Record<string, string>) {
  const path = platformRoutes.chat.path;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path, component: { render: () => null } },
      { ...platformRoutes.dashboards, component: { render: () => null } },
    ],
  });
  await router.push({ path, query });
  const wrapper = mount(BusinessWorkbench, {
    props: { defaultLogo: "", defaultBrandName: "Ontomato" },
    global: { plugins: [i18n, ElementPlus, router, createPinia()], provide: {
        [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
        [platformPageAccessKey as symbol]: () => true,
        [pilotPageKey as symbol]: () => () => null,
      } },
  });
  wrappers.push(wrapper);
  for (let index = 0; index < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  return { router, shell: wrapper.findComponent({ name: "AgentShell" }) };
}


describe("a link to one agent", () => {
  it("selects that agent over the remembered one, on a new conversation, and leaves the address", async () => {
    localStorage.setItem("ontomato.workbench.agent", retired!.id);
    const { router, shell } = await openChat({ agentId: sales!.id });
    expect(shell.props("agentId")).toBe(sales!.id);
    expect(shell.props("sessionId") ?? null).toBeNull();
    expect(sent).toEqual([]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("sends the question as the new conversation's first message, once", async () => {
    const { router, shell } = await openChat({ agentId: sales!.id, prompt: "How did sales do?" });
    expect(shell.props("agentId")).toBe(sales!.id);
    expect(shell.props("sessionId") ?? null).toBeNull();
    expect(sent).toEqual(["How did sales do?"]);
    // Gone from the address, so a reload does not send it again.
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("reopens the conversation it names with that agent", async () => {
    const session = "44444444-4444-4444-8444-444444444444";
    const { router, shell } = await openChat({ agentId: sales!.id, sessionId: session });
    expect(shell.props("agentId")).toBe(sales!.id);
    expect(shell.props("sessionId")).toBe(session);
    expect(sent).toEqual([]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("reopens a session-only link after admitting its agents-platform owner", async () => {
    const session = "44444444-4444-4444-8444-444444444444";
    const { shell } = await openChat({ sessionId: session });
    await vi.waitFor(() => expect(shell.props("sessionId")).toBe(session));
    expect(shell.props("agentId")).toBe(sales!.id);
  });

  it("refuses a session-only link owned by another application's agent before opening it", async () => {
    const session = "44444444-4444-4444-8444-444444444444";
    directory.sessionAgent = "99999999-9999-4999-8999-999999999999";
    directory.sessionApplication = "operations";
    const error = vi.spyOn(ElMessage, "error");
    const { shell } = await openChat({ sessionId: session });
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(i18n.global.t("assistant.sessionOtherApplication")));
    expect(shell.props("sessionId") ?? null).toBeNull();
  });

  it.each([
    ["disabled", retired!.id],
    ["deleted", "33333333-3333-4333-8333-333333333333"],
  ])("reports a %s agent and keeps the agent the page itself chose", async (_case, id) => {
    localStorage.setItem("ontomato.workbench.agent", sales!.id);
    const error = vi.spyOn(ElMessage, "error");
    const { router, shell } = await openChat({ agentId: id, prompt: "Anyone there?" });
    expect(error).toHaveBeenCalledWith(i18n.global.t("assistant.agentUnavailable"));
    expect(shell.props("agentId")).toBe(sales!.id);
    expect(sent).toEqual([]);
    // The question is not lost: it waits in the composer for the reader.
    expect(filled).toEqual(["Anyone there?"]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("selects an agent by kind and prefills the composer without sending", async () => {
    const { router, shell } = await openChat({
      agentKind: "test-agent",
      prefill: "Diagnose this Turn (sessionId: s-1, runId: r-1).",
    });
    expect(shell.props("agentId")).toBe(opsDiagnosis!.id);
    expect(shell.props("sessionId") ?? null).toBeNull();
    expect(sent).toEqual([]);
    expect(filled).toEqual(["Diagnose this Turn (sessionId: s-1, runId: r-1)."]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("switches to ops-diagnosis and prefills when navigated while already on /agents/chat", async () => {
    const { router, shell } = await openChat({ agentId: sales!.id });
    expect(shell.props("agentId")).toBe(sales!.id);

    await router.push({
      path: platformRoutes.chat.path,
      query: { agentKind: "test-agent", prefill: "Diagnose this Turn (sessionId: s-2, runId: r-2)." },
    });
    for (let index = 0; index < 3; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));

    expect(shell.props("agentId")).toBe(opsDiagnosis!.id);
    expect(sent).toEqual([]);
    expect(filled).toEqual(["Diagnose this Turn (sessionId: s-2, runId: r-2)."]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("waits for a pending /api/assistant/agents request before selecting an agentKind deep link without page", async () => {
    const pending = deferred<typeof agents>();
    directory.listAgents = () => pending.promise;
    const error = vi.spyOn(ElMessage, "error");

    const { router, shell } = await openChat({});
    await router.push({
      path: platformRoutes.chat.path,
      query: { agentKind: "test-agent", prefill: "Diagnose this Turn (sessionId: s-3, runId: r-3)." },
    });
    await flush();

    // While the directory is still loading, never report the agent unavailable or prefill prematurely.
    expect(error).not.toHaveBeenCalled();
    expect(filled).toEqual([]);
    expect(sent).toEqual([]);

    pending.resolve(agents);
    await flush(6);

    expect(error).not.toHaveBeenCalled();
    expect(shell.props("agentId")).toBe(opsDiagnosis!.id);
    expect(shell.props("sessionId") ?? null).toBeNull();
    expect(filled).toEqual(["Diagnose this Turn (sessionId: s-3, runId: r-3)."]);
    expect(sent).toEqual([]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("waits for a pending directory before sending an agentId deep link prompt once", async () => {
    const pending = deferred<typeof agents>();
    directory.listAgents = () => pending.promise;
    const error = vi.spyOn(ElMessage, "error");

    const { router, shell } = await openChat({});
    await router.push({
      path: platformRoutes.chat.path,
      query: { agentId: opsDiagnosis!.id, prompt: "Inspect slow query" },
    });
    await flush();

    expect(error).not.toHaveBeenCalled();
    expect(sent).toEqual([]);

    pending.resolve(agents);
    await flush(6);

    expect(error).not.toHaveBeenCalled();
    expect(shell.props("agentId")).toBe(opsDiagnosis!.id);
    expect(sent).toEqual(["Inspect slow query"]);
    expect(router.currentRoute.value.query).toEqual({});
  });

  it.each([
    ["missing", [sales!]],
    ["disabled", [sales!, { ...opsDiagnosis!, enabled: false }]],
  ])("reports unavailable only after the directory resolves with a %s target", async (_case, listed) => {
    const pending = deferred<typeof agents>();
    directory.listAgents = () => pending.promise;
    const error = vi.spyOn(ElMessage, "error");

    const { router, shell } = await openChat({});
    await router.push({
      path: platformRoutes.chat.path,
      query: { agentKind: "test-agent", prefill: "Draft preserved" },
    });
    await flush();

    expect(error).not.toHaveBeenCalled();
    expect(filled).toEqual([]);

    pending.resolve(listed);
    await flush(6);

    expect(error).toHaveBeenCalledWith(i18n.global.t("assistant.agentUnavailable"));
    expect(shell.props("agentId")).toBe(sales!.id);
    expect(filled).toEqual(["Draft preserved"]);
    expect(sent).toEqual([]);
  });

  it("reports the directory failure reason instead of agentUnavailable when /api/assistant/agents fails", async () => {
    const pending = deferred<typeof agents>();
    directory.listAgents = () => pending.promise;
    const error = vi.spyOn(ElMessage, "error");

    const { router } = await openChat({});
    await router.push({
      path: platformRoutes.chat.path,
      query: { agentKind: "test-agent", prefill: "Keep my draft" },
    });
    await flush();

    expect(error).not.toHaveBeenCalled();

    pending.reject(new Error("Agent directory unavailable (503)"));
    await flush(6);

    expect(error).toHaveBeenCalledWith("Agent directory unavailable (503)");
    expect(error).not.toHaveBeenCalledWith(i18n.global.t("assistant.agentUnavailable"));
    expect(filled).toEqual(["Keep my draft"]);
    expect(sent).toEqual([]);
  });

  it("applies only the latest deep link when a second navigation arrives while the directory is still loading", async () => {
    const pending = deferred<typeof agents>();
    directory.listAgents = () => pending.promise;
    const error = vi.spyOn(ElMessage, "error");

    const { router, shell } = await openChat({});
    await router.push({
      path: platformRoutes.chat.path,
      query: { agentKind: "test-agent", prefill: "First link" },
    });
    await router.push({
      path: platformRoutes.chat.path,
      query: { agentId: sales!.id, prompt: "Second link" },
    });
    await flush();

    expect(error).not.toHaveBeenCalled();
    expect(filled).toEqual([]);
    expect(sent).toEqual([]);

    pending.resolve(agents);
    await flush(6);

    expect(error).not.toHaveBeenCalled();
    expect(shell.props("agentId")).toBe(sales!.id);
    expect(filled).toEqual([]);
    expect(sent).toEqual(["Second link"]);
  });

  it("retries the directory when a deep link arrives after an earlier directory read failed", async () => {
    let attempt = 0;
    directory.listAgents = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Initial load failed");
      return agents;
    };
    const error = vi.spyOn(ElMessage, "error");

    const { router, shell } = await openChat({});
    expect(error).toHaveBeenCalledWith("Initial load failed");
    error.mockClear();

    await router.push({
      path: platformRoutes.chat.path,
      query: { agentKind: "test-agent", prefill: "Recovered link" },
    });
    await flush(6);

    expect(attempt).toBe(2);
    expect(error).not.toHaveBeenCalled();
    expect(shell.props("agentId")).toBe(opsDiagnosis!.id);
    expect(filled).toEqual(["Recovered link"]);
  });
});
