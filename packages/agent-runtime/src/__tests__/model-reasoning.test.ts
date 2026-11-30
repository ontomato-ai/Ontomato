import { sealModelKey } from "@ontomato/contracts/model-key-seal";
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { describeModelReasoning, MissingReasoningWire, resolveModelReasoning } from "../model-reasoning";
import { emptyModelSettings } from "../model-migration";
import { RuntimeModelSettings } from "../model-settings";
import type { RuntimeStore } from "../store";

const chat = "openai-chat-completions";
const responses = "openai-responses";

it("checks chat selection in the caller's domain and preserves the default model's reasoning levels", async () => {
  const token = "fixture";
  const library = {
    ...emptyModelSettings(),
    connections: { official: { provider: "deepseek", apiKey: sealModelKey("fixture-key", token) } },
    models: {
      chat: { type: "chat", connection: "official", model: "deepseek-flash" },
      embedding: { type: "embedding", connection: "official", model: "fixture-embedding", dimensions: 3 },
    },
    defaultModel: "chat",
    embeddingModel: "embedding",
  };
  const query = vi.fn(async (sql: string, values: unknown[]) => ({
    rows: sql.startsWith("SELECT settings")
      ? [{ settings: values[0] === "owner" ? library : emptyModelSettings() }]
      : [],
  }));
  const store = {
    schema: "fixture",
    table: (name: string) => name,
    transaction: <T>(read: (client: PoolClient) => Promise<T>) => read({ query } as unknown as PoolClient),
  } as unknown as RuntimeStore;
  const settings = new RuntimeModelSettings(store, token);

  await expect(settings.checkChatSelections("owner", [
    { modelId: "chat" },
    { modelId: "embedding" },
    { modelId: "deleted" },
    { modelId: "chat", reasoningLevel: "low" },
    { modelId: "chat", reasoningLevel: "minimal" },
    { modelId: null },
    { modelId: null, reasoningLevel: "low" },
    { modelId: null, reasoningLevel: "default" },
  ])).resolves.toEqual([
    { modelAllowed: true, reasoningAllowed: true },
    { modelAllowed: false, reasoningAllowed: true },
    { modelAllowed: false, reasoningAllowed: true },
    { modelAllowed: true, reasoningAllowed: true },
    { modelAllowed: true, reasoningAllowed: false },
    // Following the domain default takes its level too: a level of its own is refused, even "default".
    { modelAllowed: true, reasoningAllowed: true },
    { modelAllowed: true, reasoningAllowed: false },
    { modelAllowed: true, reasoningAllowed: false },
  ]);
  expect(query.mock.calls.filter(([sql]) => sql.startsWith("SELECT settings"))).toHaveLength(1);
  // A run following the domain default runs at the domain level (none set here), not a level its selection holds.
  expect((await settings.resolve("owner", null, "chat", "high")).reasoningPlan[chat]).toEqual({ kind: "omit" });
  expect((await settings.resolve("owner", "chat", "chat", "high")).reasoningPlan[chat]).toMatchObject({ actual: "high" });
  await expect(settings.checkChatSelections("other", [{ modelId: "chat" }])).resolves.toEqual([
    { modelAllowed: false, reasoningAllowed: true },
  ]);
});

describe("offline model reasoning", () => {
  it("matches compatibility connections by normalized endpoint URL and applies exact endpoint controls", () => {
    const official = resolveModelReasoning("custom_openai", "https://API.DEEPSEEK.COM/", "deepseek-flash", {}, "none");
    expect(official.providerId).toBe("deepseek");
    expect(official.match).toBe("exact");
    expect(official.levels).toContain("low");
    expect(official.reasoning_plan[chat]).toMatchObject({ kind: "wire", mode: { operations: [
      { target: "thinking.type", value: { source: "literal", value: "disabled" } },
    ] } });
    const dashscope = resolveModelReasoning("dashscope", undefined, "deepseek-v4-flash", {}, "none");
    expect(dashscope.levels).not.toContain("low");
    expect(dashscope.reasoning_plan[chat]).toMatchObject({ kind: "wire", mode: { operations: [
      { target: "enable_thinking", value: { source: "literal", value: false } },
    ] } });
    const otherPath = describeModelReasoning("custom_openai", "https://api.deepseek.com/private", "deepseek-flash");
    expect(otherPath.providerId).toBeUndefined();
    expect(otherPath.match).not.toBe("exact");
  });

  it("projects the actual selected directory wire and its levels independently of overrides", () => {
    const model = describeModelReasoning("deepseek", undefined, "deepseek-v4-flash", { reasoningLevels: [] });
    expect(model.directoryWire.fields).toContain("thinking.type");
    expect(model.directoryWire.ref).toBeDefined();
    expect(model.wireOptions).toEqual(expect.arrayContaining([expect.objectContaining({ ref: model.directoryWire.ref })]));
    expect(model.directoryReasoningLevels).toContain("none");
    expect(model.levels).toEqual([]);
  });

  it("uses the DeepSeek V4 Flash catalog capability and applies the administrator override", () => {
    const baseline = describeModelReasoning("deepseek", undefined, "deepseek-v4-flash");
    expect(baseline.match).toBe("exact");
    expect(baseline.capabilities).not.toContain("vision");
    const overridden = describeModelReasoning("deepseek", undefined, "deepseek-v4-flash", {
      capabilities: [...baseline.directoryCapabilities, "vision"],
    });
    expect(overridden.directoryCapabilities).not.toContain("vision");
    expect(overridden.capabilities).toContain("vision");
  });

  it("keeps Kimi K3 off where it can be encoded and rejects it on an incompatible endpoint", () => {
    const model = "kimi-k3";
    const moonshot = resolveModelReasoning("moonshot", undefined, model, {}, "none");
    expect(moonshot.reasoning_plan[chat]).toMatchObject({
      kind: "wire", selected: "none", actual: "none",
      mode: { operations: [{ target: "reasoning_effort", value: { source: "literal", value: "none" } }] },
    });
    const wire = moonshot.wireOptions.find(option => option.provider === "moonshot" && option.fields.includes("reasoning_effort"))!;
    const routed = resolveModelReasoning("azure", "https://deployment.test", model, { reasoningWire: wire.ref }, "none");
    expect(routed.endpoints.find(endpoint => endpoint.endpoint === responses)?.directoryLevels).toContain("none");
    expect(routed.reasoning_plan[responses]).toEqual({
      selected: "none", actual: null, error: "openai-responses cannot express reasoning level none",
    });
  });

  it("takes the union of endpoint levels and rounds equal distances down", () => {
    const union = resolveModelReasoning("bigmodel", undefined, "glm-5-2", {}, "low");
    expect(union.levels).toContain("low");
    expect(union.endpoints.find(row => row.endpoint === chat)?.levels).not.toContain("low");
    expect(union.reasoning_plan[chat]).toMatchObject({ actual: "high" });
    expect(union.reasoning_plan[responses]).toMatchObject({ actual: "low" });
    const tied = resolveModelReasoning("deepseek", undefined, "deepseek-flash", {}, "medium");
    expect(tied.reasoning_plan[chat]).toMatchObject({ kind: "standard", actual: "low" });
  });

  it("lets administrators choose an endpoint wire and leaves an invalid saved address visible", () => {
    const manual = "provider/dashscope/openai-chat-completions";
    const modelWire = describeModelReasoning("openai", undefined, "gpt-5").wireOptions.find(option =>
      option.provider === "dashscope" && option.fields.includes("enable_thinking"));
    expect(modelWire).toBeDefined();
    const selected = resolveModelReasoning("openai", undefined, "gpt-5", {
      reasoningWire: modelWire!.ref, reasoningLevels: ["none", "high"],
    }, "none");
    expect(selected.reasoning_plan[chat]).toMatchObject({ kind: "wire", actual: "none" });
    expect(selected.reasoning_plan[responses]).toHaveProperty("error");
    const stale = { reasoningWire: manual + "/removed" };
    expect(describeModelReasoning("openai", undefined, "gpt-5", stale).overrides).toEqual(stale);
    expect(() => resolveModelReasoning("openai", undefined, "gpt-5", stale, "default")).toThrow(MissingReasoningWire);
  });

  it("keeps defaults empty, distinguishes missing and empty overrides, and excludes auto", () => {
    const unmatched = describeModelReasoning("custom_openai", "https://private.test", "unlisted-model");
    expect(unmatched.match).toBe("unmatched");
    expect(unmatched.levels).toEqual([]);
    const disabled = resolveModelReasoning("bigmodel", undefined, "glm-5", {}, "none");
    expect(disabled.levels).toEqual(["none"]);
    expect(disabled.reasoning_plan[chat]).toMatchObject({ kind: "wire", actual: "none" });
    const empty = resolveModelReasoning("openai", undefined, "gpt-5", { reasoningLevels: [] }, "default");
    expect(empty.levels).toEqual([]);
    expect(empty.reasoning_plan[chat]).toEqual({ kind: "omit" });
    expect(empty.reasoning_plan[responses]).toEqual({ kind: "omit" });
    const noOff = resolveModelReasoning("openai", undefined, "gpt-5", {}, "none");
    expect(noOff.reasoning_plan[chat]).toHaveProperty("error");
  });

  it("passes the catalog budget bounds into a manually selected native budget mode", () => {
    const result = resolveModelReasoning("anthropic", undefined, "claude-sonnet-4-5", {
      reasoningWire: "format/anthropic/budgetWire",
    }, "medium");
    expect(result.reasoning_plan["anthropic-messages"]).toMatchObject({
      kind: "wire", actual: "medium",
      mode: {
        budget: { min: 1024, max: 64000, clampToMaxTokens: true },
        operations: expect.arrayContaining([{
          target: "thinking.budget_tokens", value: { source: "budget" },
        }]),
      },
    });
  });
});
