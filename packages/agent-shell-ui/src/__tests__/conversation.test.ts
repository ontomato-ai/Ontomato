import { describe, expect, it } from "vitest";
import { orderedSessionRecords } from "@ontomato/contracts/agent-session-message-process";
import type { AgentSessionReplyItem, AgentSessionRunSnapshotValue } from "@ontomato/contracts/agent-session-read-values";
import { createAgentSessionReadState } from "../../../apps-sdk/src/chat/session-read";
import { viewSnapshot } from "./registered-view";

const runId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const streamId = "33333333-3333-4333-8333-333333333333";
const userId = "44444444-4444-4444-8444-444444444444";
const replyId = "55555555-5555-4555-8555-555555555555";
const time = new Date(0).toISOString();

type ReplyEvent = Extract<AgentSessionReplyItem, { type: "event" }>["envelope"]["event"];

function frame(seq: number, event: ReplyEvent): AgentSessionReplyItem {
  return { type: "event", envelope: { sessionId, cursor: { runId, seq, streamId }, timestamp: time, event } };
}

const snapshot: AgentSessionRunSnapshotValue = {
  pendingQuestions: [],
  run: {
    id: runId, status: "running", stopReason: null, errorMessage: null, answerMessageId: null,
    workspaceCommit: null, createdAt: time, finishedAt: null, process: [],
  },
  cursor: { runId, seq: 3, streamId },
  messages: [
    { contextSeq: 0, id: userId, runId, messageSeq: 0, message: { role: "user", content: "hello", timestamp: 1 } },
  ],
  pendingMessages: [],
  artifacts: [],
};

describe("registered conversation projection", () => {
  it("applies streamed deltas once and settles on message_end", () => {
    const reader = createAgentSessionReadState(snapshot);
    reader.apply(frame(4, {
      type: "message_start", messageId: replyId,
      message: { role: "assistant", content: [], stopReason: "pending", timestamp: 2 },
    }));
    const delta = frame(6, { type: "message_content_changed", messageId: replyId, contentIndex: 0, contentKind: "text", delta: "Hi" });
    const applied = reader.apply(delta);
    expect(reader.apply(delta)).toBe(applied);

    const streaming = viewSnapshot(sessionId, reader.value);
    expect(streaming.map((item) => item.kind)).toEqual(["user", "response"]);
    expect(streaming[1]).toMatchObject({
      running: true, answerMessageId: null, process: [{ kind: "note", text: "Hi", final: false }],
    });

    reader.apply(frame(7, {
      type: "message_end", contextSeq: 1, messageId: replyId, messageSeq: 1,
      message: { role: "assistant", content: [{ type: "text", text: "Hi there" }], stopReason: "stop", timestamp: 2 },
    }));
    reader.apply(frame(8, {
      type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: replyId, workspaceCommit: null,
    }));
    expect(viewSnapshot(sessionId, reader.value)[1]).toMatchObject({
      running: false, answerMessageId: replyId, answerText: "Hi there", end: { stopReason: "stop" }, process: [],
    });
  });

  it("keeps a stopped run's text as process when the runtime names no answer", () => {
    const reader = createAgentSessionReadState({
      ...snapshot,
      run: { ...snapshot.run, status: "stopped", stopReason: "length", finishedAt: time, process: [
        { kind: "thinking", key: "thinking", messageId: replyId, runId, order: 1, status: "done", text: "Plan" },
        { kind: "note", key: "note", messageId: replyId, runId, order: 2, final: true, text: "Partial" },
      ] },
      messages: [...snapshot.messages, {
        contextSeq: 1, id: replyId, runId, messageSeq: 1,
        message: {
          role: "assistant", content: [{ type: "thinking", thinking: "Plan" }, { type: "text", text: "Partial" }],
          stopReason: "length", timestamp: 2,
        },
      }],
    });
    expect(viewSnapshot(sessionId, reader.value)[1]).toMatchObject({
      answerMessageId: null, answerText: "",
      process: [{ kind: "steps", steps: [{ kind: "thinking", text: "Plan" }] }, { kind: "note", text: "Partial" }],
    });
  });
});

it("keeps an unconsumed question where it arrived and waiting input after what came before", () => {
  expect(orderedSessionRecords([
    { id: "first", messageSeq: 1, contextSeq: 1 },
    { id: "question", messageSeq: 3, contextSeq: null },
    { id: "reply", messageSeq: 2, contextSeq: 2 },
    { id: "later", messageSeq: 4, contextSeq: 3 },
    { id: "waiting", messageSeq: 5, contextSeq: null },
  ]).map(({ id }) => id)).toEqual(["first", "reply", "question", "later", "waiting"]);
});
