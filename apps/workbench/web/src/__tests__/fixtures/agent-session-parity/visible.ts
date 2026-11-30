import type { AgentSessionHistoryValue, AgentSessionPendingQuestion } from "@ontomato/contracts/agent-session-read-values";
import type { AgentTasksSnapshot } from "@ontomato/contracts/agent-tasks";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { RuntimeUsageCount } from "@ontomato/contracts/agent-runtime-messages";
import { registeredConversationItems, type ConversationItem } from "../../../../../../../packages/agent-shell-ui/src/view";
import { conversationItems, type LegacyItem, type LegacyState } from "agent-session-legacy-reference";
import type { RegisteredConversationRun } from "../../../../../../../packages/agent-shell-ui/src/types";
import { agentSessionRunUsage, orderAgentSessionProcess, type createAgentSessionReadState } from "../../../../../../../packages/apps-sdk/src/chat/session-read";

type SdkSnapshot = ReturnType<typeof createAgentSessionReadState>["value"];

function artifactRefs(artifacts: readonly RuntimeArtifact[]) {
  return artifacts.map(({ id, sessionId, runId, toolCallId, path, mediaType }) => ({ id, sessionId, runId, toolCallId, path, mediaType }));
}

function questionView({ requestId, source, message, defaultAssumption, options }: AgentSessionPendingQuestion) {
  return { requestId, source, message, defaultAssumption, options: options ?? [] };
}

function visibleUsageCounts(counts: RuntimeUsageCount) {
  const { reasoning, ...other } = counts;
  // ShellResponse omits the optional reasoning row for both absent and zero counts.
  return { ...other, ...(reasoning ? { reasoning } : {}) };
}

// Normalize only actual renderer values. Neither side reconstructs a tool or changes the display order here.
function visibleItems(
  items: readonly (ConversationItem | LegacyItem)[], runIds: readonly string[], questions: readonly AgentSessionPendingQuestion[],
  runArtifacts: (id: string) => readonly RuntimeArtifact[],
) {
  const messages = items.flatMap((item): unknown[] => {
    if (item.kind === "user") {
      return [{ kind: item.kind, id: item.key, text: item.text, answer: item.answer, queued: item.queued === true, question: item.question ?? null }];
    }
    if (item.kind === "notification") return [{ kind: item.kind, id: item.key, text: item.text, error: item.error === true }];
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
            process.push({ kind: "thinking", text: step.text, status: step.status });
          } else {
            process.push({ kind: "tool", toolName: step.toolName, summary: step.text, skill: step.skill,
              status: step.status === "streaming" ? "running" : step.status,
              input: "args" in step && step.args !== undefined ? JSON.stringify(step.args, null, 2) : "input" in step ? step.input : undefined, output: step.output,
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
        const task = block.task;
        process.push({ kind: "task", id: task.id, ...("runId" in task && { runId: task.runId }), process: task.process });
      }
    }
    const usage = response.usage;
    return { id, response: {
      answer: { id: response.answerMessageId, text: response.answerText }, process, running: response.running,
      startedAt: response.startedAt, finishedAt: response.finishedAt, end: response.end,
      usage: usage ? { counts: visibleUsageCounts(usage.counts), lastCallTokens: usage.lastCallTokens ?? null } : null,
      artifacts: artifactRefs(runArtifacts(id)),
    } };
  });
  return { messages, runs, questions: questions.map(questionView) };
}

export function legacyView(state: LegacyState, runIds: readonly string[], tasks: AgentTasksSnapshot | null) {
  return visibleItems(conversationItems(state, tasks), runIds, state.pendingQuestions, id => state.runs[id]?.artifacts ?? []);
}

export function sdkView(history: AgentSessionHistoryValue | null, snapshots: readonly SdkSnapshot[], runIds: readonly string[]) {
  const messagesById = new Map((history?.messages ?? []).map(message => [message.id, message] as const));
  for (const snapshot of snapshots) {
    for (const message of snapshot.messages) messagesById.set(message.id, message);
  }
  const messages = [...messagesById.values()];
  const byRun = new Map<string, RegisteredConversationRun>((history?.runs ?? []).map(run => [run.id, {
    ...run, process: orderAgentSessionProcess(run.process, messages), usage: agentSessionRunUsage(run, messages),
  }] as const));
  // Only unconsumed history needs to pass through the SDK ordering rule. The live SDK reader already supplies its order.
  for (const snapshot of snapshots) byRun.set(snapshot.run.id, snapshot.run);
  const latest = snapshots.at(-1);
  const questions = latest?.pendingQuestions ?? history?.pendingQuestions ?? [];
  const artifacts = snapshots.flatMap(snapshot => snapshot.artifacts);
  const runs = [...byRun.values()];
  const items = registeredConversationItems({
    sessionId: history?.session.id ?? null, session: history?.session ?? null,
    messages, runs, pendingMessages: latest?.pendingMessages ?? [], pendingQuestions: questions, tasks: null, artifacts,
    busy: runs.some(run => run.status === "running"), sending: false, loading: false, loadingOlder: false, hasOlder: Boolean(history?.page.olderCursor),
    loadError: null, olderError: null, sendError: null, pendingInput: null, historyRevision: 0,
  });
  return visibleItems(items, runIds, questions, id => artifacts.filter(artifact => artifact.runId === id));
}
