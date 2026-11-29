import {
  decodeAgentSessionRunPosition,
  encodeAgentSessionRunPosition,
  type AgentSessionMessage,
  type AgentSessionMessageRecord,
  type AgentSessionPendingQuestion,
  type AgentSessionProcessEntry,
  type AgentSessionPublicEvent,
  type AgentSessionRunSnapshotValue,
  type AgentSessionRunValue,
  type AgentSessionUsage,
  type AgentSessionUsageCount,
} from "@ontomato/contracts/agent-session-read-values";
import type { AgentHostRunSnapshot, AgentHostSessionHistory } from "@ontomato/contracts/agent-host";
import type { RuntimeCursor, RuntimeEventEnvelope, RuntimeUsageUpdate } from "@ontomato/contracts/agent-runtime-events";
import type { RuntimeMessage } from "@ontomato/contracts/agent-runtime-messages";
import type { RuntimeMessageRecord } from "@ontomato/contracts/agent-runtime";
import type { RuntimeRunDetail } from "@ontomato/contracts/agent-runtime-details";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { sessionHistoryQuerySchema } from "@ontomato/contracts/session-history";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { publicFrame, publicSnapshot } from "../../platform/agent-runtime/projection";
import { HttpError } from "../../utils/errors";
import type { ProductOwner } from "../product-governance/service-authentication";
import {
  continuousErrorResponse,
  type RegisteredContinuousReadSink,
  type RegisteredDataReadContext,
} from "../product-panels/registered-data-read";
import { assistantStore } from "./store";

type RuntimeToolExecution = AgentHostRunSnapshot["toolExecutions"][number];
type RuntimeRunPresentation = {
  details?: Array<{ detail: RuntimeRunDetail; timestamp: number }>;
  usageUpdate?: RuntimeUsageUpdate | null;
};
type RuntimeRunLike = Pick<AgentHostRunSnapshot["run"], "id" | "status" | "stopReason" | "errorMessage" | "answerMessageId" | "workspaceCommit" | "createdAt" | "finishedAt"> & RuntimeRunPresentation;

function textOf(content: string | Array<{ type: string; text?: string }>): string {
  return typeof content === "string" ? content : content.map(part => part.type === "text" ? part.text ?? "" : "").join("");
}


function toolInputText(args: Record<string, RuntimeJsonValue>): string {
  return JSON.stringify(args, null, 2);
}

function toolSummary(args: Record<string, RuntimeJsonValue>): string {
  for (const key of ["command", "path", "file_path", "query", "url"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0]!;
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0]!;
  }
  return "";
}

function skillOfCommand(command: string): string | null {
  return /(?:^|[\s"'=/])skills\/([A-Za-z0-9][A-Za-z0-9._-]*)\//.exec(command)?.[1] ?? null;
}

function toolSkill(toolName: string, args: Record<string, RuntimeJsonValue>): string | null {
  return toolName === "bash" && typeof args.command === "string" ? skillOfCommand(args.command) : null;
}

type ToolActivity = "read" | "write" | "edit" | "run" | "skill" | "other" | "schema" | "values" | "query" | "knowledge" | "dataset" | "compute";
const SCRIPT_PATH = String.raw`(?:"[^"]*?|'[^']*?|[^\s"';&|]*?)`;
const NODE_SCRIPT = String.raw`\bnode\s+${SCRIPT_PATH}`;
const ANALYST_COMMAND = new RegExp(String.raw`${NODE_SCRIPT}ontomato\.mjs["']?\s+([\w-]+)`);
const DATASET_COMMAND = new RegExp(String.raw`${NODE_SCRIPT}dataset\.mjs\b`);
const SKILL_SCRIPT_RUN = new RegExp(String.raw`\b(?:node|python3?|bash|sh)\s+${SCRIPT_PATH}skills/[A-Za-z0-9][A-Za-z0-9._-]*/`);
const ANALYST_ACTIVITY: Record<string, ToolActivity> = {
  ask: "skill",
  "execute-dsl": "query",
  "distinct-values": "values",
  overview: "schema",
  schema: "schema",
  relationships: "schema",
  "dsl-reference": "schema",
  "dataset-desc": "schema",
  metrics: "knowledge",
  knowledge: "knowledge",
};

function toolActivity(toolName: string, skill: string | null, args: Record<string, RuntimeJsonValue>): ToolActivity {
  if (toolName === "read" || toolName === "write" || toolName === "edit") return toolName;
  if (toolName !== "bash") return "other";
  const command = typeof args.command === "string" ? args.command : "";
  const analyst = ANALYST_COMMAND.exec(command)?.[1];
  if (analyst) return ANALYST_ACTIVITY[analyst] ?? "skill";
  if (DATASET_COMMAND.test(command)) return "dataset";
  if (/\bpython3?\s+[\w./-]+\.py\b/.test(command)) return "compute";
  return skill && SKILL_SCRIPT_RUN.test(command) ? "skill" : "run";
}

function projectMessage(message: RuntimeMessage): AgentSessionMessage | null {
  switch (message.role) {
    case "user":
      return {
        role: "user",
        content: typeof message.content === "string"
          ? message.content
          : message.content.map(part => part.type === "text"
            ? { type: "text" as const, text: part.text }
            : { type: "image" as const, data: part.data, mimeType: part.mimeType }),
        timestamp: message.timestamp,
      };
    case "assistant":
      return {
        role: "assistant",
        content: message.content.map(part => {
          if (part.type === "text") return { type: "text" as const, text: part.text };
          if (part.type === "thinking") return { type: "thinking" as const, thinking: part.thinking };
          return { type: "toolCall" as const, id: part.id, name: part.name, input: toolInputText(part.arguments) };
        }),
        ...(message.phase !== undefined ? { phase: message.phase } : {}),
        stopReason: message.stopReason,
        ...(message.errorMessage !== undefined ? { errorMessage: message.errorMessage } : {}),
        timestamp: message.timestamp,
        ...(message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
      };
    case "notification":
      return {
        role: "notification",
        kind: message.kind,
        source: message.source,
        ...(message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
        ...(message.selectedOption !== undefined ? { selectedOption: message.selectedOption } : {}),
        ...(message.answerId !== undefined ? { answerId: message.answerId } : {}),
        ...(message.defaultAssumption !== undefined ? { defaultAssumption: message.defaultAssumption } : {}),
        ...(message.options !== undefined ? { options: message.options } : {}),
        ...(message.outcome !== undefined ? { outcome: message.outcome } : {}),
        content: message.content,
        timestamp: message.timestamp,
      };
    default:
      return null;
  }
}

function projectRecord(record: RuntimeMessageRecord): AgentSessionMessageRecord | null {
  const message = projectMessage(record.message);
  return message ? {
    id: record.id,
    runId: record.runId,
    messageSeq: record.messageSeq,
    contextSeq: record.contextSeq,
    message,
  } : null;
}

function projectQuestion(question: AgentHostRunSnapshot["pendingQuestions"][number]): AgentSessionPendingQuestion {
  return {
    requestId: question.requestId,
    source: question.source,
    message: question.message,
    defaultAssumption: question.defaultAssumption,
    ...(question.options !== undefined ? { options: question.options } : {}),
  };
}

function usageHasTokens(counts: AgentSessionUsageCount): boolean {
  return Boolean(counts.input || counts.output || counts.cacheRead || counts.cacheWrite || counts.reasoning || counts.totalTokens);
}

function sameUsageCounts(a: AgentSessionUsageCount, b: AgentSessionUsageCount): boolean {
  return a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite
    && (a.reasoning ?? 0) === (b.reasoning ?? 0) && a.totalTokens === b.totalTokens;
}

function usageTotal(counts: AgentSessionUsageCount): number {
  return counts.totalTokens || (counts.input + counts.output + counts.cacheRead + counts.cacheWrite + (counts.reasoning ?? 0));
}

function countOf(usage: {
  input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number; totalTokens: number;
}): AgentSessionUsageCount {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
    totalTokens: usage.totalTokens,
  };
}

function projectUsageUpdate(update: RuntimeUsageUpdate): AgentSessionUsage | undefined {
  const counts = countOf(update.total ?? update.last);
  if (!usageHasTokens(counts)) return undefined;
  const last = countOf(update.last);
  return update.total && usageHasTokens(last) && !sameUsageCounts(counts, last)
    ? { counts, lastCallTokens: usageTotal(last) }
    : { counts };
}

function projectUsageFromMessages(runId: string, records: readonly RuntimeMessageRecord[]): AgentSessionUsage | undefined {
  let found = false;
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 };
  let hasReasoning = false;
  for (const record of records) {
    if (record.runId !== runId || record.messageSeq === null || record.message.role !== "assistant" || !record.message.usage) continue;
    const usage = record.message.usage;
    if (!usageHasTokens(countOf(usage))) continue;
    found = true;
    counts.input += usage.input;
    counts.output += usage.output;
    counts.cacheRead += usage.cacheRead;
    counts.cacheWrite += usage.cacheWrite;
    counts.totalTokens += usage.totalTokens;
    if (usage.reasoning !== undefined) {
      hasReasoning = true;
      counts.reasoning += usage.reasoning;
    }
  }
  if (!found) return undefined;
  return { counts: { ...counts, ...(hasReasoning ? { reasoning: counts.reasoning } : {}) } };
}

function projectUsage(runId: string, records: readonly RuntimeMessageRecord[], presentation: RuntimeRunPresentation): AgentSessionUsage | undefined {
  return presentation.usageUpdate ? projectUsageUpdate(presentation.usageUpdate) : projectUsageFromMessages(runId, records);
}

function toolStatusOf(status: RuntimeToolExecution["status"]): "running" | "completed" | "failed" | "unknown" {
  return status === "running" ? "running" : status === "failed" ? "failed" : status === "unknown" ? "unknown" : "completed";
}

function toolResultOutput(result: RuntimeToolExecution["result"]): string {
  return result ? result.content.map(part => part.type === "text" ? part.text : "").join("") : "";
}

function toolIdentity(runId: string, toolCallId: string) {
  return { kind: "tool" as const, key: `tool:${toolCallId}`, runId, toolCallId };
}

function toolDisplay(toolName: string, args: Record<string, RuntimeJsonValue>) {
  const skill = toolSkill(toolName, args);
  return { toolName, activity: toolActivity(toolName, skill, args), skill, text: toolSummary(args), input: toolInputText(args) };
}

function toolEntry(
  runId: string,
  order: number,
  toolCallId: string,
  toolName: string,
  args: Record<string, RuntimeJsonValue>,
  status: "running" | "completed" | "failed" | "unknown",
  output: string,
): Extract<AgentSessionProcessEntry, { kind: "tool" }> {
  return { ...toolIdentity(runId, toolCallId), ...toolDisplay(toolName, args), order, status, output };
}

function projectProcess(
  runId: string,
  answerMessageId: string | null,
  records: readonly RuntimeMessageRecord[],
  pendingMessages: readonly { id: string; message: RuntimeMessage }[],
  toolExecutions: readonly RuntimeToolExecution[],
  details: RuntimeRunPresentation["details"] = [],
): AgentSessionProcessEntry[] {
  const entries: AgentSessionProcessEntry[] = [];
  let order = 0;
  const push = (entry: AgentSessionProcessEntry) => {
    entries.push(entry);
    order += 1;
  };
  const executionById = new Map(toolExecutions.map(execution => [execution.toolCallId, execution]));
  const resultById = new Map<string, { output: string; isError: boolean; outcome?: string }>();
  for (const record of records) {
    if (record.message.role !== "toolResult") continue;
    resultById.set(record.message.toolCallId, {
      output: textOf(record.message.content),
      isError: record.message.isError,
      ...(record.message.outcome !== undefined ? { outcome: record.message.outcome } : {}),
    });
  }
  const pushTool = (part: { id: string; name: string; arguments: Record<string, RuntimeJsonValue> }, settled: boolean) => {
    const execution = part.id ? executionById.get(part.id) : undefined;
    const result = part.id ? resultById.get(part.id) : undefined;
    const args = execution?.args ?? part.arguments;
    const status = execution
      ? toolStatusOf(execution.status)
      : result
        ? result.outcome === "unknown" ? "unknown" : result.outcome === "failure" || result.isError ? "failed" : "completed"
        : settled ? "unknown" : "running";
    push(toolEntry(runId, order, part.id, execution?.toolName ?? part.name, args, status,
      execution ? toolResultOutput(execution.result) : result?.output ?? ""));
  };
  const messageText = (message: RuntimeMessage) => message.role === "user" || message.role === "notification" ? textOf(message.content) : "";
  for (const record of records) {
    if (record.runId !== runId) continue;
    const message = record.message;
    const userAnswer = message.role === "notification" && message.kind === "agent-answer" && "kind" in message.source && message.source.kind === "user";
    if ((message.role === "user" || userAnswer) && record.contextSeq !== null) {
      const question = message.role === "notification" && message.replyTo
        ? records.find(candidate => candidate.id === message.replyTo)?.message
        : undefined;
      push({
        key: `input:${record.id}`,
        runId,
        order,
        kind: "input",
        messageId: record.id,
        text: messageText(message),
        ...(message.role === "notification" && message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
        ...(question?.role === "notification" && question.kind === "agent-question" ? { question: question.content } : {}),
      });
      continue;
    }
    if (message.role !== "assistant") continue;
    const answer = record.id === answerMessageId;
    message.content.forEach((part, index) => {
      if (part.type === "text") {
        if (!part.text || answer) return;
        push({ key: `note:${record.id}:${index}`, runId, order, kind: "note", messageId: record.id, text: part.text, final: true });
      } else if (part.type === "thinking") {
        if (!part.thinking.trim()) return;
        push({ key: `thinking:${record.id}:${index}`, runId, order, kind: "thinking", messageId: record.id, text: part.thinking, status: "done" });
      } else if (part.type === "toolCall") {
        pushTool(part, true);
      }
    });
  }
  for (const pending of pendingMessages) {
    if (pending.message.role !== "assistant") continue;
    pending.message.content.forEach((part, index) => {
      if (part.type === "text" && part.text) {
        push({ key: `note:${pending.id}:${index}`, runId, order, kind: "note", messageId: pending.id, text: part.text, final: false });
      } else if (part.type === "thinking") {
        push({ key: `thinking:${pending.id}:${index}`, runId, order, kind: "thinking", messageId: pending.id, text: part.thinking, status: "streaming" });
      } else if (part.type === "toolCall") {
        pushTool(part, false);
      }
    });
  }
  const represented = new Set(entries.filter(entry => entry.kind === "tool").map(entry => entry.toolCallId));
  for (const execution of toolExecutions) {
    if (represented.has(execution.toolCallId)) continue;
    push(toolEntry(runId, order, execution.toolCallId, execution.toolName, execution.args, toolStatusOf(execution.status), toolResultOutput(execution.result)));
  }
  for (const entry of details ?? []) {
    push({
      key: `detail:${runId}:${entry.detail.key}`,
      runId,
      order,
      kind: "detail",
      detail: entry.detail,
    });
  }
  return entries;
}

function projectRun(
  run: RuntimeRunLike,
  records: readonly RuntimeMessageRecord[],
  pendingMessages: readonly { id: string; message: RuntimeMessage }[],
  toolExecutions: readonly RuntimeToolExecution[],
): AgentSessionRunValue {
  const usage = projectUsage(run.id, records, run);
  return {
    id: run.id,
    status: run.status,
    stopReason: run.stopReason,
    errorMessage: run.errorMessage,
    answerMessageId: run.answerMessageId,
    workspaceCommit: run.workspaceCommit,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    ...(usage ? { usage } : {}),
    process: projectProcess(run.id, run.answerMessageId, records, pendingMessages, toolExecutions, run.details),
  };
}

function projectSnapshot(snapshot: AgentHostRunSnapshot, processRecords: readonly RuntimeMessageRecord[] = snapshot.messages): AgentSessionRunSnapshotValue {
  const messages = snapshot.messages.map(projectRecord).filter((record): record is AgentSessionMessageRecord => record !== null);
  const pendingMessages = snapshot.pendingMessages
    .map(entry => ({ id: entry.id, message: projectMessage(entry.message) }))
    .filter((entry): entry is { id: string; message: AgentSessionMessage } => entry.message !== null);
  return {
    run: projectRun(snapshot.run, processRecords, snapshot.pendingMessages, snapshot.toolExecutions),
    cursor: snapshot.cursor,
    messages,
    pendingQuestions: snapshot.pendingQuestions.map(projectQuestion),
    pendingMessages,
    artifacts: snapshot.artifacts,
  };
}

function projectHistory(page: AgentHostSessionHistory) {
  const latestRun = page.latestRun ? projectSnapshot(page.latestRun, page.messages) : null;
  return {
    session: page.session,
    messages: page.messages.map(projectRecord).filter((record): record is AgentSessionMessageRecord => record !== null),
    pendingQuestions: page.pendingQuestions.map(projectQuestion),
    runs: page.runs.map(run => projectRun(run, page.messages, [], [])),
    latestRun,
    page: page.page,
  };
}

function projectEvent(envelope: RuntimeEventEnvelope): AgentSessionPublicEvent | null {
  const event = envelope.event;
  switch (event.type) {
    case "agent_start":
      return { type: "run_started" };
    case "input_received": {
      const message = projectMessage(event.message);
      return message ? { type: "input_received", messageId: event.messageId, messageSeq: event.messageSeq, message } : null;
    }
    case "message_start": {
      const message = projectMessage(event.message);
      return message ? { type: "message_start", messageId: event.messageId, message } : null;
    }
    case "message_update": {
      const change = event.assistantMessageEvent;
      if (change.type !== "text_delta" && change.type !== "thinking_delta") return null;
      return {
        type: "message_content_changed",
        messageId: event.messageId,
        contentIndex: change.contentIndex,
        contentKind: change.type === "text_delta" ? "text" : "thinking",
        delta: change.delta,
      };
    }
    case "message_end": {
      const message = projectMessage(event.message);
      return message ? {
        type: "message_end",
        messageId: event.messageId,
        messageSeq: event.messageSeq,
        contextSeq: event.contextSeq,
        message,
      } : null;
    }
    case "pending_questions_changed":
      return { type: "pending_questions_changed", pendingQuestions: event.pendingQuestions.map(projectQuestion) };
    case "artifact_registered":
      return { type: "artifact_registered", artifact: event.artifact };
    case "usage_updated": {
      const usage = projectUsageUpdate(event.usage);
      return usage ? { type: "usage_updated", usage } : null;
    }
    case "tool_execution_start":
      return { type: "process_started", entry: {
        ...toolIdentity(envelope.cursor.runId, event.toolCallId), ...toolDisplay(event.toolName, event.args), status: "running",
      } };
    case "tool_execution_update":
      return { type: "process_changed", entry: {
        ...toolIdentity(envelope.cursor.runId, event.toolCallId), ...toolDisplay(event.toolName, event.args),
        status: "running", output: event.partialResult.text,
      } };
    case "tool_execution_end":
      return { type: "process_changed", entry: {
        ...toolIdentity(envelope.cursor.runId, event.toolCallId), toolName: event.toolName,
        status: event.outcome === "unknown" ? "unknown" : event.outcome === "failure" || event.isError ? "failed" : "completed",
        output: textOf(event.result.content),
      } };
    case "run_detail":
      return {
        type: "process_changed",
        entry: {
          key: `detail:${envelope.cursor.runId}:${event.detail.key}`,
          runId: envelope.cursor.runId,
          kind: "detail",
          detail: event.detail,
        },
      };
    case "agent_end":
      return {
        type: "agent_end",
        status: event.status,
        stopReason: event.stopReason,
        errorMessage: event.errorMessage,
        answerMessageId: event.answerMessageId,
        workspaceCommit: event.workspaceCommit,
      };
    default:
      return null;
  }
}

/** Read one authorized history page through the same service and public projection as the formal session host. */
export async function readAgentSessionHistory(
  owner: ProductOwner,
  sessionId: string,
  params: Record<string, unknown>,
) {
  const query = sessionHistoryQuerySchema.parse({
    ...(params.before !== undefined ? { before: params.before } : {}),
  });
  const { assistantService } = await import("./service");
  return projectHistory(await assistantService.history(sessionId, owner, query));
}

/** Admission is session ownership; the run named by each position is tied to that session when the source opens. */
export async function admitAgentSessionReply(context: RegisteredDataReadContext) {
  const sessionId = context.selection.primaryKey;
  if (!sessionId) throw new HttpError(400, "Select an agent session before observing its reply", "PANEL_SELECTION_REQUIRED");
  await assistantStore.session(sessionId, context.owner);
}

function requiredRunPosition(position: string | number | undefined): RuntimeCursor {
  if (position === undefined) {
    throw new HttpError(400, "Agent session reply delivery requires the position supplied by its history snapshot", "AGENT_SESSION_RUN_POSITION_REQUIRED");
  }
  if (typeof position !== "string") {
    throw new HttpError(400, "Agent session reply position is invalid", "AGENT_SESSION_RUN_POSITION_INVALID");
  }
  try {
    return decodeAgentSessionRunPosition(position);
  } catch {
    throw new HttpError(400, "Agent session reply position is invalid", "AGENT_SESSION_RUN_POSITION_INVALID");
  }
}

async function deliverRun(
  client: RuntimeClient,
  initial: RuntimeCursor,
  sink: RegisteredContinuousReadSink,
  signal: AbortSignal,
) {
  let current = initial;
  for (;;) {
    let snapshotRequired = false;
    await client.stream(current, async raw => {
      const frame = publicFrame(raw);
      if (!frame) return;
      if (frame.type === "snapshot_required") {
        snapshotRequired = true;
        return;
      }
      const event = projectEvent(frame.envelope);
      if (!event) return;
      current = frame.envelope.cursor;
      sink.append([{ type: "event", envelope: { ...frame.envelope, event } }], encodeAgentSessionRunPosition(current));
    }, signal);
    if (!snapshotRequired || signal.aborted) return;

    // The runtime ended this stream at snapshot_required. Replace the volatile cut, then subscribe after its cursor.
    const runtimeSnapshot = publicSnapshot(await client.run(initial.runId));
    const snapshot = projectSnapshot(runtimeSnapshot);
    if (signal.aborted) return;
    current = snapshot.cursor;
    sink.append([{ type: "snapshot", snapshot }], encodeAgentSessionRunPosition(current));
  }
}

/** Open the runtime stream exactly at the consumer's last acknowledged runtime cursor; no workbench sequence is added. */
export async function openAgentSessionReply(
  context: RegisteredDataReadContext,
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  const sessionId = context.selection.primaryKey;
  if (!sessionId) throw new HttpError(400, "Select an agent session before observing its reply", "PANEL_SELECTION_REQUIRED");
  const cursor = requiredRunPosition(position ?? context.params.position as string | number | undefined);
  const { assistantService } = await import("./service");
  await assistantService.ownRun(sessionId, cursor.runId, context.owner);

  const client = new RuntimeClient(context.owner.domainId, undefined, context.owner.userId);
  const controller = new AbortController();
  void deliverRun(client, cursor, sink, controller.signal).catch(error => {
    if (!controller.signal.aborted) sink.end(continuousErrorResponse(error));
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    controller.abort();
  };
}
