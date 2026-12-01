import { defineComponent, h, onMounted } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import ElementPlus from "element-plus";
import { createAgentHostClient } from "@ontomato/agent-shell-ui";
import { assistantAgentsQuerySchema, type PageSkillContext } from "@ontomato/contracts/page-context";
import { pilotPageKey, platformPageAccessKey, type PilotPage } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { workbenchI18n } from "../../../i18n";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../app/ontology-service";
import BusinessWorkbench from "../components/BusinessWorkbench.vue";
import { displayOf } from "./shell";

const i18n = workbenchI18n();
const assistant = { id: "11111111-1111-4111-8111-111111111111", name: "Assistant", description: "", icon: null, enabled: true };
const specialist = { id: "22222222-2222-4222-8222-222222222222", name: "Order Specialist", description: "", icon: null, enabled: true };

const hostState = vi.hoisted(() => ({
  requests: [] as string[],
  fetchMock: null as ((input: string) => Promise<Response>) | null,
}));

vi.mock("@ontomato/agent-shell-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@ontomato/agent-shell-ui")>()),
  useSessionRunFeed: () => {},
}));
vi.mock("../api", () => ({ getWorkbenchAppearance: async () => ({ brand: { name: "", logo: "", subtitle: "" } }) }));
vi.mock("../assistant-host", () => ({
  createAssistantClient: () =>
    createAgentHostClient({
      request: (path) => hostState.fetchMock!(path),
    }),
  createAssistantFeedback: () => undefined,
  createPanelOperationSettings: () => undefined,
}));
vi.mock("../components/DatasetActions.vue", () => ({ default: { template: "<div />" } }));
vi.mock("../components/WorkbenchAppearanceDialog.vue", () => ({ default: { template: "<div />" } }));

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  hostState.requests.length = 0;
  hostState.fetchMock = null;
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("BusinessWorkbench display-skill forwarding", () => {
  it("routes the current page placement through the display controller and real host client across instance changes and close", async () => {
    const emitSkillByInstance = new Map<string, (skill: PageSkillContext | null) => void>();
    const PanelDouble = defineComponent({
      props: { instanceId: { type: String, required: true } },
      emits: ["display-skill"],
      setup(props, { emit }) {
        emitSkillByInstance.set(props.instanceId, (skill) => emit("display-skill", skill));
        return () => h("div", { class: "panel-double" }, props.instanceId);
      },
    });

    hostState.fetchMock = async (input: string) => {
      hostState.requests.push(input);
      const url = new URL(input, "http://host.test");
      if (url.pathname.endsWith("/sessions")) {
        return new Response(JSON.stringify({ sessions: [], nextCursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const entryKey = url.searchParams.get("entryKey");
      if (entryKey === "home") {
        return new Response(JSON.stringify({ agents: [assistant], defaultAgentId: assistant.id }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (entryKey === "orders") {
        return new Response(JSON.stringify({ agents: [specialist], defaultAgentId: specialist.id }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ agents: [assistant, specialist] }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { ...platformRoutes.chat, component: { render: () => null } },
        { ...platformRoutes.agents, component: { render: () => null } },
        { ...platformRoutes.agentSettingsNew, component: { render: () => null } },
        { path: "/applications/:app/:page", component: { render: () => null } },
      ],
    });
    await router.push({ path: platformRoutes.chat.path, query: { page: "/applications/workspace/home" } });
    await router.isReady();

    const wrapper = mount(BusinessWorkbench, {
      props: { defaultLogo: "", defaultBrandName: "Ontomato" },
      global: {
        plugins: [i18n, ElementPlus, router],
        provide: {
          [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
          [platformPageAccessKey as symbol]: () => true,
          [pilotPageKey as symbol]: () => (address: string): PilotPage | null => {
            const path = address.split("?")[0]!;
            if (!path.startsWith("/applications/")) return null;
            return {
              id: "panel-application",
              component: PanelDouble,
              instance: path,
              props: { instanceId: path },
            };
          },
        },
      },
    });
    wrappers.push(wrapper);
    await settle();

    const display = displayOf(wrapper);
    const placement = (entryKey: string): PageSkillContext => ({
      applicationId: "workspace",
      entryKey,
      pageKey: `${entryKey}-page`,
      useId: entryKey,
      panelId: `${entryKey}-panel`,
      path: `/applications/workspace/${entryKey}`,
      memberPath: [],
    });
    const homeContext = placement("home");
    emitSkillByInstance.get("/applications/workspace/home")!(homeContext);
    await settle();

    const agentRequests = () => hostState.requests.filter((url) => url.startsWith("/agents"));
    expect(display.pageSkill.value).toEqual(homeContext);
    const homeQuery = Object.fromEntries(new URL(agentRequests().at(-1)!, "http://host.test").searchParams);
    expect(assistantAgentsQuerySchema.parse(homeQuery)).toEqual({
      applicationId: "workspace", entryKey: "home", pageKey: "home-page",
    });

    // Re-emitting the same placement is stable and does not re-query.
    const countBeforeRepeat = agentRequests().length;
    emitSkillByInstance.get("/applications/workspace/home")!(homeContext);
    await settle();
    expect(agentRequests().length).toBe(countBeforeRepeat);
    expect(display.page.value?.instance).toBe("/applications/workspace/home");

    // Switching to another instance clears display.pageSkill and re-queries all agents until that page reports.
    await display.navigate("/applications/workspace/orders", { view: "side", history: "push" });
    await settle();
    expect(display.pageSkill.value).toBeNull();
    expect(agentRequests().at(-1)).toBe("/agents");

    const ordersContext = placement("orders");
    emitSkillByInstance.get("/applications/workspace/orders")!(ordersContext);
    await settle();
    expect(display.pageSkill.value).toEqual(ordersContext);
    const ordersQuery = Object.fromEntries(new URL(agentRequests().at(-1)!, "http://host.test").searchParams);
    expect(assistantAgentsQuerySchema.parse(ordersQuery)).toEqual({
      applicationId: "workspace", entryKey: "orders", pageKey: "orders-page",
    });

    await display.close();
    await settle();
    expect(display.pageSkill.value).toBeNull();
    expect(agentRequests().at(-1)).toBe("/agents");
  });

  it.each([
    { applicationId: "agents", remembered: true },
    { applicationId: "operations", remembered: false },
  ])("uses the remembered agent only in the agents platform host ($applicationId)", async ({ applicationId, remembered }) => {
    localStorage.setItem("ontomato.workbench.agent", assistant.id);
    const patches: Record<string, unknown>[] = [];
    let receivedArtifactActions: unknown;
    const ConversationDouble = defineComponent({
      props: { chat: { type: Object, required: true } },
      emits: ["ready"],
      setup(props, { emit, expose }) {
        receivedArtifactActions = (props.chat as { artifactActions?: unknown }).artifactActions;
        onMounted(() => emit("ready", true));
        expose({
          applyState: (patch: Record<string, unknown>) => patches.push(patch),
          invoke: async () => null,
          renderAgentPicker: () => null,
        });
        return () => h("div", { class: "conversation-double" });
      },
    });
    hostState.fetchMock = async () => new Response(JSON.stringify({ sessions: [], nextCursor: null }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ ...platformRoutes.chat, component: { render: () => null } }],
    });
    await router.push(platformRoutes.chat.path);
    await router.isReady();

    const wrapper = mount(BusinessWorkbench, {
      props: {
        defaultLogo: "", defaultBrandName: "Ontomato", applicationId,
        conversationPanel: ConversationDouble, usePlatformAppearance: false, showAgentSettings: false,
      },
      global: {
        plugins: [i18n, ElementPlus, router],
        provide: {
          [ontologyServiceAccessKey as symbol]: openOntologyServiceAccess,
          [platformPageAccessKey as symbol]: () => true,
          [pilotPageKey as symbol]: () => () => null,
        },
      },
    });
    wrappers.push(wrapper);
    await settle();

    expect(patches[0]?.agentTarget).toEqual(remembered
      ? { className: "platform:AgentDefinition", primaryKey: assistant.id }
      : null);
    expect((receivedArtifactActions as { name?: string } | undefined)?.name).toBe("WorkbenchArtifactActions");
  });

});
