import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAT_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_RETRIES,
  DEFAULT_MODEL_TIMEOUT_SECONDS,
  type ModelSettingsConfiguration,
} from "@ontomato/contracts/model-settings";
import { openSealedModelKey, sealModelKey } from "@ontomato/contracts/model-key-seal";
import { litellmEntry, resolvedModel } from "../model";
import { importLegacyEmbedding } from "../model-migration";
import {
  ONTOLOGY_USAGE_SLOT_ROLES,
  runOfflineRuntimeUpgrade,
  type OfflineUpgradeClient,
  type OfflineUpgradeStore,
} from "../offline-upgrade";

class FakeRuntimeStore implements OfflineUpgradeStore {
  readonly schema = "agent_runtime";
  initialized = false;
  readonly modelSettings = new Map<string, Record<string, unknown>>();
  readonly modelMigration = new Map<string, { references_map: Record<string, string>; imported_embedding: string | null }>();
  readonly mcpServices = new Map<string, { host_id: string; domain_id: string; id: string; name: string; url: string; headers: Record<string, string> }>();

  table(name: string): string {
    return `"${this.schema}"."${name}"`;
  }

  async initialize(): Promise<void> {
    this.initialized = true;
  }

  private mcpKey(hostId: string, domainId: string, name: string): string {
    return JSON.stringify([hostId, domainId, name]);
  }

  async transaction<T>(fn: (client: OfflineUpgradeClient) => Promise<T>): Promise<T> {
    const client: OfflineUpgradeClient = {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.startsWith("CREATE TABLE IF NOT EXISTS") || sql.startsWith("SELECT pg_advisory_xact_lock")) {
          return { rows: [] };
        }
        if (sql.includes(`SELECT settings FROM ${this.table("model_settings")}`)) {
          const settings = this.modelSettings.get(String(values[0]));
          return { rows: settings ? [{ settings: structuredClone(settings) }] : [] };
        }
        if (sql.includes(`SELECT references_map FROM ${this.table("model_migration")}`)) {
          const row = this.modelMigration.get(String(values[0]));
          return { rows: row ? [{ references_map: structuredClone(row.references_map) }] : [] };
        }
        if (sql.includes(`INSERT INTO ${this.table("model_settings")}`)) {
          this.modelSettings.set(String(values[0]), JSON.parse(String(values[1])));
          return { rows: [] };
        }
        if (sql.includes(`INSERT INTO ${this.table("model_migration")}`)) {
          const domainId = String(values[0]);
          const incoming = JSON.parse(String(values[1])) as Record<string, string>;
          const prev = this.modelMigration.get(domainId);
          this.modelMigration.set(domainId, {
            references_map: { ...(prev?.references_map ?? {}), ...incoming },
            imported_embedding: prev?.imported_embedding ?? null,
          });
          return { rows: [] };
        }
        if (sql.includes(`SELECT id,name,url,headers FROM ${this.table("mcp_services")}`)) {
          const row = this.mcpServices.get(this.mcpKey(String(values[0]), String(values[1]), String(values[2])));
          return { rows: row ? [structuredClone(row)] : [] };
        }
        if (sql.includes(`INSERT INTO ${this.table("mcp_services")}`)) {
          const host_id = String(values[0]);
          const domain_id = String(values[1]);
          const id = String(values[2]);
          const name = String(values[3]);
          const url = String(values[4]);
          const headers = JSON.parse(String(values[5])) as Record<string, string>;
          this.mcpServices.set(this.mcpKey(host_id, domain_id, name), { host_id, domain_id, id, name, url, headers });
          return { rows: [] };
        }
        throw new Error(`Unexpected SQL in fake store: ${sql}`);
      },
    };
    return fn(client);
  }
}

const TOKEN = "offline-upgrade-test-token";

function openStored(store: FakeRuntimeStore, domainId: string): ModelSettingsConfiguration {
  const raw = store.modelSettings.get(domainId) as ModelSettingsConfiguration;
  return {
    ...raw,
    connections: Object.fromEntries(
      Object.entries(raw.connections).map(([name, conn]) => [
        name,
        { ...conn, apiKey: openSealedModelKey(conn.apiKey, TOKEN) },
      ]),
    ),
  };
}

describe("offline 4.1.9 runtime upgrade", () => {
  it("migrates models, omits unset defaults for 5.0 owner resolution, maps roles and verified ontology slots", async () => {
    const store = new FakeRuntimeStore();
    const result = await runOfflineRuntimeUpgrade(store, TOKEN, {
      domains: [
        {
          domainId: "domain-a",
          models: [
            {
              name: "main-chat",
              modelName: "qwen-max",
              baseUrl: "https://llm.example.test/v1",
              apiKeys: ["sk-primary-alpha", "sk-secondary-beta"],
              organizationId: "org-1",
              projectId: "proj-2",
              customHeaders: { "X-Tenant": "acme" },
              customRequestParameters: { stream: false, stop_reason: null, nested: { mode: "strict" } },
              reasoningEffort: "high",
              metadata: { owner: "ops-secret-tag" },
              // Deliberately null/omitted to verify 5.0 owner defaults are not hardcoded by migration.
              contextWindow: null,
              maxTokens: null,
              timeout: null,
              maxRetries: null,
            },
            {
              name: "coder",
              modelName: "deepseek-coder",
              baseUrl: "https://llm.example.test/v1",
              apiKeys: ["sk-primary-alpha"],
              contextWindow: 128000,
              maxTokens: 8192,
              maxCompletionTokens: 16384,
              timeout: "PT120S",
              maxRetries: 4,
              temperature: 0.2,
              topP: 0.9,
            },
            {
              name: "query-fast",
              modelName: "qwen-turbo",
              baseUrl: "https://query.example.test/v1",
              apiKeys: ["sk-query-gamma"],
              timeout: "PT45S",
            },
          ],
          agents: {
            general: { model: "main-chat" },
            coding: { model: "coder" },
            query: { model: "query-fast" },
            diagnosis: { model: "main-chat" },
            knowledgeGovernance: { model: null },
          },
        },
      ],
      mcpServices: [],
    });

    expect(store.initialized).toBe(true);
    const domain = result.domains[0]!;
    expect(domain.status).toBe("migrated");
    expect(domain.defaultModel).toBe("qwen-max");
    expect(domain.defaultModelStatus).toBe("migrated");
    expect(domain.defaultModelSourceRole).toBe("general");

    // Verify stored API keys are AES-GCM sealed and never stored in plaintext.
    const rawStored = JSON.stringify(store.modelSettings.get("domain-a"));
    expect(rawStored).toContain("enc:v1:");
    expect(rawStored).not.toContain("sk-primary-alpha");
    expect(rawStored).not.toContain("sk-secondary-beta");
    expect(rawStored).not.toContain("sk-query-gamma");

    const opened = openStored(store, "domain-a");
    expect(Object.keys(opened.connections)).toEqual(["llm.example.test", "query.example.test"]);
    expect(opened.connections["llm.example.test"]).toEqual({
      provider: "custom_openai",
      apiBase: "https://llm.example.test/v1",
      apiKey: "sk-primary-alpha",
    });

    // Unset 4.1.9 defaults are omitted in persisted settings and resolved by 5.0 owner defaults.
    const qwenMax = opened.models["qwen-max"]!;
    expect(qwenMax).toEqual({
      type: "chat",
      connection: "llm.example.test",
      model: "qwen-max",
      responseMode: "complete",
      extraHeaders: {
        "openai-organization": "org-1",
        "openai-project": "proj-2",
        "x-tenant": "acme",
      },
      additionalRequestParameters: {
        stop_reason: null,
        nested: { mode: "strict" },
      },
    });
    expect(qwenMax).not.toHaveProperty("contextWindow");
    expect(qwenMax).not.toHaveProperty("timeoutSeconds");
    expect(qwenMax).not.toHaveProperty("maxRetries");
    expect(qwenMax).not.toHaveProperty("maxOutputTokens");
    if (qwenMax.type !== "chat") throw new Error("expected chat model");

    const resolved = resolvedModel("qwen-max", "llm.example.test", opened.connections["llm.example.test"]!, qwenMax);
    expect(resolved.contextWindow).toBe(DEFAULT_CHAT_CONTEXT_WINDOW);
    expect(resolved.timeoutSeconds).toBe(DEFAULT_MODEL_TIMEOUT_SECONDS);
    expect(resolved.maxRetries).toBe(DEFAULT_MODEL_MAX_RETRIES);
    expect(resolved.maxOutputTokens).toBeUndefined();
    expect(resolved.responseMode).toBe("complete");
    expect(litellmEntry(resolved).model_info.response_mode).toBe("complete");

    // Explicit 4.1.9 values are preserved faithfully, with maxCompletionTokens superseding maxTokens.
    expect(opened.models["deepseek-coder"]).toEqual({
      type: "chat",
      connection: "llm.example.test",
      model: "deepseek-coder",
      contextWindow: 128000,
      maxOutputTokens: 16384,
      timeoutSeconds: 120,
      maxRetries: 4,
      temperature: 0.2,
      topP: 0.9,
    });

    expect(domain.models[0]).toMatchObject({
      sourceName: "main-chat",
      targetName: "qwen-max",
      status: "migrated",
      discardedKeyCount: 1,
    });
    expect(domain.models[0]!.warnings).toEqual([
      "multiple_api_keys_truncated",
      "stream_false_converted_to_complete",
      "unmapped_fields:metadata,reasoningEffort",
    ]);
    expect(domain.models[1]!.warnings).toContain("max_tokens_superseded_by_max_completion_tokens");

    // Verified #602 ontology slot mapping: query -> retrieval/describe/quality; coding -> action/metric/explain; NO actionCreation.
    expect(ONTOLOGY_USAGE_SLOT_ROLES.map((s) => s.kind)).not.toContain("actionCreation");
    expect(domain.ontologySlotOverrides).toEqual([
      { kind: "retrieval", role: "query", modelId: "qwen-turbo" },
      { kind: "describe", role: "query", modelId: "qwen-turbo" },
      { kind: "quality", role: "query", modelId: "qwen-turbo" },
      { kind: "action", role: "coding", modelId: "deepseek-coder" },
      { kind: "metric", role: "coding", modelId: "deepseek-coder" },
      { kind: "explain", role: "coding", modelId: "deepseek-coder" },
    ]);

    // Role outcomes cover all 5 roles for identity-map.jsonl model-role registration.
    expect(domain.roles).toEqual([
      { role: "general", sourceModelName: "main-chat", targetModelName: "qwen-max", status: "resolved", reasonCode: null },
      { role: "coding", sourceModelName: "coder", targetModelName: "deepseek-coder", status: "resolved", reasonCode: null },
      { role: "query", sourceModelName: "query-fast", targetModelName: "qwen-turbo", status: "resolved", reasonCode: null },
      { role: "diagnosis", sourceModelName: "main-chat", targetModelName: "qwen-max", status: "resolved", reasonCode: null },
      { role: "knowledgeGovernance", sourceModelName: null, targetModelName: null, status: "unconfigured", reasonCode: null },
    ]);

    // Interop with 5.0 startup embedding import: shares the same connection and keeps defaultModel & references_map.
    const importedEmbedding = importLegacyEmbedding(opened, {
      baseUrl: "https://llm.example.test/v1",
      apiKey: "sk-primary-alpha",
      modelName: "bge-m3",
      dimensions: 1024,
    });
    expect(importedEmbedding).toBe("bge-m3");
    expect(opened.models["bge-m3"]!.connection).toBe("llm.example.test");
    expect(opened.defaultModel).toBe("qwen-max");
    expect(store.modelMigration.get("domain-a")?.references_map).toEqual({
      "main-chat": "qwen-max",
      coder: "deepseek-coder",
      "query-fast": "qwen-turbo",
    });
  });

  it("is idempotent on re-run and never overwrites pre-existing target defaultModel, connections, or models", async () => {
    const store = new FakeRuntimeStore();
    store.modelSettings.set("domain-b", {
      connections: {
        "llm.example.test": {
          provider: "custom_openai",
          apiBase: "https://llm.example.test/v1",
          apiKey: sealModelKey("sk-existing-target", TOKEN),
        },
      },
      models: {
        "qwen-max": {
          type: "chat",
          connection: "llm.example.test",
          model: "qwen-max",
          temperature: 0.7,
        },
      },
      defaultModel: "qwen-max",
      embeddingModel: null,
    });
    store.modelMigration.set("domain-b", { references_map: {}, imported_embedding: "embed-existing" });

    const payload = {
      domains: [
        {
          domainId: "domain-b",
          models: [
            {
              name: "legacy-qwen",
              modelName: "qwen-max",
              baseUrl: "https://llm.example.test/v1",
              apiKeys: ["sk-legacy-different"],
            },
          ],
          agents: {
            general: { model: "legacy-qwen" },
            coding: { model: "legacy-qwen" },
          },
        },
      ],
      mcpServices: [],
    };

    const first = await runOfflineRuntimeUpgrade(store, TOKEN, payload);
    const d1 = first.domains[0]!;
    expect(d1.defaultModel).toBe("qwen-max");
    expect(d1.defaultModelStatus).toBe("preserved_existing");
    expect(d1.models[0]).toMatchObject({
      sourceName: "legacy-qwen",
      targetName: "qwen-max (llm.example.test-2)",
      connectionName: "llm.example.test-2",
      status: "migrated",
    });
    // Coding points to legacy-qwen which differs from preserved target defaultModel -> emits coding slot overrides.
    expect(d1.ontologySlotOverrides.map((o) => o.kind)).toEqual(["action", "metric", "explain"]);

    const opened = openStored(store, "domain-b");
    expect(opened.connections["llm.example.test"]!.apiKey).toBe("sk-existing-target");
    expect(opened.connections["llm.example.test-2"]!.apiKey).toBe("sk-legacy-different");
    expect(opened.models["qwen-max"]!.temperature).toBe(0.7);
    expect(store.modelMigration.get("domain-b")?.imported_embedding).toBe("embed-existing");

    // Second run is strictly idempotent via references_map.
    const second = await runOfflineRuntimeUpgrade(store, TOKEN, payload);
    expect(second.domains[0]!.status).toBe("already_migrated");
    expect(second.domains[0]!.models[0]).toMatchObject({
      sourceName: "legacy-qwen",
      targetName: "qwen-max (llm.example.test-2)",
      status: "already_migrated",
    });
    expect(Object.keys(openStored(store, "domain-b").connections)).toEqual([
      "llm.example.test",
      "llm.example.test-2",
    ]);
  });

  it("applies fallback role priority general -> coding -> query -> diagnosis -> knowledgeGovernance", async () => {
    const store = new FakeRuntimeStore();
    const result = await runOfflineRuntimeUpgrade(store, TOKEN, {
      domains: [
        {
          domainId: "domain-fallback",
          models: [
            { name: "broken", modelName: "bad", baseUrl: "not-a-url", apiKeys: ["sk-ok"] },
            { name: "diag-model", modelName: "diag-v1", baseUrl: "https://diag.example.test/v1", apiKeys: ["sk-diag"] },
          ],
          agents: {
            general: { model: "broken" },
            coding: { model: null },
            query: { model: "missing-ref" },
            diagnosis: { model: "diag-model" },
          },
        },
        {
          domainId: "domain-empty",
          models: [],
          agents: {},
        },
      ],
      mcpServices: [],
    });

    const fallback = result.domains[0]!;
    expect(fallback.defaultModel).toBe("diag-v1");
    expect(fallback.defaultModelStatus).toBe("migrated");
    expect(fallback.defaultModelSourceRole).toBe("diagnosis");
    expect(fallback.roles.find((r) => r.role === "general")).toMatchObject({
      status: "unresolved",
      reasonCode: "referenced_model_skipped",
      targetModelName: null,
    });
    expect(fallback.roles.find((r) => r.role === "query")).toMatchObject({
      status: "unresolved",
      reasonCode: "referenced_model_missing",
      targetModelName: null,
    });
    // Empty domain does not create a blank model_settings row.
    expect(result.domains[1]!.status).toBe("skipped_unconfigured");
    expect(store.modelSettings.has("domain-empty")).toBe(false);
  });

  it("migrates MCP services idempotently, preserves conflicting targets with null targetId, and never leaks secrets", async () => {
    const store = new FakeRuntimeStore();
    store.mcpServices.set(JSON.stringify(["workbench", "domain-c", "existing-conflict"]), {
      host_id: "workbench",
      domain_id: "domain-c",
      id: "11111111-1111-4111-8111-111111111111",
      name: "existing-conflict",
      url: "https://target-mcp.example.test/sse",
      headers: { authorization: "Bearer TARGET_SECRET_999" },
    });

    const secretApiKey = "sk-SUPER-SECRET-API-KEY-12345";
    const secretBadEnvKey = "$SECRET_ENV_KEY_67890";
    const secretUrlCred = "https://admin:URL_SECRET_PASS@bad.example.test/v1";
    const secretHeaderVal = "Bearer MCP_HEADER_SECRET_ABCDEF";
    const secretInvalidHeaderVal = "INVALID_HEADER_SECRET_XYZ";
    const secretMetadataVal = "METADATA_SECRET_VALUE_42";

    const payload = {
      hostId: "workbench",
      domains: [
        {
          domainId: "domain-c",
          models: [
            {
              name: "ok-model",
              modelName: "gpt-test",
              baseUrl: "https://good.example.test/v1",
              apiKeys: [secretApiKey],
              customHeaders: { "X-Secret": secretHeaderVal },
              metadata: { secret: secretMetadataVal },
              user: secretMetadataVal,
            },
            {
              name: "bad-key-model",
              modelName: "gpt-bad",
              baseUrl: "https://good.example.test/v1",
              apiKeys: [secretBadEnvKey],
            },
            {
              name: "bad-url-model",
              modelName: "gpt-bad-url",
              baseUrl: secretUrlCred,
              apiKeys: [secretApiKey],
            },
            {
              name: "bad-header-model",
              modelName: "gpt-bad-hdr",
              baseUrl: "https://good.example.test/v1",
              apiKeys: [secretApiKey],
              customHeaders: { "X-Bad": `$${secretInvalidHeaderVal}` },
            },
          ],
          agents: { general: { model: "ok-model" } },
        },
      ],
      mcpServices: [
        {
          domainId: "domain-c",
          sourceId: "mcp-1",
          name: "weather-mcp",
          url: "https://mcp.example.test/sse",
          headers: { Authorization: secretHeaderVal, "X-Env": "prod" },
        },
        {
          domainId: "domain-c",
          sourceId: "mcp-2",
          name: "existing-conflict",
          url: "https://legacy-mcp.example.test/sse",
          headers: { Authorization: secretHeaderVal },
        },
        {
          domainId: "domain-c",
          sourceId: "mcp-3",
          name: "bad-mcp-masked",
          url: "https://mcp.example.test/bad",
          headers: { Authorization: "********" },
        },
        {
          domainId: "domain-c",
          sourceId: "mcp-4",
          name: "bad-mcp-url",
          url: "ftp://mcp.example.test/sse",
          headers: { Authorization: secretInvalidHeaderVal },
        },
      ],
    };

    const first = await runOfflineRuntimeUpgrade(store, TOKEN, payload);
    const created = first.mcpServices[0]!;
    expect(created.status).toBe("migrated");
    expect(created.targetId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.targetName).toBe("weather-mcp");

    const storedWeather = store.mcpServices.get(JSON.stringify(["workbench", "domain-c", "weather-mcp"]))!;
    expect(storedWeather.headers).toEqual({
      authorization: secretHeaderVal,
      "x-env": "prod",
    });

    // Conflicting MCP must NOT overwrite target and MUST return targetId: null.
    expect(first.mcpServices[1]).toEqual({
      domainId: "domain-c",
      sourceId: "mcp-2",
      sourceName: "existing-conflict",
      targetId: null,
      targetName: null,
      status: "conflict",
      reasonCode: "mcp_name_conflict",
    });
    expect(store.mcpServices.get(JSON.stringify(["workbench", "domain-c", "existing-conflict"]))!.url)
      .toBe("https://target-mcp.example.test/sse");

    expect(first.mcpServices[2]).toMatchObject({ status: "skipped", targetId: null, reasonCode: "invalid_mcp_headers" });
    expect(first.mcpServices[3]).toMatchObject({ status: "skipped", targetId: null, reasonCode: "invalid_mcp_url" });

    // Re-running identical MCP returns already_exists_identical with the exact same UUID.
    const second = await runOfflineRuntimeUpgrade(store, TOKEN, {
      hostId: "workbench",
      domains: [],
      mcpServices: [
        {
          domainId: "domain-c",
          sourceId: "mcp-1",
          name: "weather-mcp",
          url: "https://mcp.example.test/sse",
          headers: { authorization: secretHeaderVal, "x-env": "prod" },
        },
      ],
    });
    expect(second.mcpServices[0]).toEqual({
      domainId: "domain-c",
      sourceId: "mcp-1",
      sourceName: "weather-mcp",
      targetId: created.targetId,
      targetName: "weather-mcp",
      status: "already_exists_identical",
      reasonCode: null,
    });

    // Strict secret redaction assertion: NO secret value may appear anywhere in output reports.
    const serialized = JSON.stringify({ first, second });
    for (const secret of [
      secretApiKey,
      secretBadEnvKey,
      secretUrlCred,
      "URL_SECRET_PASS",
      secretHeaderVal,
      secretInvalidHeaderVal,
      secretMetadataVal,
      "TARGET_SECRET_999",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
