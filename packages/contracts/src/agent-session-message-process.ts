import type {
  AgentSessionMessage,
  AgentSessionMessageRecord,
  AgentSessionProcessEntry,
} from "./agent-session-read-values";

type ProcessText = Extract<AgentSessionProcessEntry, { kind: "note" | "thinking" }>;
type TextPart = Extract<Extract<AgentSessionMessage, { role: "assistant" }>["content"][number], { type: "text" | "thinking" }>;

/** Project the same message block in a history cut or after consuming a live change. */
export function sessionMessageProcessPart(
  runId: string, messageId: string, index: number, part: TextPart, settled: boolean, answerMessageId: string | null, order: number,
): ProcessText | undefined {
  if (part.type === "text") {
    if (!part.text || messageId === answerMessageId) return;
    return { kind: "note", key: `note:${messageId}:${index}`, runId, messageId, order, text: part.text, final: settled };
  }
  if (settled && !part.thinking.trim()) return;
  return { kind: "thinking", key: `thinking:${messageId}:${index}`, runId, messageId, order,
    text: part.thinking, status: settled ? "done" : "streaming" };
}

/** A user input joins the process only once an assistant response exists and the runtime has consumed the input. */
export function sessionProcessInput(
  record: AgentSessionMessageRecord, responseOpen: boolean, questionText: string | undefined, order: number,
): Extract<AgentSessionProcessEntry, { kind: "input" }> | undefined {
  if (!responseOpen || record.runId === null || record.contextSeq === null) return;
  const message = record.message;
  const answer = message.role === "notification" && message.kind === "agent-answer"
    && "kind" in message.source && message.source.kind === "user";
  if (message.role !== "user" && !answer) return;
  const text = typeof message.content === "string" ? message.content
    : message.content.map(part => part.type === "text" ? part.text : "").join("");
  return { key: `input:${record.id}`, kind: "input", runId: record.runId, messageId: record.id, text, order,
    ...(answer && message.replyTo !== undefined && { replyTo: message.replyTo }),
    ...(answer && questionText !== undefined && { question: questionText }) };
}

/** Consumed messages follow model order. Unconsumed records stay after all consumed records that arrived before them. */
export function orderedSessionRecords<T extends { messageSeq: number; contextSeq: number | null }>(records: readonly T[]): T[] {
  const consumed = records.filter(row => row.contextSeq !== null).sort((a, b) => a.contextSeq! - b.contextSeq!);
  const received = records.filter(row => row.contextSeq === null).sort((a, b) => a.messageSeq - b.messageSeq);
  const receiptOrder = consumed.map((row, index) => ({ seq: row.messageSeq, index })).sort((a, b) => a.seq - b.seq);
  const after = new Map<number, T[]>();
  let cursor = 0;
  let anchor = -1;
  for (const row of received) {
    while (cursor < receiptOrder.length && receiptOrder[cursor]!.seq < row.messageSeq) {
      anchor = Math.max(anchor, receiptOrder[cursor++]!.index);
    }
    const group = after.get(anchor);
    if (group) group.push(row);
    else after.set(anchor, [row]);
  }
  return [...(after.get(-1) ?? []), ...consumed.flatMap((row, index) => [row, ...(after.get(index) ?? [])])];
}
