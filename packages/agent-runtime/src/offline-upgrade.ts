import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  additionalRequestParametersSchema,
  isMaskedSecret,
  modelApiKeyWriteSchema,
  modelConnectionWriteSchema,
  modelEntrySchema,
  modelSettingsConfigurationSchema,
  modelSettingsWriteSchema,
  reasoningSelectionSchema,
  type ModelEntryChat,
  type ModelSettingsConfiguration,
} from "@ontomato/contracts/model-settings";
import { mcpServiceWriteSchema } from "@ontomato/contracts/agent-runtime-mcp";
import { openSealedModelKey, sealModelKey } from "@ontomato/contracts/model-key-seal";
import { runtimeHttpUrlSchema, type RuntimeJsonObject } from "@ontomato/contracts/agent-runtime-values";
import {
  connectionFor,
  durationMs,
  emptyModelSettings,
  migrateLegacyModelSettings,
  normalizedHeaders,
  publicName,
  type ConnectionSource,
} from "./model-migration";
import { canonical } from "./store";

export const LEGACY_ROLE_PRIORITY = [
  "general",
  "coding",
  "query",
  "diagnosis",
  "knowledgeGovernance",
] as const;
export type LegacyRoleName = (typeof LEGACY_ROLE_PRIORITY)[number];

/** Verified 4.1.9 role-to-5.0 ontology usage slot mapping. actionCreation is new in 5.0 and follows domain default. */
export const ONTOLOGY_USAGE_SLOT_ROLES: ReadonlyArray<{ kind: string; role: LegacyRoleName }> = [
  { kind: "retrieval", role: "query" },
  { kind: "describe", role: "query" },
  { kind: "quality", role: "query" },
  { kind: "action", role: "coding" },
  { kind: "metric", role: "coding" },
  { kind: "explain", role: "coding" },
];

const UNMAPPED_LEGACY_MODEL_FIELDS = [
  "frequencyPenalty",
  "logRequests",
  "logResponses",
  "logitBias",
  "metadata",
  "parallelToolCalls",
  "presencePenalty",
  "reasoningEffort",
  "responseFormat",
  "seed",
  "serviceTier",
  "stop",
  "store",
  "strictJsonSchema",
  "supportedCapabilities",
  "user",
] as const;

export interface OfflineLegacyModelInput {
  name?: unknown;
  displayName?: unknown;
  baseUrl?: unknown;
  apiKeys?: unknown;
  organizationId?: unknown;
  projectId?: unknown;
  modelName?: unknown;
  timeout?: unknown;
  maxRetries?: unknown;
  temperature?: unknown;
  topP?: unknown;
  maxTokens?: unknown;
  maxCompletionTokens?: unknown;
  contextWindow?: unknown;
  customHeaders?: unknown;
  customRequestParameters?: unknown;
  [extra: string]: unknown;
}

export interface OfflineLegacyAgentRoleInput {
  model?: unknown;
  [extra: string]: unknown;
}

export interface OfflineDomainModelsInput {
  domainId: string;
  models: OfflineLegacyModelInput[];
  agents?: Record<string, OfflineLegacyAgentRoleInput | null | undefined>;
}

export interface OfflineMcpServiceInput {
  domainId: string;
  sourceId?: string | null;
  name?: unknown;
  url?: unknown;
  headers?: unknown;
}

export interface OfflineUpgradeInput {
  hostId?: string;
  domains: OfflineDomainModelsInput[];
  mcpServices: OfflineMcpServiceInput[];
}

export interface OfflineModelOutcome {
  sourceName: string | null;
  targetName: string | null;
  connectionName: string | null;
  status: "migrated" | "already_migrated" | "matched_existing" | "skipped";
  reasonCode: string | null;
  discardedKeyCount: number;
  warnings: string[];
}

export interface OfflineRoleOutcome {
  role: LegacyRoleName;
  sourceModelName: string | null;
  targetModelName: string | null;
  status: "resolved" | "unconfigured" | "unresolved";
  reasonCode: string | null;
}

export interface OfflineOntologySlotOverride {
  kind: string;
  role: LegacyRoleName;
  modelId: string;
}

export interface OfflineDomainModelsOutcome {
  domainId: string;
  status: "migrated" | "already_migrated" | "skipped_unconfigured" | "skipped_all_invalid";
  defaultModel: string | null;
  defaultModelStatus: "migrated" | "preserved_existing" | "unconfigured" | "no_role_bound";
  defaultModelSourceRole: LegacyRoleName | null;
  models: OfflineModelOutcome[];
  roles: OfflineRoleOutcome[];
  ontologySlotOverrides: OfflineOntologySlotOverride[];
}

export interface OfflineMcpOutcome {
  domainId: string;
  sourceId: string | null;
  sourceName: string | null;
  targetId: string | null;
  targetName: string | null;
  status: "migrated" | "already_exists_identical" | "conflict" | "skipped";
  reasonCode: string | null;
}

export interface OfflineUpgradeResult {
  hostId: string;
  domains: OfflineDomainModelsOutcome[];
  mcpServices: OfflineMcpOutcome[];
}

export interface OfflineUpgradeClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface OfflineUpgradeStore {
  readonly schema: string;
  table(name: string): string;
  initialize(): Promise<void>;
  transaction<T>(fn: (client: OfflineUpgradeClient) => Promise<T>): Promise<T>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasPresentLegacyValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function trimNonBlank(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTimeoutSeconds(raw: unknown): { ok: true; value?: number } | { ok: false; code: string } {
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true };
    try {
      const ms = durationMs(trimmed);
      if (ms <= 0) return { ok: false, code: "invalid_timeout" };
      return { ok: true, value: Math.max(1, Math.round(ms / 1000)) };
    } catch {
      return { ok: false, code: "invalid_timeout" };
    }
  }
  return { ok: false, code: "invalid_timeout" };
}

function parsePositiveInt(raw: unknown, code: string): { ok: true; value?: number } | { ok: false; code: string } {
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return { ok: true, value: raw };
  return { ok: false, code };
}

function parseNonNegativeInt(raw: unknown, code: string): { ok: true; value?: number } | { ok: false; code: string } {
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return { ok: true, value: raw };
  return { ok: false, code };
}

function parseBoundedNumber(
  raw: unknown,
  min: number,
  max: number,
  code: string,
): { ok: true; value?: number } | { ok: false; code: string } {
  if (raw === null || raw === undefined) return { ok: true };
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= min && raw <= max) return { ok: true, value: raw };
  return { ok: false, code };
}

interface ParsedLegacyModel {
  sourceName: string;
  connectionSource: ConnectionSource;
  entryWithoutConnection: Omit<ModelEntryChat, "connection">;
  discardedKeyCount: number;
  warnings: string[];
}

/**
 * Convert one 4.1.9 ModelConfig entry into validated 5.0 connection + chat model fields.
 * Never includes raw API keys, URLs, headers, or parameter values in error codes or warnings.
 */
export function parseLegacyModel(
  raw: OfflineLegacyModelInput,
): { ok: true; value: ParsedLegacyModel } | { ok: false; sourceName: string | null; reasonCode: string; discardedKeyCount: number } {
  const sourceName = trimNonBlank(raw?.name);
  if (!sourceName) {
    return { ok: false, sourceName: null, reasonCode: "missing_model_id", discardedKeyCount: 0 };
  }

  const modelName = trimNonBlank(raw.modelName);
  if (!modelName) {
    return { ok: false, sourceName, reasonCode: "missing_model_name", discardedKeyCount: 0 };
  }

  const baseUrl = trimNonBlank(raw.baseUrl);
  if (!baseUrl) {
    return { ok: false, sourceName, reasonCode: "missing_base_url", discardedKeyCount: 0 };
  }
  if (!runtimeHttpUrlSchema.safeParse(baseUrl).success) {
    return { ok: false, sourceName, reasonCode: "invalid_base_url", discardedKeyCount: 0 };
  }

  if (!Array.isArray(raw.apiKeys)) {
    return { ok: false, sourceName, reasonCode: "missing_api_key", discardedKeyCount: 0 };
  }
  const validKeys = raw.apiKeys
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  if (validKeys.length === 0) {
    return { ok: false, sourceName, reasonCode: "missing_api_key", discardedKeyCount: 0 };
  }
  const primaryKey = validKeys[0]!;
  const discardedKeyCount = validKeys.length - 1;
  if (isMaskedSecret(primaryKey) || !modelApiKeyWriteSchema.safeParse(primaryKey).success) {
    return { ok: false, sourceName, reasonCode: "invalid_api_key", discardedKeyCount };
  }

  const connectionSource: ConnectionSource = {
    provider: "custom_openai",
    apiBase: baseUrl,
    apiKey: primaryKey,
  };
  if (!modelConnectionWriteSchema.safeParse(connectionSource).success) {
    return { ok: false, sourceName, reasonCode: "invalid_connection", discardedKeyCount };
  }

  const warnings: string[] = [];
  if (discardedKeyCount > 0) warnings.push("multiple_api_keys_truncated");

  const contextWindow = parsePositiveInt(raw.contextWindow, "invalid_context_window");
  if (!contextWindow.ok) return { ok: false, sourceName, reasonCode: contextWindow.code, discardedKeyCount };

  const hasMaxCompletion = raw.maxCompletionTokens !== null && raw.maxCompletionTokens !== undefined;
  const hasMaxTokens = raw.maxTokens !== null && raw.maxTokens !== undefined;
  const maxOutputTokens = parsePositiveInt(
    hasMaxCompletion ? raw.maxCompletionTokens : raw.maxTokens,
    "invalid_max_output_tokens",
  );
  if (!maxOutputTokens.ok) return { ok: false, sourceName, reasonCode: maxOutputTokens.code, discardedKeyCount };
  if (hasMaxCompletion && hasMaxTokens && raw.maxCompletionTokens !== raw.maxTokens) {
    warnings.push("max_tokens_superseded_by_max_completion_tokens");
  }

  const timeoutSeconds = parseTimeoutSeconds(raw.timeout);
  if (!timeoutSeconds.ok) return { ok: false, sourceName, reasonCode: timeoutSeconds.code, discardedKeyCount };

  const maxRetries = parseNonNegativeInt(raw.maxRetries, "invalid_max_retries");
  if (!maxRetries.ok) return { ok: false, sourceName, reasonCode: maxRetries.code, discardedKeyCount };

  const temperature = parseBoundedNumber(raw.temperature, 0, 2, "invalid_temperature");
  if (!temperature.ok) return { ok: false, sourceName, reasonCode: temperature.code, discardedKeyCount };

  const topP = parseBoundedNumber(raw.topP, 0, 1, "invalid_top_p");
  if (!topP.ok) return { ok: false, sourceName, reasonCode: topP.code, discardedKeyCount };

  const headers: Record<string, string> = {};
  const organizationId = trimNonBlank(raw.organizationId);
  const projectId = trimNonBlank(raw.projectId);
  if (organizationId) headers["openai-organization"] = organizationId;
  if (projectId) headers["openai-project"] = projectId;
  if (raw.customHeaders !== null && raw.customHeaders !== undefined) {
    if (!isPlainRecord(raw.customHeaders)) {
      return { ok: false, sourceName, reasonCode: "invalid_custom_headers", discardedKeyCount };
    }
    const seen = new Set<string>();
    const rawStringHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.customHeaders)) {
      if (typeof value !== "string") {
        return { ok: false, sourceName, reasonCode: "invalid_custom_headers", discardedKeyCount };
      }
      const lower = key.toLowerCase();
      if (seen.has(lower)) {
        return { ok: false, sourceName, reasonCode: "duplicate_custom_header", discardedKeyCount };
      }
      seen.add(lower);
      try {
        new Headers({ [key]: value });
      } catch {
        return { ok: false, sourceName, reasonCode: "invalid_custom_headers", discardedKeyCount };
      }
      rawStringHeaders[key] = value;
    }
    Object.assign(headers, normalizedHeaders(rawStringHeaders));
  }

  let responseMode: "complete" | undefined;
  let additionalRequestParameters: RuntimeJsonObject | undefined;
  if (raw.customRequestParameters !== null && raw.customRequestParameters !== undefined) {
    if (!isPlainRecord(raw.customRequestParameters)) {
      return { ok: false, sourceName, reasonCode: "invalid_custom_request_parameters", discardedKeyCount };
    }
    const copy: Record<string, unknown> = { ...raw.customRequestParameters };
    if (Object.prototype.hasOwnProperty.call(copy, "stream")) {
      const streamValue = copy.stream;
      delete copy.stream;
      if (streamValue === false) {
        responseMode = "complete";
        warnings.push("stream_false_converted_to_complete");
      } else if (streamValue === true) {
        warnings.push("stream_true_removed");
      } else {
        return { ok: false, sourceName, reasonCode: "invalid_stream_parameter", discardedKeyCount };
      }
    }
    if (Object.keys(copy).length > 0) {
      const parsedParams = additionalRequestParametersSchema.safeParse(copy);
      if (!parsedParams.success) {
        return { ok: false, sourceName, reasonCode: "invalid_custom_request_parameters", discardedKeyCount };
      }
      additionalRequestParameters = parsedParams.data;
    }
  }

  const unmapped = UNMAPPED_LEGACY_MODEL_FIELDS.filter((field) => hasPresentLegacyValue(raw[field]));
  if (unmapped.length > 0) {
    warnings.push(`unmapped_fields:${unmapped.join(",")}`);
  }

  // Omit optional defaults when absent in 4.1.9 so 5.0 owner defaults apply at resolution time.
  const entryWithoutConnection: Omit<ModelEntryChat, "connection"> = {
    type: "chat",
    model: modelName,
    ...(contextWindow.value === undefined ? {} : { contextWindow: contextWindow.value }),
    ...(maxOutputTokens.value === undefined ? {} : { maxOutputTokens: maxOutputTokens.value }),
    ...(timeoutSeconds.value === undefined ? {} : { timeoutSeconds: timeoutSeconds.value }),
    ...(maxRetries.value === undefined ? {} : { maxRetries: maxRetries.value }),
    ...(temperature.value === undefined ? {} : { temperature: temperature.value }),
    ...(topP.value === undefined ? {} : { topP: topP.value }),
    ...(Object.keys(headers).length > 0 ? { extraHeaders: headers } : {}),
    ...(additionalRequestParameters ? { additionalRequestParameters } : {}),
    ...(responseMode ? { responseMode } : {}),
  };

  const entryCheck = modelEntrySchema.safeParse({ connection: "check", ...entryWithoutConnection });
  if (!entryCheck.success) {
    const firstPath = entryCheck.error.issues[0]?.path[0];
    if (firstPath === "extraHeaders") {
      return { ok: false, sourceName, reasonCode: "invalid_custom_headers", discardedKeyCount };
    }
    return { ok: false, sourceName, reasonCode: "invalid_model_entry", discardedKeyCount };
  }

  return {
    ok: true,
    value: {
      sourceName,
      connectionSource,
      entryWithoutConnection,
      discardedKeyCount,
      warnings,
    },
  };
}

function sameChatEntry(a: ModelEntryChat, b: ModelEntryChat): boolean {
  return canonical(a) === canonical(b);
}

function findMatchingChatModel(
  settings: ModelSettingsConfiguration,
  connectionSource: ConnectionSource,
  entryWithoutConnection: Omit<ModelEntryChat, "connection">,
): { name: string; connectionName: string } | null {
  for (const [name, entry] of Object.entries(settings.models)) {
    if (entry.type !== "chat") continue;
    const connection = settings.connections[entry.connection];
    if (!connection) continue;
    if (
      connection.provider === connectionSource.provider
      && connection.apiBase === connectionSource.apiBase
      && connection.apiKey === connectionSource.apiKey
      && sameChatEntry(entry, { connection: entry.connection, ...entryWithoutConnection })
    ) {
      return { name, connectionName: entry.connection };
    }
  }
  return null;
}

function sealSettings(settings: ModelSettingsConfiguration, token: string): ModelSettingsConfiguration {
  return {
    ...settings,
    connections: Object.fromEntries(
      Object.entries(settings.connections).map(([name, connection]) => [
        name,
        { ...connection, apiKey: sealModelKey(connection.apiKey, token) },
      ]),
    ),
  };
}

function openStoredSettings(raw: unknown, token: string): ModelSettingsConfiguration {
  const stored = z.object({
    connections: z.record(z.object({ apiKey: z.string() }).passthrough()),
    models: z.record(z.unknown()),
    defaultModel: z.string().nullable(),
    defaultReasoningLevel: reasoningSelectionSchema.optional(),
    embeddingModel: z.string().nullable(),
  }).parse(raw);
  return modelSettingsConfigurationSchema.parse({
    ...stored,
    connections: Object.fromEntries(
      Object.entries(stored.connections).map(([name, connection]) => [
        name,
        { ...connection, apiKey: openSealedModelKey(connection.apiKey, token) },
      ]),
    ),
  });
}

function validateSettingsBeforeWrite(settings: ModelSettingsConfiguration, hadLegacyDefault: boolean): void {
  modelSettingsConfigurationSchema.parse(settings);
  if (!hadLegacyDefault) {
    modelSettingsWriteSchema.parse(settings);
  }
}

export async function upgradeDomainModels(
  store: OfflineUpgradeStore,
  token: string,
  input: OfflineDomainModelsInput,
): Promise<OfflineDomainModelsOutcome> {
  const domainId = trimNonBlank(input.domainId);
  if (!domainId) {
    throw new Error("Domain ID is required");
  }
  const sourceModels = Array.isArray(input.models) ? input.models : [];
  const sourceAgents = isPlainRecord(input.agents) ? input.agents : {};

  return store.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      JSON.stringify([store.schema, "model_settings", domainId]),
    ]);
    const existingRow = (
      await client.query(
        `SELECT settings FROM ${store.table("model_settings")} WHERE domain_id=$1`,
        [domainId],
      )
    ).rows[0];
    const migrationRow = (
      await client.query(
        `SELECT references_map FROM ${store.table("model_migration")} WHERE domain_id=$1`,
        [domainId],
      )
    ).rows[0];

    let settings: ModelSettingsConfiguration;
    let mutated = false;
    const existingReferences: Record<string, string> = {};
    if (isPlainRecord(migrationRow?.references_map)) {
      for (const [key, value] of Object.entries(migrationRow.references_map)) {
        if (typeof value === "string") existingReferences[key] = value;
      }
    }

    if (existingRow?.settings && isPlainRecord(existingRow.settings)) {
      if (isPlainRecord(existingRow.settings.connections) && isPlainRecord(existingRow.settings.models)) {
        settings = openStoredSettings(existingRow.settings, token);
      } else {
        const migrated = migrateLegacyModelSettings(existingRow.settings, (key) => openSealedModelKey(key, token));
        settings = migrated.settings;
        Object.assign(existingReferences, migrated.mapping.references);
        mutated = true;
      }
    } else {
      settings = emptyModelSettings();
    }

    const hadExistingDefault = settings.defaultModel !== null;
    const hadLegacyDefault =
      settings.defaultModel !== null && !settings.models[settings.defaultModel];
    const seenSourceNames = new Set<string>();
    const newReferences: Record<string, string> = {};
    const resolvedByOldName = new Map<string, string>();
    const modelOutcomes: OfflineModelOutcome[] = [];

    for (const rawModel of sourceModels) {
      const candidateName = trimNonBlank(rawModel?.name);
      if (candidateName && seenSourceNames.has(candidateName)) {
        modelOutcomes.push({
          sourceName: candidateName,
          targetName: null,
          connectionName: null,
          status: "skipped",
          reasonCode: "duplicate_source_model_name",
          discardedKeyCount: 0,
          warnings: [],
        });
        continue;
      }
      if (candidateName) seenSourceNames.add(candidateName);

      const parsed = parseLegacyModel(rawModel);
      if (!parsed.ok) {
        modelOutcomes.push({
          sourceName: parsed.sourceName,
          targetName: null,
          connectionName: null,
          status: "skipped",
          reasonCode: parsed.reasonCode,
          discardedKeyCount: parsed.discardedKeyCount,
          warnings: [],
        });
        continue;
      }

      const { sourceName, connectionSource, entryWithoutConnection, discardedKeyCount, warnings } = parsed.value;
      const previouslyMapped = existingReferences[sourceName];
      if (previouslyMapped && settings.models[previouslyMapped]?.type === "chat") {
        resolvedByOldName.set(sourceName, previouslyMapped);
        modelOutcomes.push({
          sourceName,
          targetName: previouslyMapped,
          connectionName: settings.models[previouslyMapped]!.connection,
          status: "already_migrated",
          reasonCode: null,
          discardedKeyCount,
          warnings,
        });
        continue;
      }

      const exactMatch = findMatchingChatModel(settings, connectionSource, entryWithoutConnection);
      if (exactMatch) {
        resolvedByOldName.set(sourceName, exactMatch.name);
        newReferences[sourceName] = exactMatch.name;
        mutated = true;
        modelOutcomes.push({
          sourceName,
          targetName: exactMatch.name,
          connectionName: exactMatch.connectionName,
          status: "matched_existing",
          reasonCode: null,
          discardedKeyCount,
          warnings,
        });
        continue;
      }

      const connectionName = connectionFor(settings, connectionSource);
      const targetName = publicName(settings.models, entryWithoutConnection.model, connectionName);
      const entry: ModelEntryChat = { connection: connectionName, ...entryWithoutConnection };
      settings.models[targetName] = modelEntrySchema.parse(entry);
      resolvedByOldName.set(sourceName, targetName);
      newReferences[sourceName] = targetName;
      mutated = true;
      modelOutcomes.push({
        sourceName,
        targetName,
        connectionName,
        status: "migrated",
        reasonCode: null,
        discardedKeyCount,
        warnings,
      });
    }

    const roleOutcomes: OfflineRoleOutcome[] = [];
    const roleTargets = new Map<LegacyRoleName, string | null>();
    for (const role of LEGACY_ROLE_PRIORITY) {
      const roleObj = sourceAgents[role];
      const sourceRef = isPlainRecord(roleObj) ? trimNonBlank(roleObj.model) : null;
      if (!sourceRef) {
        roleTargets.set(role, null);
        roleOutcomes.push({
          role,
          sourceModelName: null,
          targetModelName: null,
          status: "unconfigured",
          reasonCode: null,
        });
        continue;
      }
      const mapped = resolvedByOldName.get(sourceRef) ?? existingReferences[sourceRef] ?? null;
      const targetModel = mapped && settings.models[mapped]?.type === "chat" ? mapped : null;
      if (targetModel) {
        roleTargets.set(role, targetModel);
        roleOutcomes.push({
          role,
          sourceModelName: sourceRef,
          targetModelName: targetModel,
          status: "resolved",
          reasonCode: null,
        });
      } else {
        roleTargets.set(role, null);
        roleOutcomes.push({
          role,
          sourceModelName: sourceRef,
          targetModelName: null,
          status: "unresolved",
          reasonCode: seenSourceNames.has(sourceRef) ? "referenced_model_skipped" : "referenced_model_missing",
        });
      }
    }

    let defaultModelStatus: OfflineDomainModelsOutcome["defaultModelStatus"];
    let defaultModelSourceRole: LegacyRoleName | null = null;
    if (hadExistingDefault) {
      defaultModelStatus = "preserved_existing";
    } else {
      let picked: string | null = null;
      for (const role of LEGACY_ROLE_PRIORITY) {
        const candidate = roleTargets.get(role);
        if (candidate) {
          picked = candidate;
          defaultModelSourceRole = role;
          break;
        }
      }
      if (picked) {
        settings.defaultModel = picked;
        mutated = true;
        defaultModelStatus = "migrated";
      } else {
        defaultModelStatus = resolvedByOldName.size > 0 ? "no_role_bound" : "unconfigured";
      }
    }

    const effectiveDefault = settings.defaultModel;
    const ontologySlotOverrides: OfflineOntologySlotOverride[] = [];
    for (const slot of ONTOLOGY_USAGE_SLOT_ROLES) {
      const target = roleTargets.get(slot.role);
      if (target && target !== effectiveDefault) {
        ontologySlotOverrides.push({ kind: slot.kind, role: slot.role, modelId: target });
      }
    }

    if (mutated) {
      validateSettingsBeforeWrite(settings, hadLegacyDefault);
      await client.query(
        `INSERT INTO ${store.table("model_settings")} (domain_id,settings) VALUES($1,$2::jsonb)
         ON CONFLICT(domain_id) DO UPDATE SET settings=EXCLUDED.settings`,
        [domainId, JSON.stringify(sealSettings(settings, token))],
      );
      await client.query(
        `INSERT INTO ${store.table("model_migration")} (domain_id,references_map) VALUES($1,$2::jsonb)
         ON CONFLICT(domain_id) DO UPDATE SET references_map=${store.table("model_migration")}.references_map || EXCLUDED.references_map`,
        [domainId, JSON.stringify({ ...existingReferences, ...newReferences })],
      );
    }

    let status: OfflineDomainModelsOutcome["status"];
    if (sourceModels.length === 0) {
      status = "skipped_unconfigured";
    } else if (modelOutcomes.every((item) => item.status === "skipped")) {
      status = "skipped_all_invalid";
    } else if (modelOutcomes.some((item) => item.status === "migrated" || item.status === "matched_existing") || defaultModelStatus === "migrated") {
      status = "migrated";
    } else {
      status = "already_migrated";
    }

    return {
      domainId,
      status,
      defaultModel: effectiveDefault,
      defaultModelStatus,
      defaultModelSourceRole,
      models: modelOutcomes,
      roles: roleOutcomes,
      ontologySlotOverrides,
    };
  });
}

function classifyMcpValidationError(raw: OfflineMcpServiceInput): string {
  const name = trimNonBlank(raw.name);
  if (!name || name.length > 100) return "invalid_mcp_name";
  const url = trimNonBlank(raw.url);
  if (!url || !/^https?:\/\//i.test(url)) return "invalid_mcp_url";
  try {
    new URL(url);
  } catch {
    return "invalid_mcp_url";
  }
  return "invalid_mcp_headers";
}

function parseMcpInput(raw: OfflineMcpServiceInput): {
  ok: true;
  value: { name: string; url: string; headers: Record<string, string> };
} | { ok: false; sourceName: string | null; reasonCode: string } {
  const sourceName = trimNonBlank(raw.name);
  let normalizedRawHeaders: Record<string, string> | undefined;
  if (raw.headers !== null && raw.headers !== undefined) {
    if (!isPlainRecord(raw.headers)) {
      return { ok: false, sourceName, reasonCode: "invalid_mcp_headers" };
    }
    normalizedRawHeaders = {};
    for (const [key, value] of Object.entries(raw.headers)) {
      if (typeof value !== "string") {
        return { ok: false, sourceName, reasonCode: "invalid_mcp_headers" };
      }
      normalizedRawHeaders[key] = value;
    }
  }
  const parsed = mcpServiceWriteSchema.safeParse({
    name: raw.name,
    url: raw.url,
    ...(normalizedRawHeaders !== undefined ? { headers: normalizedRawHeaders } : {}),
  });
  if (!parsed.success) {
    return { ok: false, sourceName, reasonCode: classifyMcpValidationError(raw) };
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.data.headers ?? {})) {
    if (value === null) return { ok: false, sourceName, reasonCode: "invalid_mcp_headers" };
    headers[key] = value;
  }
  return { ok: true, value: { name: parsed.data.name, url: parsed.data.url, headers } };
}

function storedHeaders(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") result[key.toLowerCase()] = value;
  }
  return result;
}

export async function upgradeMcpService(
  store: OfflineUpgradeStore,
  hostId: string,
  input: OfflineMcpServiceInput,
): Promise<OfflineMcpOutcome> {
  const domainId = trimNonBlank(input.domainId);
  const sourceId = input.sourceId ?? null;
  if (!domainId) {
    return {
      domainId: "",
      sourceId,
      sourceName: trimNonBlank(input.name),
      targetId: null,
      targetName: null,
      status: "skipped",
      reasonCode: "missing_domain_id",
    };
  }
  const parsed = parseMcpInput(input);
  if (!parsed.ok) {
    return {
      domainId,
      sourceId,
      sourceName: parsed.sourceName,
      targetId: null,
      targetName: null,
      status: "skipped",
      reasonCode: parsed.reasonCode,
    };
  }
  const { name, url, headers } = parsed.value;

  return store.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      JSON.stringify([store.schema, "mcp_services", hostId, domainId, name]),
    ]);
    const existing = (
      await client.query(
        `SELECT id,name,url,headers FROM ${store.table("mcp_services")} WHERE host_id=$1 AND domain_id=$2 AND name=$3`,
        [hostId, domainId, name],
      )
    ).rows[0];
    if (existing) {
      const existingUrl = typeof existing.url === "string" ? existing.url : "";
      const existingHeaders = storedHeaders(existing.headers);
      if (existingUrl === url && canonical(existingHeaders) === canonical(headers)) {
        return {
          domainId,
          sourceId,
          sourceName: name,
          targetId: String(existing.id),
          targetName: String(existing.name),
          status: "already_exists_identical",
          reasonCode: null,
        };
      }
      return {
        domainId,
        sourceId,
        sourceName: name,
        targetId: null,
        targetName: null,
        status: "conflict",
        reasonCode: "mcp_name_conflict",
      };
    }

    const id = randomUUID();
    await client.query(
      `INSERT INTO ${store.table("mcp_services")} (host_id,domain_id,id,name,url,headers) VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
      [hostId, domainId, id, name, url, JSON.stringify(headers)],
    );
    return {
      domainId,
      sourceId,
      sourceName: name,
      targetId: id,
      targetName: name,
      status: "migrated",
      reasonCode: null,
    };
  });
}

export async function runOfflineRuntimeUpgrade(
  store: OfflineUpgradeStore,
  token: string,
  input: OfflineUpgradeInput,
): Promise<OfflineUpgradeResult> {
  if (!token?.trim()) {
    throw new Error("ONTOMATO_MODEL_RUNTIME_TOKEN is required");
  }
  const hostId = trimNonBlank(input.hostId) ?? "workbench";
  await store.initialize();
  await store.transaction(async (client) => {
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${store.table("model_migration")} (
        domain_id text PRIMARY KEY, references_map jsonb NOT NULL DEFAULT '{}', imported_embedding text)`,
    );
  });

  const domains: OfflineDomainModelsOutcome[] = [];
  for (const domain of input.domains ?? []) {
    domains.push(await upgradeDomainModels(store, token, domain));
  }
  const mcpServices: OfflineMcpOutcome[] = [];
  for (const service of input.mcpServices ?? []) {
    mcpServices.push(await upgradeMcpService(store, hostId, service));
  }
  return { hostId, domains, mcpServices };
}

/** Adapt a RuntimeStore (pg.Pool) transaction cleanly to OfflineUpgradeStore. */
export function asOfflineUpgradeStore(store: {
  readonly schema: string;
  table(name: string): string;
  initialize(): Promise<void>;
  transaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T>;
}): OfflineUpgradeStore {
  return store;
}
