import { createApp, h, nextTick, ref } from "vue";
import { expect, it, vi } from "vitest";
import type { AgentSessionTaskProcessSnapshot } from "@ontomato/contracts/agent-session-read-values";
import type { AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import type { ObserveTaskProcess } from "../types";
import TaskCard from "../components/tasks/TaskCard.vue";
import ShellResponse from "../components/ShellResponse.vue";
import { shellContextKey, type ShellContext } from "../context";
import type { ResponseItem } from "../view";

type Task = Extract<AgentSessionTaskSnapshot["tasks"][number], { kind: "agent" }>;

const task: Task = {
  kind: "agent",
  id: "77777777-7777-4777-8777-777777777777",
  title: "Sales?",
  agentName: "Retriever",
  parentTaskId: null,
  root: { sessionId: "22222222-2222-4222-8222-222222222222", runId: "run" },
  status: "completed",
  error: null,
  createdAt: null,
  process: { mode: "none" },
};
const item: ResponseItem = {
  kind: "response", key: "run", runId: "run", workspaceCommit: null, running: false,
  end: { stopReason: "stop", errorMessage: null }, answerMessageId: null, answerText: "", reviews: [],
  process: [{ kind: "task", key: `task:${task.id}`, task }], startedAt: 0, finishedAt: 25_000,
};

it("retains a delegated task's loaded content and subscription across collapse and reopen", async () => {
  const running: Task = { ...task, status: "running", process: { mode: "inline" } };
  const runId = "88888888-8888-4888-8888-888888888888";
  const snapshot: AgentSessionTaskProcessSnapshot = {
    run: {
      id: runId, status: "running", stopReason: null, answerMessageId: null,
      process: [{ kind: "note", key: "note", messageId: "note", runId, order: 1, text: "Inspecting records", final: false }],
    },
    cursor: { runId, seq: 1, streamId: task.id },
    messages: [], pendingMessages: [],
  };
  const detach = vi.fn();
  const observeTaskProcess = vi.fn<Parameters<ObserveTaskProcess>, ReturnType<ObserveTaskProcess>>(
    (_target, consume) => {
      consume(snapshot);
      return detach;
    },
  );
  const root = document.createElement("div");
  document.body.append(root);
  const current = ref<Task>({ ...running, status: "starting" });
  const app = createApp({ render: () => h(TaskCard, { task: current.value, sessionId: task.root.sessionId }) });
  app.provide(shellContextKey, {
    labels: ref({ tasks: { status: { starting: "Starting", running: "Running", completed: "Done" } } }),
    observeTaskProcess,
  } as unknown as ShellContext);
  app.mount(root);
  try {
    const summary = root.querySelector<HTMLButtonElement>(".task-summary")!;
    current.value = running;
    await nextTick();
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    await vi.waitFor(() => expect(root.textContent).toContain("Inspecting records"));
    current.value = { ...running, status: "completed" };
    await nextTick();
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    summary.click(); await nextTick();
    expect(root.textContent).toContain("Inspecting records");
    summary.click(); await nextTick();
    expect((root.querySelector(".task-body") as HTMLElement).style.display).toBe("none");
    expect(detach).not.toHaveBeenCalled();
    summary.click(); await nextTick();
    expect(root.textContent).toContain("Inspecting records");
    expect(observeTaskProcess).toHaveBeenCalledOnce();
    expect(observeTaskProcess.mock.calls[0]?.[0]).toEqual({ sessionId: task.root.sessionId, taskId: task.id });
  } finally { app.unmount(); root.remove(); }
  expect(detach).toHaveBeenCalledOnce();
});

it("labels delegated tasks with the provider display name without showing a collaboration counter", async () => {
  const genericTask: Task = {
    ...task,
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    title: "Inspect deployment health",
  };
  const responseItem: ResponseItem = {
    ...item,
    process: [{ kind: "task", key: `task:${genericTask.id}`, task: genericTask }],
  };
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(ShellResponse, { item: responseItem, sessionId: task.root.sessionId }) });
  app.provide(shellContextKey, {
    labels: ref({
      thinking: "Thinking",
      worked: (time: string) => time,
      working: "Working",
      elapsed: (time: string) => time,
      tasks: {
        status: { starting: "Starting", running: "Running", completed: "Done", failed: "Failed", cancelled: "Cancelled" },
        errors: {},
      },
    }),
    slots: {},
  } as unknown as ShellContext);
  app.mount(root);
  try {
    expect(root.querySelector(".tasks-entry")).toBeNull();
    const toggle = root.querySelector<HTMLButtonElement>(".process-toggle")!;
    toggle.click();
    await nextTick();
    const card = root.querySelector(`#agent-task-${genericTask.id}`)!;
    expect(card.querySelector(".executor")?.textContent?.trim()).toBe("Retriever");
    expect(card.querySelector(".detail")?.textContent?.trim()).toBe("Inspect deployment health");
  } finally {
    app.unmount();
    root.remove();
  }
});
