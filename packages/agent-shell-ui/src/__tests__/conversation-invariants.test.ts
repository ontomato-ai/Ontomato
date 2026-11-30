import { describe, expect, it } from "vitest";
import type {
  AgentSessionMessageRecord, AgentSessionProcessEntry, AgentSessionReplyItem, AgentSessionRunSnapshotValue,
} from "@ontomato/contracts/agent-session-read-values";
import type { AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import { createAgentSessionReadState } from "../../../apps-sdk/src/chat/session-read";
import { viewSnapshot } from "./registered-view";

const runId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const streamId = "33333333-3333-4333-8333-333333333333";
const userId = "44444444-4444-4444-8444-444444444444";
const replyId = "55555555-5555-4555-8555-555555555555";
const partialId = "66666666-6666-4666-8666-666666666666";
const roundId = "77777777-7777-4777-8777-777777777777";
const checkId = "88888888-8888-4888-8888-888888888888";
const dataset = "99999999-9999-4999-8999-999999999999";
const time = new Date(0).toISOString();

const base: AgentSessionRunSnapshotValue = {
  run: { id: runId, status: "running", stopReason: null, errorMessage: null, answerMessageId: null,
    workspaceCommit: null, createdAt: time, finishedAt: null, process: [] },
  cursor: { runId, seq: 3, streamId },
  messages: [{ contextSeq: 0, id: userId, runId, messageSeq: 0, message: { role: "user", content: "hello", timestamp: 1 } }],
  pendingQuestions: [], pendingMessages: [], artifacts: [],
};

const tasks: AgentSessionTaskSnapshot = {
  sessionId, queuedRuns: [], preparationFailures: [],
  tasks: [
    { kind: "agent", id: roundId, root: { sessionId, runId }, title: "Sales?", agentName: "Retriever",
      parentTaskId: null, status: "completed", error: null, createdAt: new Date(3).toISOString(), process: { mode: "none" } },
    { kind: "quality", id: checkId, root: { sessionId, runId }, status: "completed", error: null,
      checks: { datasets: [{ id: dataset, title: "Sales" }] },
      result: { score: 92, summary: "Matches the question.", conclusion: "Matches the question.", fittedQuestion: "Sales?" } },
  ],
};

const assistant = (text: string, timestamp: number) =>
  ({ role: "assistant" as const, content: [{ type: "text" as const, text }], timestamp, stopReason: "stop" as const });
const settled = (id: string, text: string): AgentSessionMessageRecord =>
  ({ id, runId, contextSeq: 1, messageSeq: 1, message: assistant(text, 2) });
const partial = { id: partialId, message: { ...assistant("Half", 4), stopReason: "pending" as const } };
const note: AgentSessionProcessEntry =
  { kind: "note", key: "half", messageId: partialId, runId, order: 2, text: "Half", final: false };
const delegation: Extract<AgentSessionProcessEntry, { kind: "tool" }> = {
  kind: "tool", key: "delegate", toolCallId: "delegate", runId, order: 1, toolName: "bash",
  text: "Agent start", skill: "ontomato-analyst-assistant", activity: "skill", status: "completed", input: "{}", output: "",
};

type ReplyEvent = Extract<AgentSessionReplyItem, { type: "event" }>["envelope"]["event"];
const event = (seq: number, change: ReplyEvent): AgentSessionReplyItem =>
  ({ type: "event", envelope: { sessionId, cursor: { runId, streamId, seq }, timestamp: time, event: change } });
const stopped: ReplyEvent = {
  type: "agent_end", status: "stopped", stopReason: "aborted", errorMessage: null, answerMessageId: null, workspaceCommit: null,
};

describe("registered reply display invariants", () => {
  it("keeps the delegation step, follows it with the retrieval's card and reviews the reply", () => {
    const cut: AgentSessionRunSnapshotValue = {
      ...base, run: { ...base.run, process: [delegation, note] },
      messages: [...base.messages, {
        ...settled(replyId, ""),
        message: { role: "assistant", timestamp: 2, stopReason: "toolUse", content: [{
          type: "toolCall", id: delegation.toolCallId, name: delegation.toolName, activity: delegation.activity,
          text: delegation.text, skill: delegation.skill, input: delegation.input,
        }] },
      }],
      pendingMessages: [partial],
    };
    const response = viewSnapshot(sessionId, cut, tasks).find(item => item.kind === "response")!;
    expect(response.process.map(block => block.kind)).toEqual(["steps", "task", "note"]);
    const group = response.process[0];
    expect(group?.kind === "steps" && group.steps[0]?.activity).toBe("skill");
    expect(response.reviews[0]).toMatchObject({
      task: { id: checkId }, result: { score: 92 }, datasets: [{ id: dataset, title: "Sales" }],
    });
  });

  it("puts a check under the reply that cited the data, not the reply that delegated the retrieval", () => {
    const later = { ...tasks, tasks: tasks.tasks.map(task =>
      task.kind === "quality" ? { ...task, root: { sessionId, runId: "12121212-1212-4121-8121-121212121212" } } : task) };
    const response = viewSnapshot(sessionId, {
      ...base, run: { ...base.run, process: [note] }, pendingMessages: [partial],
    }, later).find(item => item.kind === "response")!;
    expect(response.process.some(block => block.kind === "task")).toBe(true);
    expect(response.reviews).toEqual([]);
  });

  it("replaces a pending message with its settled version instead of keeping both", () => {
    const reader = createAgentSessionReadState({ ...base, run: { ...base.run, process: [note] }, pendingMessages: [partial] });
    expect(reader.value.pendingMessages.map(row => row.id)).toEqual([partialId]);
    reader.apply({ type: "snapshot", snapshot: {
      ...base, run: { ...base.run, status: "stopped", stopReason: "stop", finishedAt: time, answerMessageId: partialId },
      cursor: { ...base.cursor, seq: 4 }, messages: [...base.messages, settled(partialId, "Finished")],
    } });
    expect(reader.value.pendingMessages).toEqual([]);
    expect(reader.value.messages.map(row => row.id)).toEqual([userId, partialId]);
    const responses = viewSnapshot(sessionId, reader.value).filter(item => item.kind === "response");
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ answerMessageId: partialId, answerText: "Finished" });
  });

  it("keeps one answer on the run that is waiting for delegated work", () => {
    const running = { ...tasks, tasks: tasks.tasks.map(task => task.kind === "agent" ? { ...task, status: "running" as const } : task) };
    const responses = viewSnapshot(sessionId, {
      ...base, run: { ...base.run, status: "stopped", stopReason: "stop", answerMessageId: replyId, finishedAt: time },
      messages: [...base.messages, settled(replyId, "The answer in the same run.")],
    }, running).filter(item => item.kind === "response");
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ runId, answerMessageId: replyId, answerText: "The answer in the same run." });
  });
});

it("keeps the newer run state when an older page arrives", () => {
  const reader = createAgentSessionReadState(base);
  reader.apply(event(4, stopped));
  reader.mergeHistory([settled(partialId, "Earlier explanation")], [{ ...note, final: true, text: "Earlier explanation" }]);
  expect(reader.value.run).toMatchObject({ status: "stopped", stopReason: "aborted", process: [{ text: "Earlier explanation" }] });
  expect(reader.value.cursor.seq).toBe(4);
});

it("shows unfinished live tools as unknown when a run ends", () => {
  const reader = createAgentSessionReadState({ ...base, run: { ...base.run, process: [{ ...delegation, status: "running" }] } });
  reader.apply(event(4, stopped));
  expect(reader.value.run.process).toMatchObject([{ kind: "tool", status: "unknown" }]);
});

it("applies a replayed event once and leaves the projection untouched", () => {
  const reader = createAgentSessionReadState(base);
  const applied = reader.apply(event(4, { type: "message_start", messageId: replyId, message: assistant("", 2) }));
  const replay = reader.apply(event(4, { type: "message_start", messageId: partialId, message: partial.message }));
  expect(replay).toBe(applied);
  expect(replay.pendingMessages.map(row => row.id)).toEqual([replyId]);
});
