import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentSessionReadState, orderAgentSessionProcess } from "../session-read.ts";

const runId = "33333333-3333-4333-8333-333333333333";
const sessionId = "11111111-1111-4111-8111-111111111111";
const streamId = "44444444-4444-4444-8444-444444444444";
const timestamp = "2026-11-29T00:00:00.000Z";
const stub = {
  kind: "tool", runId, toolCallId: "call-1", key: "tool:call-1", toolName: "bash", input: '{"command":"status"}',
  activity: "run", skill: null, text: "status", status: "running",
};
function snapshot(stream, seq, process = []) {
  return { cursor: { runId, streamId: stream, seq },
    run: { id: runId, status: "running", createdAt: timestamp, finishedAt: null, stopReason: null, errorMessage: null,
      answerMessageId: null, workspaceCommit: null, process },
    messages: [], pendingMessages: [], pendingQuestions: [], artifacts: [] };
}
function frame(stream, seq, event) {
  return { type: "event", envelope: { sessionId, cursor: { runId, streamId: stream, seq }, timestamp, event } };
}
function finish(stream, seq) {
  return frame(stream, seq, { type: "process_changed",
    entry: { kind: "tool", key: stub.key, toolCallId: stub.toolCallId, runId, status: "completed", output: "finished" } });
}

test("keeps the first tool position, name and displayed input when a reopened observation gives only the result", () => {
  const a = createAgentSessionReadState(snapshot(streamId, 2));
  const b = createAgentSessionReadState(snapshot(streamId, 2));
  const start = frame(streamId, 5, { type: "process_started", entry: stub });
  a.apply(start);
  b.apply(start);
  const progress = frame(streamId, 8, { type: "process_changed", entry: { kind: "tool", key: stub.key, runId,
    toolCallId: stub.toolCallId, status: "running", output: "progress" } });
  a.apply(progress);
  assert.equal(b.value.cursor.seq, 5);
  b.apply(progress);
  const end = finish(streamId, 11);
  for (const reader of [a, b]) {
    const delivered = reader.apply(end);
    assert.equal(reader.apply(end), delivered);
    assert.deepEqual(reader.value.run.process, [{ ...stub, order: 5, status: "completed", output: "finished" }]);
  }
});

test("resumes a tool from a replacement snapshot and applies later partial updates in place", () => {
  const reader = createAgentSessionReadState(snapshot(streamId, 8));
  const newStream = "55555555-5555-4555-8555-555555555555";
  const tool = { ...stub, order: 2, output: "already displayed" };
  const cut = snapshot(newStream, 30, [tool]);
  reader.apply({ type: "snapshot", snapshot: cut });
  const result = reader.apply(finish(newStream, 34));
  assert.deepEqual(result.run.process, [{ ...tool, status: "completed", output: "finished" }]);
  assert.deepEqual(result.cursor, { runId, streamId: newStream, seq: 34 });
  assert.equal(cut.run.process[0].output, "already displayed");
});

test("merges public message deltas at their original indices across sequence gaps", () => {
  const reader = createAgentSessionReadState(snapshot(streamId, 0));
  const messageId = "77777777-7777-4777-8777-777777777777";
  const message = { role: "assistant", content: [], stopReason: "pending", timestamp: 1 };
  reader.apply(frame(streamId, 1, { type: "message_start", messageId, message }));
  const text = frame(streamId, 5, {
    type: "message_content_changed", messageId, contentIndex: 2, contentKind: "text", delta: "First",
  });
  reader.apply(text);
  reader.apply(text);
  reader.apply(frame(streamId, 8, {
    type: "message_content_changed", messageId, contentIndex: 2, contentKind: "text", delta: " line",
  }));
  const settled = { ...message, content: [{ type: "text", text: "First line" }], stopReason: "stop" };
  assert.deepEqual(reader.value.pendingMessages[0].message.content, settled.content);
  reader.apply(frame(streamId, 11, { type: "message_end", messageId, messageSeq: 4, contextSeq: 3, message: settled }));
  assert.deepEqual(reader.value.pendingMessages, []);
  assert.deepEqual(reader.value.messages.map(row => [row.id, row.message]), [[messageId, settled]]);
});

test("settles an in-progress message from a cut and removes only its final answer from the process", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const message = { role: "assistant", content: [{ type: "thinking", thinking: "Step" }, { type: "text", text: "Draft" }], stopReason: "pending", timestamp: 1 };
  const cut = snapshot(streamId, 4, [
    { key: `thinking:${id}:0`, kind: "thinking", runId, order: 0, messageId: id, text: "Step", status: "streaming" },
    { key: `note:${id}:1`, kind: "note", runId, order: 1, messageId: id, text: "Draft", final: false },
  ]);
  cut.pendingMessages.push({ id, message });
  const live = createAgentSessionReadState(snapshot(streamId, 0));
  live.apply(frame(streamId, 4, { type: "message_start", messageId: id, message }));
  for (const reader of [live, createAgentSessionReadState(cut)]) {
    reader.apply(frame(streamId, 7, { type: "message_content_changed", messageId: id, contentIndex: 0, contentKind: "thinking", delta: " done" }));
    assert.equal(reader.value.run.process.find(entry => entry.kind === "thinking")?.text, "Step done");
    const final = { ...message, content: [{ type: "thinking", thinking: "Step done" }, { type: "text", text: "Answer" }], stopReason: "stop" };
    reader.apply(frame(streamId, 10, { type: "message_end", messageId: id, messageSeq: 4, contextSeq: 3, message: final }));
    reader.apply(frame(streamId, 11, { type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, answerMessageId: id, workspaceCommit: null }));
    assert.deepEqual(reader.value.run.process.map(entry => [entry.kind, entry.text, entry.status]), [["thinking", "Step done", "done"]]);
    assert.equal(reader.value.messages[0].message.content[1].text, "Answer");
  }
});

test("settled message counts are keyed by message ID and an independent report overrides them on every recovery", () => {
  const reader = createAgentSessionReadState(snapshot(streamId, 2));
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const usageCounts = { input: 7000, output: 576, cacheRead: 0, cacheWrite: 0, totalTokens: 7576 };
  const message = { role: "assistant", content: [{ type: "text", text: "Answer" }], stopReason: "stop", timestamp: 10, usageCounts };
  const end = { type: "message_end", messageId: id, messageSeq: 3, contextSeq: 2, message };
  const at = reader.apply(frame(streamId, 206, end));
  assert.deepEqual(at.run.usage, { counts: usageCounts });
  const duplicate = reader.apply(frame(streamId, 207, end));
  assert.deepEqual(duplicate.run.usage, { counts: usageCounts });
  const report = { counts: { ...usageCounts, input: 2, output: 4, totalTokens: 6 }, lastCallTokens: 2 };
  reader.apply(frame(streamId, 208, { type: "usage_updated", usage: report }));
  assert.deepEqual(reader.value.run.usage, report);
  assert.deepEqual(createAgentSessionReadState(reader.value, duplicate.messages).value.run.usage, report);
  const zeroReport = { counts: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };
  reader.apply(frame(streamId, 209, { type: "usage_updated", usage: zeroReport }));
  assert.equal(reader.value.run.usage, undefined);
});

test("the preparing block becomes the tool at the same message index and keeps its original position", () => {
  const reader = createAgentSessionReadState(snapshot(streamId, 2));
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const message = { role: "assistant", stopReason: "pending", timestamp: 1, content: [{ type: "text", text: "Begin" }] };
  reader.apply(frame(streamId, 4, { type: "message_start", messageId: id, message }));
  reader.apply(frame(streamId, 126, { type: "tool_preparing", messageId: id, contentIndex: 1 }));
  const placeholder = reader.value.run.process[1];
  assert.equal(placeholder.kind, "toolPreparing");
  assert.equal(placeholder.order, 126);
  assert.equal(placeholder.toolCallId, undefined);
  const content = [...message.content, { type: "toolCall", id: stub.toolCallId, name: stub.toolName,
    input: stub.input, activity: stub.activity, text: stub.text, skill: stub.skill }];
  reader.apply(frame(streamId, 177, { type: "message_end", messageId: id, messageSeq: 3, contextSeq: 2,
    message: { ...message, stopReason: "toolUse", content } }));
  reader.apply(frame(streamId, 178, { type: "process_started", entry: stub }));
  assert.deepEqual(reader.value.run.process.map(entry => [entry.kind, entry.order]), [["note", 4], ["tool", 126]]);
  assert.equal(reader.value.run.process[1].toolCallId, stub.toolCallId);
});

test("a finalized message fills the already identified tool at a snapshot cut", () => {
  const id = "77777777-7777-4777-8777-777777777777";
  const row = { ...stub, toolName: "write", text: "", input: "{}", order: 12, status: "running", output: "previous output" };
  const reader = createAgentSessionReadState(snapshot(streamId, 238, [row]));
  const block = { type: "toolCall", id: row.toolCallId, name: "write", input: '{"path":"demo.md","content":"example"}',
    activity: "write", skill: null, text: "demo.md" };
  reader.apply(frame(streamId, 572, { type: "message_end", messageId: id, messageSeq: 7, contextSeq: 6,
    message: { role: "assistant", content: [block], stopReason: "toolUse", timestamp: 1 } }));
  assert.deepEqual(reader.value.run.process, [{ ...row, activity: "write", text: "demo.md", input: block.input }]);
});

test("a task card merges its narrow snapshot and frames without adding session fields", () => {
  const cursor = seq => ({ runId, streamId, seq });
  const cut = {
    run: { id: runId, status: "running", stopReason: null, answerMessageId: null, process: [] },
    cursor: cursor(2), messages: [], pendingMessages: [],
  };
  const event = (seq, value) => ({ type: "event", envelope: { cursor: cursor(seq), timestamp, event: value } });
  const reader = createAgentSessionReadState(cut);
  assert.deepEqual(reader.value, cut);
  reader.apply(event(3, { type: "process_started", entry: stub }));
  reader.apply(event(4, { type: "process_changed", entry: {
    kind: "tool", runId, key: stub.key, toolCallId: stub.toolCallId, status: "running", output: "part A",
  } }));
  const partial = reader.value;
  assert.equal(partial.run.process[0].output, "part A");
  const input = { kind: "input", key: "input:followup", runId, messageId: sessionId, text: "Continue" };
  reader.apply(event(5, { type: "process_changed", entry: input }));
  reader.apply(event(5, { type: "process_changed", entry: input }));
  assert.deepEqual(reader.value.run.process.map(step => [step.kind, step.order]), [["tool", 3], ["input", 5]]);
  reader.apply({ type: "snapshot", snapshot: { ...partial, cursor: cursor(6) } });
  assert.deepEqual(reader.value.run.process, partial.run.process);
  reader.apply(event(7, { type: "agent_end", status: "stopped", stopReason: "stop", answerMessageId: null }));
  assert.deepEqual(reader.value.run, {
    ...cut.run, status: "stopped", stopReason: "stop", process: [{ ...partial.run.process[0], status: "unknown" }],
  });
  assert.deepEqual(Object.keys(reader.value).sort(), Object.keys(cut).sort());
});

const firstMessageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const secondMessageId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const firstNoteKey = `note:${firstMessageId}:0`;
const secondNoteKey = `note:${secondMessageId}:0`;

function note(id, messageSeq, timestamp) {
  return { id, runId, contextSeq: messageSeq, messageSeq,
    message: { role: "assistant", timestamp, stopReason: "toolUse", content: [{ type: "text", text: id }] } };
}

function detailEntry(key, ref, timestamp) {
  return { key: `detail:${runId}:${key}`, runId, kind: "detail",
    ...(timestamp === undefined ? {} : { timestamp }),
    detail: { key, scope: ref ? "message" : "run", ref, category: "diagnostic", text: key, level: "info", action: null } };
}

const messages = [note(firstMessageId, 1, 100), note(secondMessageId, 2, 300)];
const generalDetail = detailEntry("general", null, 200);
const attachedDetail = detailEntry("attached", firstMessageId, 400);

function messageEnd(seq, { id, contextSeq, messageSeq, message }) {
  return frame(streamId, seq, { type: "message_end", messageId: id, contextSeq, messageSeq, message });
}

test("a late message detail goes after the referenced message in continuous delivery", () => {
  const reader = createAgentSessionReadState(snapshot(streamId, 0));
  reader.apply(messageEnd(1, messages[0]));
  reader.apply(messageEnd(2, messages[1]));
  reader.apply(frame(streamId, 3, { type: "process_changed", entry: detailEntry("linked-without-time", firstMessageId) }));
  assert.deepEqual(reader.value.run.process.map(entry => entry.kind === "detail" ? entry.detail.key : entry.key),
    [firstNoteKey, "linked-without-time", secondNoteKey]);
  assert.equal(Object.hasOwn(reader.value.run.process[1], "timestamp"), false);
});

test("first display times give history, initial and replacement snapshots and live delivery the same process order", () => {
  const noTime = detailEntry("without-time", null);
  const raw = [
    ...messages.map(({ id }, order) => ({ kind: "note", key: `note:${id}:0`, runId, messageId: id, order, text: id, final: true })),
    { ...generalDetail, order: 2 }, { ...attachedDetail, order: 3 }, { ...noTime, order: 4 },
  ];
  const cut = { ...snapshot(streamId, 9, raw), messages };
  const expected = [firstNoteKey, attachedDetail.key, generalDetail.key, secondNoteKey, noTime.key];
  const keys = entries => entries.map(entry => entry.key);
  const initial = createAgentSessionReadState(cut);
  assert.deepEqual(keys(initial.value.run.process), expected);
  assert.deepEqual(initial.value.run.process.map(entry => entry.order), [0, 3, 2, 1, 4]);
  const historyCut = { ...cut, messages: [] };
  assert.deepEqual(keys(createAgentSessionReadState(historyCut, messages).value.run.process), expected);
  assert.deepEqual(keys(orderAgentSessionProcess(cut.run.process, messages)), expected);
  assert.deepEqual(keys(cut.run.process), keys(raw));

  const reader = createAgentSessionReadState(snapshot(streamId, 0));
  const pushDetail = (seq, entry) => reader.apply(frame(streamId, seq, { type: "process_changed", entry }));
  reader.apply(messageEnd(1, messages[0]));
  pushDetail(2, generalDetail);
  reader.apply(messageEnd(3, messages[1]));
  pushDetail(4, attachedDetail);
  pushDetail(5, noTime);
  assert.deepEqual(keys(reader.value.run.process), expected);
  pushDetail(6, { ...generalDetail, timestamp: 600, detail: { ...generalDetail.detail, text: "updated" } });
  pushDetail(7, { ...noTime, timestamp: 700 });
  assert.deepEqual(keys(reader.value.run.process), expected);
  assert.equal(reader.value.run.process[2].timestamp, 200);
  assert.equal(reader.value.run.process[2].detail.text, "updated");
  assert.equal(Object.hasOwn(reader.value.run.process[4], "timestamp"), false);

  reader.apply({ type: "snapshot", snapshot: cut });
  assert.deepEqual(keys(reader.value.run.process), expected);
});

function pageNotes(messageId, texts) {
  return texts.map((text, order) => ({ kind: "note", key: `note:${messageId}:${order}`,
    runId, messageId, order, text, final: true }));
}

test("a process assembled from two history pages keeps both page prefixes intact", () => {
  const early = pageNotes(firstMessageId, ["A1", "A2"]);
  const tail = pageNotes(secondMessageId, ["B1", "B2"]);
  const process = [...early, ...tail, { ...generalDetail, order: 2 }];
  assert.deepEqual(orderAgentSessionProcess(process, messages).map(entry => entry.kind === "detail" ? entry.detail.key : entry.text),
    ["A1", "A2", "general", "B1", "B2"]);
  assert.deepEqual(process.map(entry => entry.order), [0, 1, 0, 1, 2]);
});

test("a reply reader keeps its loaded history across append and replacement without changing the cursor", () => {
  const early = pageNotes(firstMessageId, ["A1", "A2"]);
  const tail = pageNotes(secondMessageId, ["B1", "B2"]);
  const cut = { ...snapshot(streamId, 9, tail), messages: [messages[1]] };
  const reader = createAgentSessionReadState(cut);
  const history = [...early, { ...tail[0], text: "older B1" }, { ...generalDetail, order: 2 }];
  const text = value => value.run.process.map(entry => entry.kind === "detail" ? entry.detail.key : entry.text);

  const merged = reader.mergeHistory(messages, history);
  assert.equal(reader.value, merged);
  assert.deepEqual(merged.cursor, cut.cursor);
  assert.deepEqual(text(merged), ["A1", "A2", "general", "B1", "B2"]);
  assert.deepEqual(merged.run.process.map(entry => entry.order), [0, 1, 2, 0, 1]);

  reader.apply(frame(streamId, 10, { type: "process_changed", entry: attachedDetail }));
  assert.deepEqual(text(reader.value), ["A1", "A2", "attached", "general", "B1", "B2"]);

  const replacementStream = "55555555-5555-4555-8555-555555555555";
  const replacement = { ...snapshot(replacementStream, 3, [
    { ...tail[0], text: "new B1" }, tail[1], { ...attachedDetail, order: 2 },
  ]), messages: cut.messages };
  const replaced = reader.apply({ type: "snapshot", snapshot: replacement });
  assert.deepEqual(replaced.cursor, replacement.cursor);
  assert.deepEqual(text(replaced), ["A1", "A2", "attached", "general", "new B1", "B2"]);

  const updated = reader.apply(frame(replacementStream, 4, { type: "process_changed",
    entry: { ...generalDetail, timestamp: 600, detail: { ...generalDetail.detail, text: "updated" } } }));
  assert.deepEqual(text(updated), ["A1", "A2", "attached", "general", "new B1", "B2"]);
  assert.equal(updated.run.process[3].timestamp, 200);
  assert.equal(updated.run.process[3].detail.text, "updated");

  const terminal = reader.apply(frame(replacementStream, 5, {
    type: "agent_end", status: "stopped", stopReason: "stop", errorMessage: null, workspaceCommit: null, answerMessageId: secondMessageId,
  }));
  assert.deepEqual(text(terminal), ["A1", "A2", "attached", "general"]);
});

function counts(input) {
  return { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input };
}

function withUsage(row, input) {
  return { ...row, message: { ...row.message, usageCounts: counts(input) } };
}

test("same-run history pages join reply usage by message ID and keep the report authoritative", () => {
  const early = withUsage(messages[0], 11);
  const tail = withUsage(messages[1], 7);
  const otherRun = withUsage({ ...note("cccccccc-cccc-4ccc-8ccc-cccccccccccc", 3, 500), runId: sessionId }, 90);
  const cut = { ...snapshot(streamId, 9), messages: [tail] };
  const reader = createAgentSessionReadState(cut);
  assert.deepEqual(reader.value.run.usage, { counts: counts(7) });

  const history = [early, withUsage(tail, 30), otherRun];
  assert.deepEqual(reader.mergeHistory(history, []).run.usage, { counts: counts(18) });
  assert.deepEqual(reader.value.cursor, cut.cursor);
  reader.apply(messageEnd(10, early));
  assert.deepEqual(reader.apply(messageEnd(11, early)).run.usage, { counts: counts(18) });

  const report = { counts: counts(40), lastCallTokens: 7 };
  reader.apply(frame(streamId, 12, { type: "usage_updated", usage: report }));
  assert.deepEqual(reader.mergeHistory(history, []).run.usage, report);
  reader.apply(frame(streamId, 13, { type: "usage_updated", usage: { counts: counts(0) } }));
  assert.equal(reader.mergeHistory(history, []).run.usage, undefined);
});

test("a full reply snapshot replaces stale usage even when its stream is unchanged", () => {
  const early = withUsage(messages[0], 11);
  const tail = withUsage(messages[1], 7);
  const obsolete = withUsage(note("dddddddd-dddd-4ddd-8ddd-dddddddddddd", 3, 500), 50);
  const cut = { ...snapshot(streamId, 9), messages: [tail] };
  const reader = createAgentSessionReadState(cut, [early]);
  assert.deepEqual(reader.apply(messageEnd(10, obsolete)).run.usage, { counts: counts(68) });

  const authoritative = withUsage(early, 4);
  const replacement = { ...snapshot(streamId, 11), messages: [authoritative, messages[1]] };
  assert.deepEqual(reader.apply({ type: "snapshot", snapshot: replacement }).run.usage, { counts: counts(4) });
  assert.deepEqual(reader.mergeHistory([early, tail, obsolete], []).run.usage, { counts: counts(4) });

  const newerTail = withUsage(tail, 9);
  const partial = { ...snapshot(streamId, 12), messages: [newerTail] };
  assert.deepEqual(reader.applyHistoryCut(partial).run.usage, { counts: counts(13) });

  const newStream = "55555555-5555-4555-8555-555555555555";
  const emptyReplacement = snapshot(newStream, 1);
  assert.equal(reader.apply({ type: "snapshot", snapshot: emptyReplacement }).run.usage, undefined);
});
