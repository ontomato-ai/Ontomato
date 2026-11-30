import { expect, it } from "vitest";
import type {
  AgentSessionMessageRecord, AgentSessionReplyItem, AgentSessionRunSnapshotValue,
} from "@ontomato/contracts/agent-session-read-values";
import { createAgentSessionReadState } from "../../../apps-sdk/src/chat/session-read";
import { registeredTaskResponse } from "../view";
import { viewSnapshot } from "./registered-view";

const sessionId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const inputId = "33333333-3333-4333-8333-333333333333";
const childSessionId = "44444444-4444-4444-8444-444444444444";
const childRunId = "55555555-5555-4555-8555-555555555555";
const streamId = "66666666-6666-4666-8666-666666666666";
const time = new Date(0).toISOString();
const input: AgentSessionMessageRecord = {
  contextSeq: null, id: inputId, runId: null, messageSeq: 1,
  message: {
    role: "notification", kind: "agent-result", source: { session: { providerId: "ontology", sessionId }, runId },
    outcome: "completed", content: "Governance report saved", timestamp: 1,
  },
};

const cut: AgentSessionRunSnapshotValue = {
  run: {
    id: runId, status: "running", stopReason: null, errorMessage: null, answerMessageId: null,
    workspaceCommit: null, createdAt: time, finishedAt: null, process: [],
  },
  cursor: { seq: 1, streamId, runId },
  messages: [], pendingMessages: [], artifacts: [], pendingQuestions: [],
};

type ReplyEvent = Extract<AgentSessionReplyItem, { type: "event" }>["envelope"]["event"];
function frame(seq: number, event: ReplyEvent): AgentSessionReplyItem {
  return { type: "event", envelope: { sessionId, cursor: { seq, streamId, runId }, timestamp: time, event } };
}

it("hides a delegated agent's result from the reader but still shows a failed automatic wake", () => {
  expect(viewSnapshot(sessionId, { ...cut, messages: [input] }, {
    sessionId, tasks: [], queuedRuns: [],
    preparationFailures: [{ runId, inputId, error: "Agent caller has expired" }],
  })).toEqual([{ kind: "notification", key: `preparation:${runId}`, text: "Agent caller has expired", error: true }]);
});

it("keeps the original receipt identity and never unconsumes an input on a late receipt", () => {
  const reader = createAgentSessionReadState(cut);
  const receipt = { type: "input_received" as const, messageId: inputId, messageSeq: 1, message: input.message };
  reader.apply(frame(2, receipt));
  reader.apply(frame(3, { ...receipt, type: "message_end", contextSeq: 1 }));
  reader.apply(frame(4, receipt));
  expect(reader.value.messages).toEqual([{ ...input, runId, contextSeq: 1 }]);
});

it("places a consumed user answer inside one response using consumption order, with its question", () => {
  const reader = createAgentSessionReadState(cut);
  function settle(id: string, seq: number, message: AgentSessionMessageRecord["message"]) {
    reader.apply(frame(seq + 1, { type: "message_end", messageId: id, contextSeq: seq, messageSeq: seq, message }));
  }
  const assistant = (text: string, timestamp: number) =>
    ({ role: "assistant" as const, content: [{ type: "text" as const, text }], timestamp, stopReason: "stop" as const });
  settle("first", 1, { role: "user", content: "Question", timestamp: 1 });
  settle("before", 2, assistant("Before insertion", 2));
  settle("asked", 3, {
    role: "notification", kind: "agent-question", source: { session: { providerId: "ontology", sessionId }, runId },
    content: "Which fiscal year?", timestamp: 3,
  });
  settle("insert", 4, {
    role: "notification", kind: "agent-answer", source: { kind: "user" }, replyTo: "asked", content: "2024", timestamp: 4,
  });
  settle("after", 5, assistant("After insertion", 5));
  const responses = viewSnapshot(sessionId, reader.value).filter((item) => item.kind === "response");
  expect(responses).toHaveLength(1);
  expect(responses[0]?.process.map((block) => [block.kind, "text" in block ? block.text : ""])).toEqual([
    ["note", "Before insertion"], ["input", "2024"], ["note", "After insertion"],
  ]);
  expect(responses[0]?.process[1]).toMatchObject({ kind: "input", question: "Which fiscal year?" });
});

it("hides a delegated agent's model-directed question across live, history, and reconnect while keeping preparation failures", () => {
  const internalQuestion: AgentSessionMessageRecord = {
    ...input,
    message: {
      role: "notification", kind: "agent-question", source: { session: { providerId: "ontology", sessionId: childSessionId }, runId: childRunId },
      content: "Should I exclude retired teachers?", defaultAssumption: "Exclude retired teachers", timestamp: 1,
    },
  };
  const live = createAgentSessionReadState(cut);
  live.apply(frame(2, { type: "input_received", messageId: inputId, messageSeq: 1, message: internalQuestion.message }));
  expect(viewSnapshot(sessionId, live.value)).toEqual([]);
  expect(viewSnapshot(sessionId, live.value, {
    sessionId, tasks: [], queuedRuns: [],
    preparationFailures: [{ runId, inputId, error: "Caller credential expired" }],
  })).toEqual([{ kind: "notification", key: `preparation:${runId}`, text: "Caller credential expired", error: true }]);

  const history = { ...cut, messages: [{ ...internalQuestion, runId, contextSeq: 1 }] };
  expect(viewSnapshot(sessionId, history)).toEqual([]);
  live.apply({ type: "snapshot", snapshot: { ...history, cursor: { ...cut.cursor, seq: 3 } } });
  expect(viewSnapshot(sessionId, live.value)).toEqual([]);
});

it("keeps user answers with their questions while questions wait only in the panel, and keeps readable task processes", () => {
  const ownQuestionId = "77777777-7777-4777-8777-777777777777";
  const answerId = "88888888-8888-4888-8888-888888888888";
  const messages: AgentSessionMessageRecord[] = [
    {
      ...input, message: {
        role: "notification", kind: "agent-question", content: "Approve execution?", defaultAssumption: "No", timestamp: 1,
        source: { session: { providerId: "ontology", sessionId: childSessionId }, runId: childRunId },
      },
    },
    {
      id: ownQuestionId, runId, messageSeq: 2, contextSeq: null,
      message: {
        role: "notification", kind: "agent-question", content: "Which fiscal year?", defaultAssumption: "2025", timestamp: 2,
        source: { session: { providerId: "workbench", sessionId }, runId },
      },
    },
    {
      id: answerId, runId: null, messageSeq: 3, contextSeq: null,
      message: { role: "notification", kind: "agent-answer", source: { kind: "user" }, replyTo: ownQuestionId, content: "2024", timestamp: 3 },
    },
  ];
  expect(viewSnapshot(sessionId, { ...cut, messages })).toEqual([
    { kind: "user", key: answerId, text: "2024", answer: true, question: "Which fiscal year?" },
  ]);

  const reply = registeredTaskResponse({
    cursor: { seq: 1, streamId, runId: childRunId }, messages: [], pendingMessages: [],
    run: { id: childRunId, status: "running", stopReason: null, answerMessageId: null, process: [
      { key: "note", messageId: "child-message", kind: "note", text: "Checking definition with parent", final: true, order: 1, runId: childRunId },
      { key: "tool", toolCallId: "call-1", kind: "tool", toolName: "agent", activity: "other",
        status: "completed", skill: null, text: "send", input: '{"op":"send","session":"parent","needsInput":true}',
        output: '{"questionId":"q1"}', order: 2, runId: childRunId },
    ] },
  });
  expect(reply?.process).toMatchObject([
    { kind: "note", text: "Checking definition with parent" },
    { kind: "steps", steps: [{ kind: "tool", toolName: "agent", status: "completed" }] },
  ]);
});
