import type { AgentSessionRunSnapshotValue } from "@ontomato/contracts/agent-session-read-values";
import type { AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import type { RegisteredConversationRun } from "../types";
import { registeredConversationItems } from "../view";

export function viewSnapshot(
  sessionId: string,
  cut: Pick<AgentSessionRunSnapshotValue, "messages" | "pendingMessages" | "pendingQuestions" | "artifacts"> & {
    run?: RegisteredConversationRun;
  },
  tasks: AgentSessionTaskSnapshot | null = null,
) {
  const { run, messages, pendingMessages, pendingQuestions, artifacts } = cut;
  return registeredConversationItems({
    sessionId, session: null, messages, pendingMessages, pendingQuestions, artifacts, tasks,
    runs: run ? [run] : [], busy: run?.status === "running", hasOlder: false, loading: false, loadingOlder: false,
    sending: false, loadError: null, sendError: null, olderError: null, pendingInput: null, historyRevision: 0,
  });
}
