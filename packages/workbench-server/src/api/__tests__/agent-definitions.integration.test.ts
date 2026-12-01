import { randomUUID } from "node:crypto";
import pg from "pg";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assistantAgentDefinitionListSchema, assistantAgentInputSchema } from "@ontomato/contracts/assistant-chat";
import { AGENT_DEFINITION, DELETE_AGENT } from "@ontomato/contracts/panel-client-requests";
import { panelFormDescriptionSchema } from "@ontomato/contracts/panel-projection";

const state = vi.hoisted(() => ({ pool: undefined as pg.Pool | undefined, schema: "", skillView: vi.fn(), hiddenSkills: vi.fn(), visibleSkills: vi.fn(), validateSkills: vi.fn().mockResolvedValue([]), setting: vi.fn(), prepare: vi.fn() }));
const authorization = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("../../utils/backend-client", async original => ({
  ...await original<typeof import("../../utils/backend-client")>(),
  backendPost: authorization.post,
}));
vi.mock("../../config/environment", async original => {
  const { environment } = await original<typeof import("../../config/environment")>();
  return { environment: { ...environment, agentRuntime: () => ({
    ...environment.agentRuntime(), queryServiceToken: "fixture-service",
  }) } };
});
const certainSkillView = { requireCertainStoredSkill: () => undefined };
vi.mock("../../infrastructure/postgres", () => ({
  getPostgresPool: () => state.pool,
  qualifiedTable: (name: string) => `"${state.schema}"."${name}"`,
}));
vi.mock("../../infrastructure/agent-runtime/client", () => ({ RuntimeClient: class {
  async checkChatModelSelections(selections: { modelId: string | null; reasoningLevel?: string }[]) {
    return selections.map(({ modelId, reasoningLevel }) => ({
      modelAllowed: modelId === null || modelId === "configured",
      reasoningAllowed: modelId === null ? reasoningLevel === undefined : reasoningLevel !== "max",
    }));
  }
} }));
vi.mock("../../services/assistant/execution-setting", () => ({
  validateExecutionSetting: state.setting,
  prepareExecutionSetting: state.prepare,
  readExecutionOptions: async () => ({ canSetExecutionUser: false, users: [], selected: null }),
}));
vi.mock("../../services/assistant/skills", () => ({
  validateAssistantSkills: state.validateSkills,
  readAssistantSkillView: state.skillView,
  hasHiddenAssistantSkillRefs: state.hiddenSkills,
  visibleAssistantSkillRefs: state.visibleSkills,
}));
vi.mock("../../services/skills/operations", () => ({ withDomainSkills: async (_domain: string, work: () => Promise<unknown>) => work() }));
// The model settings owner's choices for the form's model field come from the data engine, which this suite does not run.
vi.mock("../../services/assistant/model-panel-form", async original => ({
  ...await original<typeof import("../../services/assistant/model-panel-form")>(),
  readModelChoices: async () => ({ options: [] }),
}));
import { configureI18n } from "../../i18n";
import { en, enLocaleMeta } from "../../i18n/locales/en";
import { installWorkbenchIdentity } from "../../identity/installed";
import type { WorkbenchIdentity } from "../../identity/types";
import assistantRouter from "../routes/assistant";
import { HttpError } from "../../utils/errors";
import { createAgentDefinition, filterReadableAgentDefinitions, saveAgentDefinition, saveAgentDefinitionSnapshot, validateAgentDefinition, type AgentDefinitionSkillSelection } from "../../services/assistant/definitions";
import { listAgentExecutionUserRelations, listAgentSkillRelations } from "../../services/assistant/definition-relations";
import { readAssistantSkillView } from "../../services/assistant/skills";
import type { PanelOperationHost } from "../../services/product-panels/server-operations";
import { tForLocale } from "../../i18n";
import { agentDefinitionOperations } from "../../services/product-panels/agent-definition-operations";
import { ready, refusalsOf } from "../../services/product-panels/__tests__/availability-fixture";
import { readDiagnosisModel, saveDiagnosisModel } from "../../services/ops-diagnosis/model-settings";

const database = process.env.RUNTIME_TEST_DATABASE_URL;
// A database-backed suite never skips silently: the integration command requires a disposable database.
if (!database)
  throw new Error("Set RUNTIME_TEST_DATABASE_URL to a disposable PostgreSQL database");

describe("agent definitions on PostgreSQL", () => {
  let server: Server;
  let base: string;
  const owner = { userId: "owner", domainId: "skill-selection" };
  const savedSkill = { namespace: { kind: "domain" as const, domainId: owner.domainId }, name: "stored-page-skill" };
  let viewedKeys: string[] = [];
  const form = { name: "Agent", description: "", icon: null, enabled: true, systemPrompt: "Before" };
  const write = (method: string, id: string, input: object) => fetch(base + (method === "POST" ? "" : "/" + id), {
    method, headers: { "Content-Type": "application/json", "Idempotency-Key": id }, body: JSON.stringify(input),
  });
  const stored = async (id: string) => (await state.pool!.query(
    `SELECT * FROM "${state.schema}".assistant_agents WHERE id=$1`, [id],
  )).rows[0];
  const skillWrites = async (id: string) => (await state.pool!.query(
    `SELECT agent_id FROM "${state.schema}".skill_writes WHERE agent_id=$1`, [id],
  )).rowCount;

  beforeAll(async () => {
    state.schema = `agent_definition_${randomUUID().replaceAll("-", "")}`;
    state.pool = new pg.Pool({ connectionString: database });
    await state.pool.query(`CREATE SCHEMA "${state.schema}"`);
    await state.pool.query(`CREATE TABLE "${state.schema}".assistant_agents (
      id uuid PRIMARY KEY, domain_id text, kind text, name text, description text, enabled boolean,
      system_prompt text, engine text NOT NULL DEFAULT 'pi', model_selection jsonb, skills jsonb, icon text, class_names jsonb,
      enabled_mcp_service_ids jsonb, delegation_targets jsonb, sort_order integer, execution_user_id text, model_reference_migrated boolean,
      owner_id text, application_id text NOT NULL DEFAULT 'agents')`);
    await state.pool.query(`CREATE TABLE "${state.schema}".ops_diagnosis_settings (domain_id text PRIMARY KEY, model_selection jsonb NOT NULL, model_reference_migrated boolean)`);
    await state.pool.query(`CREATE TABLE "${state.schema}".skill_writes (agent_id uuid);
      CREATE FUNCTION "${state.schema}".record_skill_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO "${state.schema}".skill_writes VALUES (NEW.id); RETURN NEW; END $$;
      CREATE TRIGGER record_skill_write AFTER UPDATE OF skills ON "${state.schema}".assistant_agents
        FOR EACH ROW EXECUTE FUNCTION "${state.schema}".record_skill_write()`);
    authorization.post.mockImplementation((endpoint, _url, body) => {
      if (endpoint === "object-authorization-decide-batch")
        return { text: JSON.stringify({ decisions: body.requests.map(() => ({ allowed: true })) }) };
      if (endpoint === "object-authorization-read-ranges")
        return { text: JSON.stringify({ ranges: { VIEW: { authorId: owner.userId, fixed: false, all: false, objectIds: viewedKeys } } }) };
      if (endpoint === "object-authorization-retire") return { text: "" };
      if (endpoint === "object-authorization-first-publication")
        return { text: JSON.stringify({ status: "granted" }) };
      throw new Error(`Unexpected backend endpoint: ${endpoint}`);
    });
    state.skillView.mockResolvedValue(certainSkillView);
    state.hiddenSkills.mockImplementation((_refs, skillView: { hidden?: boolean }) => skillView.hidden === true);
    state.visibleSkills.mockImplementation((refs, skillView: { hidden?: boolean }) => skillView.hidden ? [] : refs);
    configureI18n({
      defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: true,
      packs: {
        en: { messages: en, ...enLocaleMeta },
        "zh-CN": { ...enLocaleMeta, messages: {
          ...en, "panels.agentDefinition.presetCannotDelete": "此智能体为预置智能体",
        } as typeof en },
      },
    });

    installWorkbenchIdentity({ requireDomainId: () => owner.domainId } as unknown as WorkbenchIdentity);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, owner, { token: "editor", locale: req.header("Accept-Language") ?? "en" });
      next();
    });
    app.use("/api/assistant", assistantRouter);
    server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/assistant/agent-definitions`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (state.pool) {
      await state.pool.query(`DROP SCHEMA "${state.schema}" CASCADE`);
      await state.pool.end();
    }
  });
  it("paginates only visible definition summaries, including a disabled author or VIEW grant", async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
    const [author, granted, hidden, foreign, builder, diagnosis, after] = ids;
    viewedKeys = [granted, foreign, builder, diagnosis];
    const samples = [
      [author, owner.domainId, "author", owner.userId, 0, "agents"],
      [granted, owner.domainId, "granted", null, 0, "agents"],
      [hidden, owner.domainId, "hidden", "another", 0, "agents"],
      [foreign, "foreign-domain", "foreign", owner.userId, 0, "agents"],
      [builder, owner.domainId, "app-builder", owner.userId, 0, "app-builder"],
      [diagnosis, owner.domainId, "ops-diagnosis", owner.userId, 0, "operations"],
      [after, owner.domainId, "later", owner.userId, 1, "agents"],
    ];
    for (const sample of samples)
      await state.pool!.query(`INSERT INTO "${state.schema}".assistant_agents
        (id,domain_id,kind,owner_id,sort_order,application_id,name,description,enabled,system_prompt,skills,execution_user_id)
        VALUES ($1,$2,$3,$4,$5,$6,'Same name','Summary',false,'Hidden prompt',$7,'hidden-user')`, [...sample, JSON.stringify([savedSkill])]);
    state.skillView.mockClear();
    authorization.post.mockClear();
    const first = await fetch(`${base}?limit=1`);
    expect(first.status).toBe(200);
    const page = assistantAgentDefinitionListSchema.parse(await first.json());
    expect(page.agents).toEqual([{ id: author, name: "Same name", description: "Summary", enabled: false, icon: null, applicationId: "agents" }]);
    expect(page.nextCursor).not.toBeNull();
    const next = await fetch(`${base}?limit=2&cursor=${encodeURIComponent(page.nextCursor!)}`);
    expect(next.status).toBe(200);
    const last = assistantAgentDefinitionListSchema.parse(await next.json());
    expect(last.agents.map(agent => agent.id)).toEqual([granted, after]);
    expect(last.nextCursor).toBeNull();
    expect((await fetch(`${base}?cursor=invalid`)).status).toBe(400);
    expect(authorization.post.mock.calls.map(([endpoint, , body]) => [endpoint, body])).toEqual([
      ["object-authorization-read-ranges", { kind: "AGENT", verbs: ["VIEW"] }],
      ["object-authorization-read-ranges", { kind: "AGENT", verbs: ["VIEW"] }],
    ]);
    expect(state.skillView).not.toHaveBeenCalled();

    const viewer = { token: "editor" };
    await expect(listAgentExecutionUserRelations(owner, viewer, granted)).resolves.toEqual([
      { id: granted, name: "Same name", executionUserId: "hidden-user" },
    ]);
    expect(state.skillView).not.toHaveBeenCalled();
    state.skillView.mockResolvedValueOnce({ hidden: true });
    await expect(listAgentSkillRelations(owner, viewer, granted)).resolves.toEqual([{ id: granted, name: "Same name", skills: [] }]);
    await expect(listAgentSkillRelations(owner, viewer, granted)).resolves.toEqual([{ id: granted, name: "Same name", skills: [savedSkill] }]);
    await expect(listAgentSkillRelations(owner, viewer, hidden)).resolves.toEqual([]);
    await state.pool!.query(`DELETE FROM "${state.schema}".assistant_agents WHERE id=ANY($1::uuid[])`, [ids]);
    viewedKeys = [];
  });

  it("uses the same localized refusal for the delete button, agent operation and REST request", async () => {
    const [, remove] = agentDefinitionOperations;
    expect(remove.handlerRef).toBe(DELETE_AGENT);
    const locale = "zh-CN";
    const actor = { owner, credentials: { token: "editor", locale } };
    const host: PanelOperationHost = {
      initiator: actor, executor: actor, locale,
      request: async () => { throw new Error("The definition owner is the Workbench Server"); },
      requestWorkbench: (path, init) => fetch(base.slice(0, -"/assistant/agent-definitions".length) + path, {
        ...init, headers: { "Accept-Language": locale },
      }),
    };
    const target = (id: string) => ({ kind: "object" as const, objectType: AGENT_DEFINITION, primaryKey: id });
    const insert = async (kind: string, id = randomUUID()) => {
      await state.pool!.query(
        `INSERT INTO "${state.schema}".assistant_agents (id,domain_id,kind) VALUES($1,$2,$3)`,
        [id, owner.domainId, kind],
      );
      return id;
    };
    // The Java owner answers the reader's edit right on the stored agent; the preset rule is the definition owner's.
    const refusal = async (id: string) => (await refusalsOf(remove, [target(id)], () => ready(true),
      { context: { ...actor, locale } })).refusals[0];
    const reason = tForLocale(locale, "panels.agentDefinition.presetCannotDelete");
    expect(reason).not.toBe(tForLocale("en", "panels.agentDefinition.presetCannotDelete"));
    for (const kind of ["regular", "analysis", "knowledge-governance"]) {
      const id = await insert(kind);
      expect(await refusal(id)).toEqual({ reason });
      const response = await fetch(base + "/" + id, { method: "DELETE", headers: { "Accept-Language": locale } });
      expect(response.status).toBe(403);
      expect((await response.json()).error).toEqual({ code: "PRESET_AGENT_READ_ONLY", message: reason });
      expect(await remove.execute(host, target(id))).toEqual({
        kind: "refusal", code: "PRESET_AGENT_READ_ONLY", message: reason,
      });
      expect(await stored(id)).toMatchObject({ kind });
      await state.pool!.query(`DELETE FROM "${state.schema}".assistant_agents WHERE id=$1`, [id]);
    }
    const custom = randomUUID();
    await insert(custom, custom);
    expect(await refusal(custom)).toBeUndefined();
    expect(await remove.execute(host, target(custom))).toMatchObject({ kind: "success" });
    expect(await stored(custom)).toBeUndefined();
    await expect(refusal(custom)).rejects.toMatchObject({ status: 404 });
    expect((await fetch(base + "/" + custom, { method: "DELETE" })).status).toBe(404);
  });
  it("creates and replays a UUID definition with its selected class range", async () => {
    const id = randomUUID();
    const input = assistantAgentInputSchema.parse({ name: "Scoped agent", description: "", icon: null,
      enabled: true, systemPrompt: "Analyze the selected classes", skills: [], classNames: ["org"], enabledMcpServiceIds: [], sortOrder: 0 });
    const owner = { userId: "owner", domainId: "domain" };
    authorization.post.mockClear();
    const result = await createAgentDefinition(id, input, owner, {});
    expect(result.id).toBe(id);
    expect(result.classNames).toEqual(["org"]);
    expect(await createAgentDefinition(id, input, owner, {})).toEqual(result);
    const stored = await state.pool!.query(`SELECT kind FROM "${state.schema}".assistant_agents WHERE id=$1`, [id]);
    expect(stored.rows[0].kind).toBe(id);
    expect(authorization.post.mock.calls.map(([endpoint, , body]) => [endpoint, body])).toEqual([
      ["object-authorization-decide-batch", { requests: [{ create: "AGENT" }] }],
      ["object-authorization-decide-batch", { requests: [{ create: "AGENT" }] }],
    ]);
  });
  it.each([{ kind: "domain" }, { kind: "policy", policyId: "analyst-policy" }])(
    "writes first publication once for $kind access", async (publicationAccess) => {
      const id = randomUUID();
      const input = assistantAgentInputSchema.parse({ ...form, skills: [], publicationAccess });
      authorization.post.mockClear();
      const created = await createAgentDefinition(id, input, owner, { token: "editor" });
      expect(await createAgentDefinition(id, input, owner, { token: "editor" })).toEqual(created);
      expect(authorization.post.mock.calls.filter(([endpoint]) => endpoint === "object-authorization-first-publication"))
        .toEqual([[
          "object-authorization-first-publication", expect.stringMatching(/\/authorization\/objects\/first-publication$/u),
          { target: { domainId: owner.domainId, kind: "AGENT", id },
            ownerFacts: { ownerId: owner.userId, state: "DRAFT" }, access: publicationAccess },
          expect.objectContaining({ headers: expect.objectContaining({ tk: "editor" }) }),
        ]]);
    },
  );
  it("defaults to PI, stores Codex, and preserves the engine on an omitted update", async () => {
    const id = randomUUID();
    const input = assistantAgentInputSchema.parse({ ...form, skills: [] });
    expect((await createAgentDefinition(id, input, owner, {})).engine).toBe("pi");
    expect((await saveAgentDefinition(id, { ...input, engine: "codex" }, owner, {})).engine).toBe("codex");
    const { engine: _engine, ...unchanged } = input;
    expect((await saveAgentDefinition(id, { ...unchanged, name: "Renamed" }, owner, {})).engine).toBe("codex");
  });

  it("keeps stored order on an omitted update and accepts explicit order", async () => {
    const id = randomUUID(), owner = { userId: "owner", domainId: "ordering" };
    const input = assistantAgentInputSchema.parse({ name: "Ordered", description: "", icon: null,
      enabled: true, systemPrompt: "", skills: [] });
    expect((await createAgentDefinition(id, input, owner, {})).sortOrder).toBe(0);
    expect((await saveAgentDefinition(id, { ...input, sortOrder: 7 }, owner, {})).sortOrder).toBe(7);
    expect((await saveAgentDefinition(id, { ...input, name: "Renamed" }, owner, {})).sortOrder).toBe(7);
    expect((await saveAgentDefinition(id, { ...input, sortOrder: 0 }, owner, {})).sortOrder).toBe(0);
  });
  it("round-trips delegation target null, empty, and configured lists through full and panel partial saves", async () => {
    const id = randomUUID();
    const targets = [
      { providerId: "workbench", agentId: randomUUID() },
      { providerId: "ontology", agentId: "dd3b91b9-9214-4aa6-9937-fb07fd37b232" },
    ];
    const input = assistantAgentInputSchema.parse({ ...form, skills: [] });
    expect((await createAgentDefinition(id, input, owner, {})).delegationTargets).toBeNull();
    expect((await stored(id)).delegation_targets).toBeNull();
    const sqlNull = async () => (await state.pool!.query(
      `SELECT delegation_targets IS NULL AS is_null FROM "${state.schema}".assistant_agents WHERE id=$1`, [id],
    )).rows[0].is_null;
    expect(await sqlNull()).toBe(true);

    const configured = { ...input, delegationTargets: targets };
    expect((await saveAgentDefinition(id, configured, owner, {})).delegationTargets).toEqual(targets);
    expect((await stored(id)).delegation_targets).toEqual(targets);

    const { delegationTargets: _delegationTargets, ...omitted } = configured;
    expect((await saveAgentDefinition(id, omitted, owner, {})).delegationTargets).toEqual(targets);
    expect((await stored(id)).delegation_targets).toEqual(targets);

    const selection = { credentials: { token: "editor" }, view: certainSkillView as unknown as AgentDefinitionSkillSelection["view"] };
    const { delegationTargets: _panelTargets, ...valuesWithoutTargets } = configured;
    await saveAgentDefinitionSnapshot(id, {
      values: { ...valuesWithoutTargets, name: "Panel rename" },
      submittedFields: ["/name"],
    }, owner, { token: "editor" }, selection);
    expect((await stored(id)).delegation_targets).toEqual(targets);

    const cleared = await saveAgentDefinitionSnapshot(id, {
      values: { ...configured, delegationTargets: null },
      submittedFields: ["/delegationTargets"],
    }, owner, { token: "editor" }, selection);
    expect(cleared.definition.delegationTargets).toBeNull();
    expect((await stored(id)).delegation_targets).toBeNull();
    expect(await sqlNull()).toBe(true);

    const empty = await saveAgentDefinitionSnapshot(id, {
      values: { ...configured, delegationTargets: [] },
      submittedFields: ["/delegationTargets"],
    }, owner, { token: "editor" }, selection);
    expect(empty.definition.delegationTargets).toEqual([]);
    expect((await stored(id)).delegation_targets).toEqual([]);
  });

  it("updates other fields without validating or writing the absent skills column", async () => {
    const id = randomUUID();
    expect((await write("POST", id, { ...form, skills: [savedSkill] })).status).toBe(201);
    state.validateSkills.mockClear();
    state.skillView.mockClear();
    state.hiddenSkills.mockClear();
    state.skillView.mockResolvedValueOnce({ hidden: true });
    const updated = await write("PUT", id, { ...form, name: "Renamed", systemPrompt: "After", modelSelection: { modelId: "configured" } });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ skills: [] });
    expect(await stored(id)).toMatchObject({
      name: "Renamed", system_prompt: "After", model_selection: { modelId: "configured" }, skills: [savedSkill],
    });
    expect(state.validateSkills).not.toHaveBeenCalled();
    expect(state.hiddenSkills).not.toHaveBeenCalled();
    expect(state.skillView).toHaveBeenCalledTimes(1);
    expect(await skillWrites(id)).toBe(0);
    expect((await write("POST", randomUUID(), form)).status).toBe(400);
  });
  it("keeps rejected draft values in a form result and returns field errors when saving", async () => {
    const id = randomUUID();
    expect((await write("POST", id, { ...form, skills: [] })).status).toBe(201);
    const target = { kind: "object" as const, objectType: AGENT_DEFINITION, primaryKey: id };
    const values = {
      ...form, name: "Unsaved name", modelSelection: { modelId: "test/missing" },
      skills: [], classNames: [], enabledMcpServiceIds: [],
    };
    const errors = [{
      field: "/modelSelection", code: "target_unavailable", message: "The selected model does not exist in this domain",
    }];
    const describeForm = (draft?: typeof values) => fetch(base + "/form", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target, values: draft, changedField: null }),
    });

    const draft = await describeForm(values);
    expect(draft.status).toBe(200);
    const draftForm = panelFormDescriptionSchema.parse(await draft.json());
    expect(draftForm).toMatchObject({ values, errors });
    expect(draftForm.fields.find(field => field.path === "/delegationTargets")).toMatchObject({
      section: "capabilities",
      control: { kind: "reference", objectType: AGENT_DEFINITION, multiple: true },
    });
    expect(panelFormDescriptionSchema.parse(await (await describeForm()).json()).errors).toEqual([]);

    const credentials = { token: "editor", locale: "en" };
    const actor = { owner, credentials };
    const host = {
      initiator: actor, executor: actor, skillView: await readAssistantSkillView(owner.domainId, credentials),
      requestWorkbench: (path: string, init: NonNullable<Parameters<typeof fetch>[1]>) =>
        fetch(new URL(`/api${path}`, base), { ...init, headers: { "Content-Type": "application/json" } }),
      request: async () => { throw new Error("The definition owner is the Workbench Server"); },
    };
    const receipt = await agentDefinitionOperations[0].execute(host, target, { values }, id);
    expect(receipt).toMatchObject({ kind: "refusal", code: "INVALID_REQUEST", errors });
    expect((await stored(id)).name).toBe(form.name);
  });

  it("keeps visible skills in the display of an update draft that omits skills", async () => {
    const id = randomUUID();
    const hiddenSkill = { ...savedSkill, name: "hidden-page-skill" };
    expect((await write("POST", id, { ...form, skills: [savedSkill, hiddenSkill] })).status).toBe(201);
    state.validateSkills.mockClear();
    state.hiddenSkills.mockClear();

    const target = { kind: "object", objectType: AGENT_DEFINITION, primaryKey: id };
    const values = { ...form, name: "Draft name", modelSelection: { modelId: null },
      classNames: [], enabledMcpServiceIds: [], executionUserId: null };
    const describeForm = async (draft?: typeof values) => {
      state.skillView.mockResolvedValueOnce({ hidden: true });
      state.visibleSkills.mockImplementationOnce((refs: typeof savedSkill[]) => refs.filter(ref => ref.name !== hiddenSkill.name));
      const response = await fetch(base + "/form", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, values: draft, changedField: null }),
      });
      expect(response.status).toBe(200);
      return panelFormDescriptionSchema.parse(await response.json());
    };
    const baseline = await describeForm();
    const draft = await describeForm(values);
    expect(draft.values.name).toBe(values.name);
    expect(baseline.values.skills).toEqual([savedSkill]);
    expect(draft.values.skills).toEqual(baseline.values.skills);
    expect(state.validateSkills).not.toHaveBeenCalled();
    expect(state.hiddenSkills).not.toHaveBeenCalled();
    expect((await stored(id)).skills).toEqual([savedSkill, hiddenSkill]);
    expect(await skillWrites(id)).toBe(0);
  });
  it("clears an explicitly submitted empty skill array through the existing validator", async () => {
    const id = randomUUID();
    expect((await write("POST", id, { ...form, skills: [savedSkill] })).status).toBe(201);
    expect((await write("PUT", id, { ...form, skills: [] })).status).toBe(200);
    expect(state.validateSkills).toHaveBeenLastCalledWith(owner.domainId, [], expect.objectContaining({ token: "editor" }), expect.anything());
    expect((await stored(id)).skills).toEqual([]);
    expect(await skillWrites(id)).toBe(1);
  });
  it.each([
    { skills: [] }, { skills: [{ namespace: { kind: "domain", domainId: owner.domainId }, name: "other-skill" }] },
  ])(
    "rejects an explicit change with a valid hidden reference before writing or preparing a Key",
    async ({ skills }) => {
      const id = randomUUID();
      expect((await write("POST", id, { ...form, skills: [savedSkill] })).status).toBe(201);
      const before = await stored(id);
      state.prepare.mockClear();
      state.skillView.mockResolvedValueOnce({ hidden: true });
      const refusal = await write("PUT", id, { ...form, name: "Must not persist", executionUserId: "other", skills });
      expect(refusal.status).toBe(403);
      expect(await refusal.text()).not.toContain(savedSkill.name);
      expect(await stored(id)).toEqual(before);
      expect(await skillWrites(id)).toBe(0);
      expect(state.prepare).not.toHaveBeenCalled();
    },
  );
  it("defaults execution to self and preserves a selected user on an omitted update", async () => {
    const id = randomUUID(), owner = { userId: "owner", domainId: "execution" };
    const input = assistantAgentInputSchema.parse({ name: "Execution", description: "", icon: null,
      enabled: true, systemPrompt: "Prompt", skills: [] });
    expect((await createAgentDefinition(id, input, owner, {})).executionUserId).toBeNull();
    expect((await saveAgentDefinition(id, { ...input, executionUserId: "target" }, owner, {})).executionUserId).toBe("target");
    expect((await saveAgentDefinition(id, { ...input, name: "Updated" }, owner, {})).executionUserId).toBe("target");
  });
  it("rejects unauthorized execution changes before either the definition or Key changes", async () => {
    const id = randomUUID(), owner = { userId: "operator", domainId: "denied" };
    const input = assistantAgentInputSchema.parse({ name: "Protected", description: "", icon: null,
      enabled: true, systemPrompt: "Prompt", skills: [], executionUserId: "selected" });
    await createAgentDefinition(id, input, owner, { token: "original" });
    const before = (await state.pool!.query(`SELECT * FROM "${state.schema}".assistant_agents WHERE id=$1`, [id])).rows[0];
    state.prepare.mockClear();
    state.setting.mockImplementation(async (_owner, oldId, newId) => {
      if (oldId !== newId) throw new HttpError(403, "Denied", "FORBIDDEN");
    });
    for (const executionUserId of [null, "other"]) {
      await expect(saveAgentDefinition(id, { ...input, executionUserId }, owner, { token: "original" }))
        .rejects.toMatchObject({ status: 403 });
    }
    expect((await state.pool!.query(`SELECT * FROM "${state.schema}".assistant_agents WHERE id=$1`, [id])).rows[0]).toEqual(before);
    expect(state.prepare).not.toHaveBeenCalled();
    const { executionUserId: _omitted, ...otherFields } = input;
    await validateAgentDefinition({ target: { objectType: AGENT_DEFINITION, id }, form: otherFields }, owner, { token: "original" });
    expect(state.prepare).not.toHaveBeenCalled();
    state.setting.mockReset();
  });
  it("persists selection, accepts default and rejects a missing reference before writing", async () => {
    const id = randomUUID(), owner = { userId: "owner", domainId: "selection" };
    const input = assistantAgentInputSchema.parse({ name: "Selected", description: "", icon: null, enabled: true, systemPrompt: "Test", skills: [], modelSelection: { modelId: "configured" } });
    expect((await createAgentDefinition(id, input, owner, {})).modelSelection).toEqual({ modelId: "configured" });
    await expect(saveAgentDefinition(id, { ...input, modelSelection: { modelId: "test/missing" } }, owner, {})).rejects.toMatchObject({ status: 400 });
    expect((await saveAgentDefinition(id, { ...input, modelSelection: { modelId: null } }, owner, {})).modelSelection).toEqual({ modelId: null });
    const thinking = { modelId: "configured", reasoningLevel: "low" } as const;
    expect((await saveAgentDefinition(id, { ...input, modelSelection: thinking }, owner, {})).modelSelection).toEqual(thinking);
    await expect(saveAgentDefinition(id, { ...input, modelSelection: { modelId: "configured", reasoningLevel: "max" } }, owner, {}))
      .rejects.toMatchObject({ status: 400 });
    // Following the domain default takes its level too: a level of its own is refused.
    await expect(saveAgentDefinition(id, { ...input, modelSelection: { modelId: null, reasoningLevel: "low" } }, owner, {}))
      .rejects.toMatchObject({ status: 400 });
  });
  it("checks an agent operation's skill selection as the initiator and its execution settings as the executor", async () => {
    const id = randomUUID();
    expect((await write("POST", id, { ...form, skills: [savedSkill] })).status).toBe(201);
    const before = await stored(id);
    const executor = { ...owner, userId: "executor" }, executorCredentials = { apiKey: "executor-key", locale: "en" };
    const initiatorCredentials = { token: "initiator-token", locale: "en" };
    const selection = { credentials: initiatorCredentials, view: { hidden: true } as unknown as AgentDefinitionSkillSelection["view"] };
    const update = assistantAgentInputSchema.parse({ ...form, skills: [], executionUserId: "other" });
    state.prepare.mockClear();
    await expect(saveAgentDefinitionSnapshot(id, update, executor, executorCredentials, selection))
      .rejects.toMatchObject({ code: "SKILL_SELECTION_INCOMPLETE" });
    expect(state.setting).toHaveBeenLastCalledWith(executor, null, "other", executorCredentials);
    expect(state.prepare).not.toHaveBeenCalled();
    expect(await stored(id)).toEqual(before);

    const visible = { ...selection, view: certainSkillView as unknown as AgentDefinitionSkillSelection["view"] };
    await saveAgentDefinitionSnapshot(id, update, executor, executorCredentials, visible);
    expect(state.validateSkills).toHaveBeenLastCalledWith(owner.domainId, [], initiatorCredentials, visible.view);
    expect(state.prepare).toHaveBeenLastCalledWith(executor, null, "other", executorCredentials);
    expect((await stored(id)).skills).toEqual([]);
  });

  it("filters reference candidates with the definition's read permission and visibility rule", async () => {
    const readable = randomUUID(), builder = randomUUID(), foreign = randomUUID();
    await state.pool!.query(`INSERT INTO "${state.schema}".assistant_agents (id, domain_id, kind, application_id)
      VALUES ($1,$2,'custom','agents'), ($3,$2,'app-builder','app-builder'), ($4,'foreign','custom','agents')`,
      [readable, owner.domainId, builder, foreign]);
    await state.pool!.query(`UPDATE "${state.schema}".assistant_agents SET owner_id=$2 WHERE id=$1`, [readable, owner.userId]);
    authorization.post.mockClear();
    const candidates = [readable, builder, foreign, randomUUID()];
    const credentials = { token: "editor" };
    expect(await filterReadableAgentDefinitions(owner, credentials, candidates)).toEqual(new Set([readable]));
    expect(authorization.post).toHaveBeenCalledWith(
      "object-authorization-decide-batch", expect.stringMatching(/\/authorization\/objects\/decide-batch$/u),
      { requests: [{ target: { domainId: owner.domainId, kind: "AGENT", id: readable },
        ownerFacts: { ownerId: owner.userId, state: "PUBLISHED" }, verb: "VIEW" }] },
      expect.objectContaining({ headers: expect.objectContaining({ tk: "editor" }) }),
    );

    authorization.post.mockResolvedValueOnce({
      text: JSON.stringify({ decisions: [{ allowed: false, code: "FORBIDDEN", reason: "Access denied" }] }),
    });
    expect(await filterReadableAgentDefinitions(owner, credentials, candidates)).toEqual(new Set());
    const unavailable = new HttpError(502, "Permission service unavailable");
    authorization.post.mockRejectedValueOnce(unavailable);
    await expect(filterReadableAgentDefinitions(owner, credentials, candidates)).rejects.toBe(unavailable);
  });
  it("keeps diagnosis selection domain-owned and validates changes", async () => {
    expect(await readDiagnosisModel("diagnosis-a")).toEqual({ modelSelection: { modelId: null } });
    await saveDiagnosisModel("diagnosis-a", { modelId: "configured" });
    expect(await readDiagnosisModel("diagnosis-a")).toEqual({ modelSelection: { modelId: "configured" } });
    expect(await readDiagnosisModel("diagnosis-b")).toEqual({ modelSelection: { modelId: null } });
    await expect(saveDiagnosisModel("diagnosis-a", { modelId: "test/missing" })).rejects.toMatchObject({ status: 400 });
  });
  it("replays the same definition and refuses the same id from another domain", async () => {
    const id = randomUUID();
    const input = assistantAgentInputSchema.parse({ name: "Shared id", description: "", icon: null,
      enabled: true, systemPrompt: "Scoped", skills: [], classNames: [], enabledMcpServiceIds: [], sortOrder: 0 });
    await createAgentDefinition(id, input, { userId: "owner", domainId: "domain-a" }, {});
    const replayed = await createAgentDefinition(id, input, { userId: "owner", domainId: "domain-a" }, {});
    expect(replayed.id).toBe(id);
    await expect(createAgentDefinition(id, input, { userId: "other", domainId: "domain-b" }, {}))
      .rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    await expect(createAgentDefinition(id, { ...input, name: "Different" }, { userId: "owner", domainId: "domain-a" }, {}))
      .rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
  });
});
