import express, { type NextFunction, type Request, type Response } from "express";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import type { WorkbenchIdentity } from "../../../identity/types";
import { installWorkbenchIdentity } from "../../../identity/installed";
import { EXECUTION_CONTEXT_HEADER } from "@ontomato/contracts/execution-context";
import { AGENT_DEFINITION } from "@ontomato/contracts/platform-object-types";
import { errorHandler } from "../../middleware/error-handler";
import { HttpError } from "../../../utils/errors";

const mocks = vi.hoisted(() => ({ model: vi.fn(), skills: vi.fn(), references: vi.fn(),
  grant: vi.fn(), canEdit: vi.fn(), setting: vi.fn(), options: vi.fn(), skillView: vi.fn(), hiddenSkills: vi.fn(), visibleSkills: vi.fn(), prepare: vi.fn(), agent: vi.fn(), pool: vi.fn(), choices: vi.fn() }));
vi.mock("../../../platform/agent-runtime/model-selection", () => ({ validateModelSelection: mocks.model }));
vi.mock("../../../services/assistant/skills", () => ({
  readAssistantSkillView: mocks.skillView,
  hasHiddenAssistantSkillRefs: mocks.hiddenSkills,
  visibleAssistantSkillRefs: mocks.visibleSkills,
  validateAssistantSkills: mocks.skills,
}));
vi.mock("../../../services/assistant/skill-references", () => ({ resolveAssistantSkillReferences: mocks.references }));
vi.mock("../../../services/assistant/execution-setting", () => ({ validateExecutionSetting: mocks.setting, prepareExecutionSetting: mocks.prepare, readExecutionOptions: mocks.options }));
vi.mock("../../../services/assistant/store", () => ({ assistantStore: { agent: mocks.agent } }));
vi.mock("../../../services/assistant/model-panel-form", async original => ({
  ...await original<typeof import("../../../services/assistant/model-panel-form")>(), readModelChoices: mocks.choices,
}));
vi.mock("../../../infrastructure/postgres", () => ({ getPostgresPool: mocks.pool }));
vi.mock("../../../services/skills/operations", () => ({ withDomainSkills: async (_domain: string, work: () => Promise<unknown>) => work() }));
vi.mock("../../../services/assistant/authorization", () => ({
  requireAgent: mocks.grant,
  agentAllowed: mocks.canEdit,
  requireAgentCreation: async ({ token }: { token?: string }) => {
    if (token === "bob") throw new HttpError(403, "Denied", "CREATE_FORBIDDEN");
  },
}));
import assistantRouter from "../assistant";

configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { messages: en, ...enLocaleMeta } } });
const followChoice = { value: { modelId: null }, label: "Follow domain default", description: null, disabled: false, disabledReason: null };
beforeEach(() => {
  mocks.choices.mockResolvedValue({ options: [followChoice] });
  mocks.skillView.mockResolvedValue({});
  mocks.canEdit.mockResolvedValue(true);
  mocks.hiddenSkills.mockReturnValue(false);
  mocks.visibleSkills.mockImplementation(refs => refs);
});
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.resetAllMocks();
});
installWorkbenchIdentity({
  requireDomainId: (identity: { domainId?: string | null }) => identity.domainId ?? "domain",
  async assertPermission({ token }: { token?: string }) {
    if (token === "bob") throw new HttpError(403, "Denied", "FORBIDDEN");
  },
  requirePermission: () => (req: Request, res: Response, next: NextFunction) => {
    if ((req as { userId?: string }).userId !== "alice") {
      res.status(403).json({ error: { code: "FORBIDDEN", message: "Denied" } });
      return;
    }
    next();
  },
} as unknown as WorkbenchIdentity);
const createDraftTarget = { objectType: AGENT_DEFINITION };
const form = { name: "Agent", description: "", icon: null, enabled: true, systemPrompt: "Prompt", skills: [] };
async function app() {
  const router = express();
  router.use(express.json());
  router.use((req, _res, next) => {
    Object.assign(req, { userId: req.header("x-user") ?? "alice", domainId: "domain", token: req.header("x-user") === "bob" ? "bob" : "original", apiKey: "", locale: "en" });
    next();
  });
    router.use("/api/assistant", assistantRouter);
  router.use(errorHandler);
  const server = createServer(router);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  return (body: object, user = "alice", path = "/validate", headers = {}, method = "POST") => fetch(`http://127.0.0.1:${address.port}/api/assistant/agent-definitions${path}`, {
    method, headers: { "Content-Type": "application/json", "x-user": user, ...headers }, body: JSON.stringify(body),
  });
}
it("validates the full creation form without preparing a Key or touching storage", async () => {
  mocks.references.mockReturnValue([]);
  const request = await app();
  expect((await request({ target: createDraftTarget, form })).status).toBe(204);
  expect(mocks.setting).toHaveBeenCalledWith({ domainId: "domain", userId: "alice" }, null, null,
    expect.objectContaining({ token: "original" }));
  expect(mocks.model).toHaveBeenCalledWith("domain", { modelId: null });
  expect(mocks.skills).toHaveBeenCalled();
  expect(mocks.pool).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
it("loads the actual stored reference and preserves it when the update omits the field", async () => {
  mocks.agent.mockResolvedValue({ kind: "custom", application_id: "agents", execution_user_id: "selected", skills: [] });
  const request = await app();
  expect((await request({ target: { ...createDraftTarget, id: "8f5df4a4-e30b-48cb-831a-33b759144f76" }, form })).status).toBe(204);
  expect(mocks.setting).toHaveBeenCalledWith(expect.anything(), "selected", "selected", expect.anything());
  expect(mocks.prepare).not.toHaveBeenCalled();
});
it("cannot forge the old reference or bypass a setting rejection", async () => {
  mocks.agent.mockResolvedValue({ kind: "custom", application_id: "agents", execution_user_id: "selected", skills: [] });
  mocks.setting.mockRejectedValue(new HttpError(403, "Denied", "FORBIDDEN"));
  const request = await app();
  expect((await request({ target: { ...createDraftTarget, id: "8f5df4a4-e30b-48cb-831a-33b759144f76" }, form: { ...form, executionUserId: "other" } })).status).toBe(403);
  expect(mocks.setting).toHaveBeenCalledWith(expect.anything(), "selected", "other", expect.anything());
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.pool).not.toHaveBeenCalled();
  expect((await request({ target: createDraftTarget, form, oldExecutionUserId: "other" })).status).toBe(400);
});
it("requires the same create-agent permission as a save", async () => {
  const request = await app();
  expect((await request({ target: createDraftTarget, form }, "bob")).status).toBe(403);
  expect(mocks.model).not.toHaveBeenCalled();
  expect(mocks.setting).not.toHaveBeenCalled();
});

const target = { kind: "draft" };
const id = "8f5df4a4-e30b-48cb-831a-33b759144f76";
it("opens a create form in preview without validating empty values", async () => {
  mocks.options.mockResolvedValue({ canSetExecutionUser: false, users: [] });
  const request = await app();
  const headers = { [EXECUTION_CONTEXT_HEADER]: 'preview' };
  const response = await request({ target, changedField: null }, "alice", "/form", headers);
  expect(response.status).toBe(200);
  const opened = await response.json();
  expect(opened).toMatchObject({
    values: { name: "", enabled: true, modelSelection: { modelId: null }, skills: [], classNames: [], executionUserId: null },
    save: { method: "POST", path: "/assistant/agent-definitions" },
  });
  expect(opened.values).not.toHaveProperty("sortOrder");
  expect(opened.save.bodySchema.properties).not.toHaveProperty("sortOrder");
  expect(opened.fields).toContainEqual(expect.objectContaining({
    path: "/enabledMcpServiceIds", control: { kind: "reference", objectType: "platform:ExternalMcpService", multiple: true },
  }));
  expect(opened.fields).toContainEqual(expect.objectContaining({ path: "/icon", control: { kind: "avatar" } }));
  expect(opened.fields).toContainEqual(expect.objectContaining({
    path: "/modelSelection", control: { kind: "select", presentation: "cascade", options: [followChoice] },
  }));
  expect(mocks.choices).toHaveBeenCalledWith({ domainId: "domain", userId: "alice" }, expect.objectContaining({ token: "original" }), { modelId: null });
  expect(opened.fields).toContainEqual(expect.objectContaining({ path: "/executionUserId", readOnly: true }));
  expect(mocks.setting).not.toHaveBeenCalled();
  expect(mocks.pool).not.toHaveBeenCalled();
});
it("checks and normalizes a complete typed draft without writing", async () => {
  mocks.options.mockResolvedValue({ canSetExecutionUser: true, users: [] });
  const skills = [{ name: "report", namespace: { kind: "domain", domainId: "domain" } }];
  mocks.references.mockReturnValue(skills);
  const request = await app();
  const values = { ...form, name: "  Agent  ", icon: "legacy-icon", enabled: false, modelSelection: { modelId: "test/chat" },
    skills: [{ name: "report", namespace: { kind: "domain" } }], classNames: ["Customer"], enabledMcpServiceIds: [id] };
  const response = await request({ target, changedField: null, values }, "alice", "/form");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ values: { ...values, name: "Agent", skills } });
  expect(mocks.model).toHaveBeenCalledWith("domain", { modelId: "test/chat" });
  expect(mocks.pool).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});
it("describes a rejected execution-user field without replacing the draft or writing it", async () => {
  mocks.setting.mockRejectedValue(new HttpError(403, "Domain governance administrator required", "FORBIDDEN"));
  mocks.options.mockResolvedValue({ canSetExecutionUser: false, users: [] });
  const request = await app();
  const values = { ...form, enabledMcpServiceIds: [], executionUserId: "other" };
  const response = await request({ target, changedField: null, values }, "alice", "/form");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    values,
    errors: [{ field: "/executionUserId", code: "invalid_option", message: "Domain governance administrator required" }],
  });
  expect(mocks.pool).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
});

it("opens a stored definition and checks execution permissions concurrently", async () => {
  let pendingReads = 0;
  let concurrentReads = 0;
  async function read<T>(result: T): Promise<T> {
    pendingReads++;
    concurrentReads = Math.max(concurrentReads, pendingReads);
    await new Promise(resolve => setTimeout(resolve, 80));
    pendingReads--;
    return result;
  }
  mocks.options.mockImplementation(() => read({ canSetExecutionUser: false, users: [] }));
  mocks.agent.mockImplementation(() => read({
    id, kind: "custom", application_id: "agents", name: "Stored assistant", description: "Stored", icon: "old icon", enabled: false,
    class_names: ["Customer"], enabled_mcp_service_ids: [id], sort_order: 13, system_prompt: "Explore",
    skills: [{ name: "report", namespace: { kind: "domain", domainId: "domain" } }],
    model_selection: { modelId: "test/chat" }, execution_user_id: "operator",
  }));
  const request = await app();
  const response = await request({ target: { kind: "object", objectType: "platform:AgentDefinition", primaryKey: id },
    changedField: null }, "alice", "/form");
  expect(response.status).toBe(200);
  const opened = await response.json();
  expect(opened).toMatchObject({
    values: { name: "Stored assistant", enabled: false, icon: "old icon", enabledMcpServiceIds: [id],
      classNames: ["Customer"], executionUserId: "operator", modelSelection: { modelId: "test/chat" },
      skills: [{ name: "report", namespace: { kind: "domain", domainId: "domain" } }] },
    save: { method: "PUT", path: `/assistant/agent-definitions/${id}` },
  });
  expect(opened.values).not.toHaveProperty("sortOrder");
  expect(opened.fields).toContainEqual(expect.objectContaining({
    path: "/classNames", control: { kind: "reference", objectType: "platform:ObjectType", multiple: true,
      relatedObjectTypes: ["platform:Relationship"] },
  }));
  expect(concurrentReads).toBe(2);
  expect(opened.fields).toContainEqual(expect.objectContaining({
    path: "/executionUserId", readOnly: true, readOnlyReason: en["panels.agentForm.executionReadOnly"],
  }));
  expect(mocks.options).toHaveBeenCalledWith(expect.objectContaining({ token: "original" }), null);
  expect(mocks.pool).not.toHaveBeenCalled();
});

it("fills a partial edit draft from the stored definition without treating omitted fields as submitted", async () => {
  const skill = { name: "stored-page-skill", namespace: { kind: "domain", domainId: "domain" } };
  mocks.agent.mockResolvedValue({
    id, kind: "custom", application_id: "agents", name: "Stored assistant", description: "Keep this", icon: "kept icon", enabled: false,
    class_names: ["Customer"], enabled_mcp_service_ids: [id], sort_order: 13, system_prompt: "Before",
    skills: [skill], model_selection: { modelId: "test/chat" }, execution_user_id: "operator",
  });
  mocks.options.mockResolvedValue({ canSetExecutionUser: false, users: [] });
  const { skills: _omitted, ...update } = form;
  const request = await app();
  const values = { systemPrompt: "Updated prompt" };
  const response = await request({
    target: { kind: "object", objectType: "platform:AgentDefinition", primaryKey: id }, changedField: null, values,
  }, "alice", "/form");
  expect(response.status).toBe(200);
  const described = await response.json();
  expect(described).toMatchObject({
    errors: [],
    values: { name: "Stored assistant", description: "Keep this", icon: "kept icon", enabled: false,
      classNames: ["Customer"], enabledMcpServiceIds: [id], modelSelection: { modelId: "test/chat" },
      skills: [skill], executionUserId: "operator", ...values },
  });
  expect(described.values).not.toHaveProperty("sortOrder");
  expect(mocks.model).toHaveBeenCalledWith("domain", { modelId: "test/chat" });
  const incompleteCreate = await request({ target, changedField: null, values: { ...update, name: undefined } }, "alice", "/form");
  expect((await incompleteCreate.json()).errors).toContainEqual(expect.objectContaining({ field: "/name", code: "required" }));
  expect(mocks.pool).not.toHaveBeenCalled();
  expect(described.save.bodySchema.required).not.toContain("skills");
  expect((await request({ target: { ...createDraftTarget, id }, form: update })).status).toBe(204);
  expect((await request({ target: createDraftTarget, form: update })).status).toBe(400);
  expect(mocks.skills).not.toHaveBeenCalled();
});

it("projects stored form skills through the current caller's skill view without changing the saved values", async () => {
  const skill = { name: "hidden-page-skill", namespace: { kind: "domain", domainId: "domain" } };
  const skillView = { currentCaller: "alice" };
  mocks.skillView.mockResolvedValue(skillView);
  mocks.visibleSkills.mockReturnValue([]);
  mocks.options.mockResolvedValue({ canSetExecutionUser: false, users: [] });
  mocks.agent.mockResolvedValue({
    id, kind: "custom", application_id: "agents", name: "Stored assistant", description: "", icon: null, enabled: true,
    class_names: [], enabled_mcp_service_ids: [], sort_order: 0, system_prompt: "Before",
    skills: [skill], model_selection: { modelId: null }, execution_user_id: null,
  });
  const request = await app();
  const response = await request({
    target: { kind: "object", objectType: "platform:AgentDefinition", primaryKey: id }, changedField: null,
  }, "alice", "/form");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ values: { skills: [] } });
  expect(mocks.visibleSkills).toHaveBeenCalledWith([skill], skillView);
  expect(mocks.skillView).toHaveBeenCalledTimes(1);
  expect(mocks.pool).not.toHaveBeenCalled();
});


it("opens a view-only object form without menu permission and refuses edit validation", async () => {
  mocks.canEdit.mockResolvedValue(false);
  mocks.options.mockResolvedValue({ canSetExecutionUser: true, users: [] });
  mocks.agent.mockResolvedValue({
    id, kind: "custom", application_id: "agents", name: "Read-only assistant", description: "", icon: null, enabled: true,
    class_names: [], enabled_mcp_service_ids: [], sort_order: 0, system_prompt: "",
    skills: [], model_selection: { modelId: null }, execution_user_id: null,
  });
  const request = await app();
  const response = await request({ target: { kind: "object", objectType: AGENT_DEFINITION, primaryKey: id }, changedField: null }, "bob", "/form");
  expect(response.status).toBe(200);
  const opened = await response.json();
  expect(opened.fields.length).toBeGreaterThan(0);
  expect(opened.fields.every((field: { readOnly: boolean }) => field.readOnly)).toBe(true);
  expect(mocks.grant).toHaveBeenCalledWith(expect.any(Object), "VIEW", expect.objectContaining({ token: "bob" }));

  mocks.grant.mockRejectedValueOnce(new HttpError(403, "Product edit Grant required", "PRODUCT_FORBIDDEN"));
  const denied = await request({ target: { ...createDraftTarget, id }, form }, "bob");
  expect(denied.status).toBe(403);
  expect((await denied.json()).error.code).toBe("PRODUCT_FORBIDDEN");
  expect(mocks.grant).toHaveBeenLastCalledWith(expect.any(Object), "EDIT", expect.objectContaining({ token: "bob" }));
  expect(mocks.model).not.toHaveBeenCalled();
});
