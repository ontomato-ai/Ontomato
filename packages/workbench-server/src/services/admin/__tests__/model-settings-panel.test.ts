import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as panelCheck from "@ontomato/contracts/panel-check";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import {
  ADD_MODEL_ENTRY,
  DELETE_MODEL_CONNECTION,
  DELETE_MODEL_ENTRY,
  DISCOVER_MODEL_CONNECTION,
  MODEL_CONNECTION,
  MODEL_ENTRY,
  MODEL_USAGE,
  PAUSE_VECTOR_REBUILD,
  REBUILD_VECTORS,
  TEST_MODEL_CONNECTION,
} from "@ontomato/contracts/platform-object-types";
import type { ModelDescription, ModelSettingsData, OntologyAgentModel } from "@ontomato/contracts/model-settings";
import { panelFormDescriptionSchema, type PanelFormValues } from "@ontomato/contracts/panel-projection";
import { configureI18n } from "../../../i18n";
import { en } from "../../../i18n/locales/en";
import {
  modelSettingsDataReadRegistrations,
  modelSettingsServerOperations,
  PROVIDER_SPECS,
} from "../model-settings-panel";
import { platformTypeEntries } from "../../product-panels/type-table";
import { validateBuiltinProductReferences } from "../../product-panels/references";
import type { RegisteredDataReadContext } from "../../product-panels/registered-data-read";
import { validateProjectionComponent } from "../../product-panels/component-catalogue";
import type {
  PanelImpactInspector,
  PanelOperationHost,
  PanelOperationTarget,
  PanelReadServerOperation,
  SinglePanelOperationOutcome,
} from "../../product-panels/server-operations";

vi.mock("../../assistant/skills", () => ({}));
const checkChatModelSelections = vi.hoisted(() => vi.fn());
vi.mock("../../../infrastructure/agent-runtime/client", () => ({
  RuntimeClient: class {
    checkChatModelSelections = checkChatModelSelections;
  },
}));

const readModelDescription = vi.hoisted(() => vi.fn());
vi.mock("../../product-panels/java-panel-reads", async importOriginal => ({
  ...await importOriginal<typeof import("../../product-panels/java-panel-reads")>(),
  readViaJava: readModelDescription,
}));

const directory: ModelDescription = {
  match: "exact",
  providerId: "deepseek",
  directoryCapabilities: ["reasoning", "toolUse"],
  capabilities: ["reasoning", "toolUse"],
  directoryReasoningLevels: ["none", "low"],
  directoryWire: { ref: "provider/deepseek/openai-chat-completions", fields: ["thinking.type"] },
  levels: ["none", "low"],
  endpoints: [],
  wireOptions: [],
};

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

const mockFetch = vi.fn();
vi.mock("../../product-panels/operation-host", () => ({
  operationHost: () => ({
    request: (path: string, init: FetchInit) => mockFetch(path, init),
  }),
}));

const actor = {
  owner: { domainId: "domain-1", userId: "admin-1" },
  credentials: { type: "anonymous" as const, locale: "en" },
};

let storedSettings: ModelSettingsData;
let storedAgents: OntologyAgentModel[];
let storedRebuild: Record<string, unknown>;
let savedBodies: unknown[];
let savedAgentModels: Array<{ id: string; body: unknown }>;

function makeHost(): PanelOperationHost {
  return {
    initiator: actor,
    executor: actor,
    locale: "en",
    requestWorkbench: vi.fn(),
    request: (path, init) => mockFetch(path, init),
  };
}

interface TargetedWriteOp {
  inspectImpact?: PanelImpactInspector;
  execute(
    host: PanelOperationHost,
    target: PanelOperationTarget,
    input: Record<string, unknown>,
    intentId: string,
  ): Promise<SinglePanelOperationOutcome>;
}

function writeOp(id: string): TargetedWriteOp {
  const found = modelSettingsServerOperations.find((entry) => entry.handlerRef === id);
  if (!found || found.effect !== "write" || found.batch || (found.kind === "action" && !("targetInput" in found))) {
    throw new Error(`Missing targeted single write operation ${id}`);
  }
  return found as TargetedWriteOp;
}

function readOp(id: string): PanelReadServerOperation {
  const found = modelSettingsServerOperations.find((entry) => entry.handlerRef === id);
  if (!found || found.effect !== "read") throw new Error(`Missing read operation ${id}`);
  return found;
}

beforeAll(() => {
  configureI18n({
    defaultLocale: "en",
    appTextLocale: "en",
    languageSwitchEnabled: false,
    packs: {
      en: { messages: en, languageName: "English", outputInstruction: "", conclusionPrefix: "" },
    },
  });
});

beforeEach(() => {
  savedBodies = [];
  savedAgentModels = [];
  checkChatModelSelections.mockReset().mockImplementation(async (selections: { modelId: string }[]) =>
    selections.map(({ modelId }) => ({ modelAllowed: storedSettings.models[modelId]?.type === "chat", reasoningAllowed: true })));
  readModelDescription.mockReset().mockResolvedValue({ results: [{ status: "ready", payload: { description: directory, preview: [] } }] });
  storedSettings = {
    providers: { openai: { requiresApiBase: false, supportsEmbeddings: true } },
    defaultContextWindow: 262144,
    connections: {
      "openai-main": {
        provider: "openai",
        apiBase: "https://api.openai.com/v1",
        apiKey: "******1234",
      },
      "claude-main": {
        provider: "anthropic",
        apiKey: "******9999",
      },
    },
    models: {
      "gpt-4o": {
        connection: "openai-main",
        model: "gpt-4o",
        type: "chat",
        contextWindow: 128000,
        overrides: { capabilities: ["vision"] },
        extraHeaders: { "X-Org": "demo" },
      },
      "embed-3": {
        connection: "openai-main",
        model: "text-embedding-3-small",
        type: "embedding",
        dimensions: 1536,
      },
      "claude-sonnet": {
        connection: "claude-main",
        model: "claude-3-7-sonnet",
        type: "chat",
        overrides: { capabilities: ["reasoning"] },
      },
    },
    defaultModel: "gpt-4o",
    embeddingModel: "embed-3",
  };
  storedAgents = [
    { id: "11111111-1111-4111-8111-111111111111", kind: "quality", applicationId: null, name: "Question quality check", modelSelection: { modelId: "gpt-4o" } },
    { id: "22222222-2222-4222-8222-222222222222", kind: "describe", applicationId: null, name: "Program description", modelSelection: { modelId: null } },
    { id: "33333333-3333-4333-8333-333333333333", kind: "explain", applicationId: null, name: "Action explanation", modelSelection: { modelId: null } },
    { id: "44444444-4444-4444-8444-444444444444", kind: "metric", applicationId: null, name: "Metric crystallization", modelSelection: { modelId: null } },
    { id: "dd3b91b9-9214-4aa6-9937-fb07fd37b232", kind: "retrieval", applicationId: null, name: "Data retrieval", modelSelection: { modelId: "gpt-4o" } },
  ];
  storedRebuild = { configured: true, state: "PENDING", total: 10, done: 0, error: null, canRebuild: true };

  mockFetch.mockImplementation(async (path: string, init?: FetchInit) => {
    if (path === "/api/data-query/model-settings" && init?.method === "GET") {
      return Response.json({ success: true, data: storedSettings });
    }
    if (path === "/api/data-query/model-settings/save" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      savedBodies.push(body);
      storedSettings = { ...structuredClone(body), descriptions: storedSettings.descriptions,
        providers: storedSettings.providers, defaultContextWindow: storedSettings.defaultContextWindow };
      for (const connection of Object.values(storedSettings.connections)) {
        if (connection.apiKey) connection.apiKey = `******${connection.apiKey.slice(-4)}`;
      }
      return Response.json({ success: true, data: storedSettings });
    }
    if (path === "/api/data-query/model-settings/discover" && init?.method === "POST") {
      return Response.json({ success: true, data: { models: [{ id: "gpt-4o" }, { id: "gpt-4.1" }] } });
    }
    if (path === "/api/data-query/model-settings/test" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.model.type === "embedding") {
        return Response.json({ success: true, data: { type: "embedding", dimensions: body.model.dimensions } });
      }
      return Response.json({ success: true, data: { type: "chat", content: "pong" } });
    }
    if (path === "/api/data-query/ontology/ai/agent-models" && init?.method === "GET") {
      return Response.json({ success: true, data: { agents: storedAgents } });
    }
    if (path.startsWith("/api/data-query/ontology/ai/agent-models/") && init?.method === "PUT") {
      const id = decodeURIComponent(path.slice("/api/data-query/ontology/ai/agent-models/".length));
      const body = JSON.parse(String(init.body)) as { modelSelection: { modelId: string | null } };
      savedAgentModels.push({ id, body });
      const target = storedAgents.find((agent) => agent.id === id);
      if (!target) return Response.json({ success: false, message: "Not found" }, { status: 404 });
      target.modelSelection = body.modelSelection;
      return Response.json({ success: true, data: target });
    }
    if (path === "/api/data-query/businessConfig/vectorRebuildStatus") {
      return Response.json({ success: true, data: storedRebuild });
    }
    if (path === "/api/data-query/businessConfig/rebuildVectors") {
      storedRebuild = { configured: true, state: "RUNNING", total: 10, done: 0, error: null, canRebuild: false };
      return Response.json({ success: true, data: {} });
    }
    if (path === "/api/data-query/businessConfig/pauseVectorRebuild") {
      storedRebuild = { configured: true, state: "PAUSING", total: 10, done: 4, error: null, canRebuild: false };
      return Response.json({ success: true, data: {} });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${path}`);
  });
});

describe("model settings owner writes, impact confirmation, and draft reads", () => {
  it("reports the identity of a newly created model connection", async () => {
    const save = writeOp(`${MODEL_CONNECTION}.save`);
    const outcome = await save.execute(makeHost(), { kind: "draft" }, {
      values: { name: "openai-backup", provider: "openai", apiKey: "sk-backup" },
    }, "intent-1");
    expect(outcome).toMatchObject({ kind: "success", created: { objectType: MODEL_CONNECTION, primaryKey: "openai-backup" } });
  });

  it("refuses to create a connection with a blank API key", async () => {
    const save = writeOp(`${MODEL_CONNECTION}.save`);
    const outcome = await save.execute(makeHost(), { kind: "draft" }, {
      values: { name: "openai-backup", provider: "openai", apiKey: "" },
    }, "intent-1");
    expect(outcome).toMatchObject({
      kind: "refusal",
      code: "INVALID_CONNECTION",
      errors: [expect.objectContaining({ field: "/apiKey", message: expect.stringMatching(/API key.*required/i) })],
    });
    expect(savedBodies).toHaveLength(0);
  });

  it.each([
    { input: "omitted", values: {}, apiKey: "******1234" },
    { input: "blank", values: { apiKey: "" }, apiKey: "******1234" },
    { input: "replaced", values: { apiKey: "sk-replacement" }, apiKey: "sk-replacement" },
  ])("saves connection edits with the API key $input", async ({ values, apiKey }) => {
    const saveConn = writeOp(`${MODEL_CONNECTION}.save`);
    const outcome = await saveConn.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_CONNECTION, primaryKey: "openai-main" },
      { values: { ...values, apiBase: "https://proxy.example.com/v1" } },
      "intent-1",
    );
    expect(outcome).toMatchObject({ kind: "success", data: { id: "openai-main" } });
    expect(JSON.stringify(outcome)).not.toContain(apiKey);
    expect(savedBodies).toHaveLength(1);
    expect((savedBodies[0] as ModelSettingsData).connections["openai-main"]).toMatchObject({
      provider: "openai",
      apiBase: "https://proxy.example.com/v1",
      apiKey,
    });
  });

  it("inspects impact before deleting a connection or model and clears affected defaults on execute", async () => {
    const deleteConn = writeOp(DELETE_MODEL_CONNECTION);
    const impact = await deleteConn.inspectImpact!.inspect(makeHost(), [
      { target: { kind: "object", objectType: MODEL_CONNECTION, primaryKey: "openai-main" }, input: {} },
    ]);
    expect(impact?.summary).toContain("gpt-4o");
    expect(impact?.summary).toContain("embed-3");
    expect(impact?.summary).toContain("Question quality check");

    const outcome = await deleteConn.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_CONNECTION, primaryKey: "openai-main" },
      {},
      "intent-2",
    );
    expect(outcome.kind).toBe("success");
    expect(storedSettings.connections["openai-main"]).toBeUndefined();
    expect(storedSettings.models["gpt-4o"]).toBeUndefined();
    expect(storedSettings.defaultModel).toBeNull();
    expect(storedSettings.embeddingModel).toBeNull();
  });

  it("adds, renames, and deletes models with default retargeting", async () => {
    const addModel = writeOp(ADD_MODEL_ENTRY);
    const added = await addModel.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_CONNECTION, primaryKey: "openai-main" },
      { values: { name: "gpt-4.1", model: "gpt-4.1", type: "chat", contextWindow: 262144 } },
      "intent-3",
    );
    expect(added).toMatchObject({ kind: "success", created: { objectType: MODEL_ENTRY, primaryKey: "gpt-4.1" } });
    expect(storedSettings.models["gpt-4.1"]).toMatchObject({ connection: "openai-main", type: "chat", contextWindow: 262144 });

    const editModel = writeOp(`${MODEL_ENTRY}.save`);
    const editImpact = await editModel.inspectImpact!.inspect(makeHost(), [
      { target: { kind: "object", objectType: MODEL_ENTRY, primaryKey: "gpt-4o" }, input: { values: { name: "gpt-4o-renamed" } } },
    ]);
    expect(editImpact?.summary).toContain("Question quality check");

    const renamed = await editModel.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_ENTRY, primaryKey: "gpt-4o" },
      { values: { name: "gpt-4o-renamed" } },
      "intent-4",
    );
    expect(renamed.kind).toBe("success");
    expect(storedSettings.defaultModel).toBe("gpt-4o-renamed");
    expect(storedSettings.models["gpt-4o"]).toBeUndefined();

    const deleteModel = writeOp(DELETE_MODEL_ENTRY);
    const deleted = await deleteModel.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_ENTRY, primaryKey: "gpt-4o-renamed" },
      {},
      "intent-5",
    );
    expect(deleted.kind).toBe("success");
    expect(storedSettings.defaultModel).toBeNull();
  });

  it("displays directory values and lets a restored field follow the next directory match", async () => {
    const model = storedSettings.models["gpt-4o"]!;
    if (model.type !== "chat") throw new Error("Expected a chat fixture");
    delete model.overrides;
    const registration = modelSettingsDataReadRegistrations.find(read => read.typeId === MODEL_ENTRY && read.method === "form")!;
    const render = async (params: Record<string, unknown>, description = directory) => {
      const context = {
        ...actor, params, selection: { kind: "platform", typeId: MODEL_ENTRY, method: "form", primaryKey: "gpt-4o" },
        inputs: {},
        projection: {} as RegisteredDataReadContext["projection"],
        cache: {} as RegisteredDataReadContext["cache"],
      } satisfies RegisteredDataReadContext;
      const plan = await registration.plan(context);
      const result = await plan.present([
        { status: "ready" },
        { status: "ready", payload: storedSettings },
        { status: "ready", payload: { description, preview: [] } },
      ], context);
      return { form: panelFormDescriptionSchema.parse(result), reads: plan.reads };
    };
    const opened = (await render({})).form;
    expect(opened.values).toMatchObject({
      capabilities: ["reasoning", "toolUse"], reasoningLevels: ["none", "low"],
      reasoningWire: directory.directoryWire!.ref, directoryOverrides: [],
    });
    expect(opened.fields.find(field => field.path === "/reasoningWire")).toMatchObject({
      help: "Follow directory",
      control: { options: expect.arrayContaining([expect.objectContaining({
        value: directory.directoryWire!.ref, label: expect.stringContaining("thinking.type"),
      })]) },
    });
    const edited = (await render({
      changedField: "/capabilities",
      values: { ...opened.values, capabilities: ["reasoning"] },
    }, { ...directory, capabilities: ["reasoning"] })).form;
    expect(edited.values.directoryOverrides).toEqual(["capabilities"]);
    expect(edited.fields.find(field => field.path === "/capabilities")?.help).toContain("Directory values");

    const restored = await render({
      changedField: "/capabilities", values: { ...edited.values, capabilities: null },
    });
    expect(restored.form.values.capabilities).toEqual(directory.directoryCapabilities);
    expect(restored.form.values.directoryOverrides).toEqual([]);

    const changedModel = await render({ changedField: "/model", values: { ...restored.form.values, model: "another-model" } });
    expect(changedModel.reads.at(-1)?.call?.parameters.model).not.toHaveProperty("overrides");
  });

  it("shows sendDimensions only for embedding models and defaults it on", async () => {
    const registration = modelSettingsDataReadRegistrations.find(read => read.typeId === MODEL_ENTRY && read.method === "form")!;
    const render = async (primaryKey: string) => {
      const context = {
        ...actor, params: {}, selection: { kind: "platform", typeId: MODEL_ENTRY, method: "form", primaryKey },
        inputs: {},
        projection: {} as RegisteredDataReadContext["projection"],
        cache: {} as RegisteredDataReadContext["cache"],
      } satisfies RegisteredDataReadContext;
      const plan = await registration.plan(context);
      return panelFormDescriptionSchema.parse(await plan.present([
        { status: "ready" },
        { status: "ready", payload: storedSettings },
        { status: "ready", payload: { description: directory, preview: [] } },
      ], context));
    };

    const embedding = await render("embed-3");
    expect(embedding.values).toMatchObject({ dimensions: 1536, sendDimensions: true, responseMode: null });
    expect(embedding.fields.find(field => field.path === "/sendDimensions"))
      .toMatchObject({ section: "parameters", control: { kind: "switch" } });
    expect(embedding.fields.some(field => field.path === "/responseMode")).toBe(false);

    const chat = await render("gpt-4o");
    expect(chat.values).toMatchObject({ responseMode: "stream" });
    expect(chat.fields.find(field => field.path === "/responseMode"))
      .toMatchObject({ section: "parameters", control: { kind: "select" } });
    expect(chat.fields.some(field => field.path === "/sendDimensions")).toBe(false);
  });

  it("saves an embedding model's sendDimensions switch while keeping its dimensions", async () => {
    const editModel = writeOp(`${MODEL_ENTRY}.save`);
    const result = await editModel.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_ENTRY, primaryKey: "embed-3" },
      { values: { sendDimensions: false } },
      "embedding-dimensions-switch",
    );
    expect(result.kind).toBe("success");
    expect(storedSettings.models["embed-3"]).toMatchObject({ dimensions: 1536, sendDimensions: false });
  });

  it("saves a chat model's complete response mode", async () => {
    const editModel = writeOp(`${MODEL_ENTRY}.save`);
    const result = await editModel.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_ENTRY, primaryKey: "gpt-4o" },
      { values: { responseMode: "complete" } },
      "chat-response-mode",
    );
    expect(result.kind).toBe("success");
    expect(storedSettings.models["gpt-4o"]).toMatchObject({ type: "chat", responseMode: "complete" });
  });

  it("compares submitted values with the owner's current directory before saving", async () => {
    const editModel = writeOp(`${MODEL_ENTRY}.save`);
    const target = { kind: "object" as const, objectType: MODEL_ENTRY, primaryKey: "gpt-4o" };
    const saved = await editModel.execute(makeHost(), target, { values: {
      model: "deepseek-v4-flash",
      capabilities: ["toolUse", "reasoning"], reasoningLevels: ["low", "none"],
      reasoningWire: directory.directoryWire!.ref,
      directoryValues: { capabilities: [], reasoningLevels: [], reasoningWire: "stale" },
    } }, "directory-values");
    expect(saved.kind).toBe("success");
    expect(storedSettings.models["gpt-4o"]).not.toHaveProperty("overrides");
    expect(readModelDescription).toHaveBeenCalledWith(actor.owner, expect.arrayContaining([
      expect.objectContaining({ call: expect.objectContaining({ parameters: expect.objectContaining({
        target: { kind: "model", name: "gpt-4o" }, model: expect.objectContaining({ model: "deepseek-v4-flash" }),
      }) }) }),
    ]), actor.credentials);
  });

  it("writes only explicit overrides and rejects non-object request patches", async () => {
    const editModel = writeOp(`${MODEL_ENTRY}.save`);
    const target = { kind: "object" as const, objectType: MODEL_ENTRY, primaryKey: "gpt-4o" };
    const malformed = await editModel.execute(makeHost(), target,
      { values: { additionalRequestParameters: "[]" } }, "invalid-patch");
    expect(malformed).toMatchObject({ kind: "refusal", errors: [{ field: "/additionalRequestParameters" }] });
    const edited = await editModel.execute(makeHost(), target, {
      values: { capabilities: [], reasoningLevels: [], additionalRequestParameters: '{"stop":[null],"stream_options":null}' },
    }, "explicit-overrides");
    expect(edited.kind).toBe("success");
    expect(storedSettings.models["gpt-4o"]).toMatchObject({
      overrides: { capabilities: [], reasoningLevels: [] },
      additionalRequestParameters: { stop: [null], stream_options: null },
      extraHeaders: { "X-Org": "demo" },
    });
    const restored = await editModel.execute(makeHost(), target,
      { values: { capabilities: null, reasoningLevels: null } }, "restore-overrides");
    expect(restored.kind).toBe("success");
    expect(storedSettings.models["gpt-4o"]).not.toHaveProperty("overrides");
  });

  it.each<{ description: string; values: PanelFormValues }>([
    { description: "omitted defaults", values: {} },
    { description: "null defaults", values: { defaultSelection: { modelId: null }, embeddingModel: null } },
    { description: "explicit @none defaults", values: { defaultSelection: { modelId: null }, embeddingModel: "@none" } },
  ])("clears stored model selections when saving $description", async ({ values }) => {
    const saveUsage = writeOp(`${MODEL_USAGE}.save`);
    const result = await saveUsage.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" },
      { values, submittedFields: ["/defaultSelection", "/embeddingModel"] },
      "intent-clear",
    );
    expect(result).toMatchObject({ kind: "success" });
    expect(result.kind === "success" && result.data).toMatchObject({
      defaultSelection: { modelId: null },
      embeddingModel: "@none",
      taskSelections: expect.objectContaining({ quality: { modelId: "gpt-4o" } }),
    });
    expect(savedBodies).toEqual([expect.objectContaining({ defaultModel: null, embeddingModel: null })]);
  });

  it("writes reasoning-only changes, refuses a level of its own while following, and clears the override", async () => {
    storedSettings.descriptions = { "gpt-4o": directory, "claude-sonnet": directory };
    const saveUsage = writeOp(`${MODEL_USAGE}.save`);
    const target = { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" } as const;
    const save = (values: PanelFormValues, submittedFields: string[]) =>
      saveUsage.execute(makeHost(), target, { values, submittedFields }, "selection");

    expect((await save({
      defaultSelection: { modelId: "gpt-4o", reasoningLevel: "low" },
      taskSelections: { retrieval: { modelId: "gpt-4o", reasoningLevel: "none" } },
    }, ["/defaultSelection", "/taskSelections/retrieval"])).kind).toBe("success");
    expect(savedBodies).toEqual([expect.objectContaining({ defaultModel: "gpt-4o", defaultReasoningLevel: "low" })]);
    expect(savedAgentModels.at(-1)?.body).toEqual({ modelSelection: { modelId: "gpt-4o", reasoningLevel: "none" } });

    // Following the domain default takes its level too: a level of its own, even "default", is refused on the field.
    const saved = savedAgentModels.length;
    for (const reasoningLevel of ["none", "default"]) {
      const following = await save({ taskSelections: { retrieval: { modelId: null, reasoningLevel } } }, ["/taskSelections/retrieval"]);
      expect(following).toMatchObject({ kind: "refusal", errors: [{
        field: "/taskSelections/retrieval", code: "invalid_option", message: en["panels.modelSettings.usage.followLevelUnavailable"],
      }] });
    }
    expect(savedAgentModels).toHaveLength(saved);

    expect((await save({}, ["/taskSelections/retrieval"])).kind).toBe("success");
    expect(savedAgentModels.at(-1)?.body).toEqual({ modelSelection: { modelId: null } });

    const refused = await save({ taskSelections: { retrieval: { modelId: "gpt-4o", reasoningLevel: "max" } } }, ["/taskSelections/retrieval"]);
    expect(refused).toMatchObject({ kind: "refusal", errors: [{ field: "/taskSelections/retrieval", code: "invalid_option" }] });
  });

  it("preserves an unsubmitted embedding selection in the impact preview and save", async () => {
    const saveUsage = writeOp(`${MODEL_USAGE}.save`);
    const host = makeHost();
    const target = { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" } as const;
    const input = { values: { defaultSelection: { modelId: "claude-sonnet" } }, submittedFields: ["/defaultSelection"] };

    const fullImpact = await saveUsage.inspectImpact!.inspect(host, [{
      target,
      input: { values: { defaultSelection: { modelId: "claude-sonnet" }, embeddingModel: "embed-3" } },
    }]);
    expect(fullImpact).not.toBeNull();
    expect(await saveUsage.inspectImpact!.inspect(host, [{ target, input }])).toEqual(fullImpact);

    expect((await saveUsage.execute(host, target, input, "intent-partial")).kind).toBe("success");
    expect(savedBodies).toEqual([expect.objectContaining({ defaultModel: "claude-sonnet", embeddingModel: "embed-3" })]);
  });

  it("confirms default chat/embedding changes and vector rebuild actions", async () => {
    const saveUsage = writeOp(`${MODEL_USAGE}.save`);
    const impact = await saveUsage.inspectImpact!.inspect(makeHost(), [
      {
        target: { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" },
        input: { values: { defaultSelection: { modelId: "claude-sonnet" }, embeddingModel: null } },
      },
    ]);
    expect(impact?.summary).toContain("claude-sonnet");
    expect(impact?.summary).toContain("embedding");

    const saved = await saveUsage.execute(
      makeHost(),
      { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" },
      { values: { defaultSelection: { modelId: "claude-sonnet" }, embeddingModel: null } },
      "intent-6",
    );
    expect(saved.kind).toBe("success");
    expect(storedSettings.defaultModel).toBe("claude-sonnet");
    expect(storedSettings.embeddingModel).toBeNull();

    const rebuild = writeOp(REBUILD_VECTORS);
    const rebuildImpact = await rebuild.inspectImpact!.inspect(makeHost(), [
      { target: { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" }, input: {} },
    ]);
    expect(rebuildImpact).not.toBeNull();
    expect((await rebuild.execute(makeHost(), { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" }, {}, "intent-7")).kind).toBe("success");

    const pause = writeOp(PAUSE_VECTOR_REBUILD);
    expect((await pause.execute(makeHost(), { kind: "object", objectType: MODEL_USAGE, primaryKey: "domain" }, {}, "intent-8")).kind).toBe("success");
  });

  it.each<{ input: string; values: PanelFormValues; apiKey: string }>([
    { input: "omitted", values: {}, apiKey: "******1234" },
    { input: "blank", values: { apiKey: "" }, apiKey: "******1234" },
    { input: "replaced", values: { apiKey: "sk-unsaved" }, apiKey: "sk-unsaved" },
  ])("discovers and tests models with the draft API key $input", async ({ values, apiKey }) => {
    const draft = { name: "openai-main", provider: "openai", apiBase: "https://proxy.example.com/v1", ...values };
    const discover = readOp(DISCOVER_MODEL_CONNECTION);
    const discovered = await discover.execute(makeHost(), {
      target: undefined,
      input: { draft, parameters: {} },
    });
    expect(discovered).toEqual({ kind: "json", value: { models: [{ id: "gpt-4o" }, { id: "gpt-4.1" }] } });
    const discoveryCall = mockFetch.mock.calls.at(-1)!;
    expect(discoveryCall[0]).toBe("/api/data-query/model-settings/discover");
    expect(JSON.parse(String((discoveryCall[1] as FetchInit).body))).toMatchObject({
      connectionName: draft.name,
      connection: { apiKey, apiBase: draft.apiBase },
    });

    const test = readOp(TEST_MODEL_CONNECTION);
    const tested = await test.execute(makeHost(), {
      target: undefined,
      input: { draft, parameters: { modelName: "gpt-4o" } },
    });
    expect(tested).toEqual({ kind: "json", value: { type: "chat", content: "pong" } });
    const lastCall = mockFetch.mock.calls.at(-1)!;
    expect(lastCall[0]).toBe("/api/data-query/model-settings/test");
    expect(JSON.parse(String((lastCall[1] as FetchInit).body))).toMatchObject({
      connectionName: draft.name,
      connection: { apiKey, apiBase: draft.apiBase },
    });
  });

  it("tests a model directly from a declarative ObjectList row action without a form draft", async () => {
    const test = readOp(TEST_MODEL_CONNECTION);
    const tested = await test.execute(makeHost(), {
      target: undefined,
      input: { modelName: "embed-3" },
    });
    expect(tested).toEqual({ kind: "json", value: { type: "embedding", dimensions: 1536 } });
    const lastCall = mockFetch.mock.calls.at(-1)!;
    expect(lastCall[0]).toBe("/api/data-query/model-settings/test");
    expect(JSON.parse(String((lastCall[1] as FetchInit).body))).toMatchObject({
      connectionName: "openai-main",
      connection: { provider: "openai", apiKey: "******1234" },
      model: { connection: "openai-main", model: "text-embedding-3-small", type: "embedding", dimensions: 1536 },
    });
  });
});

describe("built-in model panels validation", () => {
  it("passes checkBuiltinPanelSource, projection expansion, reference checks, settings.json uses, and avoids usePanelData", async () => {
    const repoRoot = resolve(__dirname, "../../../../../..");
    const { checkBuiltinPanelSource } = await import(resolve(repoRoot, "agent-skills/ontomato-app-builder/scripts/panel-check.mjs"));
    const { components } = await import(resolve(repoRoot, "packages/apps-sdk/src/catalogue.ts"));

    const typeMap = platformTypeEntries();
    const draftReadOperationIds = [...typeMap.values()].flatMap(({ operations = [] }) =>
      operations.filter((operation) => operation.effect === "read" && operation.target.source === "draft").map((operation) => operation.id),
    );
    const connOps = typeMap.get(MODEL_CONNECTION)?.operations?.map((operation) => operation.id) ?? [];
    expect(connOps).toContain(DISCOVER_MODEL_CONNECTION);
    expect(connOps).toContain(TEST_MODEL_CONNECTION);
    expect(typeMap.get(MODEL_CONNECTION)?.reads).toHaveProperty("usages");

    const typeTable = {
      objectTypes: z.record(platformTypeTableEntrySchema).parse(Object.fromEntries(typeMap)),
    };
    const catalogueMap = new Map(components.map((component: { module: string; componentId: string }) => {
      const pkg = component.module.split("/", component.module.startsWith("@") ? 2 : 1).join("/");
      return [`${pkg}:${component.componentId}`, component];
    }));
    const readCatalogue = async () => ({ version: "1.1.2", digest: "test", components: catalogueMap });

    const panels = new Map();
    const projections = new Map();
    for (const dirName of ["model-connections", "model-usage"]) {
      const dir = resolve(repoRoot, "packages/platform-admin/resources/builtin-panels", dirName);
      await checkBuiltinPanelSource(dir, { ...panelCheck, draftReadOperationIds });
      const mod = readFileSync(resolve(dir, "panel.mjs"), "utf8");
      expect(mod).not.toContain("usePanelData");

      const reg = JSON.parse(readFileSync(resolve(dir, "registration.json"), "utf8"));
      const desc = JSON.parse(readFileSync(resolve(dir, "panel.json"), "utf8"));
      const html = readFileSync(resolve(dir, "panel.html"), "utf8");
      if (dirName === "model-connections") {
        expect(desc.manifest.members).toHaveProperty("usagesList");
        expect(desc.manifest.members.connections.config).toMatchObject({
          searchable: true,
          statusStyle: "dot",
          statusField: "statusLabel",
          subtitleField: "summary",
        });
        expect(desc.manifest.members.connectionForm.config).toMatchObject({ columns: 2 });
        expect(desc.manifest.members.deleteConnection.config).toMatchObject({ type: "danger", icon: "trash-2" });
        expect(desc.manifest.members.deleteConnection.config.plain).toBeUndefined();
        expect(desc.manifest.members.modelsList.config).toMatchObject({ groupBy: "typeLabel" });
        expect(desc.manifest.members.modelsList.config.rowActions.items[0]).toMatchObject({
          kind: "operation",
          operation: "testModel",
        });
        expect(desc.manifest.members.createModelForm.config).toMatchObject({ columns: 2 });
        expect(desc.manifest.members.editModelForm.config).toMatchObject({ columns: 2 });
        expect(html).toContain("usagesList");
        expect(html).not.toContain("openUsage");
      }
      if (dirName === "model-usage") {
        expect(desc.manifest.members.usageForm.config).toMatchObject({ showToc: false });
        expect(html).not.toContain("openConnections");
        expect(mod).toContain("setInterval");
      }
      const { state, members, ...decl } = desc.manifest;
      const placements = Object.fromEntries(Object.entries(members).map(([member, def]) => {
        if (!("component" in (def as Record<string, unknown>))) return [member, def];
        const typed = def as { id: string; name?: string; description?: string };
        const { projection, placement } = panelCheck.expandPanelAuthoringMember(member, def as never, {
          state,
          components: [...catalogueMap.values()] as never,
          typeTable,
        });
        projections.set(typed.id, panelCheck.builtinProductProjectionInputSchema.parse({
          ...projection,
          visibility: "platform",
          name: typed.name ?? member,
          description: typed.description ?? member,
        }));
        return [member, { ...placement, target: { projectionId: typed.id } }];
      }));
      const { id, input } = reg.panels[0];
      panels.set(id, panelCheck.builtinProductPanelInputSchema.parse({
        ...input,
        visibility: "platform",
        manifest: { ...decl, state, members: placements },
        content: { ...desc.content, html, module: mod },
      }));
    }

    for (const [id, proj] of projections) {
      await validateProjectionComponent(id, proj, readCatalogue as never);
    }
    await validateBuiltinProductReferences(panels, projections, readCatalogue as never);

    const settings = JSON.parse(readFileSync(resolve(repoRoot, "packages/data-engine-core/src/main/resources/applications/settings.json"), "utf8"));
    const uses = settings.declaration.panelUses as Array<{ id: string; panelId?: string; kind?: string }>;
    for (const use of uses) {
      if (use.kind === "native") {
        panelCheck.builtinNativeEntrySchema.parse(use);
      } else {
        panelCheck.builtinApplicationPanelUseSchema.parse(use);
      }
    }
    const modelUses = uses.filter((use) => use.id === "model-usage" || use.id === "model-connections");
    expect(modelUses).toHaveLength(2);
    for (const use of modelUses) {
      expect(panels.has(use.panelId!)).toBe(true);
    }
  });
});
