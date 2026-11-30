import { z } from "zod";
import {
  DEFAULT_CHAT_CONTEXT_WINDOW, DEFAULT_MODEL_MAX_RETRIES, DEFAULT_MODEL_TIMEOUT_SECONDS,
  additionalRequestParametersSchema, modelSettingsConfigurationSchema, type ModelEntry, type ModelProvider, type ModelSettingsConfiguration,
} from "@ontomato/contracts/model-settings";
import type { LegacyEmbeddingImport, ModelMigrationMap } from "@ontomato/contracts/model-migration";

/** References the runtime could not map stay under this prefix, so their owners keep failing explicitly. */
export const unavailableReferencePrefix = "legacy";

export function emptyModelSettings(): ModelSettingsConfiguration {
  return { connections: {}, models: {}, defaultModel: null, embeddingModel: null };
}

/** The API each earlier release stored a connection's protocol as, and the provider prefix it now is. */
export const legacyApiProviders: Record<string, ModelProvider> = {
  "openai-completions": "custom_openai",
  "openai-responses": "openai",
  "anthropic-messages": "anthropic",
  "google-generative-ai": "gemini",
};

/** An earlier release's connection with the models it hung under itself. */
const legacyProviderSchema = z.object({
  baseUrl: z.string(),
  api: z.enum(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]),
  apiKey: z.string(),
  headers: z.record(z.string()).optional(),
  models: z.array(z.object({
    id: z.string(), type: z.enum(["chat", "embedding"]),
    contextWindow: z.number().int().positive().nullish(), maxTokens: z.number().int().positive().nullish(),
    dimensions: z.number().int().positive().nullish(), reasoning: z.boolean().nullish(),
    input: z.array(z.string()).nullish(), samplingParams: z.record(z.unknown()).nullish(),
  }).passthrough()).default([]),
}).passthrough();
/** The oldest shape: one flat list of models, each with its address and keys, from pi's own settings file. */
const legacyModelSchema = z.object({
  name: z.string().min(1), modelName: z.string().min(1), baseUrl: z.string(),
  apiKeys: z.array(z.string()).min(1), timeout: z.string().nullish(), maxRetries: z.number().int().nonnegative().nullish(),
  contextWindow: z.number().int().positive().nullish(), maxTokens: z.number().int().positive().nullish(),
  temperature: z.number().nullish(), topP: z.number().nullish(),
  organizationId: z.string().nullish(), projectId: z.string().nullish(),
  customHeaders: z.record(z.string()).nullish(), customRequestParameters: additionalRequestParametersSchema.nullish(),
}).passthrough();
const legacyProvidersSchema = z.object({
  providers: z.record(legacyProviderSchema),
  defaultModelId: z.string().nullish(), embeddingModelId: z.string().nullish(),
  retry: z.object({ provider: z.object({
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
    maxRetryDelayMs: z.number().int().nonnegative().optional(),
  }).passthrough() }).passthrough().optional(),
}).passthrough();
const legacyModelsSchema = z.object({ models: z.array(legacyModelSchema), defaultModelId: z.string().nullish() }).passthrough();

export function durationMs(value: string): number {
  const m = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value);
  if (!m || !m.slice(1).some(Boolean)) throw new Error("Invalid legacy model timeout");
  return Math.round((Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000);
}

export const normalizedHeaders = (headers: Record<string, string> = {}) => Object.fromEntries(
  Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]).sort(([a], [b]) => a!.localeCompare(b!)),
);

/** Keep the upstream ID where available, then qualify the name within its connection. */
export function publicName(models: Record<string, ModelEntry>, preferred: string, connection: string): string {
  if (!models[preferred]) return preferred;
  let qualified = `${preferred} (${connection})`;
  for (let suffix = 2; models[qualified]; suffix++) qualified = `${preferred} (${connection}-${suffix})`;
  return qualified;
}

export interface ConnectionSource {
  provider: ModelProvider;
  apiBase?: string;
  apiKey: string;
}

/** Reuse a connection with the same upstream, or take a free name derived from its host. */
export function connectionFor(settings: ModelSettingsConfiguration, source: ConnectionSource): string {
  const equal = (connection: ConnectionSource) => connection.provider === source.provider
    && connection.apiBase === source.apiBase && connection.apiKey === source.apiKey;
  const found = Object.entries(settings.connections).find(([, connection]) => equal(connection));
  if (found) return found[0];
  const base = new URL(source.apiBase ?? "https://gateway").hostname.replace(/[^a-zA-Z0-9.-]/g, "-") || "gateway";
  let name = base;
  for (let n = 2; settings.connections[name]; n++) name = `${base}-${n}`;
  settings.connections[name] = source;
  return name;
}

function chatEntry(model: z.output<typeof legacyProviderSchema>["models"][number], connection: string,
  timeoutSeconds: number, maxRetries: number): ModelEntry {
  const sampling = model.samplingParams ?? {};
  const temperature = sampling.temperature as number | undefined;
  const topP = sampling.top_p as number | undefined;
  return {
    connection,
    model: model.id,
    type: "chat",
    contextWindow: model.contextWindow ?? DEFAULT_CHAT_CONTEXT_WINDOW,
    ...(model.maxTokens == null ? {} : { maxOutputTokens: model.maxTokens }),
    timeoutSeconds,
    maxRetries,
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
  };
}

/** The providers-and-models shape, one release before named connections. */
function migrateProviders(raw: z.output<typeof legacyProvidersSchema>, open: (key: string) => string) {
  const settings = emptyModelSettings();
  const mapping: ModelMigrationMap = { references: {}, unavailablePrefix: unavailableReferencePrefix };
  const timeoutSeconds = Math.max(1, Math.round((raw.retry?.provider.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_SECONDS * 1000) / 1000));
  const maxRetries = raw.retry?.provider.maxRetries ?? DEFAULT_MODEL_MAX_RETRIES;
  for (const [id, provider] of Object.entries(raw.providers)) {
    const connection: ConnectionSource = {
      provider: legacyApiProviders[provider.api]!,
      apiBase: provider.baseUrl,
      apiKey: open(provider.apiKey),
    };
    settings.connections[id] = connection;
    for (const model of provider.models) {
      const name = publicName(settings.models, model.id, id);
      mapping.references[`${id}/${model.id}`] = name;
      const entry: ModelEntry = model.type === "chat"
        ? chatEntry(model, id, timeoutSeconds, maxRetries)
        : { connection: id, model: model.id, type: "embedding", dimensions: model.dimensions!,
          ...(model.maxTokens == null ? {} : { maxOutputTokens: model.maxTokens }), timeoutSeconds, maxRetries };
      settings.models[name] = { ...entry, ...(provider.headers && { extraHeaders: provider.headers }) };
    }
  }
  return { settings, mapping, discardedKeys: 0 };
}

/** pi's own settings file: one flat list, every entry an OpenAI-compatible connection of its own. */
function migrateModels(raw: z.output<typeof legacyModelsSchema>, open: (key: string) => string) {
  const settings = emptyModelSettings();
  const mapping: ModelMigrationMap = { references: {}, unavailablePrefix: unavailableReferencePrefix };
  let discardedKeys = 0;
  const defaults = { timeoutSeconds: DEFAULT_MODEL_TIMEOUT_SECONDS, maxRetries: DEFAULT_MODEL_MAX_RETRIES };
  for (const model of raw.models) {
    const headers: Record<string, string> = {};
    if (model.organizationId) headers["openai-organization"] = model.organizationId;
    if (model.projectId) headers["openai-project"] = model.projectId;
    Object.assign(headers, normalizedHeaders(model.customHeaders ?? {}));
    const connection = connectionFor(settings, { provider: "custom_openai", apiBase: model.baseUrl,
      apiKey: model.apiKeys[0] ? open(model.apiKeys[0]) : "unused" });
    const name = publicName(settings.models, model.modelName, connection);
    mapping.references[model.name] = name;
    const { temperature, topP } = model;
    settings.models[name] = {
      connection,
      model: model.modelName,
      type: "chat",
      contextWindow: model.contextWindow ?? DEFAULT_CHAT_CONTEXT_WINDOW,
      ...(model.maxTokens == null ? {} : { maxOutputTokens: model.maxTokens }),
      timeoutSeconds: model.timeout ? Math.max(1, Math.round(durationMs(model.timeout) / 1000)) : defaults.timeoutSeconds,
      maxRetries: model.maxRetries ?? defaults.maxRetries,
      ...(temperature == null ? {} : { temperature }),
      ...(topP == null ? {} : { topP }),
      ...(Object.keys(headers).length ? { extraHeaders: headers } : {}),
      ...(model.customRequestParameters && { additionalRequestParameters: model.customRequestParameters }),
    };
    discardedKeys += Math.max(0, model.apiKeys.length - 1);
  }
  return { settings, mapping, discardedKeys };
}

function mapped(ref: string | null | undefined, mapping: ModelMigrationMap): string | null {
  if (ref == null) return null;
  return mapping.references[ref] ?? `${mapping.unavailablePrefix}/${ref}`;
}

/** Reads any earlier stored shape into named connections, keeping every reference's meaning. */
export function migrateLegacyModelSettings(raw: unknown, open: (key: string) => string) {
  const providers = legacyProvidersSchema.safeParse(raw);
  if (providers.success) {
    const migrated = migrateProviders(providers.data, open);
    migrated.settings.defaultModel = mapped(providers.data.defaultModelId, migrated.mapping);
    migrated.settings.embeddingModel = mapped(providers.data.embeddingModelId, migrated.mapping);
    return { settings: modelSettingsConfigurationSchema.parse(migrated.settings), mapping: migrated.mapping,
      discardedKeys: migrated.discardedKeys };
  }
  const models = legacyModelsSchema.parse(raw), migrated = migrateModels(models, open);
  migrated.settings.defaultModel = mapped(models.defaultModelId, migrated.mapping);
  return { settings: modelSettingsConfigurationSchema.parse(migrated.settings), mapping: migrated.mapping,
    discardedKeys: migrated.discardedKeys };
}

/** One domain's embedding settings from before the model library imported once, as a connection of its own. */
export function importLegacyEmbedding(settings: ModelSettingsConfiguration, input: LegacyEmbeddingImport): string {
  const connection = connectionFor(settings, { provider: "custom_openai", apiBase: input.baseUrl, apiKey: input.apiKey,
  });
  const name = publicName(settings.models, input.modelName, connection);
  settings.models[name] = {
    connection, model: input.modelName, type: "embedding", dimensions: input.dimensions,
    ...(input.sendDimensions === undefined ? {} : { sendDimensions: input.sendDimensions }),
    ...(input.headers && { extraHeaders: input.headers }),
    timeoutSeconds: input.timeoutMs ? Math.max(1, Math.round(input.timeoutMs / 1000)) : DEFAULT_MODEL_TIMEOUT_SECONDS,
    maxRetries: DEFAULT_MODEL_MAX_RETRIES,
  };
  if (settings.embeddingModel === null) settings.embeddingModel = name;
  return name;
}
