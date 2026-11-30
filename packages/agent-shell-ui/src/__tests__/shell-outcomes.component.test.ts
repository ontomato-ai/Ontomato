import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, reactive, ref, type App } from "vue";
import type {
  AgentSessionMessageRecord, AgentSessionProcessDetail, AgentSessionProcessEntry, AgentSessionReplyItem,
  AgentSessionRunSnapshotValue, AgentSessionUsageCount,
} from "@ontomato/contracts/agent-session-read-values";
import { createAgentSessionReadState } from "../../../apps-sdk/src/chat/session-read";
import type { ResponseItem } from "../view";
import { viewSnapshot } from "./registered-view";
import ShellResponse from "../components/ShellResponse.vue";
import { shellContextKey, type ShellContext } from "../context";

const sessionId = "22222222-2222-4222-8222-222222222222";
const runId = "11111111-1111-4111-8111-111111111111";
const streamId = "33333333-3333-4333-8333-333333333333";
const userId = "44444444-4444-4444-8444-444444444444";
const replyId = "55555555-5555-4555-8555-555555555555";
const reply2Id = "66666666-6666-4666-8666-666666666666";

const labels = {
  working: "Working",
  thinking: "Thinking",
  preparing: "Preparing",
  steps: (count: number) => `${count} steps`,
  elapsed: (time: string) => time,
  worked: (time: string) => `Worked ${time}`,
  toolRead: "Read",
  toolWrite: "Write",
  toolEdit: "Edit",
  toolBash: "Run",
  toolSkill: "Skill",
  activitySchema: "Inspect ontology",
  activityValues: "Probe values",
  activityQuery: "Run query",
  activityKnowledge: "Search metrics",
  activityDataset: "Prepare dataset",
  activityCompute: "Run calculation",
  toolInput: "Input",
  toolOutput: "Output",
  toolOutcomeUnknown: "Outcome unknown",
  toolOutcomeUnknownHint: "No result was received for this tool call; its effect is unknown.",
  runDetails: {
    fileAdded: "Added file",
    fileModified: "Modified file",
    fileDeleted: "Deleted file",
    compaction: "Context compaction",
    diagnostic: "Diagnostic",
    attachment: "Attachment",
    hook: "Hook",
    model: "Model",
    moderation: "Moderation",
    review: "Review",
    patch: "Patch",
  },
  usage: {
    tokens: (count: number) => `${count.toLocaleString("en-US")} tokens`,
    input: (count: number) => `Input ${count.toLocaleString("en-US")}`,
    output: (count: number) => `Output ${count.toLocaleString("en-US")}`,
    cacheRead: (count: number) => `Cache read ${count.toLocaleString("en-US")}`,
    cacheWrite: (count: number) => `Cache write ${count.toLocaleString("en-US")}`,
    reasoning: (count: number) => `Reasoning ${count.toLocaleString("en-US")}`,
    lastCall: (count: number) => `Last call ${count.toLocaleString("en-US")}`,
  },
  stopped: "Stopped",
  truncated: "Truncated",
  failed: "Failed",
  copy: "Copy",
  copied: "Copied",
  like: "Like",
  dislike: "Dislike",
  feedbackReason: "Reason",
  submit: "Submit",
  cancel: "Cancel",
};

type ReplyEvent = Extract<AgentSessionReplyItem, { type: "event" }>["envelope"]["event"];
type Tool = Extract<AgentSessionProcessEntry, { kind: "tool" }>;

const time = new Date(0).toISOString();
const cut: AgentSessionRunSnapshotValue = {
  run: { id: runId, status: "running", stopReason: null, errorMessage: null, answerMessageId: null,
    workspaceCommit: null, createdAt: time, finishedAt: null, process: [] },
  cursor: { runId, seq: 1, streamId },
  messages: [{ id: userId, runId, contextSeq: 0, messageSeq: 0, message: { role: "user", content: "Run check", timestamp: 1 } }],
  pendingMessages: [], pendingQuestions: [], artifacts: [],
};

function event(seq: number, change: ReplyEvent): AgentSessionReplyItem {
  return { type: "event", envelope: { sessionId, cursor: { runId, seq, streamId }, timestamp: new Date(seq * 1000).toISOString(), event: change } };
}

function reply(source: AgentSessionRunSnapshotValue & { run: AgentSessionRunSnapshotValue["run"] & { usage?: NonNullable<ResponseItem["usage"]> } }) {
  return viewSnapshot(sessionId, source).find(item => item.kind === "response")!;
}

function tool(id: string, status: Tool["status"], order: number): Tool {
  return { key: id, toolCallId: id, runId, kind: "tool", toolName: "bash", activity: "run",
    text: id, skill: null, input: id, output: "", status, order };
}

function stopped(
  process: AgentSessionProcessEntry[],
  stopReason: "aborted" | "error" | "stop",
): AgentSessionRunSnapshotValue["run"] {
  return { ...cut.run, process, status: "stopped", stopReason, finishedAt: new Date(5000).toISOString() };
}

function assistant(id: string, seq: number, text: string, usageCounts?: AgentSessionUsageCount): AgentSessionMessageRecord {
  return {
    id, runId, messageSeq: seq, contextSeq: seq,
    message: { role: "assistant", timestamp: seq * 1000, stopReason: "stop",
      content: [{ type: "text", text }], ...(usageCounts && { usageCounts }) },
  };
}

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

function mountResponse(item: ResponseItem) {
  const root = document.createElement("div");
  document.body.append(root);
  app = createApp({ render: () => h(ShellResponse, { item, sessionId }) });
  app.provide(shellContextKey, {
    labels: ref(labels),
    slots: {},
    toolRenderers: ref([]),
    questions: {
      pending: ref([]),
      sending: ref(false),
      answer: async () => {},
      view: reactive({ open: false, current: null, drafts: {}, skipped: [] }),
    },
  } as unknown as ShellContext);
  app.mount(root);
  return root;
}

describe("tool outcome tri-state", () => {
  it("displays unknown distinctly from failure in live, snapshot, and history", () => {
    const reader = createAgentSessionReadState(cut);
    const tools = [tool("failed", "failed", 1), tool("unknown", "unknown", 2), tool("completed", "completed", 3)];
    for (const [i, { order, output, ...entry }] of tools.entries()) {
      reader.apply(event(i * 2 + 2, { type: "process_started", entry: { ...entry, status: "running" } }));
      reader.apply(event(i * 2 + 3, { type: "process_changed", entry: { ...entry, output } }));
    }
    const statuses = (item: ResponseItem) => item.process.flatMap(block =>
      block.kind === "steps" ? block.steps.map(step => step.status) : []);
    const expected = ["failed", "unknown", "completed"];
    expect(statuses(reply(reader.value))).toEqual(expected);
    const snapshot = { ...cut, cursor: { ...cut.cursor, seq: 8 }, run: stopped(tools, "error") };
    reader.apply({ type: "snapshot", snapshot });
    expect(statuses(reply(reader.value))).toEqual(expected);
    expect(statuses(reply(snapshot))).toEqual(expected);
  });

  it("renders unknown outcome visually distinct from failed and completed in ShellResponse", async () => {
    const item = reply({ ...cut, run: stopped([tool("failed", "failed", 1), tool("unknown", "unknown", 2)], "error") });
    const root = mountResponse(item);
    await nextTick();

    // Stopped response surfaces the unknown indicator right on the process line; clicking reveals the process.
    const unknownButton = root.querySelector<HTMLButtonElement>(".process-unknown");
    expect(unknownButton?.textContent).toContain("Outcome unknown");
    unknownButton!.click();
    await nextTick();

    // Folded steps line also shows the unknown badge.
    expect(root.querySelector(".summary-unknown")?.textContent).toContain("Outcome unknown");

    // Expand steps to inspect individual tool rows.
    root.querySelector<HTMLButtonElement>(".process-summary")!.click();
    await nextTick();

    const failedRow = root.querySelector<HTMLButtonElement>('[data-tool-status="failed"]')!;
    const unknownRow = root.querySelector<HTMLButtonElement>('[data-tool-status="unknown"]')!;
    expect(failedRow.querySelector(".status.failed")).not.toBeNull();
    expect(failedRow.querySelector(".status-badge.unknown")).toBeNull();
    expect(unknownRow.querySelector(".status-badge.unknown")?.textContent).toContain("Outcome unknown");
    expect(unknownRow.querySelector(".status.failed")).toBeNull();
    expect(unknownRow.querySelector(".status.done")).toBeNull();

    // Expanding the unknown tool row displays the explanatory hint.
    unknownRow.click();
    await nextTick();
    expect(root.querySelector(".unknown-note")?.textContent).toContain("No result was received");
  });
});

describe("generic process entries (run_detail)", () => {
  it("replaces details by key in place, accumulates distinct keys, and renders patches and diagnostics", async () => {
    const reader = createAgentSessionReadState(cut);
    const compaction = { key: "compaction:1", category: "compaction", scope: "run", ref: null } as const;
    function detail(seq: number, value: AgentSessionProcessDetail) {
      reader.apply(event(seq, { type: "process_changed", entry: {
        key: value.key, runId, kind: "detail", detail: value, timestamp: seq * 1000,
      } }));
    }
    detail(2, { ...compaction, status: "started", text: "Compacting context (threshold)" });
    detail(3, { ...compaction, status: "completed", text: "Context compacted" });
    detail(4, {
      key: "file:src/app.ts", category: "file_change", scope: "run", ref: null,
      path: "src/app.ts", operation: "modified", patch: "@@ -1 +1 @@\n-old\n+new", text: "Updated app entry",
    });
    detail(5, {
      key: "diag:1", category: "diagnostic", scope: "run", ref: null, level: "warning",
      action: "Check the workspace permissions.", text: "Skipped unwritable cache file",
    });
    const { message } = assistant(replyId, 1, "Done.");
    reader.apply(event(6, { type: "message_end", messageId: replyId, messageSeq: 1, contextSeq: 1, message }));
    reader.apply(event(7, { type: "agent_end", status: "stopped", stopReason: "stop",
      errorMessage: null, answerMessageId: replyId, workspaceCommit: null }));
    const item = reply(reader.value);
    const detailBlocks = item.process.filter((block) => block.kind === "detail");
    expect(detailBlocks).toHaveLength(3);
    expect(detailBlocks.map((b) => b.kind === "detail" ? b.detail.text : "")).toEqual([
      "Context compacted",
      "Updated app entry",
      "Skipped unwritable cache file",
    ]);

    const root = mountResponse(item);
    await nextTick();
    root.querySelector<HTMLButtonElement>("button.process-toggle")!.click();
    await nextTick();

    expect(root.querySelector('[data-detail-category="compaction"]')?.textContent).toContain("Context compacted");
    expect(root.querySelector('[data-detail-category="diagnostic"]')?.textContent).toContain("Check the workspace permissions.");

    const fileRow = root.querySelector<HTMLButtonElement>('[data-detail-category="file_change"] button.detail-row')!;
    expect(fileRow.textContent).toContain("src/app.ts");
    expect(root.querySelector('[data-detail-category="file_change"] pre')).toBeNull();
    fileRow.click();
    await nextTick();
    expect(root.querySelector('[data-detail-category="file_change"] pre')?.textContent).toContain("+new");
  });
});

describe("token usage display", () => {
  it("replaces standalone usage_updated reports without summing them with assistant usage", async () => {
    const reader = createAgentSessionReadState(cut);
    reader.apply(event(2, { type: "usage_updated", usage: {
      counts: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
    } }));
    reader.apply(event(3, { type: "usage_updated", usage: {
      counts: { input: 300, output: 130, cacheRead: 20, cacheWrite: 0, reasoning: 10, totalTokens: 460 }, lastCallTokens: 310,
    } }));
    const { message } = assistant(replyId, 1, "Answer", { input: 999, output: 999, cacheRead: 0, cacheWrite: 0, totalTokens: 1998 });
    reader.apply(event(4, { type: "message_end", messageId: replyId, messageSeq: 1, contextSeq: 1, message }));
    reader.apply(event(5, { type: "agent_end", status: "stopped", stopReason: "stop",
      errorMessage: null, answerMessageId: replyId, workspaceCommit: null }));
    const item = reply(reader.value);
    expect(item.usage).toEqual({
      counts: { input: 300, output: 130, cacheRead: 20, cacheWrite: 0, reasoning: 10, totalTokens: 460 },
      lastCallTokens: 310,
    });

    const root = mountResponse(item);
    await nextTick();
    expect(root.querySelector(".process-region .usage-entry")).toBeNull();
    expect(root.querySelector(".response-footer .actions")).not.toBeNull();
    const timestamp = root.querySelector<HTMLElement>(".response-footer .response-timestamp");
    expect(timestamp?.getAttribute("datetime")).toBeTruthy();
    expect(timestamp?.textContent?.trim()).toBeTruthy();
    const toggle = root.querySelector<HTMLButtonElement>(".response-footer .usage-entry")!;
    expect(toggle.textContent).toContain("460 tokens");
    expect(root.querySelector(".usage-breakdown")).toBeNull();

    toggle.click();
    await nextTick();
    const breakdown = root.querySelector(".usage-breakdown")?.textContent ?? "";
    expect(breakdown).toContain("Input 300");
    expect(breakdown).toContain("Output 130");
    expect(breakdown).toContain("Cache read 20");
    expect(breakdown).toContain("Reasoning 10");
    expect(breakdown).toContain("Last call 310");
  });

  it("shows completion timestamp and expandable tokens in the footer for a stopped run without an answer", async () => {
    const counts = { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150 };
    const reader = createAgentSessionReadState({
      ...cut, run: stopped([{ kind: "thinking", key: "think", messageId: replyId, text: "Working", status: "done", runId, order: 1 }], "aborted"),
      messages: [...cut.messages, assistant(replyId, 1, "", counts)],
    });
    const item = reply(reader.value);
    const root = mountResponse(item);
    await nextTick();

    expect(root.querySelector(".process-region .usage-entry")).toBeNull();
    expect(root.querySelector(".response-footer .actions")).toBeNull();
    expect(root.querySelector(".response-footer .response-timestamp")?.getAttribute("datetime")).toBe(new Date(5000).toISOString());
    const toggle = root.querySelector<HTMLButtonElement>(".response-footer .usage-entry")!;
    expect(toggle.textContent).toContain("150 tokens");
    toggle.click();
    await nextTick();
    expect(root.querySelector(".usage-breakdown")?.textContent).toContain("Input 120");
  });

  it("sums settled assistant usage across steps of a run in history replay", () => {
    const reader = createAgentSessionReadState({
      ...cut, run: { ...stopped([], "stop"), answerMessageId: reply2Id },
      messages: [
        ...cut.messages,
        assistant(replyId, 1, "First step", { input: 400, output: 50, cacheRead: 100, cacheWrite: 0, totalTokens: 550 }),
        assistant(reply2Id, 3, "Final answer", { input: 500, output: 120, cacheRead: 200, cacheWrite: 30, totalTokens: 850 }),
      ],
    });
    expect(reply(reader.value).usage).toEqual({
      counts: { input: 900, output: 170, cacheRead: 300, cacheWrite: 30, totalTokens: 1400 },
    });
  });

  it("does not warn about unknown tool outcomes when the reader stopped the run", async () => {
    const item = reply({ ...cut, run: stopped([tool("unknown", "unknown", 1)], "aborted") });
    const root = mountResponse(item);
    await nextTick();

    expect(root.querySelector(".process-unknown")).toBeNull();
    expect(root.querySelector(".end-note")?.textContent).toContain("Stopped");
  });
});
