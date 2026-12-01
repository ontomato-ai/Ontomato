import { readSseData } from "@ontomato/contracts/sse";
import { randomId } from "@ontomato/contracts/random-id";
import { EXECUTION_CONTEXT_HEADER, previewExecutionContextHeader } from "@ontomato/contracts/execution-context";
import type {
  AgentHostAgent,
  AgentHostAgentList,
  AgentHostSendResult, AgentHostSendRequest,
  AgentHostArtifactResolution,
  AgentHostCreateSession, AgentHostCreateSessionResponse,
  AgentHostSession,
  AgentHostSessionPage,
  AgentHostSessionLiveFrame,
  AgentHostSessionRunFrame,
  AgentHostSessionRunSnapshot,
} from "@ontomato/contracts/agent-host";
import {
  agentHostSendResultSchema,
  agentHostSessionLiveFrameSchema,
  agentHostSessionRunFrameSchema,
  agentHostSessionRunSnapshotSchema,
} from "@ontomato/contracts/agent-host";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { PresentationReceipt } from "@ontomato/contracts/agent-presentation";
import { assistantAgentListSchema } from "@ontomato/contracts/assistant-chat";
import type { PageSkillContext } from "@ontomato/contracts/page-context";

/*
 * The one client of the agent-host proxy interface: every host that serves this shell exposes the
 * same routes under its own prefix, scoped by that prefix alone.
 */

export interface SessionRunHandlers {
  /** Awaited, so frames are handled in the stream's order and a read finishes before the next frame. */
  frame(frame: AgentHostSessionRunFrame): Promise<void>;
  /**
   * The page view that shows a conversation display (design "long connections" 5): the stream is opened for that view,
   * its `ready` names this connection, and the live frames for the view — a request to show something, an object an
   * agent changed — ride on it. They are never replayed and are not lifecycle notices.
   */
  view?: { id: string; frame(frame: AgentHostSessionLiveFrame): void };
  /** The stream ended or could not be opened; the page opens it again, unless a frame broke the contract. */
  error(error: unknown): void;
}

/**
 * The user-level lifecycle notices of this host's readable conversations, and their light state. Passive: creating a
 * client opens nothing, and only the page's one feed subscribes.
 */
export interface SessionRunPort {
  read(sessionIds: string[]): Promise<AgentHostSessionRunSnapshot>;
  subscribe(handlers: SessionRunHandlers): () => void;
  /** The one answer to a live presentation request: what the display did and what it shows now. */
  presentationResult(sessionId: string, runId: string, receipt: PresentationReceipt): Promise<void>;
}

/**
 * A frame that broke the contract: no retry can fix it, so the page reports it and stops. Every other failure of the
 * notices is a line to open again.
 */
export class SessionRunStreamError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionRunStreamError";
  }
}

/**
 * The agents that may take a message on a page: the candidates, the page's registered default among them, and which of
 * them is which preset in this domain (what a panel's conversation entry may name).
 */
export type PageAgents = { agents: AgentHostAgent[]; defaultAgentId?: string; presetAgentIds?: Record<string, string> };

export interface AgentHostClient {
  listAgents(): Promise<AgentHostAgent[]>;
  /**
   * The agents that may take a message on this page, with the page's default agent when it registered one. A page the
   * reader holds no skill mapping for is refused, and so is a registered default that is no longer available: the page
   * shows the configuration error rather than choosing another agent. A member context with `member: null` returns no
   * candidates without sending a request.
   */
  listPageAgents(page: PageSkillContext): Promise<PageAgents>;
  /** The agent's conversations, or those of the client's workspace when it has one. */
  listSessions(agentId: string, cursor: string | null): Promise<AgentHostSessionPage>;
  /**
   * A new conversation with the agent, inside the client's workspace when it has one. `preview` opens it as a preview's:
   * every run in it then runs as the preview, wherever it is sent from.
   */
  createSession(input: string | AgentHostCreateSession, options?: { preview?: true }): Promise<AgentHostSession>;
  deleteSession(sessionId: string): Promise<void>;
  renameSession(sessionId: string, title: string): Promise<void>;
  /** The host decides whether input steers the current execution or starts its next run. */
  send(sessionId: string, input: AgentHostSendRequest): Promise<AgentHostSendResult>;
  /** The run's version of a path: at the run's end once stopped, the current one while running. */
  resolveArtifact(sessionId: string, runId: string, path: string): Promise<RuntimeArtifact | null>;
  readArtifact(artifact: RuntimeArtifact): Promise<Blob>;
  /** The list's own state source: notices plus a light read, never the conversation being open. */
  readonly sessionRuns: SessionRunPort;
}

/**
 * The workspace a client's conversations belong to: they are created inside it and listed from the workspace's own
 * conversation list, which is a read of the workspace interface rather than of this host's, so the host makes it.
 */
export interface AgentHostWorkspaceScope {
  id: string;
  listSessions(cursor: string | null): Promise<AgentHostSessionPage>;
}

export interface AgentHostClientOptions {
  /**
   * Authenticated request to a path relative to the host prefix. Resolves only for 2xx responses and
   * throws the host's own error otherwise, so error display stays with the host.
   */
  request(path: string, init: RequestInit): Promise<Response>;
  /** Filters or renames the agents this host serves; the shell shows the result verbatim. */
  agents?(agents: AgentHostAgent[]): AgentHostAgent[];
  /** Binds every conversation of this client to one workspace. */
  workspace?: AgentHostWorkspaceScope;
  /** The host may select a workspace for the next conversation without scoping its history list. */
  workspaceIdForAgent?(agentId: string): string | undefined;
  /** The host application whose own agents join the agents platform's in the plain list. */
  applicationId?: string;
}

const enc = encodeURIComponent;

export function createAgentHostClient(options: AgentHostClientOptions): AgentHostClient {
  const call = (path: string, init: RequestInit = {}) => options.request(path, init);
  const json = async <T>(path: string, init: RequestInit = {}): Promise<T> =>
    (await call(path, init)).json() as Promise<T>;
  const send = (method: string, body: unknown, idempotent = false): RequestInit => ({
    method,
    headers: {
      "Content-Type": "application/json",
      ...(idempotent ? { "Idempotency-Key": randomId() } : {}),
    },
    body: JSON.stringify(body),
  });
  const query = (values: Record<string, string>) => new URLSearchParams(values).toString();
  const session = (id: string) => `/sessions/${enc(id)}`;
  const run = (sessionId: string, runId: string) => `${session(sessionId)}/runs/${enc(runId)}`;

  const sessionRuns: SessionRunPort = {
    async read(sessionIds) {
      return agentHostSessionRunSnapshotSchema.parse(
        await json("/sessions/status", send("POST", { sessionIds })),
      );
    },
    subscribe(handlers) {
      const controller = new AbortController();
      void (async () => {
        try {
          const response = await call(`/sessions/run-events${handlers.view ? `?${query({ viewId: handlers.view.id })}` : ""}`, {
            headers: { Accept: "text/event-stream" },
            signal: controller.signal,
          });
          // The stream carries no terminal frame: it ends only when the host or the transport closes it.
          await readSseData(response, async (data) => {
            // A live frame names itself; everything else on this stream is a lifecycle notice.
            const type = (data as { type?: unknown }).type;
            const live = type === "presentation" || type === "object-changed";
            const parsed = (live ? agentHostSessionLiveFrameSchema : agentHostSessionRunFrameSchema).safeParse(data);
            if (!parsed.success) throw new SessionRunStreamError("run notice frame broke the contract", { cause: parsed.error });
            if (live) handlers.view!.frame(parsed.data as AgentHostSessionLiveFrame);
            else await handlers.frame(parsed.data as AgentHostSessionRunFrame);
            return false;
          }, () => !controller.signal.aborted);
          if (!controller.signal.aborted) handlers.error(new Error("run notice stream closed"));
        } catch (error) {
          // A failed open, a dropped line and a host error are all a line to open again; only a frame off the contract
          // above ends the notices. This route names no resource, so a failed open is never a refusal of one.
          if (!controller.signal.aborted) handlers.error(error);
        }
      })();
      return () => controller.abort();
    },
    async presentationResult(sessionId, runId, receipt) {
      await call(`${run(sessionId, runId)}/presentation-result`, send("POST", receipt));
    },
  };

  return {
    sessionRuns,
    async listAgents() {
      const path = options.applicationId ? `/agents?${query({ applicationId: options.applicationId })}` : "/agents";
      const agents = (await json<AgentHostAgentList>(path)).agents;
      return options.agents ? options.agents(agents) : agents;
    },
    async listPageAgents(page) {
      const params = { applicationId: page.applicationId, entryKey: page.entryKey, pageKey: page.pageKey };
      return assistantAgentListSchema.parse(await json(`/agents?${query(params)}`));
    },
    async listSessions(agentId, cursor) {
      if (options.workspace) return options.workspace.listSessions(cursor);
      const page = await json<AgentHostSessionPage>(`/sessions?${query({ agentId, ...(cursor ? { cursor } : {}) })}`);
      return options.applicationId === undefined ? page : {
        ...page,
        sessions: page.sessions.filter(session => session.applicationId === options.applicationId),
      };
    },
    async createSession(input, opening) {
      const body = typeof input === "string" ? { agentId: input } : input;
      const workspaceId = body.workspaceId ?? options.workspace?.id ?? options.workspaceIdForAgent?.(body.agentId);
      const init = send("POST", { ...body, ...(workspaceId ? { workspaceId } : {}) }, true);
      if (opening?.preview) init.headers = { ...init.headers as Record<string, string>, [EXECUTION_CONTEXT_HEADER]: previewExecutionContextHeader };
      return (await json<AgentHostCreateSessionResponse>("/sessions", init)).session;
    },
    async deleteSession(sessionId) {
      await call(session(sessionId), { method: "DELETE" });
    },
    async renameSession(sessionId, title) {
      await call(session(sessionId), send("PATCH", { title }));
    },
    async send(sessionId, input) {
      return agentHostSendResultSchema.parse(await json(`${session(sessionId)}/runs`, send("POST", input, true)));
    },
    async resolveArtifact(sessionId, runId, path) {
      const params = new URLSearchParams({ path });
      return (
        await json<AgentHostArtifactResolution>(`${run(sessionId, runId)}/artifacts/resolve?${params}`)
      ).artifact;
    },
    async readArtifact(artifact) {
      return (await call(`${session(artifact.sessionId)}/artifacts/${enc(artifact.id)}/content`)).blob();
    },
  };
}
