import { localReadRegistration, type RegisteredDataReadRegistration } from "./registered-data-read";
import { z } from "zod";
import {
  agentHostCancelResponseSchema, agentHostErrorSchema, agentHostSendRequestSchema, agentHostSendResultSchema,
  type AgentHostRunStatus,
} from "@ontomato/contracts/agent-host";
import { runtimeIdSchema } from "@ontomato/contracts/agent-runtime-values";
import { panelDownloadReceiptSchema } from "@ontomato/contracts/panel-download";
import { panelFileInputSchema } from "@ontomato/contracts/panel-upload";
import { SESSION_FILE_MAX_BYTES, stagedSessionFileSchema } from "@ontomato/contracts/session-file";
import { PREVIEW_WRITE_FORBIDDEN, PREVIEW_WRITE_MESSAGE } from "@ontomato/contracts/execution-context";
import type { PanelRecord, PanelRecordQuery } from "@ontomato/contracts/panel-projection";
import {
  AGENT_SESSION, ANSWER_AGENT_SESSION, CANCEL_AGENT_SESSION, CREATE_REPORT_DASHBOARD, DASHBOARD, DELETE_AGENT_SESSION,
  DOWNLOAD_REPORT_PDF, FAVORITE, RENAME_AGENT_SESSION, SEND_AGENT_SESSION, STAGE_SESSION_FILE,
} from "@ontomato/contracts/platform-object-types";
import { resolveLocale, tForLocale } from "../../i18n";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { runOutcome } from "../../platform/agent-runtime/projection";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { assistantName } from "../assistant/labels";
import { reportDashboardInputSchema } from "../assistant/report-input";
import {
  admitAgentSessionReply,
  openAgentSessionReply,
  readAgentSessionHistory,
  readAgentSessionRunArtifacts,
} from "../assistant/session-panel-reads";
import {
  admitAgentSessionTaskSnapshot,
  openAgentSessionTaskSnapshot,
  readAgentSessionTaskSnapshot,
} from "../assistant/session-panel-tasks";
import { admitAgentSessionTaskProcess, openAgentSessionTaskProcess } from "../assistant/session-panel-task-process";
import { readOwnedSessionDirectoryPage, readOwnedSessionDirectoryRecord, type SessionListOptions } from "../assistant/session-directory";
import { assistantStore } from "../assistant/store";
import { favoriteTargetKey, isFavoriteTarget, readFavoriteKeySet } from "../platform-home/service";
import type { ProductOwner } from "../product-governance/service-authentication";
import { panelOperationStore } from "./operation-store";
import type { PanelOperationHost, PanelOperationTarget, PanelReadServerOperation, PanelRecordTarget, PanelServerOperation, SinglePanelOperationOutcome } from "./server-operations";
import type { PanelUploadedFile } from "./upload-store";

const sessionTargetSchema = z.object({
  kind: z.literal("object"),
  objectType: z.literal(AGENT_SESSION),
  primaryKey: z.string().uuid(),
}).strict();

const renameInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
}).strict();

const renameResultSchema = z.object({
  sessionId: z.string().uuid(),
  title: z.string().min(1),
}).strict();

const sessionText = (locale: string | undefined, key: string) => tForLocale(locale, `panels.agentSession.${key}`);

/** Strip legacy JSON prompt prefixes from older session titles so lists show the business label cleanly. */
export function cleanSessionDisplayTitle(rawTitle: string, fallback: string): string {
  const title = rawTitle ?? "";
  const resourceTitle = title.match(/"(?:resource|kind)"[\s\S]*?"title"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (resourceTitle) {
    try {
      const parsed = JSON.parse(`"${resourceTitle[1]}"`);
      if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
    } catch {
      // Fall through to readable cleanup.
    }
  }
  const readable = title
    .replace(/\s*[（(][^()（）]*(?:dashboardId|cardId|sessionId|taskId|runId)\s*[:：][^()（）]*[）)]/gi, "")
    .split(/\n|\{\s*"|(?:dashboardId|cardId|sessionId|taskId|runId)\s*[:：]/i)[0]!
    .replace(/(?:个人工作台协作请求|分析上下文)\s*[:：]\s*/g, "")
    .replace(/(?:请先读取当前信息|对象引用)\s*[:：]?[\s\S]*$/, "")
    .replace(/^请分析对象[「“]([^」”]+)[」”][。.]?$/, "$1 · 对象分析")
    .replace(/[\s，,；;：:]+$/, "")
    .trim();
  return readable || fallback;
}

export function sessionOpenPath(agentId: string, sessionId: string): string {
  return `/agents/chat?agentId=${encodeURIComponent(agentId)}&sessionId=${encodeURIComponent(sessionId)}`;
}

/** Format an ISO timestamp into a compact locale-aware date/time label for workspace list subtitles. */
export function formatShortDateTime(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

const cursorSchema = z.object({ updatedAt: z.string().datetime(), id: z.string().uuid() }).strict();
type SessionTaskParams = Omit<SessionListOptions, "after" | "hasRun" | "workspaceId"> & {
  cursor?: string;
  workspaceId?: string;
};

function decodeSessionCursor(cursor: string) {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch {
    throw new HttpError(400, "Invalid session cursor", "INVALID_REQUEST");
  }
}

function sessionRunFields(latestRun: AgentHostRunStatus | null, locale: string | undefined) {
  const status = latestRun
    ? runOutcome({ ...latestRun, status: latestRun.delegatedRunning ? "running" : latestRun.status })
    : "pending";
  const running = status === "running";
  return {
    status,
    running,
    runningStatus: running ? sessionText(locale, "running") : "",
    latestRun: { kind: "json" as const, value: latestRun },
  };
}

export function createAgentSessionReadAdapter(owner: ProductOwner, viewer: AssistantCredentials) {
  const language = resolveLocale(viewer.locale);
  const untitled = sessionText(viewer.locale, "untitled");
  const fieldLabels = {
    title: sessionText(viewer.locale, "title"),
    agentName: sessionText(viewer.locale, "agentName"),
    updatedAt: sessionText(viewer.locale, "updatedAt"),
  };

  async function readSessions(options: SessionListOptions, paginate: boolean): Promise<PanelRecordQuery> {
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const [{ items, next }, favoriteKeys] = await Promise.all([
      readOwnedSessionDirectoryPage(owner, { ...options, limit, paginate }),
      readFavoriteKeySet(owner),
    ]);
    const rows = items.map(({ session: item, latestRun }): PanelRecord => {
      const displayTitle = cleanSessionDisplayTitle(item.title, untitled);
      const favorited = favoriteKeys.has(favoriteTargetKey(AGENT_SESSION, item.id));
      const updatedAt = item.updated_at.toISOString();
      const agentName = assistantName({ kind: item.agentKind ?? "", name: item.agentName ?? "" }, viewer.locale);
      const subtitle = [agentName, formatShortDateTime(updatedAt, language)].filter(Boolean).join(" · ");
      const run = sessionRunFields(latestRun, viewer.locale);
      return {
        className: AGENT_SESSION,
        primaryKey: item.id,
        label: displayTitle,
        ...(subtitle ? { subtitle } : {}),
        fields: {
          title: displayTitle,
          agentId: item.agent_id,
          agentName,
          ...(item.agentKind === null ? {} : { agentKind: item.agentKind }),
          origin: item.origin,
          ...(item.workspace_id === null ? {} : { workspaceId: item.workspace_id }),
          createdAt: item.created_at.toISOString(),
          updatedAt,
          favorite: favorited,
          ...run,
        },
        ...(run.running ? { tones: { runningStatus: "info" } } : {}),
        fieldLabels,
        outputs: {
          openPath: sessionOpenPath(item.agent_id, item.id),
          favorited,
        },
      };
    });
    return {
      rows,
      hasMore: next !== null,
      ...(next && { nextCursor: Buffer.from(JSON.stringify(next)).toString("base64url") }),
    };
  }

  return {
    async list({ agentKind, ...params }: { search?: string; limit?: number; agentKind?: string; agentId?: string } = {}): Promise<PanelRecord[]> {
      return (await readSessions({
        ...params,
        ...(agentKind !== undefined && { agentKinds: [agentKind] }),
        origins: ["user"],
        hasRun: true,
      }, false)).rows;
    },

    tasks({ cursor, workspaceId, ...params }: SessionTaskParams): Promise<PanelRecordQuery> {
      return readSessions({
        ...params,
        workspaceId: workspaceId === "none" ? null : workspaceId,
        after: cursor === undefined ? undefined : decodeSessionCursor(cursor),
      }, true);
    },

    async record(sessionId: string): Promise<PanelRecord> {
      const { session, latestRun } = await readOwnedSessionDirectoryRecord(owner, sessionId);
      const favorited = await isFavoriteTarget(owner, AGENT_SESSION, sessionId);
      const displayTitle = cleanSessionDisplayTitle(session.title, untitled);
      const openPath = sessionOpenPath(session.agent_id, session.id);
      const run = sessionRunFields(latestRun, viewer.locale);
      return {
        className: AGENT_SESSION,
        primaryKey: session.id,
        label: displayTitle,
        fields: {
          title: displayTitle,
          agentId: session.agent_id,
          updatedAt: session.updated_at.toISOString(),
          favorite: favorited,
          ...run,
        },
        ...(run.running ? { tones: { runningStatus: "info" as const } } : {}),
        fieldLabels,
        outputs: {
          openPath,
          favorited,
        },
      };
    },
  };
}

async function ownedSessionLabel(host: PanelOperationHost, primaryKey: string): Promise<string> {
  const session = await assistantStore.session(primaryKey, host.initiator.owner);
  return cleanSessionDisplayTitle(session.title, sessionText(host.locale, "untitled"));
}

const messageInput = agentHostSendRequestSchema.innerType();
const cancelRunInput = z.object({ runId: runtimeIdSchema }).strict();
const messageReceipt = z.object({
  sessionId: runtimeIdSchema,
  delivery: agentHostSendResultSchema.shape.delivery.pick({ messageId: true, runId: true, delivery: true, status: true }),
  replayed: agentHostSendResultSchema.shape.replayed,
}).strict();
const cancelRunReceipt = cancelRunInput.extend({ sessionId: runtimeIdSchema, accepted: z.literal(true) });
export const sessionAction = {
  kind: "action", effect: "write", batch: false,
  targetType: AGENT_SESSION, targetInput: "session", targetSchema: sessionTargetSchema,
  targetLabel: (host: PanelOperationHost, target: PanelRecordTarget) => ownedSessionLabel(host, target.primaryKey),
} as const;

async function refusedSessionOperation(response: Response): Promise<SinglePanelOperationOutcome> {
  const { error } = agentHostErrorSchema.pick({ error: true }).strip().parse(await response.json());
  return { kind: response.status >= 500 ? "failure" : "refusal", ...error };
}

export async function sendSessionMessage(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>,
  intentId: string): Promise<SinglePanelOperationOutcome> {
  const { primaryKey: sessionId } = sessionTargetSchema.parse(target);
  // The browser dispatches automatic page intents with its own credentials; the frozen intent still identifies the agent.
  const record = await panelOperationStore.get(host.initiator.owner, intentId);
  if (record.kind === "current" && record.intent.source.kind === "agent-page" && record.intent.source.autoMode) {
    return { kind: "refusal", code: "FORBIDDEN", message: sessionText(host.locale, "humanSendRequired") };
  }
  // Use the existing human entry so the executor's agent marker and the runtime's idempotency both stay in force.
  const response = await host.requestWorkbench(`/assistant/sessions/${sessionId}/runs`, {
    method: "POST", headers: { "Idempotency-Key": intentId }, body: JSON.stringify(input),
  });
  if (!response.ok) return refusedSessionOperation(response);
  const { delivery: { messageId, runId, delivery, status }, replayed } = agentHostSendResultSchema.parse(await response.json());
  // A started run has passed the owner's prepare callback; a queued run publishes run_started when it gets there.
  const affected = !replayed && input.replyTo === undefined && delivery === "run" && status !== "starting"
    ? { objectTypes: [AGENT_SESSION], objects: [{ objectType: AGENT_SESSION, primaryKey: sessionId }] }
    : undefined;
  return { kind: "success", data: { sessionId, delivery: { messageId, runId, delivery, status }, replayed }, ...(affected && { affected }) };
}

const reportInputSchema = z.object({ artifactId: runtimeIdSchema }).strict();
const createReportDashboardInputSchema = reportDashboardInputSchema.extend({ ...reportInputSchema.shape, relatedArtifactIds: z.array(runtimeIdSchema).max(50).optional() });

function refusedSessionWrite(error: unknown, code: string): SinglePanelOperationOutcome {
  if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
  return { kind: "refusal", code: error.code ?? code, message: error.message };
}

export const agentSessionServerOperations: readonly PanelServerOperation[] = [
  {
    handlerRef: DOWNLOAD_REPORT_PDF,
    labelKey: "panels.agentSession.downloadReportPdf",
    binding: { kind: "PlatformOperation", id: DOWNLOAD_REPORT_PDF },
    kind: "action",
    effect: "read",
    batch: false,
    targetType: AGENT_SESSION,
    target: { source: "input", input: "session" },
    targetSchema: sessionTargetSchema,
    inputSchema: reportInputSchema,
    resultSchema: panelDownloadReceiptSchema,
    async execute({ executor: { owner }, locale }, { target, input }) {
      const { primaryKey: sessionId } = sessionTargetSchema.parse(target);
      const { artifactId } = input as z.infer<typeof reportInputSchema>;
      const { downloadAssistantReport } = await import("../assistant/report-actions");
      const { bytes, fileName } = await downloadAssistantReport(sessionId, artifactId, owner, locale);
      return { kind: "file", bytes: new Uint8Array(bytes), suggestedName: fileName, mime: "application/pdf" };
    },
  } satisfies PanelReadServerOperation,
  {
    ...sessionAction,
    handlerRef: STAGE_SESSION_FILE,
    labelKey: "panels.agentSession.stageFile",
    binding: { kind: "PlatformOperation", id: STAGE_SESSION_FILE },
    inputSchema: z.object({ file: panelFileInputSchema }).strict(),
    uploads: [{ input: "/file", accept: "any", maxBytes: SESSION_FILE_MAX_BYTES }],
    resultSchema: stagedSessionFileSchema,
    async execute({ executor: { owner, credentials } }: PanelOperationHost, target: PanelOperationTarget,
      input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      if (credentials.executionKind === "preview")
        return { kind: "refusal", code: PREVIEW_WRITE_FORBIDDEN, message: PREVIEW_WRITE_MESSAGE };
      const { primaryKey: sessionId } = sessionTargetSchema.parse(target);
      const { file } = input as { file: PanelUploadedFile };
      try {
        await assistantStore.session(sessionId, owner);
        const result = await new RuntimeClient(owner.domainId, undefined, owner.userId)
          .request(`/v1/sessions/${sessionId}/files`, "POST", { bytes: file.bytes.toString("base64") });
        return { kind: "success", data: stagedSessionFileSchema.parse(result) };
      } catch (error) {
        return refusedSessionWrite(error, "SESSION_FILE_REFUSED");
      }
    },
  },
  {
    ...sessionAction,
    handlerRef: CREATE_REPORT_DASHBOARD,
    labelKey: "panels.agentSession.createReportDashboard",
    binding: { kind: "PlatformOperation", id: CREATE_REPORT_DASHBOARD },
    inputSchema: createReportDashboardInputSchema,
    resultSchema: z.object({ id: runtimeIdSchema, name: z.string().min(1), skippedCharts: z.number().int().positive().optional() }).strict(),
    async execute({ executor: { owner, credentials } }: PanelOperationHost, target: PanelOperationTarget,
      input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      const { primaryKey: sessionId } = sessionTargetSchema.parse(target);
      const { artifactId, name, relatedArtifactIds = [] } = createReportDashboardInputSchema.parse(input);
      const { createDashboardFromResults } = await import("../assistant/report-actions");
      try {
        const data = await createDashboardFromResults(sessionId, [artifactId, ...relatedArtifactIds], name, owner, credentials);
        const created = { objectType: DASHBOARD, primaryKey: data.id };
        return { kind: "success", data, created, affected: { objectTypes: [DASHBOARD], objects: [created] } };
      } catch (error) {
        if (error instanceof z.ZodError)
          return { kind: "refusal", code: "DATASET_SOURCE_UNAVAILABLE",
            message: tForLocale(credentials.locale, "dashboard.datasetSourceUnavailable") };
        if (error instanceof HttpError && error.code === "METRIC_REFERENCE_REQUIRED")
          return { kind: "refusal", code: error.code,
            message: tForLocale(credentials.locale, "dashboard.datasetSourceUnavailable") };
        return refusedSessionWrite(error, "REPORT_DASHBOARD_REFUSED");
      }
    },
  },
  {
    ...sessionAction,
    handlerRef: SEND_AGENT_SESSION,
    candidatePreview: true,
    labelKey: "panels.agentSession.send",
    binding: { kind: "PlatformOperation", id: SEND_AGENT_SESSION },
    inputSchema: messageInput.omit({ replyTo: true, selectedOption: true }),
    resultSchema: messageReceipt,
    execute: sendSessionMessage,
  },
  {
    ...sessionAction,
    handlerRef: CANCEL_AGENT_SESSION,
    candidatePreview: true,
    labelKey: "panels.agentSession.cancel",
    binding: { kind: "PlatformOperation", id: CANCEL_AGENT_SESSION },
    inputSchema: cancelRunInput,
    resultSchema: cancelRunReceipt,
    async execute(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      const { primaryKey: sessionId } = sessionTargetSchema.parse(target);
      const { runId } = cancelRunInput.parse(input);
      const response = await host.requestWorkbench(`/assistant/sessions/${sessionId}/runs/${runId}/cancel`, {
        method: "POST", body: "{}",
      });
      if (!response.ok) return refusedSessionOperation(response);
      agentHostCancelResponseSchema.parse(await response.json());
      return { kind: "success", data: { sessionId, runId, accepted: true } };
    },
  },
  {
    ...sessionAction,
    handlerRef: ANSWER_AGENT_SESSION,
    candidatePreview: true,
    labelKey: "panels.agentSession.answer",
    binding: { kind: "PlatformOperation", id: ANSWER_AGENT_SESSION },
    inputSchema: messageInput.required({ replyTo: true }),
    resultSchema: messageReceipt,
    execute: sendSessionMessage,
  },
  {
    handlerRef: RENAME_AGENT_SESSION,
    labelKey: "panels.agentSession.rename",
    kind: "action",
    binding: { kind: "PlatformOperation", id: RENAME_AGENT_SESSION },
    effect: "write",
    batch: false,
    targetType: AGENT_SESSION,
    targetInput: "session",
    targetSchema: sessionTargetSchema,
    inputSchema: renameInputSchema,
    resultSchema: renameResultSchema,
    async targetLabel(host, { primaryKey }) {
      const untitled = sessionText(host.locale, "untitled");
      try {
        const row = await assistantStore.session(primaryKey, host.executor.owner);
        return cleanSessionDisplayTitle(row.title, untitled);
      } catch {
        return primaryKey;
      }
    },
    done(host, name) {
      return tForLocale(host.locale, "panels.agentSession.renamed", { name });
    },
    async execute({ executor }: PanelOperationHost, target, input): Promise<SinglePanelOperationOutcome> {
      const { primaryKey } = sessionTargetSchema.parse(target);
      const { title } = renameInputSchema.parse(input);
      try {
        const updated = await assistantStore.renameSession(executor.owner, primaryKey, title);
        return {
          kind: "success",
          data: { sessionId: updated.sessionId, title: updated.title },
          affected: {
            objectTypes: [AGENT_SESSION, FAVORITE],
            objects: [{ objectType: AGENT_SESSION, primaryKey: updated.sessionId }],
          },
        };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
        return { kind: "refusal", code: error.code ?? "SESSION_RENAME_REFUSED", message: error.message };
      }
    },
  },
  {
    handlerRef: DELETE_AGENT_SESSION,
    labelKey: "panels.agentSession.delete",
    kind: "action",
    binding: { kind: "PlatformOperation", id: DELETE_AGENT_SESSION },
    effect: "write",
    batch: false,
    targetType: AGENT_SESSION,
    targetInput: "session",
    targetSchema: sessionTargetSchema,
    inputSchema: z.object({}).strict(),
    resultSchema: renameResultSchema.pick({ sessionId: true }),
    targetLabel: (host, { primaryKey }) => ownedSessionLabel(host, primaryKey),
    inspectImpact: {
      handlerRef: `${DELETE_AGENT_SESSION}.inspect-impact`,
      async inspect(host, calls) {
        const { primaryKey } = sessionTargetSchema.parse(calls[0]!.target);
        const name = await ownedSessionLabel(host, primaryKey);
        return {
          summary: tForLocale(host.locale, "panels.agentSession.deleteImpact", { name }),
          objects: [{ target: { objectType: AGENT_SESSION, primaryKey }, label: name }],
          total: 1,
        };
      },
    },
    done(host, name) {
      return tForLocale(host.locale, "panels.agentSession.deleted", { name });
    },
    async execute({ executor }, target) {
      const { primaryKey } = sessionTargetSchema.parse(target);
      const { assistantService } = await import("../assistant/service");
      try {
        await assistantService.delete(primaryKey, executor.owner);
        return {
          kind: "success",
          data: { sessionId: primaryKey },
          affected: {
            objectTypes: [AGENT_SESSION, FAVORITE],
            objects: [{ objectType: AGENT_SESSION, primaryKey }],
          },
        };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
        return { kind: "refusal", code: error.code ?? "SESSION_DELETE_REFUSED", message: error.message };
      }
    },
  },
];

export const agentSessionDataReadRegistrations: RegisteredDataReadRegistration[] = [
  localReadRegistration(AGENT_SESSION, "runArtifacts", {
    read: (owner, _ranges, _facts, _credentials, sessionId, params) =>
      readAgentSessionRunArtifacts(owner, sessionId!, runtimeIdSchema.parse(params.runId)),
  }),
  localReadRegistration(AGENT_SESSION, "history", {
    read: (owner, _ranges, _facts, _credentials, primaryKey, params) =>
      readAgentSessionHistory(owner, primaryKey!, params),
  }),
  {
    ...localReadRegistration(AGENT_SESSION, "reply", {
      read: () => {
        throw new Error("Agent session replies are delivered only as an append read");
      },
    }),
    continuous: {
      delivery: "append",
      admit: admitAgentSessionReply,
      open: openAgentSessionReply,
    },
  },
  localReadRegistration(AGENT_SESSION, "tasks", {
    read: (owner, _ranges, _facts, credentials, _key, params) =>
      createAgentSessionReadAdapter(owner, credentials).tasks(params as SessionTaskParams),
  }),
  {
    ...localReadRegistration(AGENT_SESSION, "taskSnapshot", {
      read: (owner, _ranges, _facts, _credentials, primaryKey) => readAgentSessionTaskSnapshot(owner, primaryKey!),
    }),
    continuous: {
      delivery: "value",
      admit: admitAgentSessionTaskSnapshot,
      open: openAgentSessionTaskSnapshot,
    },
  },
  {
    ...localReadRegistration(AGENT_SESSION, "taskProcess", {
      read: () => {
        throw new Error("Agent session task processes are delivered only as an append read");
      },
    }),
    continuous: {
      delivery: "append",
      admit: admitAgentSessionTaskProcess,
      open: openAgentSessionTaskProcess,
    },
  },
  localReadRegistration(AGENT_SESSION, "list", {
    read: (owner, _ranges, _facts, credentials, _key, params) => createAgentSessionReadAdapter(owner, credentials)
      .list(params as Parameters<ReturnType<typeof createAgentSessionReadAdapter>["list"]>[0]),
  }),
  localReadRegistration(AGENT_SESSION, "record", {
    read: (owner, _ranges, _facts, credentials, primaryKey) => createAgentSessionReadAdapter(owner, credentials).record(primaryKey!),
  }),
];
