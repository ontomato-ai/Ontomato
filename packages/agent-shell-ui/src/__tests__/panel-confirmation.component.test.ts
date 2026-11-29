import { afterEach, expect, it } from "vitest";
import { createApp, defineComponent, h, nextTick, onMounted, ref, type App } from "vue";
import ShellNavBody from "../components/ShellNavBody.vue";
import type { ShellLabels, ShellPanelOperationsPort } from "../types";

const agentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const at = new Date(0).toISOString();
const agent = { id: agentId, name: "Assistant", description: "", icon: null, enabled: true, applicationId: "agents" };
const session = {
  id: sessionId, agentId, applicationId: "agents", title: "Run the inspection",
  origin: "user" as const, createdAt: at, updatedAt: at, latestRun: null,
};
const labels = {
  newConversation: "New chat", sessions: "Recent", more: "More", sessionActions: "Conversation actions",
  renameSession: "Rename", deleteSession: "Delete", scheduledSession: "Scheduled",
  panelConfirmation: "Confirm panel operations", panelAutomatic: "Automatic",
  panelAutomaticHint: "Agents run panel operations without asking",
} as unknown as ShellLabels;

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

async function settle() {
  await nextTick();
  await new Promise(resolve => setTimeout(resolve, 0));
}

function render(panelOperations: ShellPanelOperationsPort) {
  const root = document.createElement("div");
  document.body.append(root);
  app = createApp(defineComponent({
    setup() {
      const choice = ref<boolean | null>(null);
      onMounted(async () => { choice.value = await panelOperations.read(sessionId); });
      return () => h(ShellNavBody, {
        workbench: { id: "business", label: "Agents", features: [] }, title: "Agents", labels,
        agents: [agent], agentId, sessions: [session], sessionsState: "ready", sessionId,
        hasMore: false, featureId: null,
        panelConfirmation: choice.value === null ? null : { sessionId, confirmBeforeExecute: choice.value },
        onSetPanelConfirmation: async (id, confirm) => { choice.value = await panelOperations.write(id, confirm); },
      });
    },
  }));
  app.mount(root);
  return { root };
}

it("shows the owner whether agents ask before panel operations, and lets the owner change it from the conversation's menu", async () => {
  const held = new Map<string, boolean>();
  const writes: [string, boolean][] = [];
  const port: ShellPanelOperationsPort = {
    read: async (id) => held.get(id) ?? true,
    write: async (id, confirm) => {
      writes.push([id, confirm]);
      held.set(id, confirm);
      return confirm;
    },
  };
  const { root } = render(port);
  await settle();
  const row = () => root.querySelector(".session-item")!;
  const menuItem = async () => {
    row().querySelector<HTMLButtonElement>(".session-more")!.click();
    await settle();
    return root.querySelector<HTMLButtonElement>(".session-panel-confirmation")!;
  };

  // A conversation asks by default, which needs no mark; its menu shows the switch on.
  expect(row().querySelector(".session-automatic")).toBeNull();
  let item = await menuItem();
  expect(item.textContent?.trim()).toBe("Confirm panel operations");
  expect(item.getAttribute("aria-pressed")).toBe("true");

  // Turned off, the row says the conversation runs them without asking, for as long as it does.
  item.click();
  await settle();
  expect(writes).toEqual([[sessionId, false]]);
  expect(root.querySelector(".session-menu")).toBeNull();
  expect(row().querySelector(".session-automatic")?.textContent).toBe("Automatic");
  expect(row().querySelector(".session-automatic")?.getAttribute("title")).toBe("Agents run panel operations without asking");

  item = await menuItem();
  expect(item.getAttribute("aria-pressed")).toBe("false");
  item.click();
  await settle();
  expect(writes).toEqual([[sessionId, false], [sessionId, true]]);
  expect(row().querySelector(".session-automatic")).toBeNull();
});

it("offers the choice to nobody but the conversation's owner", async () => {
  const writes: unknown[] = [];
  // The host refuses anyone else; its port says so with null.
  const { root } = render({ read: async () => null, write: async (...args) => (writes.push(args), true) });
  await settle();
  root.querySelector<HTMLButtonElement>(".session-more")!.click();
  await settle();
  expect(root.querySelector(".session-menu")).not.toBeNull();
  expect(root.querySelector(".session-panel-confirmation")).toBeNull();
  expect(root.querySelector(".session-automatic")).toBeNull();
  expect(writes).toEqual([]);
});
