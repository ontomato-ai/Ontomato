import { z } from "zod";
import { applicationMetadataSchema } from "@ontomato/contracts/application-metadata";
import { panelRowOperationAvailabilitySchema, type ProductPanelReadSource } from "@ontomato/contracts/panel-host";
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

export const javaPanelReadResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"), payload: z.unknown().optional(), visibility: visibilitySchema.optional(),
    rowOperations: javaPanelRowOperationsSchema.optional(),
  }),
  z.object({ status: z.literal("empty") }),
  z.object({ status: z.literal("forbidden"), code: z.string().nullish(), error: z.string() }),
  z.object({ status: z.literal("error"), code: z.string().nullish(), error: z.string() }),
]);
export type JavaPanelReadResult = z.infer<typeof javaPanelReadResultSchema>;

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
  { scoped = true }: { scoped?: boolean } = {},
) {
  const { token, apiKey, locale } = credentials;
  const headers = buildBackendHeaders(token, undefined, locale, token ? undefined : apiKey, {
    ...productGovernanceServiceHeaders(),
    ...(scoped ? narrowingHeaders(credentials) : {}),
  });
  const response = await backendPost("workbench-panel-reads", `${config.dataQuery.baseUrl.replace(/\/$/u, "")}/internal/workbench-panel-reads`,
    payload, { headers, retries: 1 });
  const parsed = reply.safeParse(JSON.parse(response.text));
  if (!parsed.success) throw new HttpError(502, "Invalid response from the panel read owner", "PANEL_READ_OWNER_RESPONSE_INVALID");
  return parsed.data;
}

export function openViaJava(entry: ApplicationEntryResolutionQuery, visibleKinds: readonly PanelReadVisibility[], credentials: AssistantCredentials) {
  return requestJavaPanelReads({ kind: "open", entry, visibleKinds }, credentials, openReplySchema);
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
  const response = await requestJavaPanelReads({ kind: "read", viewer: { userId, domainId }, reads: uniqueReads }, credentials, z.object({
    viewer: viewerSchema, results: z.array(javaPanelReadResultSchema.catch({
      status: "error", code: "PANEL_READ_OWNER_RESPONSE_INVALID", error: "Invalid item from the panel read owner",
    })).length(uniqueReads.length),
  }));
  return { viewer: response.viewer, results: indexes.map(index => response.results[index]) };
}
