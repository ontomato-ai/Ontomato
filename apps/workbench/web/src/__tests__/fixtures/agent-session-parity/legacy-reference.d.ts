declare module "agent-session-legacy-reference" {
  import type { ComputedRef } from "vue";
  import type { AgentHostRunSnapshot, AgentHostSessionHistory } from "@ontomato/contracts/agent-host";
  import type { AgentSessionPendingQuestion } from "@ontomato/contracts/agent-session-read-values";
  import type { AgentTasksFrame, AgentTasksSnapshot, ChannelAgentTask } from "@ontomato/contracts/agent-tasks";
  import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
  import type { RuntimeCursor, RuntimeEventEnvelope } from "@ontomato/contracts/agent-runtime-events";
  import type { RuntimeRunStatus } from "@ontomato/contracts/agent-runtime-values";

  type CurrentView = typeof import("../../../../../../../packages/agent-shell-ui/src/view");
  type CurrentResponse = Extract<ReturnType<CurrentView["registeredConversationItems"]>[number], { kind: "response" }>;
  type CurrentBlock = CurrentResponse["process"][number];
  type StepBlock = Extract<CurrentBlock, { kind: "steps" }>;
  type TaskBlock = Extract<CurrentBlock, { kind: "task" }>;
  type LegacyStep = Pick<StepBlock["steps"][number], "key" | "kind" | "text" | "toolName" | "skill" | "status" | "output">
    & { args: Record<string, unknown> };

  export type LegacyResponse = Omit<CurrentResponse, "process"> & {
    process: (
      Exclude<CurrentBlock, StepBlock | TaskBlock>
      | (Omit<StepBlock, "steps"> & { steps: LegacyStep[] })
      | (Omit<TaskBlock, "task"> & { task: ChannelAgentTask })
    )[];
  };
  export type LegacyItem = Exclude<ReturnType<CurrentView["registeredConversationItems"]>[number], CurrentResponse> | LegacyResponse;

  export interface LegacyState {
    pendingQuestions: AgentSessionPendingQuestion[];
    runs: Record<string, {
      cursor: Pick<RuntimeCursor, "seq" | "streamId"> | null;
      status: RuntimeRunStatus;
      artifacts: RuntimeArtifact[];
    }>;
  }

  interface LegacyTaskPort {
    subscribe(sessionId: string, handlers: { frame(frame: AgentTasksFrame): void; error(error: unknown): void }): () => void;
  }

  export function skillOfCommand(command: string): string | null;
  export function stepActivity(step: Pick<LegacyStep, "toolName" | "skill" | "args">): string;
  export function emptyConversation(sessionId?: string | null): LegacyState;
  export function applyEnvelope(state: LegacyState, envelope: RuntimeEventEnvelope): boolean;
  export function applyHistoryLive(state: LegacyState, snapshot: AgentHostRunSnapshot): void;
  export function applyHistoryPage(state: LegacyState, page: AgentHostSessionHistory, older?: boolean): void;
  export function applyRunSnapshot(state: LegacyState, snapshot: AgentHostRunSnapshot): void;
  export function conversationItems(state: LegacyState, tasks?: AgentTasksSnapshot | null): LegacyItem[];
  export function createAgentHostClient(options: {
    request(path: string, init: NonNullable<Parameters<typeof globalThis.fetch>[1]>): Promise<Response>;
    tasks: true;
    onEvent?(sessionId: string, envelope: RuntimeEventEnvelope): void;
  }): { tasks: LegacyTaskPort };
  export function useTaskProcess(port: LegacyTaskPort, sessionId: string, taskId: string, runId: string):
    { response: ComputedRef<LegacyResponse | null> };
}

declare module "agent-session-legacy-reference/invariants";
