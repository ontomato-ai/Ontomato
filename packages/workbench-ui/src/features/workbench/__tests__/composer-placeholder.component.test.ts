import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import ElementPlus from "element-plus";
import { AgentShell, createAgentHostClient } from "@ontomato/agent-shell-ui";
import { platformPageAccessKey, pilotPageKey } from "@ontomato/platform-shell";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { workbenchI18n } from "../../../i18n";
import en from "../../../locales/en";
import { ontologyServiceAccessKey, openOntologyServiceAccess } from "../../../app/ontology-service";
import BusinessWorkbench from "../components/BusinessWorkbench.vue";

const i18n = workbenchI18n();

vi.mock("@ontomato/agent-shell-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@ontomato/agent-shell-ui")>()),
  useSessionRunFeed: () => {},
}));
vi.mock("../api", () => ({ getWorkbenchAppearance: async () => ({ brand: { name: "", logo: "", subtitle: "" } }) }));
vi.mock("../assistant-host", () => ({
  createAssistantClient: () =>
    createAgentHostClient({
      request: async (path: string) => {
        if (path.endsWith("/sessions") || path.startsWith("/sessions")) {
          return new Response(JSON.stringify({ sessions: [], nextCursor: null }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ agents: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    }),
  createAssistantFeedback: () => undefined,
  createPanelOperationSettings: () => undefined,
}));
vi.mock("../components/DatasetActions.vue", () => ({ default: { template: "<div />" } }));
vi.mock("../components/WorkbenchAppearanceDialog.vue", () => ({ default: { template: "<div />" } }));

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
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

async function mountWorkbench(composerPlaceholder?: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { ...platformRoutes.chat, component: { render: () => null } },
      { ...platformRoutes.agents, component: { render: () => null } },
      { ...platformRoutes.agentSettingsNew, component: { render: () => null } },
    ],
  });
  await router.push({ path: platformRoutes.chat.path });
  await router.isReady();
  const wrapper = mount(BusinessWorkbench, {
    props: { defaultLogo: "", defaultBrandName: "Ontomato", ...(composerPlaceholder ? { composerPlaceholder } : {}) },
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
  return wrapper;
}

describe("BusinessWorkbench composer placeholder", () => {
  it("keeps the platform's generic line without a host override", async () => {
    const wrapper = await mountWorkbench();
    expect((wrapper.findComponent(AgentShell).props("labels") as { placeholder: string }).placeholder).toBe(en.assistant.placeholder);
  });

  it("hands the host conversation entry's own line to every composer of the shell", async () => {
    const wrapper = await mountWorkbench("Describe symptoms, or paste a Turn Key…");
    expect((wrapper.findComponent(AgentShell).props("labels") as { placeholder: string }).placeholder).toBe("Describe symptoms, or paste a Turn Key…");
  });
});
