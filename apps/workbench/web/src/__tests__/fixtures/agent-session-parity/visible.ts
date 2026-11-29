import type {
  AgentSessionHistoryValue,
  AgentSessionPendingQuestion,
  AgentSessionProcessEntry,
  AgentSessionRunValue,
} from "@ontomato/contracts/agent-session-read-values";
import type { AgentTasksSnapshot } from "@ontomato/contracts/agent-tasks";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { RuntimeUsageCount } from "@ontomato/contracts/agent-runtime-messages";
import { conversationItems } from "../../../../../../../packages/agent-shell-ui/src/view";
import type { ConversationState } from "../../../../../../../packages/agent-shell-ui/src/conversation";
import { agentSessionRunUsage, type createAgentSessionReadState } from "../../../../../../../packages/apps-sdk/src/chat/session-read";

type SdkSnapshot = ReturnType<typeof createAgentSessionReadState>["value"];

function artifactRefs(artifacts: RuntimeArtifact[]) {
  return artifacts.map(({ id, sessionId, runId, toolCallId, path, mediaType }) => ({
    id, sessionId, runId, toolCallId, path, mediaType,
  }));
}

function questionView({ requestId, source, message, defaultAssumption, options }: AgentSessionPendingQuestion) {
  return { requestId, source, message, defaultAssumption, options: options ?? [] };
}

function usageTotal(counts: RuntimeUsageCount) {
  // ShellResponse uses this sum when the engine did not supply its own total.
  return counts.totalTokens || counts.input + counts.output + counts.cacheRead + counts.cacheWrite + (counts.reasoning ?? 0);
}

function visibleUsageCounts(counts: RuntimeUsageCount) {
  const { reasoning, ...other } = counts;
  // ShellResponse omits the optional reasoning row for both absent and zero counts.
  return { ...other, ...(reasoning ? { reasoning } : {}) };
}

export function legacyView(state: ConversationState, runIds: readonly string[], tasks: AgentTasksSnapshot | null) {
  const items = conversationItems(state, tasks);
  const messages = items.flatMap((item): unknown[] => {
    if (item.kind === "user") {
      return [{ kind: item.kind, id: item.key, text: item.text, answer: item.answer, queued: item.queued === true, question: item.question ?? null }];
    }
    if (item.kind === "notification") {
      return [{ kind: item.kind, id: item.key, text: item.text, error: item.error === true }];
    }
    return [];
  });
  const runs = runIds.map(id => {
    const response = items.find(item => item.kind === "response" && item.runId === id);
    if (response?.kind !== "response") return { id, response: null };
    const process: unknown[] = [];
    for (const block of response.process) {
      if (block.kind === "steps") {
        for (const step of block.steps) {
          if (step.kind === "thinking") {
            // ShellProcess shows the Thinking label even for an active step with no accumulated text.
            process.push({ kind: "thinking", text: step.text, status: step.status });
          } else {
            process.push({
              kind: "tool", toolName: step.toolName, summary: step.text, skill: step.skill,
              status: step.status === "streaming" ? "running" : step.status, input: JSON.stringify(step.args, null, 2), output: step.output,
            });
          }
        }
      } else if (block.kind === "note") {
        process.push({ kind: "note", text: block.text, final: block.final });
      } else if (block.kind === "input") {
        process.push({ kind: "input", messageId: block.messageId, text: block.text, replyTo: block.replyTo ?? null, question: block.question ?? null });
      } else if (block.kind === "detail") {
        process.push({ kind: "detail", detail: block.detail });
      } else {
        process.push({ kind: "task", id: block.task.id, runId: block.task.runId, process: block.task.process });
      }
    }
    const usage = response.usage;
    return { id, response: {
      answer: { id: response.answerMessageId, text: response.answerText },
      process,
      running: response.running,
      startedAt: response.startedAt,
      finishedAt: response.finishedAt,
      end: response.end,
      usage: usage ? { counts: visibleUsageCounts(usage.counts), lastCallTokens: usage.last ? usageTotal(usage.last) : null } : null,
      artifacts: artifactRefs(state.runs[id]?.artifacts ?? []),
    } };
  });
  return {
    messages,
    runs,
    questions: state.pendingQuestions.map(questionView),
  };
}

function publicProcess(entry: AgentSessionProcessEntry, running: boolean): unknown {
  switch (entry.kind) {
    case "note": return { kind: entry.kind, text: entry.text, final: entry.final };
    case "thinking": return { kind: entry.kind, text: entry.text, status: entry.status };
    case "toolPreparing": return {
      kind: "tool", toolName: "", summary: "", skill: null, status: running ? "running" : "unknown",
      input: "{}", output: "",
    };
    case "tool": return {
      kind: entry.kind, toolName: entry.toolName, summary: entry.text, skill: entry.skill, status: entry.status,
      input: entry.input, output: entry.output,
    };
    case "input": return { kind: entry.kind, messageId: entry.messageId, text: entry.text, replyTo: entry.replyTo ?? null, question: entry.question ?? null };
    case "detail": return { kind: entry.kind, detail: entry.detail };
  }
}

function publicResponse(
  run: AgentSessionRunValue, messages: AgentSessionHistoryValue["messages"], latest: SdkSnapshot | undefined,
) {
  // Use the owner's process as delivered. Sorting, joining raw tool events, or adding viewTasks here would hide gaps.
  const answer = messages.find(message => message.id === run.answerMessageId)?.message;
  const hasReply = messages.some(row => row.runId === run.id && row.message.role === "assistant")
    || latest?.pendingMessages.some(row => row.message.role === "assistant")
    || run.process.some(entry => entry.kind !== "input");
  if (!hasReply) return null;
  const running = run.status === "running";
  const usage = latest ? latest.run.usage : agentSessionRunUsage(run, messages);

  return {
    answer: {
      id: answer?.role === "assistant" ? run.answerMessageId : null,
      text: answer?.role === "assistant"
        ? answer.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n").trim() : "",
    },
    process: run.process.map(entry => publicProcess(entry, running)),
    running,
    startedAt: Date.parse(run.createdAt),
    finishedAt: run.finishedAt === null ? null : Date.parse(run.finishedAt),
    end: run.status === "stopped" ? { stopReason: run.stopReason, errorMessage: run.errorMessage } : null,
    usage: usage ? { counts: visibleUsageCounts(usage.counts), lastCallTokens: usage.lastCallTokens ?? null } : null,
    artifacts: artifactRefs(latest?.artifacts ?? []),
  };
}

export function sdkView(
  history: AgentSessionHistoryValue | null, snapshots: readonly SdkSnapshot[], runIds: readonly string[],
) {
  const deliveredRuns = new Map(snapshots.map(snapshot => [snapshot.run.id, snapshot] as const));
  const messagesById = new Map((history?.messages ?? []).map(message => [message.id, message] as const));
  for (const snapshot of snapshots) {
    for (const message of snapshot.messages) messagesById.set(message.id, message);
  }
  const records = [...messagesById.values()].sort((a, b) => a.messageSeq - b.messageSeq);
  const processInputIds = new Set(runIds.flatMap(id => {
    const live = deliveredRuns.get(id);
    const run = live?.run ?? history?.runs.find(row => row.id === id);
    return run?.process.flatMap(entry => entry.kind === "input" ? [entry.messageId] : []) ?? [];
  }));
  const messages = records.flatMap((row): unknown[] => {
    const value = row.message;
    if (processInputIds.has(row.id)) return [];
    if (value.role === "user") {
      const text = typeof value.content === "string"
        ? value.content : value.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
      return [{ kind: "user", id: row.id, text, answer: false, queued: false, question: null }];
    }
    if (value.role === "notification" && value.kind === "agent-answer" && "kind" in value.source && value.source.kind === "user") {
      const ask = value.replyTo ? messagesById.get(value.replyTo)?.message : undefined;
      const question = ask?.role === "notification" && ask.kind === "agent-question" ? ask.content : null;
      return [{ kind: "user", id: row.id, text: value.content, answer: true, queued: false, question }];
    }
    if (value.role === "notification" && value.kind !== "agent-question" && value.kind !== "agent-result") {
      return [{ kind: "notification", id: row.id, text: value.content, error: false }];
    }
    return [];
  });
  return {
    messages,
    runs: runIds.map(id => {
      const live = deliveredRuns.get(id);
      const run = live?.run ?? history?.runs.find(row => row.id === id);
      return { id, response: run ? publicResponse(run, records, live) : null };
    }),
    questions: (snapshots.at(-1)?.pendingQuestions ?? history?.pendingQuestions ?? []).map(questionView),
  };
}
