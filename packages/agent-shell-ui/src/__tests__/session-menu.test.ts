import { createApp, h, nextTick } from "vue";
import { expect, it, vi } from "vitest";
import ShellNavBody from "../components/ShellNavBody.vue";
import type { ShellLabels } from "../types";
import { pageContextLine } from "../page-context";

const linePrompts = {
  page: ({ label, url }: { label: string; url: string }) => `Current page: ${label} (${url})`,
  pageAddress: (url: string) => `Current page: ${url}`,
  selection: (selection: string) => `Selected: ${selection}`,
  state: (state: string) => `State: ${state}`,
  forms: (forms: string) => `Form: ${forms}`,
};
const lineLabels = {
  pageContext: linePrompts.page,
  pageContextAddress: linePrompts.pageAddress,
  selectionContext: linePrompts.selection,
  stateContext: linePrompts.state,
  formsContext: linePrompts.forms,
  fileContext: ({ file, path }: { file: string; path: string }) => `File: ${file} (${path})`,
  pageContextClosed: "Current page: closed",
};

it("names a conversation by what the reader wrote, without the page line its message carries", async () => {
  const written = "What do these complaints say";
  const carried = pageContextLine(
    { label: "User feedback", url: "/ops/feedback", selection: [], state: { rating: "all" } } as never,
    linePrompts as never, true,
  );
  const root = document.createElement("div"); document.body.append(root);
  const app = createApp({ render: () => h(ShellNavBody, {
    title: "Agent", workbench: { id: "agents", label: "Agent", features: [] },
    agents: [], agentId: null, sessionsState: "ready", hasMore: false, sessionId: null, featureId: null,
    sessions: [{ id: "session", agentId: "agent", applicationId: "agents", title: `${written}\n\n${carried}`, createdAt: "", updatedAt: "", latestRun: null }],
    labels: { more: "More", newConversation: "New conversation", ...lineLabels } as unknown as ShellLabels,
  }) });
  app.mount(root);
  try {
    const row = root.querySelector(".session-title")!;
    expect(row.textContent).toBe(written);
    expect(row.textContent).not.toContain("Current page");
  } finally { app.unmount(); root.remove(); }
});

it("offers rename and confirmed delete from the recent conversation menu", async () => {
  const rename = vi.fn(), remove = vi.fn();
  const root = document.createElement("div"); document.body.append(root);
  const app = createApp({ render: () => h(ShellNavBody, {
    title: "Agent", workbench: { id: "agents", label: "Agent", features: [] },
    agents: [], agentId: null, sessionsState: "ready", hasMore: false, sessionId: null, featureId: null,
    sessions: [{ id: "session", agentId: "agent", applicationId: "agents", title: "Before", createdAt: "", updatedAt: "", latestRun: null }],
    labels: { more: "More", renameSession: "Rename", deleteSession: "Delete", deleteConfirm: "Delete?", cancel: "Cancel" } as ShellLabels,
    onRenameSession: rename, onDeleteSession: remove,
  }) });
  app.mount(root);
  try {
    root.querySelector<HTMLButtonElement>(".session-more")!.click(); await nextTick();
    root.querySelector<HTMLButtonElement>(".session-menu button")!.click(); await nextTick();
    const input = root.querySelector<HTMLInputElement>(".rename-dialog input")!;
    input.value = "After"; input.dispatchEvent(new Event("input"));
    await nextTick();
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(rename).toHaveBeenCalledWith("session", "After");
    await nextTick();
    root.querySelector<HTMLButtonElement>(".session-more")!.click(); await nextTick();
    root.querySelector<HTMLButtonElement>(".session-delete")!.click(); await nextTick();
    expect(remove).not.toHaveBeenCalled();
    expect(root.querySelector(".session-menu")).toBeNull();
    expect(root.querySelector(".delete-dialog")!.textContent).toContain("Before");
    root.querySelector<HTMLButtonElement>(".delete-cancel")!.click(); await nextTick();
    expect(remove).not.toHaveBeenCalled();
    expect(root.querySelector(".delete-dialog")).toBeNull();
    root.querySelector<HTMLButtonElement>(".session-more")!.click(); await nextTick();
    root.querySelector<HTMLButtonElement>(".session-delete")!.click(); await nextTick();
    root.querySelector(".delete-dialog form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(remove).toHaveBeenCalledWith("session");
  } finally { app.unmount(); root.remove(); }
});
