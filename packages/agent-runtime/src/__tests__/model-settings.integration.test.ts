import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { RuntimeStore } from "../store";
import { RuntimeModelSettings } from "../model-settings";
import { litellmEntry } from "../model";
import { emptyModelSettings } from "../model-migration";
import { ModelGatewayClient } from "../gateway-client";
import { describeModelReasoning } from "../model-reasoning";
import { sealModelKey } from "@ontomato/contracts/model-key-seal";
const database = process.env.RUNTIME_TEST_DATABASE_URL;
if (!database) throw new Error("Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");
describe("persisted domain model settings and upgrade", () => {
  const schema = "models_" + randomUUID().replaceAll("-", "");
  let store: RuntimeStore, models: RuntimeModelSettings;
  const draft = () => ({ ...emptyModelSettings(),
    connections: { gateway: { provider: "custom_openai" as const, apiBase: "http://127.0.0.1:9/v1", apiKey: "sk-first-key-0001" } },
    models: { "vendor/chat": { connection: "gateway", model: "vendor/chat", type: "chat" as const } },
    defaultModel: "vendor/chat" });
  beforeAll(async () => {
    store = new RuntimeStore(database!, schema); await store.initialize();
    models = new RuntimeModelSettings(store, "seal-token"); await models.initialize();
  });
  afterAll(async () => {
    await store.close(); const pool = new pg.Pool({ connectionString: database });
    await pool.query(`DROP SCHEMA "${schema}" CASCADE`); await pool.end();
  });
  it("encrypts keys, masks reads, retains matched masks and rejects foreign masks atomically", async () => {
    const saved = await models.save("d1", draft());
    expect(saved.connections.gateway!.apiKey).toBe("******0001");
    const raw = (await store.pool.query(`SELECT settings FROM ${store.table("model_settings")} WHERE domain_id='d1'`)).rows[0].settings;
    expect(raw.connections.gateway.apiKey).toMatch(/^enc:v1:/);
    expect(JSON.stringify(raw)).not.toContain("sk-first");
    const { descriptions: _descriptions, ...write } = saved;
    await models.save("d1", write);
    await expect(models.save("d2", write)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(models.save("d1", { ...write, connections: { gateway: { ...saved.connections.gateway, apiKey: "******9999" } } })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(await models.get("d1")).toEqual(saved);
    expect((await models.resolve("d1", null)).name).toBe("vendor/chat");
    await expect(models.resolve("d1", "missing/chat")).rejects.toMatchObject({ code: "MODEL_NOT_CONFIGURED" });
    expect(JSON.stringify(await models.options("d1"))).not.toContain("apiKey");
  });
  it("keeps overrides and private model parameters out of model options", async () => {
    const model = { type: "chat" as const, model: "deepseek-flash", connection: "official", responseMode: "complete" as const,
      extraHeaders: { "X-Model": "private-header" }, additionalRequestParameters: { stop: ["private", null] } };
    const config = { ...emptyModelSettings(),
      connections: { official: { provider: "deepseek" as const, apiKey: "private-key" } },
      models: { main: model, hidden: { ...model, overrides: { capabilities: [] } },
        stale: { ...model, overrides: { reasoningWire: "removed/wire" } } },
      defaultModel: "main", defaultReasoningLevel: "none" as const };
    await models.save("directory", config);
    const read = await models.get("directory");
    expect(read.descriptions?.stale?.wireError).toContain("removed/wire");
    expect(read.descriptions?.hidden?.capabilities).toEqual([]);
    const options = await models.options("directory");
    expect(options.models).toContainEqual({ name: "main", type: "chat", levels: ["default", "none", "low", "high", "max"] });
    expect(JSON.stringify(options)).not.toContain("private");
    expect(read.models.main).toMatchObject({ responseMode: "complete" });
    const lease = litellmEntry(await models.resolve("directory"));
    expect(litellmEntry(await models.resolve("directory", null, "chat", "high")).model_info.reasoning_plan)
      .toEqual(lease.model_info.reasoning_plan);
    expect(lease.model_info).toMatchObject({
      response_mode: "complete",
      reasoning_plan: { "openai-chat-completions": { kind: "standard", actual: "none" } },
      additional_request_parameters: model.additionalRequestParameters,
    });
    expect(lease.litellm_params.extra_headers).toEqual(model.extraHeaders);
    const explicitHigh = litellmEntry(await models.resolve("directory", "main", "chat", "high"));
    expect(explicitHigh.model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "standard", selected: "high", actual: "high", levels: ["none", "low", "high", "max"] },
    });
    const preferLowestDefault = litellmEntry(await models.resolveChat("directory", null, null, true));
    expect(preferLowestDefault.model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "standard", selected: "none", actual: "none", levels: ["none", "low", "high", "max"] },
    });
    const explicitDefaultOverride = litellmEntry(await models.resolveChat("directory", "main", "default", true));
    expect(explicitDefaultOverride.model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "omit" },
    });
    const explicitHighOverride = litellmEntry(await models.resolveChat("directory", "main", "high", true));
    expect(explicitHighOverride.model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "standard", selected: "high", actual: "high", levels: ["none", "low", "high", "max"] },
    });
    const hiddenLowest = litellmEntry(await models.resolveChat("directory", "hidden", null, true));
    expect(hiddenLowest.model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "omit" },
    });
    await expect(models.resolve("directory", "stale")).rejects.toMatchObject({ code: "MODEL_REASONING_WIRE_UNAVAILABLE" });
  });
  it("resolves lowest reasoning for unset one-shot chat even when domain default reasoning is high", async () => {
    const model = { type: "chat" as const, model: "deepseek-flash", connection: "official" };
    await models.save("lowest-default-override", {
      ...emptyModelSettings(),
      connections: { official: { provider: "deepseek" as const, apiKey: "private-key" } },
      models: { main: model },
      defaultModel: "main",
      defaultReasoningLevel: "high",
    });
    expect(litellmEntry(await models.resolveChat("lowest-default-override", null, null, false)).model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "standard", selected: "high", actual: "high", levels: ["none", "low", "high", "max"] },
    });
    expect(litellmEntry(await models.resolveChat("lowest-default-override", null, null, true)).model_info.reasoning_plan).toEqual({
      "openai-chat-completions": { kind: "standard", selected: "none", actual: "none", levels: ["none", "low", "high", "max"] },
    });
  });
  it("shows the saved DeepSeek capability override and keeps incompatible Kimi levels visible in preview", async () => {
    const moonshot = describeModelReasoning("moonshot", undefined, "kimi-k3");
    const wire = moonshot.wireOptions.find(option => option.provider === "moonshot" && option.fields.includes("reasoning_effort"))!;
    const flash = { type: "chat" as const, model: "deepseek-v4-flash", connection: "deepseek" };
    const config = { ...emptyModelSettings(),
      connections: {
        deepseek: { provider: "deepseek" as const, apiKey: "model-key" },
        azure: { provider: "azure" as const, apiKey: "model-key", apiBase: "https://deployment.test" },
      },
      models: { flash, kimi: { type: "chat" as const, model: "kimi-k3", connection: "azure",
        overrides: { reasoningWire: wire.ref } } },
    };
    await models.save("catalog-disagreement", config);
    expect((await models.resolve("catalog-disagreement", "flash")).supportsVision).toBe(false);
    await models.save("catalog-disagreement", { ...config, models: {
      ...config.models, flash: { ...flash, overrides: { capabilities: ["reasoning", "vision"] } },
    } });
    const read = await models.get("catalog-disagreement");
    expect(read.descriptions?.flash?.directoryCapabilities).not.toContain("vision");
    expect(read.descriptions?.flash?.capabilities).toContain("vision");
    expect(read.models.flash).toMatchObject({ overrides: { capabilities: ["reasoning", "vision"] } });
    expect((await models.resolve("catalog-disagreement", "flash")).supportsVision).toBe(true);

    const gateway = new ModelGatewayClient("http://unused.test", "http://unused.test");
    gateway.preview = async (entry) => {
      const plan = entry.model_info.reasoning_plan!["openai-chat-completions"]!;
      if ("error" in plan || plan.kind === "omit") throw new Error("Expected an encodable Chat level");
      return { selected: plan.selected, actual: plan.actual };
    };
    const { preview } = await models.describeDraft("catalog-disagreement",
      { target: { kind: "model", name: "kimi" }, preview: true }, gateway, new AbortController().signal);
    expect(preview).toContainEqual({
      endpoint: "openai-responses", selected: "none", actual: null,
      error: "openai-responses cannot express reasoning level none",
    });
  });
  it("upgrades once, exposes the mapping, and acknowledges repeated Java imports without overwriting edits", async () => {
    const legacy = { models: [{ name: "main", modelName: "chat", baseUrl: "https://gateway/v1",
      apiKeys: [sealModelKey("key", "seal-token")], timeout: "PT10S" }], defaultModelId: "main" };
    await store.pool.query(`INSERT INTO ${store.table("model_settings")} VALUES($1,$2)`, ["upgrade", legacy]);
    await models.initialize();
    expect((await models.migrationMap("upgrade")).references).toEqual({ main: "chat" });
    const input = { baseUrl: "https://gateway/v1", apiKey: "key", modelName: "embed", dimensions: 2, sendDimensions: false };
    const first = await models.importEmbedding("upgrade", input);
    expect(first).toEqual({ importedModelId: "embed", embeddingModelId: "embed" });
    expect((await models.get("upgrade")).models.embed).toMatchObject({ dimensions: 2, sendDimensions: false });
    expect(litellmEntry(await models.resolve("upgrade", "embed", "embedding")).model_info)
      .toMatchObject({ dimensions: 2, send_dimensions: false });
    const { descriptions: _descriptions, providers: _providers, defaultContextWindow: _defaultContextWindow, ...saved } = await models.get("upgrade");
    await models.save("upgrade", { ...saved, embeddingModel: null });
    await models.initialize();
    expect(await models.importEmbedding("upgrade", input)).toEqual({ importedModelId: "embed", embeddingModelId: null });
    expect(Object.keys((await models.get("upgrade")).models)).toEqual(["chat", "embed"]);
  });
});
