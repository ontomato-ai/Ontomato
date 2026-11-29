import { orderedSessionRecords } from "@ontomato/contracts/agent-session-message-process";
import type {
  AgentSessionMessageRecord,
  AgentSessionProcessDetail,
  AgentSessionRunSnapshotValue,
  AgentSessionTaskProcessSnapshot,
  AgentSessionUsage,
} from "@ontomato/contracts/agent-session-read-values";
import type { AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import type { RuntimeStopReason } from "@ontomato/contracts/agent-runtime-values";
import type { ProcessStepView, RegisteredConversation, RegisteredConversationRun } from "./types";

type RegisteredTask = Extract<AgentSessionTaskSnapshot["tasks"][number], { kind: "agent" }>;
export type TaskCardView = RegisteredTask;
type RegisteredQualityTask = Extract<AgentSessionTaskSnapshot["tasks"][number], { kind: "quality" }>;

/**
 * One piece of a response's process: the agent's text that is not its answer, consecutive thinking and tool steps, a
 * generic engine process entry, or a task the reply delegated, placed after the work that started it.
 */
export type ProcessBlock =
  | { kind: "note"; key: string; text: string; final: boolean; runId: string }
  | { kind: "steps"; key: string; steps: ProcessStepView[]; active: boolean }
  | { kind: "input"; key: string; messageId: string; text: string; source: "user"; replyTo?: string; question?: string; runId: string; final: true }
  | { kind: "task"; key: string; task: TaskCardView }
  | { kind: "detail"; key: string; detail: AgentSessionProcessDetail };

/** Engine-neutral token usage reported for one response: either a standalone usage update or summed assistant messages. */
export type ResponseUsage = AgentSessionUsage;

/** Another party's review of the reply's data: one quality check of the datasets the reply cited from one retrieval. */
export interface ResponseReview {
  task: Pick<RegisteredQualityTask, "id" | "status" | "error">;
  result: RegisteredQualityTask["result"];
  /** The checked datasets, by the titles their delivery gave them. */
  datasets: { id: string; title: string }[];
}

export interface UserItem {
  kind: "user";
  key: string;
  text: string;
  /** The reader answered one of the agents' questions with it. */
  answer: boolean;
  /** The question this message answers, when the question it names is in the conversation. */
  question?: string;
  /** Accepted by the runtime and queued until the previous turn finishes. */
  queued?: boolean;
}

export interface ResponseItem {
  kind: "response";
  key: string;
  runId: string;
  workspaceCommit: string | null;
  /** Everything the run did except its answer's text, in order; it streams here while the run is active. */
  process: ProcessBlock[];
  running: boolean;
  /** Present once the run stopped; rendering decides how each PI reason is shown. */
  end: { stopReason: RuntimeStopReason | null; errorMessage: string | null } | null;
  /** The message the runtime named as the run's answer: the body, and the copy, feedback and action target. */
  answerMessageId: string | null;
  answerText: string;
  /** Quality reviews of the data this reply's answer cited; shown after the answer, never part of it. */
  reviews: ResponseReview[];
  /** Token usage reported for this run, when any non-zero count is available. */
  usage?: ResponseUsage | null;
  /** Start and stop of this run, in ms. */
  startedAt: number | null;
  finishedAt: number | null;
}

/** Notifications other than questions stay plain text in the conversation. */
export type ConversationItem = UserItem | ResponseItem | { kind: "notification"; key: string; text: string; error?: boolean };

export function userText(content: string | { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

export function usageTotal(counts: AgentSessionUsage["counts"]): number {
  return counts.totalTokens || (counts.input + counts.output + counts.cacheRead + counts.cacheWrite + (counts.reasoning ?? 0));
}

function markActiveSteps(process: ProcessBlock[], running: boolean) {
  // A step that started delegated work or received a detail stays active while it runs.
  const last = [...process].reverse().find((block) => block.kind !== "task" && block.kind !== "detail");
  if (running && last?.kind === "steps") {
    last.active = last.steps.some((step) => step.status === "running" || step.status === "streaming");
  }
}

type PendingMessage = AgentSessionRunSnapshotValue["pendingMessages"][number];
type ProcessRun = AgentSessionTaskProcessSnapshot["run"];

function registeredProcess(
  run: ProcessRun,
  messages: readonly (AgentSessionMessageRecord | PendingMessage)[],
  tasks: readonly RegisteredTask[] = [],
): ProcessBlock[] {
  const process: ProcessBlock[] = [];
  const byId = new Map(messages.map(({ id, message }) => [id, message]));
  const toolBlocks = new Map<string, { messageId: string; key: string }>();
  for (const [messageId, message] of byId) {
    if (message.role !== "assistant") continue;
    message.content.forEach((part, index) => {
      if (part.type === "toolCall") toolBlocks.set(part.id, { messageId, key: `${messageId}:${index}` });
    });
  }
  let nextTask = 0;
  function placeTasks(upTo: number) {
    while (nextTask < tasks.length) {
      const task = tasks[nextTask]!;
      if (task.createdAt !== null && Date.parse(task.createdAt) > upTo) break;
      process.push({ kind: "task", key: `task:${task.id}`, task });
      nextTask++;
    }
  }

  // The SDK supplies the display sequence. Each entry retains its original first-seen order.
  for (const entry of run.process) {
    if (entry.kind === "detail") {
      process.push({ kind: "detail", key: entry.key, detail: entry.detail });
      continue;
    }
    const toolBlock = entry.kind === "tool" ? toolBlocks.get(entry.toolCallId) : undefined;
    const messageId = entry.kind === "tool" ? toolBlock?.messageId : entry.messageId;
    const message = messageId === undefined ? undefined : byId.get(messageId);
    if (message) placeTasks(message.timestamp);
    if (entry.kind === "note") {
      process.push({ kind: "note", key: entry.key, text: entry.text, final: entry.final, runId: run.id });
      continue;
    }
    if (entry.kind === "input") {
      process.push({ kind: "input", key: entry.key, messageId: entry.messageId, text: entry.text,
        source: "user", replyTo: entry.replyTo, question: entry.question, runId: run.id, final: true });
      continue;
    }
    let group = process.at(-1);
    if (group?.kind !== "steps") {
      // The preparation and the named tool share the original message block's key when it is known.
      const key = entry.kind === "toolPreparing" ? `${entry.messageId}:${entry.contentIndex}` : toolBlock?.key ?? entry.key;
      group = { kind: "steps", key, steps: [], active: false };
      process.push(group);
    }
    if (entry.kind === "tool") {
      group.steps.push({
        kind: "tool", key: toolBlock?.key ?? entry.key, toolName: entry.toolName, activity: entry.activity,
        text: entry.text, skill: entry.skill, input: entry.input, output: entry.output, status: entry.status,
      });
    } else if (entry.kind === "thinking") {
      group.steps.push({
        kind: "thinking", key: entry.key, status: entry.status, text: entry.text,
        toolName: "", skill: null, activity: "other", output: "",
      });
    } else {
      group.steps.push({
        kind: "tool", key: `${entry.messageId}:${entry.contentIndex}`,
        status: run.status === "stopped" ? "unknown" : "streaming",
        toolName: "", skill: null, activity: "other", text: "", input: "{}", output: "",
      });
    }
  }
  placeTasks(Infinity);
  markActiveSteps(process, run.status === "running");
  return process;
}

function visibleAnswer(run: ProcessRun, messages: readonly AgentSessionMessageRecord[]) {
  const answer = messages.find((row) => row.id === run.answerMessageId);
  if (answer?.message.role !== "assistant") return null;
  return {
    id: answer.id,
    text: answer.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n\n").trim(),
  };
}

/** Task markdown uses the child run's own process and final reply. */
export function registeredTaskResponse(snapshot: AgentSessionTaskProcessSnapshot) {
  const { run, messages, pendingMessages } = snapshot;
  if (!messages.length && !pendingMessages.length && !run.process.length) return null;
  return {
    process: registeredProcess(run, [...messages, ...pendingMessages]),
    running: run.status === "running",
    answerText: visibleAnswer(run, messages)?.text ?? "",
  };
}

/** Builds the shared views from the SDK's already merged public conversation facts. */
export function registeredConversationItems(conversation: RegisteredConversation): ConversationItem[] {
  const { sessionId, messages, runs, pendingMessages } = conversation;
  const tasks = conversation.tasks?.sessionId === sessionId ? conversation.tasks : null;
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const ordered = orderedSessionRecords(messages);
  const messagesById = new Map(ordered.map(({ id, message }) => [id, message]));
  const byRun = new Map<string, AgentSessionMessageRecord[]>();
  for (const record of ordered) {
    if (record.runId === null) continue;
    const known = byRun.get(record.runId);
    if (known) known.push(record);
    else byRun.set(record.runId, [record]);
  }
  const pendingRunId = conversation.session?.latestRun?.id ?? runs.find((run) => run.status === "running")?.id;
  const queued = new Set(tasks?.queuedRuns.filter((run) => !runsById.has(run.runId)).flatMap((run) => run.inputIds));
  const inputs = new Set(runs.flatMap((run) => run.process.flatMap((entry) => entry.kind === "input" ? [entry.messageId] : [])));
  const items: ConversationItem[] = [];
  const displayed = new Set<string>();

  function addResponse(run: RegisteredConversationRun) {
    if (displayed.has(run.id)) return;
    displayed.add(run.id);
    const ownedTasks = tasks?.tasks.filter((task) => task.root.sessionId === sessionId && task.root.runId === run.id) ?? [];
    const delegated = ownedTasks.filter((task): task is RegisteredTask => task.kind === "agent" && task.parentTaskId === null);
    const reviews = ownedTasks.flatMap((task): ResponseReview[] => task.kind === "quality" ? [{
      task, result: task.result, datasets: task.checks.datasets.map(({ id, title }) => ({ id, title: title ?? id })),
    }] : []);
    const records = byRun.get(run.id) ?? [];
    const pending = run.id === pendingRunId ? pendingMessages : [];
    const answer = visibleAnswer(run, records);
    items.push({
      kind: "response", key: run.id, runId: run.id, workspaceCommit: run.workspaceCommit,
      process: registeredProcess(run, [...records, ...pending], delegated),
      running: run.status === "running",
      end: run.status === "stopped" ? { stopReason: run.stopReason, errorMessage: run.errorMessage } : null,
      answerMessageId: answer?.id ?? null,
      answerText: answer?.text ?? "",
      reviews,
      usage: run.usage,
      startedAt: Date.parse(run.createdAt),
      finishedAt: run.finishedAt === null ? null : Date.parse(run.finishedAt),
    });
  }

  for (const record of ordered) {
    const { id, message, runId } = record;
    if (message.role === "assistant") {
      const run = runId === null ? undefined : runsById.get(runId);
      if (run) addResponse(run);
      continue;
    }
    const answer = message.role === "notification" && message.kind === "agent-answer"
      && "kind" in message.source && message.source.kind === "user";
    if (message.role === "user" || answer) {
      if (!inputs.has(id)) {
        const question = answer && message.replyTo !== undefined ? messagesById.get(message.replyTo) : undefined;
        items.push({
          kind: "user", key: id, text: userText(message.content), answer,
          ...(question?.role === "notification" && question.kind === "agent-question" && { question: question.content }),
          ...(runId === null && queued.has(id) && { queued: true }),
        });
      }
    } else if (message.kind !== "agent-result" && message.kind !== "agent-question") {
      items.push({ kind: "notification", key: id, text: message.content });
    }
    for (const failure of tasks?.preparationFailures ?? []) {
      if (failure.inputId === id) {
        items.push({ kind: "notification", key: `preparation:${failure.runId}`, text: failure.error, error: true });
      }
    }
  }
  for (const run of runs) {
    if (run.process.length || (run.id === pendingRunId && pendingMessages.some(({ message }) => message.role === "assistant"))) {
      addResponse(run);
    }
  }
  return items;
}
