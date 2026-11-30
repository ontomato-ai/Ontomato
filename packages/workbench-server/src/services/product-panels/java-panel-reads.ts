import { z } from "zod";
import { applicationMetadataSchema } from "@ontomato/contracts/application-metadata";
import {
  panelReadRereadAfterMsSchema, panelReadSourceObjectTypesSchema, panelRowOperationAvailabilitySchema,
  productPanelLiveReadItemSchema, type ProductPanelReadSource,
} from "@ontomato/contracts/panel-host";
import { AGENT_EXECUTION_HEADER } from "@ontomato/contracts/agent-runtime-business-callbacks";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { applicationEntryResolutionSchema, panelApplicationEntryUseSchema, type ApplicationEntryResolutionQuery, type ApplicationPanelUse, type PanelUseRef } from "@ontomato/contracts/product-panels";
import { config } from "../../config/application";
import type { AssistantCredentials } from "../../utils/assistant-credentials";
import { backendPost, buildBackendHeaders } from "../../utils/backend-client";
import { HttpError } from "../../utils/errors";
import { objectVisibilityRangeSchema, type ObjectDefinition, type ObjectKind, type ObjectVerb } from "../product-governance/authorization";
import { productGovernanceServiceHeaders } from "../product-governance/service-authentication";

type RegisteredSource = Extract<ProductPanelReadSource, { kind: "registered" | "frame" }>;

export type PanelReadVisibility = { kind: ObjectKind; verbs: readonly ObjectVerb[] };
export type JavaPanelReadAction = "append" | "admit";

export interface JavaPanelRead {
  source: RegisteredSource;
  registration: { panelId: string | null; framePanelId: string | null; inputs: ApplicationPanelUse["inputs"] };
  uses: readonly ObjectDefinition[];
  visibleKinds?: readonly PanelReadVisibility[];
  call?: {
    type: string;
    name: string;
    parameters: Record<string, RuntimeJsonValue>;
    /** Sorted unique operation references whose per-row conclusions this owner read returns beside its payload. */
    rowOperations?: readonly string[];
    /** Owner action of this call. Its absence is the ordinary whole-value read. */
    action?: JavaPanelReadAction;
    /** The opaque resume position of one append action. */
    position?: string | number;
  };
  timeoutMs?: number;
}

/**
 * A read without an application placement: Java compares no registration and admits no use, and each owner judges the
 * verified person by itself. It serves pages that have no registered placement (candidates, previews, an agent's own
 * reads) and operation facts.
 */
export type JavaDirectPanelRead = Pick<JavaPanelRead, "call" | "visibleKinds"> & { source: { kind: "direct" } };

/** Preview placements are admitted by Node. Their scope distinguishes batch items but is not part of the Java request. */
export type JavaBatchRead = (JavaPanelRead | JavaDirectPanelRead) & { previewScope?: string };


export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

const viewerSchema = z.object({ userId: z.string().min(1), domainId: z.string().min(1), userName: z.string().nullish() });
export type JavaPanelViewer = z.infer<typeof viewerSchema>;
const registeredEntrySchema = applicationEntryResolutionSchema.pick({ applicationId: true, framePanelId: true })
  .extend({
    use: panelApplicationEntryUseSchema,
    includePlatformAgentsInChat: applicationMetadataSchema.shape.includePlatformAgentsInChat.nullish(),
  });
export type JavaRegisteredPanelEntry = z.infer<typeof registeredEntrySchema>;
export type JavaPanelLocateRef = PanelUseRef & { kind?: "registered" | "frame" };
const registeredResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), entry: registeredEntrySchema }),
  z.object({ kind: z.literal("error"), status: z.number().int(), code: z.string().optional(), error: z.string() }),
]);
const visibilitySchema = z.record(z.record(objectVisibilityRangeSchema));
export type PanelReadRanges = z.infer<typeof visibilitySchema>;
const openReplySchema = z.object({
  viewer: viewerSchema,
  entry: applicationEntryResolutionSchema.omit({ pageSkillContext: true }).extend({
    allowStandalone: z.boolean(),
  }),
  visibility: visibilitySchema,
});

const javaPanelRowOperationsSchema = z.record(z.record(z.record(panelRowOperationAvailabilitySchema)));
export type JavaPanelRowOperations = z.infer<typeof javaPanelRowOperationsSchema>;

const javaPanelReadPositionSchema = productPanelLiveReadItemSchema.shape.position.unwrap();

export const javaPanelReadResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"), payload: z.unknown().optional(), visibility: visibilitySchema.optional(),
    rowOperations: javaPanelRowOperationsSchema.optional(),
    items: z.array(z.unknown()).optional(),
    next: javaPanelReadPositionSchema.optional(),
    position: javaPanelReadPositionSchema.optional(),
    gap: z.boolean().optional(),
    readAfterMs: z.number().int().nonnegative().optional(),
    rereadAfterMs: panelReadRereadAfterMsSchema.optional(),
    sourceObjectTypes: panelReadSourceObjectTypesSchema.optional(),
  }),
  z.object({ status: z.literal("empty") }),
  z.object({ status: z.literal("forbidden"), code: z.string().nullish(), error: z.string() }),
  z.object({ status: z.literal("error"), code: z.string().nullish(), error: z.string() }),
]);
export type JavaPanelReadResult = z.infer<typeof javaPanelReadResultSchema>;
export type SuccessfulJavaAppendResult = Extract<JavaPanelReadResult, { status: "ready" }> & {
  items: unknown[];
  next: string | number;
  readAfterMs: number;
};

/** Generic transport success of one append answer; owner item shape is supplied by the read declaration where known. */
export function successfulJavaAppendResult(
  result: JavaPanelReadResult,
  validItems: (items: readonly unknown[]) => boolean = () => true,
): result is SuccessfulJavaAppendResult {
  return result.status === "ready" && Array.isArray(result.items) && validItems(result.items)
    && result.next !== undefined && result.readAfterMs !== undefined
    && (result.items.length === 0 || result.position !== undefined)
    && !(result.items.length === 0 && result.gap === true);
}

export interface PreparedOwnerReadFacts {
  facts: readonly Pick<JavaPanelRead, "call" | "visibleKinds">[];
  present(viewer: JavaPanelViewer, facts: readonly JavaPanelReadResult[]): unknown | Promise<unknown>;
}

function narrowingHeaders(credentials: AssistantCredentials) {
  const headers = credentials.headers ?? {};
  return {
    ...(headers["X-Ontomato-Retrieval-Caller-Id"] !== undefined
      && { "X-Ontomato-Retrieval-Caller-Id": headers["X-Ontomato-Retrieval-Caller-Id"] }),
    ...(headers[AGENT_EXECUTION_HEADER] !== undefined && { [AGENT_EXECUTION_HEADER]: headers[AGENT_EXECUTION_HEADER] }),
  };
}

async function requestJavaPanelReads<T>(
  payload: object, credentials: AssistantCredentials, reply: z.ZodType<T, z.ZodTypeDef, unknown>,
  { scoped = true, signal, omitSuccessfulCompletionLog }: {
    scoped?: boolean;
    signal?: AbortSignal;
    omitSuccessfulCompletionLog?: (reply: T) => boolean;
  } = {},
) {
  const { token, apiKey, locale } = credentials;
  const headers = buildBackendHeaders(token, undefined, locale, token ? undefined : apiKey, {
    ...productGovernanceServiceHeaders(),
    ...(scoped ? narrowingHeaders(credentials) : {}),
  });
  let decoded: ReturnType<typeof reply.safeParse> | undefined;
  const decode = (text: string) => {
    if (!decoded) decoded = reply.safeParse(JSON.parse(text));
    return decoded;
  };
  const response = await backendPost("workbench-panel-reads", `${config.dataQuery.baseUrl.replace(/\/$/u, "")}/internal/workbench-panel-reads`,
    payload, {
      headers, retries: 1, ...(signal && { signal }),
      ...(omitSuccessfulCompletionLog && {
        omitSuccessfulCompletionLog: replyBody => {
          const parsed = decode(replyBody.text);
          return parsed.success && omitSuccessfulCompletionLog(parsed.data);
        },
      }),
    });
  const parsed = decode(response.text);
  if (!parsed.success) throw new HttpError(502, "Invalid response from the panel read owner", "PANEL_READ_OWNER_RESPONSE_INVALID");
  return parsed.data;
}

const admitEntryReplySchema = z.object({
  viewer: viewerSchema,
  status: z.enum(["ready", "empty", "forbidden", "error"]),
  code: z.string().optional(),
  reason: z.string().optional(),
});
export type JavaAdmitEntryReply = z.infer<typeof admitEntryReplySchema>;

export function openViaJava(entry: ApplicationEntryResolutionQuery, visibleKinds: readonly PanelReadVisibility[], credentials: AssistantCredentials) {
  return requestJavaPanelReads({ kind: "open", entry, visibleKinds }, credentials, openReplySchema);
}

export function admitEntryViaJava(entry: PanelUseRef, credentials: AssistantCredentials) {
  return requestJavaPanelReads(
    { kind: "admit-entry", applicationId: entry.applicationId, useId: entry.useId },
    credentials,
    admitEntryReplySchema,
    { scoped: false },
  );
}

export function locateViaJava(entries: readonly JavaPanelLocateRef[], credentials: AssistantCredentials) {
  return requestJavaPanelReads({ kind: "locate", entries }, credentials, z.object({
    viewer: viewerSchema, entries: z.array(registeredResultSchema.catch({
      kind: "error", status: 502, code: "PANEL_READ_OWNER_RESPONSE_INVALID", error: "Invalid entry from the panel read owner",
    })).length(entries.length),
  }), { scoped: false });
}

export async function readViaJava(
  viewer: JavaPanelViewer, reads: readonly JavaBatchRead[], credentials: AssistantCredentials,
  { signal, validAppendItems }: { signal?: AbortSignal; validAppendItems?: (items: readonly unknown[]) => boolean } = {},
) {
  const { userId, domainId } = viewer;
  const uniqueReads: (JavaPanelRead | JavaDirectPanelRead)[] = [];
  const sharedReads = new Map<string, number>();
  // The viewer and execution credentials are fixed for this request and its local map.
  const indexes = reads.map(({ previewScope, ...read }) => {
    const key = stableJson([previewScope ?? null, read]);
    const previous = sharedReads.get(key);
    if (previous !== undefined) return previous;
    const index = uniqueReads.push(read) - 1;
    sharedReads.set(key, index);
    return index;
  });
  const positionedAppendBatch = uniqueReads.length > 0 && uniqueReads.every(read =>
    read.call?.action === "append" && read.call.position !== undefined);
  const response = await requestJavaPanelReads({ kind: "read", viewer: { userId, domainId }, reads: uniqueReads }, credentials, z.object({
    viewer: viewerSchema, results: z.array(javaPanelReadResultSchema.catch({
      status: "error", code: "PANEL_READ_OWNER_RESPONSE_INVALID", error: "Invalid item from the panel read owner",
    })).length(uniqueReads.length),
  }), {
    signal,
    ...(positionedAppendBatch ? {
      omitSuccessfulCompletionLog: reply => reply.results.every(result =>
        successfulJavaAppendResult(result, validAppendItems)),
    } : {}),
  });
  return { viewer: response.viewer, results: indexes.map(index => response.results[index]) };
}
