import type { PoolClient } from "pg";
import { z } from "zod";
import { isMaskedSecret, maskModelKey, modelSettingsConfigurationSchema,
  modelSettingsWriteSchema, modelDescriptionRequestSchema, reasoningSelectionSchema,
  DEFAULT_CHAT_CONTEXT_WINDOW, modelProviderSchema, requiresApiBase, supportsEmbeddings,
  type ChatModelSelectionInput, type ModelDescription, type ModelDescriptionResponse, type ModelEntry, type ModelEntryChat, type ModelOption, type ModelOptions,
  type ModelSettingsData, type ModelSettingsWrite, type ReasoningSelection } from "@ontomato/contracts/model-settings";
import { legacyEmbeddingImportSchema, type ModelMigrationMap } from "@ontomato/contracts/model-migration";
import { openSealedModelKey, sealModelKey } from "@ontomato/contracts/model-key-seal";
import { runtimeModelTestRequestSchema, runtimeModelDiscoveryRequestSchema } from "@ontomato/contracts/runtime-model-test";
import { RuntimeStore } from "./store";
import { RuntimeError } from "./errors";
import { litellmEntry, resolvedModel, type ResolvedChatModel, type ResolvedEmbeddingModel, type ResolvedModel } from "./model";
import { emptyModelSettings, migrateLegacyModelSettings, importLegacyEmbedding, unavailableReferencePrefix } from "./model-migration";
import { runtimeLogger } from "./logging";
import { describeModelReasoning, MissingReasoningWire } from "./model-reasoning";
import type { ModelGatewayClient } from "./gateway-client";

function describe(provider: Parameters<typeof describeModelReasoning>[0], apiBase: string | undefined,
  model: ModelEntryChat): ModelDescription {
  const { overrides: _overrides, wireError, endpoints, ...description } =
    describeModelReasoning(provider, apiBase, model.model, model.overrides);
  return { ...description, endpoints: endpoints.map(({ endpoint, directoryLevels, levels }) => ({ endpoint, directoryLevels, levels })),
    ...(wireError && { wireError: wireError.message }) };
}

function configuredModel<Kind extends ModelEntry["type"]>(
  data: ModelSettingsWrite,
  name: string | null,
  kind: Kind,
): Extract<ModelEntry, { type: Kind }> | undefined {
  const model = name === null ? undefined : data.models[name];
  return model?.type === kind ? model as Extract<ModelEntry, { type: Kind }> : undefined;
}

/** One model library per domain; every mutation and upgrade shares the same transaction lock. */
export class RuntimeModelSettings {
  constructor(private readonly store: RuntimeStore, private readonly token: string | undefined,
    private readonly seed: { baseUrl?: string; apiKey?: string; modelName?: string } = {}) {}
  async initialize() {
    await this.store.pool.query(`CREATE TABLE IF NOT EXISTS ${this.store.table("model_migration")} (
      domain_id text PRIMARY KEY, references_map jsonb NOT NULL DEFAULT '{}', imported_embedding text)`);
    const rows = (await this.store.pool.query(`SELECT domain_id FROM ${this.store.table("model_settings")}`)).rows;
    for (const row of rows) await this.read(row.domain_id);
  }
  private keys(data: ModelSettingsWrite, fn: (value: string) => string): ModelSettingsWrite {
    return { ...data, connections: Object.fromEntries(Object.entries(data.connections)
      .map(([name, connection]) => [name, { ...connection, apiKey: fn(connection.apiKey) }])) };
  }
  private open(raw: unknown) {
    const stored = z.object({
      connections: z.record(z.object({ apiKey: z.string() }).passthrough()),
      models: z.record(z.unknown()),
      defaultModel: z.string().nullable(),
      defaultReasoningLevel: reasoningSelectionSchema.optional(),
      embeddingModel: z.string().nullable(),
    }).parse(raw);
    return modelSettingsConfigurationSchema.parse({ ...stored, connections: Object.fromEntries(Object.entries(stored.connections)
      .map(([name, connection]) => [name, { ...connection, apiKey: openSealedModelKey(connection.apiKey, this.token) }])) });
  }
  private async write(c: PoolClient, domain: string, data: ModelSettingsWrite) {
    await c.query(`INSERT INTO ${this.store.table("model_settings")} (domain_id,settings) VALUES($1,$2::jsonb)
      ON CONFLICT(domain_id) DO UPDATE SET settings=EXCLUDED.settings`,
    [domain, JSON.stringify(this.keys(data, value => sealModelKey(value, this.token)))]);
  }
  private async current(c: PoolClient, domain: string) {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [JSON.stringify([this.store.schema, "model_settings", domain])]);
    const row = (await c.query(`SELECT settings FROM ${this.store.table("model_settings")} WHERE domain_id=$1`, [domain])).rows[0];
    if (row?.settings.connections && row.settings.models) return this.open(row.settings);
    let legacy: unknown = row?.settings;
    if (!row && this.seed.baseUrl && this.seed.apiKey && this.seed.modelName)
      legacy = { models: [{ name: "default", modelName: this.seed.modelName, baseUrl: this.seed.baseUrl,
        apiKeys: [sealModelKey(this.seed.apiKey, this.token)], timeout: "PT300S", temperature: 0, topP: 0.1 }], defaultModelId: "default" };
    const migrated = legacy ? migrateLegacyModelSettings(legacy, key => openSealedModelKey(key, this.token)) : null;
    const settings = migrated?.settings ?? emptyModelSettings();
    await this.write(c, domain, settings);
    await c.query(`INSERT INTO ${this.store.table("model_migration")} (domain_id,references_map) VALUES($1,$2::jsonb)
      ON CONFLICT(domain_id) DO NOTHING`, [domain, JSON.stringify(migrated?.mapping.references ?? {})]);
    if (migrated) runtimeLogger.info("model settings migrated", { domainId: domain, discardedKeyCount: migrated.discardedKeys });
    return settings;
  }
  private read(domain: string) { return this.store.transaction(c => this.current(c, domain)); }
  private projection(data: ModelSettingsWrite): ModelSettingsData {
    const descriptions = Object.fromEntries(Object.entries(data.models).flatMap(([name, model]) => {
      if (model.type === "embedding") return [];
      const { provider, apiBase } = data.connections[model.connection]!;
      return [[name, describe(provider, apiBase, model)]];
    }));
    return {
      ...this.keys(data, maskModelKey),
      descriptions,
      providers: Object.fromEntries(modelProviderSchema.options.map(provider => [provider, {
        supportsEmbeddings: supportsEmbeddings(provider),
        requiresApiBase: requiresApiBase(provider),
      }])),
      defaultContextWindow: DEFAULT_CHAT_CONTEXT_WINDOW,
    };
  }
  async get(domain: string): Promise<ModelSettingsData> { return this.projection(await this.read(domain)); }
  async options(domain: string): Promise<ModelOptions> {
    const data = await this.read(domain);
    const models = Object.entries(data.models).map(([name, model]): ModelOption => {
      if (model.type === "embedding") return { name, type: model.type, dimensions: model.dimensions };
      const { provider, apiBase } = data.connections[model.connection]!;
      return { name, type: model.type, levels: ["default", ...describe(provider, apiBase, model).levels] };
    });
    return { models, defaultModel: data.defaultModel, defaultReasoningLevel: data.defaultReasoningLevel ?? "default",
      embeddingModel: data.embeddingModel };
  }
  async checkChatSelections(domain: string, selections: readonly ChatModelSelectionInput[]) {
    const data = await this.read(domain);
    return selections.map(({ modelId, reasoningLevel }) => {
      // Following the domain default takes its level too: only a named model takes a level of its own.
      if (modelId === null) return { modelAllowed: true, reasoningAllowed: reasoningLevel === undefined };
      const model = configuredModel(data, modelId, "chat");
      const modelAllowed = model !== undefined;
      if (reasoningLevel === undefined || reasoningLevel === "default")
        return { modelAllowed, reasoningAllowed: true };
      if (!model) return { modelAllowed, reasoningAllowed: false };
      const { provider, apiBase } = data.connections[model.connection]!;
      const reasoningAllowed = describe(provider, apiBase, model).levels.some(level => level === reasoningLevel);
      return { modelAllowed, reasoningAllowed };
    });
  }
  async describeDraft(domain: string, body: unknown, gateway: ModelGatewayClient, signal: AbortSignal): Promise<ModelDescriptionResponse> {
    const { target, model: draft, preview } = modelDescriptionRequestSchema.parse(body);
    const settings = await this.read(domain);
    const saved = target.kind === "model" ? settings.models[target.name] : undefined;
    const connectionName = target.kind === "connection" ? target.name : saved?.connection;
    const connection = connectionName && settings.connections[connectionName];
    const model = draft ?? saved;
    if (!connection || !model)
      throw new RuntimeError(404, "MODEL_NOT_CONFIGURED", "The model or its connection is not configured");
    const safeConnection = { provider: connection.provider, apiBase: connection.apiBase, apiKey: "preview-key" };
    if (model.type === "embedding") {
      if (!preview || !Object.keys(model.additionalRequestParameters ?? {}).length) return { preview: [] };
      const entry = litellmEntry(resolvedModel(model.model, connectionName, safeConnection, model));
      const row = await gateway.preview(entry, "embeddings", signal);
      return { preview: [{ endpoint: "embeddings", ...row }] };
    }
    const description = describe(connection.provider, connection.apiBase, model);
    if (!preview || description.wireError) return { description, preview: [] };

    const rows = [];
    const requested = model.overrides?.reasoningLevels ?? description.endpoints.flatMap(endpoint => endpoint.directoryLevels);
    const selections: ReasoningSelection[] = description.capabilities.includes("reasoning")
      ? ["default", ...new Set(requested)]
      : ["default"];
    for (const selected of selections) {
      const entry = litellmEntry(resolvedModel(model.model, connectionName, safeConnection, model, selected));
      for (const [endpoint, plan] of Object.entries(entry.model_info.reasoning_plan!)) {
        if ("error" in plan) {
          rows.push({ endpoint, ...plan });
        } else if (plan.kind === "omit" && !Object.keys(model.additionalRequestParameters ?? {}).length) {
          rows.push({ endpoint, selected, actual: null, before: {}, after: {} });
        } else {
          const api = endpoint === "openai-responses" ? "responses" : "chat";
          rows.push({ endpoint, ...await gateway.preview(entry, api, signal) });
        }
      }
    }
    return { description, preview: rows };
  }
  private restoreKey(name: string, key: string, previous: ModelSettingsWrite) {
    if (!isMaskedSecret(key)) return key;
    const saved = previous.connections[name]?.apiKey;
    if (!saved || maskModelKey(saved) !== key)
      throw new RuntimeError(400, "INVALID_REQUEST", "The masked key does not match a saved value; enter it again");
    return saved;
  }
  async save(domain: string, body: unknown): Promise<ModelSettingsData> {
    const input = modelSettingsWriteSchema.parse(body);
    return this.store.transaction(async c => {
      const previous = await this.current(c, domain);
      const data = { ...input, connections: Object.fromEntries(Object.entries(input.connections)
        .map(([name, connection]) => [name, { ...connection, apiKey: this.restoreKey(name, connection.apiKey, previous) }])) };
      await this.write(c, domain, data);
      return this.projection(data);
    });
  }
  async resolve(domain: string, name: string | null | undefined, kind: "embedding"): Promise<ResolvedEmbeddingModel>;
  async resolve(domain: string, name?: string | null, kind?: "chat", selection?: ReasoningSelection): Promise<ResolvedChatModel>;
  async resolve(domain: string, name?: string | null, kind: "chat" | "embedding" = "chat", selection?: ReasoningSelection): Promise<ResolvedModel> {
    const data = await this.read(domain);
    const chosen = name ?? (kind === "chat" ? data.defaultModel : data.embeddingModel);
    const model = configuredModel(data, chosen, kind);
    if (!model)
      throw new RuntimeError(422, "MODEL_NOT_CONFIGURED", `The selected ${kind} model is not configured`);
    // Following the domain default model follows its reasoning level, whatever level the selection holds.
    return this.resolveConfigured(chosen!, model.connection, data.connections[model.connection]!, model,
      name == null ? data.defaultReasoningLevel : selection);
  }
  /**
   * Resolves a chat model for direct completion, optionally selecting the model's lowest supported
   * reasoning level (e.g. "none", "minimal", "low") when no explicit non-default level is provided.
   */
  async resolveChat(
    domain: string,
    name?: string | null,
    selection?: ReasoningSelection | null,
    preferLowest = false,
  ): Promise<ResolvedChatModel> {
    const data = await this.read(domain);
    const chosen = name ?? data.defaultModel;
    const model = configuredModel(data, chosen, "chat");
    if (!model)
      throw new RuntimeError(422, "MODEL_NOT_CONFIGURED", "The selected chat model is not configured");
    const connection = data.connections[model.connection]!;
    const explicit = selection && selection !== "default" ? selection : undefined;
    let effective: ReasoningSelection | undefined =
      explicit ?? (name == null ? data.defaultReasoningLevel : selection ?? undefined);
    if (preferLowest && !explicit) {
      const levels = describe(connection.provider, connection.apiBase, model).levels;
      effective = levels[0] ?? "default";
    }
    return this.resolveConfigured(chosen!, model.connection, connection, model, effective) as ResolvedChatModel;
  }
  async testDraft(domain: string, body: unknown): Promise<{ config: ResolvedModel; prompt: string }> {
    const { connectionName, connection, model, prompt } = runtimeModelTestRequestSchema.parse(body);
    const saved = isMaskedSecret(connection.apiKey) ? await this.read(domain) : emptyModelSettings();
    const apiKey = this.restoreKey(connectionName, connection.apiKey, saved);
    return { config: this.resolveConfigured(model.model, connectionName, { ...connection, apiKey }, model), prompt };
  }
  private resolveConfigured(...args: Parameters<typeof resolvedModel>): ResolvedModel {
    try {
      return resolvedModel(...args);
    } catch (error) {
      if (error instanceof MissingReasoningWire)
        throw new RuntimeError(422, "MODEL_REASONING_WIRE_UNAVAILABLE", error.message);
      throw error;
    }
  }
  async discoveryDraft(domain: string, body: unknown) {
    const draft = runtimeModelDiscoveryRequestSchema.parse(body);
    const saved = isMaskedSecret(draft.connection.apiKey) ? await this.read(domain) : emptyModelSettings();
    return { ...draft, connection: { ...draft.connection,
      apiKey: this.restoreKey(draft.connectionName, draft.connection.apiKey, saved) } };
  }
  async migrationMap(domain: string): Promise<ModelMigrationMap> {
    await this.read(domain);
    const row = (await this.store.pool.query(`SELECT references_map FROM ${this.store.table("model_migration")} WHERE domain_id=$1`, [domain])).rows[0];
    return { references: row?.references_map ?? {}, unavailablePrefix: unavailableReferencePrefix };
  }
  async importEmbedding(domain: string, body: unknown) {
    const input = legacyEmbeddingImportSchema.parse(body);
    if (isMaskedSecret(input.apiKey)) throw new RuntimeError(400, "INVALID_REQUEST", "Embedding import requires a literal key");
    return this.store.transaction(async c => {
      const settings = await this.current(c, domain);
      const row = (await c.query(`SELECT imported_embedding FROM ${this.store.table("model_migration")} WHERE domain_id=$1`, [domain])).rows[0];
      if (row?.imported_embedding) return { importedModelId: row.imported_embedding, embeddingModelId: settings.embeddingModel };
      const importedModelId = importLegacyEmbedding(settings, input);
      modelSettingsConfigurationSchema.parse(settings);
      await this.write(c, domain, settings);
      await c.query(`INSERT INTO ${this.store.table("model_migration")} (domain_id,imported_embedding) VALUES($1,$2)
        ON CONFLICT(domain_id) DO UPDATE SET imported_embedding=EXCLUDED.imported_embedding`, [domain, importedModelId]);
      return { importedModelId, embeddingModelId: settings.embeddingModel };
    });
  }
}
