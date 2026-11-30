import { orderedSessionRecords, sessionMessageProcessPart, sessionProcessInput } from "@ontomato/contracts/agent-session-message-process";
import type {
  AgentSessionMessage,
  AgentSessionMessageRecord,
  AgentSessionRunValue,
  AgentSessionUsage,
  AgentSessionUsageCount,
  AgentSessionProcessEntry,
  AgentSessionReplyItem,
  AgentSessionRunSnapshotValue,
  AgentSessionTaskProcessItem,
  AgentSessionTaskProcessSnapshot,
} from "@ontomato/contracts/agent-session-read-values";

type ReplyEvent = Extract<AgentSessionReplyItem, { type: "event" }>["envelope"]["event"];
type TaskEvent = Extract<AgentSessionTaskProcessItem, { type: "event" }>["envelope"]["event"];
type ProcessEvent = Extract<ReplyEvent | TaskEvent, { type: "process_started" | "process_changed" }>;
type AssistantMessage = Extract<AgentSessionMessage, { role: "assistant" }>;

export type AgentSessionReplyValue = Omit<AgentSessionRunSnapshotValue, "run"> & { run: AgentSessionRunValue & { usage?: AgentSessionUsage } };

function hasTokens(counts: AgentSessionUsageCount): boolean {
  return Boolean(counts.totalTokens || counts.input || counts.output || counts.cacheRead || counts.cacheWrite || counts.reasoning);
}

/** The independent report takes precedence, even when it reports zero. Replaying a settled message never adds it twice. */
export function agentSessionRunUsage(
  run: Pick<AgentSessionRunValue, "id" | "usageReport">, messages: readonly AgentSessionMessageRecord[],
): AgentSessionUsage | undefined {
  if (run.usageReport) return hasTokens(run.usageReport.counts) ? run.usageReport : undefined;
  const byId = new Map(messages.map(record => [record.id, record]));
  const sum: AgentSessionUsageCount = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  for (const record of byId.values()) {
    if (record.runId !== run.id || record.message.role !== "assistant" || !record.message.usageCounts) continue;
    const counts = record.message.usageCounts;
    sum.input += counts.input;
    sum.output += counts.output;
    sum.cacheRead += counts.cacheRead;
    sum.cacheWrite += counts.cacheWrite;
    sum.totalTokens += counts.totalTokens;
    if (counts.reasoning !== undefined) sum.reasoning = (sum.reasoning ?? 0) + counts.reasoning;
  }
  return hasTokens(sum) ? { counts: sum } : undefined;
}

type PendingMessage = AgentSessionRunSnapshotValue["pendingMessages"][number];

/** Place details against messages without changing any entry's identity or first position. */
export function orderAgentSessionProcess(
  entries: readonly AgentSessionProcessEntry[],
  messages: readonly AgentSessionMessageRecord[],
  pendingMessages: readonly PendingMessage[] = [],
): AgentSessionProcessEntry[] {
  const runId = entries[0]?.runId;
  const runMessages = [...orderedSessionRecords(messages.filter(record => record.runId === runId)), ...pendingMessages];
  const anchors = new Map(runMessages.map(({ id, message }, index) => [id, {
    timestamp: message.timestamp, index, first: Infinity, last: -Infinity,
  }]));
  const toolMessages = new Map<string, string>();
  for (const { id, message } of runMessages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "toolCall") toolMessages.set(part.id, id);
    }
  }
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "detail") continue;
    const id = entry.kind === "tool" ? toolMessages.get(entry.toolCallId) : entry.messageId;
    const anchor = id === undefined ? undefined : anchors.get(id);
    if (anchor) {
      anchor.first = Math.min(anchor.first, index);
      anchor.last = index;
    }
  }

  // A message with no visible block still has a boundary before the next visible message.
  const timeline = [...anchors.values()];
  let next = Infinity;
  for (const anchor of [...timeline].reverse()) {
    if (anchor.first === Infinity) anchor.first = next;
    next = anchor.first;
  }

  const placed = entries.map((entry, index) => {
    if (entry.kind !== "detail") return { entry, index, at: index, side: 0, boundary: 0, time: 0 };
    if (entry.detail.scope === "message" && entry.detail.ref) {
      const anchor = anchors.get(entry.detail.ref);
      if (!anchor) return { entry, index, at: Infinity, side: 0, boundary: 0, time: 0 };
      const hasBlock = anchor.last !== -Infinity;
      return { entry, index, at: hasBlock ? anchor.last : anchor.first, side: hasBlock ? 1 : -1, boundary: anchor.index * 2 + 1, time: 0 };
    }
    const time = entry.timestamp ?? Infinity;
    const anchor = timeline.find(message => time <= message.timestamp);
    return { entry, index, at: anchor?.first ?? Infinity, side: anchor ? -1 : 1, boundary: anchor ? anchor.index * 2 : 0, time };
  });
  // History pages have independent order values. The supplied sequence is the non-detail order.
  return placed.sort((a, b) => a.at - b.at || a.side - b.side || a.boundary - b.boundary
    || a.time - b.time || a.index - b.index).map(({ entry }) => entry);
}

function nextOrder(entries: readonly AgentSessionProcessEntry[], seq: number) {
  return entries.reduce((next, entry) => Math.max(next, entry.order + 1), seq);
}

function updateMessageProcess(
  entries: AgentSessionProcessEntry[], runId: string, messageId: string,
  parts: Iterable<[number, AssistantMessage["content"][number]]>, settled: boolean, answerMessageId: string | null, seq: number,
) {
  let current = entries;
  const existingKeys = new Set(entries.map(entry => entry.key));
  const projected = new Map<string, AgentSessionProcessEntry>();
  let order = nextOrder(entries, seq);
  for (const [index, part] of parts) {
    if (part.type === "toolPreparing" || part.type === "toolCall") {
      const at = current.findIndex(entry => entry.kind === "toolPreparing" && entry.messageId === messageId && entry.contentIndex === index);
      if (part.type === "toolPreparing") {
        if (at < 0) current = [...current, { key: `tool-block:${messageId}:${index}`, kind: "toolPreparing", runId,
          messageId, contentIndex: index, order: order++ }];
      } else {
        const byId = current.findIndex(entry => entry.kind === "tool" && entry.toolCallId === part.id);
        const known = current[byId];
        if (at >= 0 || byId < 0) {
          const named: Extract<AgentSessionProcessEntry, { kind: "tool" }> = {
            kind: "tool", key: `tool:${part.id}`, runId, toolCallId: part.id, toolName: part.name,
            skill: part.skill, text: part.text, activity: part.activity, input: part.input,
            status: known?.kind === "tool" ? known.status : "running",
            output: known?.kind === "tool" ? known.output : "", order: at >= 0 ? current[at]!.order : order++,
          };
          current = at < 0 ? [...current, named] : current.flatMap((entry, pos) =>
            pos === at ? [named] : pos === byId ? [] : [entry]);
        } else if (settled && known?.kind === "tool") {
          // A cut can already identify the call while the runtime is still assembling its arguments.
          current = current.slice();
          current[byId] = { ...known, toolName: part.name, activity: part.activity, skill: part.skill,
            text: part.text, input: part.input };
        }
      }
      continue;
    }
    const entry = sessionMessageProcessPart(runId, messageId, index, part, settled, answerMessageId, order);
    if (entry) {
      projected.set(entry.key, entry);
      if (!existingKeys.has(entry.key)) {
        current = [...current, entry];
        order++;
      }
    }
  }
  const next: AgentSessionProcessEntry[] = [];
  for (const entry of current) {
    if ((entry.kind !== "thinking" && entry.kind !== "note") || entry.messageId !== messageId) {
      next.push(entry);
      continue;
    }
    const replacement = projected.get(entry.key);
    if (replacement) {
      next.push({ ...replacement, order: entry.order });
    }
  }
  return next;
}

function mergeProcess(
  entries: AgentSessionProcessEntry[], event: ProcessEvent, seq: number, history: readonly AgentSessionProcessEntry[],
) {
  const change = event.entry;
  const index = entries.findIndex(entry => change.kind === "tool"
    ? entry.kind === "tool" && entry.toolCallId === change.toolCallId
    : change.kind === "input" ? entry.kind === "input" && entry.messageId === change.messageId
    : entry.kind === "detail" && entry.detail.key === change.detail.key);
  const previous = entries[index];
  // An update has no new position of its own in the list. A snapshot's ordering wins over a later frame.
  const order = previous?.order ?? nextOrder(entries, seq);
  let entry: AgentSessionProcessEntry;
  if (event.type === "process_started") {
    entry = { ...event.entry, order, output: previous?.kind === "tool" ? previous.output : "" };
  } else if (event.entry.kind === "detail") {
    const { timestamp, ...detail } = event.entry;
    const first = previous ?? history.find(entry => entry.key === detail.key);
    const firstTimestamp = first?.kind === "detail" ? first.timestamp : timestamp;
    entry = { ...detail, order: first?.order ?? order, ...(firstTimestamp !== undefined && { timestamp: firstTimestamp }) };
  } else if (event.entry.kind === "input") {
    entry = { ...event.entry, order };
  } else {
    if (previous?.kind !== "tool") throw new Error("Session tool update has no initial process entry");
    const patch = event.entry;
    entry = { ...previous, key: patch.key, status: patch.status, order,
      toolName: patch.toolName ?? previous.toolName, activity: patch.activity ?? previous.activity,
      text: patch.text ?? previous.text, skill: patch.skill === undefined ? previous.skill : patch.skill,
      input: patch.input ?? previous.input, output: patch.output ?? previous.output };
  }
  const next = entries.slice();
  if (index < 0) next.push(entry);
  else next[index] = entry;
  return next;
}

interface SessionReader<Snapshot, Item> {
  readonly value: Snapshot;
  apply(item: Item): Snapshot;
}

interface ReplyReader extends SessionReader<AgentSessionReplyValue, AgentSessionReplyItem> {
  /** Refresh from a paged history cut. A snapshot delivered to apply covers the whole run. */
  applyHistoryCut(cut: AgentSessionRunSnapshotValue): AgentSessionReplyValue;
  mergeHistory(messages: readonly AgentSessionMessageRecord[], process: readonly AgentSessionProcessEntry[]): AgentSessionReplyValue;
}

/** Each task card consumes only its child run's display projection. */
export function createAgentSessionReadState(initial: AgentSessionTaskProcessSnapshot & { pendingQuestions?: never }):
  SessionReader<AgentSessionTaskProcessSnapshot, AgentSessionTaskProcessItem>;
/** Start at the history cut. Keep this reader when an observation reopens at its last consumed cursor. */
// eslint-disable-next-line no-redeclare -- TypeScript overload; one runtime implementation.
export function createAgentSessionReadState(initial: AgentSessionRunSnapshotValue, historyMessages?: readonly AgentSessionMessageRecord[]):
  ReplyReader;
// eslint-disable-next-line no-redeclare -- TypeScript overload; one runtime implementation.
export function createAgentSessionReadState(
  initial: AgentSessionRunSnapshotValue | AgentSessionTaskProcessSnapshot,
  historyMessages: readonly AgentSessionMessageRecord[] = [],
): SessionReader<AgentSessionReplyValue | AgentSessionTaskProcessSnapshot, AgentSessionReplyItem | AgentSessionTaskProcessItem> {
  const history = new Map(historyMessages.map(row => [row.id, row]));
  const settled = new Map<string, AgentSessionMessageRecord>();
  let hasFullReplySnapshot = false;
  let historyProcess: readonly AgentSessionProcessEntry[] = [];
  function replyUsage(run: AgentSessionRunValue) {
    const messages = hasFullReplySnapshot ? [...settled.values()] : [...history.values(), ...settled.values()];
    return agentSessionRunUsage(run, messages);
  }
  function fromSnapshot(cut: AgentSessionRunSnapshotValue | AgentSessionTaskProcessSnapshot): AgentSessionReplyValue | AgentSessionTaskProcessSnapshot {
    if (!("pendingQuestions" in cut)) return { ...cut, messages: orderedSessionRecords(cut.messages) };
    for (const row of cut.messages) settled.set(row.id, row);
    return { ...cut, messages: orderedSessionRecords(cut.messages),
      run: { ...cut.run, usage: replyUsage(cut.run) } };
  }
  let value = fromSnapshot(initial);
  function displayProcess() {
    const records = new Map(history);
    for (const row of value.messages) records.set(row.id, row);
    const live = value.run.process;
    const liveKeys = new Set(live.map(entry => entry.key));
    const prefix = historyProcess.filter(entry => !liveKeys.has(entry.key)
      && (entry.kind !== "note" || entry.messageId !== value.run.answerMessageId));
    return orderAgentSessionProcess([...prefix, ...live], [...records.values()], value.pendingMessages);
  }
  function display(process = displayProcess()): AgentSessionReplyValue | AgentSessionTaskProcessSnapshot {
    const snapshot = { ...value };
    snapshot.run = { ...snapshot.run, process };
    return snapshot;
  }
  let displayed = display();
  function mergeHistory(messages: readonly AgentSessionMessageRecord[], process: readonly AgentSessionProcessEntry[]) {
    for (const row of messages) {
      if (row.runId === value.run.id) history.set(row.id, row);
    }
    historyProcess = process.filter(entry => entry.runId === value.run.id);
    if ("pendingQuestions" in value && !hasFullReplySnapshot) {
      value = { ...value, run: { ...value.run, usage: replyUsage(value.run) } };
    }
    return displayed = display();
  }
  // Runtime block indices can skip content that has no public delta. Keep those indices until the full message arrives.
  const blocks = new Map<string, Map<number, AssistantMessage["content"][number]>>();
  function applySnapshot(cut: AgentSessionRunSnapshotValue | AgentSessionTaskProcessSnapshot, full: boolean) {
    if (cut.cursor.runId !== value.cursor.runId) throw new Error("Session snapshot belongs to another run");
    if (cut.cursor.streamId === value.cursor.streamId && cut.cursor.seq < value.cursor.seq) return displayed;
    blocks.clear();
    if (full && "pendingQuestions" in cut) {
      // Recovery snapshots carry all run messages, even when the stream ID stays the same.
      settled.clear();
      hasFullReplySnapshot = true;
    }
    value = fromSnapshot(cut);
    return displayed = display();
  }
  function applyHistoryCut(cut: AgentSessionRunSnapshotValue) {
    return applySnapshot(cut, false);
  }
  function apply(item: AgentSessionReplyItem | AgentSessionTaskProcessItem): AgentSessionReplyValue | AgentSessionTaskProcessSnapshot {
    if (item.type === "snapshot") return applySnapshot(item.snapshot, true);
    const { cursor, event, timestamp } = item.envelope;
    if (cursor.runId !== value.cursor.runId || cursor.streamId !== value.cursor.streamId) {
      throw new Error("Session event does not match the current run and stream");
    }
    if (cursor.seq <= value.cursor.seq) return displayed;
    const next = { ...value, cursor };
    switch (event.type) {
      case "process_started":
      case "process_changed":
        next.run = { ...value.run, process: mergeProcess(value.run.process, event, cursor.seq, historyProcess) };
        break;
      case "message_start":
        blocks.delete(event.messageId);
        if (event.message.role === "assistant") {
          next.run = { ...value.run, process: updateMessageProcess(value.run.process, cursor.runId, event.messageId,
            event.message.content.entries(), false, value.run.answerMessageId, cursor.seq) };
        }
        next.pendingMessages = [...value.pendingMessages.filter(message => message.id !== event.messageId),
          { id: event.messageId, message: event.message }];
        break;
      case "tool_preparing":
      case "message_content_changed": {
        const pending = value.pendingMessages.find(message => message.id === event.messageId);
        if (pending?.message.role !== "assistant") throw new Error("Session content update has no pending assistant message");
        const parts = blocks.get(pending.id) ?? new Map(pending.message.content.map((part, index) => [index, part]));
        const prior = parts.get(event.contentIndex);
        if (event.type === "tool_preparing") {
          if (!prior) parts.set(event.contentIndex, { type: "toolPreparing" });
        } else {
          if (prior && prior.type !== event.contentKind) throw new Error("Session content update changed its block type");
          parts.set(event.contentIndex, event.contentKind === "text"
            ? { type: "text", text: (prior?.type === "text" ? prior.text : "") + event.delta }
            : { type: "thinking", thinking: (prior?.type === "thinking" ? prior.thinking : "") + event.delta });
        }
        blocks.set(pending.id, parts);
        next.run = { ...value.run, process: updateMessageProcess(value.run.process, cursor.runId, pending.id,
          parts, false, value.run.answerMessageId, cursor.seq) };
        const content = [...parts].sort(([a], [b]) => a - b).map(([, part]) => part);
        const changed = { ...pending, message: { ...pending.message, content } };
        next.pendingMessages = value.pendingMessages.map(item => item.id === pending.id ? changed : item);
        break;
      }
      case "input_received":
      case "message_end": {
        const previous = value.messages.find(message => message.id === event.messageId);
        const message = { id: event.messageId, runId: event.type === "message_end" ? cursor.runId : previous?.runId ?? null, messageSeq: event.messageSeq,
          contextSeq: event.type === "message_end" ? event.contextSeq : previous?.contextSeq ?? null, message: event.message };
        if (event.type === "message_end" && event.message.role === "assistant") {
          next.run = { ...value.run, process: updateMessageProcess(value.run.process, cursor.runId, message.id,
            event.message.content.entries(), true, value.run.answerMessageId, cursor.seq) };
        } else if (event.type === "message_end") {
          const responseOpen = value.messages.some(row => row.runId === cursor.runId && row.message.role === "assistant")
            || value.pendingMessages.some(row => row.message.role === "assistant")
            || value.run.process.some(entry => entry.kind === "note" || entry.kind === "thinking" || entry.kind === "tool");
          const questionId = event.message.role === "notification" ? event.message.replyTo : undefined;
          const question = questionId ? value.messages.find(row => row.id === questionId)?.message : undefined;
          const input = sessionProcessInput(message, responseOpen,
            question?.role === "notification" && question.kind === "agent-question" ? question.content : undefined,
            nextOrder(value.run.process, cursor.seq));
          if (input && !value.run.process.some(entry => entry.key === input.key)) {
            next.run = { ...value.run, process: [...value.run.process, input] };
          }
        }
        next.messages = orderedSessionRecords([...value.messages.filter(row => row.id !== message.id), message]);
        if ("pendingQuestions" in next) {
          settled.set(message.id, message);
          if (event.type === "message_end" && event.message.role === "assistant") {
            next.run = { ...next.run, usage: replyUsage(next.run) };
          }
        }
        next.pendingMessages = value.pendingMessages.filter(pending => pending.id !== message.id);
        blocks.delete(message.id);
        break;
      }
      case "pending_questions_changed":
        if ("pendingQuestions" in next) next.pendingQuestions = event.pendingQuestions;
        break;
      case "usage_updated":
        if ("pendingQuestions" in next) {
          next.run = { ...next.run, usageReport: event.usage };
          next.run.usage = replyUsage(next.run);
        }
        break;
      case "artifact_registered":
        if ("artifacts" in next) next.artifacts = [...next.artifacts.filter(artifact => artifact.id !== event.artifact.id), event.artifact];
        break;
      case "run_started": next.run = { ...value.run, status: "running" }; break;
      case "agent_end":
        next.run = { ...value.run, status: event.status, stopReason: event.stopReason, answerMessageId: event.answerMessageId,
          ...("workspaceCommit" in event && { workspaceCommit: event.workspaceCommit, errorMessage: event.errorMessage, finishedAt: timestamp }),
          process: value.run.process.filter(entry => entry.kind !== "note" || entry.messageId !== event.answerMessageId)
            .map(entry => entry.kind === "tool" && entry.status === "running" ? { ...entry, status: "unknown" } : entry) };
        break;
    }
    const changedProcess = next.run.process !== value.run.process || next.messages !== value.messages
      || next.pendingMessages !== value.pendingMessages;
    value = next;
    return displayed = display(changedProcess ? undefined : displayed.run.process);
  }
  const reader = { get value() { return displayed; }, apply, applyHistoryCut, mergeHistory };
  return reader;
}
