import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runtimeSkillKey, type RuntimeSkillSelection } from "@ontomato/contracts/agent-runtime-skills";
import { installContentLayout } from "../../content/layout";
import { SkillScanner } from "../../core/skills/discovery/scanner";
import { readSkillPackage } from "../../core/skills/package";
import type { QueryableClient } from "../../infrastructure/postgres-migrations/helpers";
import {
  migrateSkillEnableRetirement,
  RETIRED_STATES_FILE,
  SKILL_ENABLE_RETIREMENT_VERSION,
} from "../../infrastructure/postgres-migrations/20261112-skill-enable-retirement/migration";
import {
  migrateReportPptSkill,
  REPORT_PPT_SKILL_VERSION,
} from "../../infrastructure/postgres-migrations/20261112-report-ppt-skill/migration";
import { runOfflineAgentsAndSkillsUpgrade } from "../agents-and-skills";

interface StoredAgentRow {
  id: string;
  domain_id: string;
  kind: string;
  name: string;
  description: string;
  icon: string | null;
  enabled: boolean;
  system_prompt: string | null;
  model_selection: { modelId: string | null };
  skills: RuntimeSkillSelection[];
  class_names: string[];
  enabled_mcp_service_ids: string[];
  delegation_targets: unknown;
  sort_order: number;
  execution_user_id: string | null;
  engine: string;
  owner_id: string | null;
  application_id: string;
  model_reference_migrated: boolean;
}

/**
 * In-memory PostgreSQL client covering the exact SQL issued by runOfflineAgentsAndSkillsUpgrade
 * and the two 20261112 startup migrations so tests stay serviceless and deterministic.
 */
class FakePostgresClient {
  readonly agents: StoredAgentRow[] = [];
  readonly migrations = new Map<string, string>();
  readonly runtimeDefaultModels = new Map<string, string | null>();
  inTransaction = false;

  readonly query: QueryableClient["query"] = (async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim();

    if (text === "BEGIN") {
      this.inTransaction = true;
      return { rows: [], rowCount: 0 };
    }
    if (text === "COMMIT" || text === "ROLLBACK") {
      this.inTransaction = false;
      return { rows: [], rowCount: 0 };
    }
    if (text.startsWith("SELECT to_regclass('agent_runtime.model_settings')")) {
      return { rows: [{ present: this.runtimeDefaultModels.size > 0 }], rowCount: 1 };
    }
    if (text.startsWith("SELECT domain_id, settings->>'defaultModel'")) {
      const rows = [...this.runtimeDefaultModels.entries()].map(([domain_id, default_model]) => ({
        domain_id,
        default_model,
      }));
      return { rows, rowCount: rows.length };
    }
    if (text.includes("AS incompatible") || text.includes("AS present")) {
      return { rows: [{ incompatible: false, present: false }], rowCount: 1 };
    }
    if (
      text.startsWith("CREATE TABLE") ||
      text.startsWith("ALTER TABLE") ||
      text.startsWith("UPDATE \"assistant_turns\"") ||
      text.startsWith("DROP INDEX") ||
      text.startsWith("CREATE INDEX")
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (text.startsWith('SELECT id::text AS id, kind FROM "assistant_agents" WHERE domain_id = $1')) {
      const domainId = String(params[0]);
      const rows = this.agents
        .filter((row) => row.domain_id === domainId)
        .map((row) => ({ id: row.id, kind: row.kind }));
      return { rows, rowCount: rows.length };
    }
    if (text.startsWith('INSERT INTO "assistant_agents"') && text.includes("ON CONFLICT (domain_id, kind) DO NOTHING")) {
      const [
        id, domain_id, kind, name, description, icon, modelSelectionJson, skillsJson, sort_order, application_id,
      ] = params as [string, string, string, string, string, string | null, string, string, number, string];
      if (this.agents.some((row) => row.domain_id === domain_id && row.kind === kind)) {
        return { rows: [], rowCount: 0 };
      }
      this.agents.push({
        id,
        domain_id,
        kind,
        name,
        description,
        icon,
        enabled: true,
        system_prompt: null,
        model_selection: JSON.parse(modelSelectionJson),
        skills: JSON.parse(skillsJson),
        class_names: [],
        enabled_mcp_service_ids: [],
        delegation_targets: null,
        sort_order,
        execution_user_id: null,
        engine: "pi",
        owner_id: null,
        application_id,
        model_reference_migrated: true,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (text.startsWith('INSERT INTO "assistant_agents"') && text.includes("ON CONFLICT (id) DO NOTHING")) {
      const [
        id, domain_id, name, description, icon, enabled, system_prompt,
        modelSelectionJson, skillsJson, classNamesJson, mcpIdsJson, sort_order,
      ] = params as [
        string, string, string, string, string | null, boolean, string,
        string, string, string, string, number,
      ];
      if (this.agents.some((row) => row.id === id)) {
        return { rows: [], rowCount: 0 };
      }
      this.agents.push({
        id,
        domain_id,
        kind: id,
        name,
        description,
        icon,
        enabled,
        system_prompt,
        model_selection: JSON.parse(modelSelectionJson),
        skills: JSON.parse(skillsJson),
        class_names: JSON.parse(classNamesJson),
        enabled_mcp_service_ids: JSON.parse(mcpIdsJson),
        delegation_targets: null,
        sort_order,
        execution_user_id: null,
        engine: "pi",
        owner_id: null,
        application_id: "agents",
        model_reference_migrated: true,
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith('INSERT INTO "schema_migrations"')) {
      const [version, name] = params as [string, string];
      if (!this.migrations.has(version)) this.migrations.set(version, name);
      return { rows: [], rowCount: 1 };
    }
    if (text.startsWith('SELECT 1 FROM "schema_migrations" WHERE version = $1')) {
      const present = this.migrations.has(String(params[0]));
      return { rows: present ? [{ "?column?": 1 }] : [], rowCount: present ? 1 : 0 };
    }
    if (text.startsWith('SELECT id,domain_id,skills FROM "assistant_agents"')) {
      const rows = this.agents
        .filter((row) => row.skills.length > 0)
        .map((row) => ({ id: row.id, domain_id: row.domain_id, skills: row.skills }));
      return { rows, rowCount: rows.length };
    }
    if (text.startsWith('SELECT id,skills FROM "assistant_agents"')) {
      const rows = this.agents
        .filter((row) => row.skills.length > 0)
        .map((row) => ({ id: row.id, skills: row.skills }));
      return { rows, rowCount: rows.length };
    }
    if (text.startsWith('UPDATE "assistant_agents" SET skills=$2::jsonb WHERE id=$1')) {
      const [id, skillsJson] = params as [string, string];
      const target = this.agents.find((row) => row.id === id);
      if (target) target.skills = JSON.parse(skillsJson);
      return { rows: [], rowCount: target ? 1 : 0 };
    }
    throw new Error(`Unexpected SQL in FakePostgresClient: ${text}`);
  }) as unknown as QueryableClient["query"];
}

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe("runOfflineAgentsAndSkillsUpgrade", () => {
  let tempRoot: string;
  let domainSkillsRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ontomato-offline-agents-"));
    domainSkillsRoot = path.join(tempRoot, "data", "domain-skills");
    const promptsRoot = path.join(tempRoot, "prompts");
    const publicSkills = path.join(tempRoot, "public-skills");

    writeFile(
      path.join(promptsRoot, "assistant", "analysis", "system.md"),
      "You are the 5.0 default business analyst.",
    );
    writeFile(
      path.join(publicSkills, "executable", "visualization", "echarts", "SKILL.md"),
      "---\nname: echarts\ndescription: Chart builder\n---\nBody\n",
    );
    writeFile(
      path.join(publicSkills, "executable", "visualization", "leaflet", "SKILL.md"),
      "---\nname: leaflet\ndescription: Point map\n---\nBody\n",
    );
    writeFile(
      path.join(publicSkills, "executable", "analysis", "growth-rate-calc", "SKILL.md"),
      "---\nname: growth-rate-calc\ndescription: Growth rate\n---\nBody\n",
    );

    installContentLayout({
      runtimeRoot: tempRoot,
      prompts: [{ from: promptsRoot, to: "." }],
      publicSkillsRoot: publicSkills,
      knowledgeRoot: path.join(tempRoot, "knowledge"),
      runtimeResources: [],
    });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("converts knowledge skills, removes executable/invalid/colliding skills, and passes 5.0 SkillScanner", async () => {
    const domainDir = path.join(domainSkillsRoot, "d1");

    // 1. Valid 4.1.9 knowledge skill with extra UTF-8 reference file.
    writeFile(
      path.join(domainDir, "knowledge", "analysis", "sales-playbook", "SKILL.md"),
      [
        "---",
        "name: sales-playbook",
        "description: Sales KPI definitions for domain d1",
        "type: knowledge",
        "category: analysis",
        "title: Sales Playbook",
        "version: 1.2.0",
        "defaultEnabled: true",
        "tags:",
        "  - sales",
        "---",
        "# Sales Playbook",
        "Always exclude cancelled orders.",
      ].join("\n"),
    );
    writeFile(
      path.join(domainDir, "knowledge", "analysis", "sales-playbook", "references", "rules.md"),
      "Cancelled orders have status = CANCELLED.\n",
    );

    // 2. 4.1.9 executable skill -> must be removed from scan tree and reported (#608 Q2(a)).
    writeFile(
      path.join(domainDir, "executable", "analysis", "custom-calc", "SKILL.md"),
      [
        "---",
        "name: custom-calc",
        "description: Legacy in-process calculator",
        "type: executable",
        "category: analysis",
        "entries:",
        "  - scripts/index.mjs",
        "---",
        "Runs execute(input).",
      ].join("\n"),
    );
    writeFile(
      path.join(domainDir, "executable", "analysis", "custom-calc", "scripts", "index.mjs"),
      "export async function execute(input) { return { json: input }; }\n",
    );

    // 3. Knowledge skill with non-UTF-8 binary file -> rejected & removed.
    writeFile(
      path.join(domainDir, "knowledge", "analysis", "binary-skill", "SKILL.md"),
      "---\nname: binary-skill\ndescription: Has binary\ntype: knowledge\ncategory: analysis\n---\nBody\n",
    );
    writeFile(
      path.join(domainDir, "knowledge", "analysis", "binary-skill", "assets", "bad.bin"),
      Buffer.from([0xff, 0xfe, 0x00, 0x80]),
    );

    // 4. Legacy copy of a 5.0 built-in skill -> superseded & removed.
    writeFile(
      path.join(domainDir, "executable", "visualization", "echarts", "SKILL.md"),
      "---\nname: echarts\ndescription: Old copy\ntype: executable\ncategory: visualization\nentries:\n  - scripts/index.mjs\n---\n",
    );

    // 5. Symlink inside domain directory -> removed so 5.0 SkillScanner never crashes.
    fs.symlinkSync(path.join(domainDir, "knowledge"), path.join(domainDir, "bad-link"));

    // 6. Already-flat valid 5.0 skill -> preserved without overwriting.
    writeFile(
      path.join(domainDir, "already-v5", "SKILL.md"),
      "---\nname: already-v5\ndescription: Already standard 5.0 package\n---\nKeep me untouched.\n",
    );

    // 7. Unknown domain directory -> removed and skipped.
    writeFile(
      path.join(domainSkillsRoot, "ghost-domain", "knowledge", "analysis", "orphan-skill", "SKILL.md"),
      "---\nname: orphan-skill\ndescription: Orphan\ntype: knowledge\ncategory: analysis\n---\nBody\n",
    );

    const db = new FakePostgresClient();
    const result = await runOfflineAgentsAndSkillsUpgrade(db, {
      domains: ["d1"],
      domainSkillsRoot,
    });

    const bySkill = new Map(result.skills.map((s) => [`${s.domainId}:${s.skillId}`, s]));
    expect(bySkill.get("d1:sales-playbook")?.status).toBe("converted");
    expect(bySkill.get("d1:already-v5")?.status).toBe("preserved");
    expect(bySkill.get("d1:custom-calc")).toMatchObject({ status: "skipped", reasonCode: "executable-not-auto-migrated" });
    expect(bySkill.get("d1:binary-skill")).toMatchObject({ status: "skipped", reasonCode: "invalid-package-files" });
    expect(bySkill.get("d1:echarts")).toMatchObject({ status: "superseded", reasonCode: "builtin-skill-superseded" });
    expect(bySkill.get("d1:bad-link")).toMatchObject({ status: "skipped", reasonCode: "symlink-removed" });
    expect(bySkill.get("ghost-domain:orphan-skill")).toMatchObject({ status: "skipped", reasonCode: "unknown-domain" });

    // Verify flat target passes real 5.0 SkillScanner & readSkillPackage.
    const scanned = await new SkillScanner(domainDir).scan();
    expect(scanned.map((s) => s.id).sort()).toEqual(["already-v5", "sales-playbook"]);
    const pkg = await readSkillPackage(path.join(domainDir, "sales-playbook"), {
      namespace: { kind: "domain", domainId: "d1" },
      name: "sales-playbook",
    });
    expect(pkg.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "references/rules.md"]);
    expect(fs.existsSync(path.join(domainDir, "knowledge"))).toBe(false);
    expect(fs.existsSync(path.join(domainDir, "executable"))).toBe(false);

    // Verify identity-map records.
    expect(result.identities).toContainEqual({
      source: { kind: "skill", domainId: "d1", id: "sales-playbook" },
      target: { kind: "skill", domainId: "d1", id: "sales-playbook" },
    });
    expect(result.identities).toContainEqual({
      source: { kind: "skill", domainId: "d1", id: "custom-calc" },
      target: null,
    });
  });

  it("matches unmodified default agent to analysis preset preserving UUID, maps roles/MCP/skills, merges dimension prompts, and enforces strict is_enabled & subgraph security", async () => {
    const domainDir = path.join(domainSkillsRoot, "d1");
    writeFile(
      path.join(domainDir, RETIRED_STATES_FILE),
      JSON.stringify({
        disabledSkills: ["growth-rate-calc"],
        enabledSkills: ["leaflet", "network-graph"],
      }),
    );
    writeFile(
      path.join(domainDir, "knowledge", "analysis", "biz-glossary", "SKILL.md"),
      "---\nname: biz-glossary\ndescription: Domain glossary\ntype: knowledge\ncategory: analysis\n---\nGlossary body\n",
    );
    writeFile(
      path.join(domainDir, "executable", "analysis", "exec-only", "SKILL.md"),
      "---\nname: exec-only\ndescription: Legacy script\ntype: executable\ncategory: analysis\nentries:\n  - scripts/run.mjs\n---\n",
    );

    const defaultAgentId = "11111111-1111-4111-8111-111111111111";
    const loopAgentId = "22222222-2222-4222-8222-222222222222";
    const dimAgentId = "33333333-3333-4333-8333-333333333333";
    const disabledAgentId = "44444444-4444-4444-8444-444444444444";
    const nullEnabledAgentId = "55555555-5555-4555-8555-555555555555";
    const badSubgraphAgentId = "66666666-6666-4666-8666-666666666666";
    const mcpUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    const db = new FakePostgresClient();
    db.runtimeDefaultModels.set("d1", "chat-default");

    const result = await runOfflineAgentsAndSkillsUpgrade(db, {
      domains: ["d1"],
      domainSkillsRoot,
      modelRoles: {
        d1: {
          general: "chat-default",
          diagnosis: "diag-special",
          knowledgeGovernance: "gov-special",
        },
      },
      mcpServices: {
        d1: {
          "erp-mcp": mcpUuid,
          "broken-mcp": null,
        },
      },
      ontologyRules: {
        d1: {
          relationship_rule: {
            r1: { fromclass: "Order", toclass: "Customer" },
            r2: { fromclass: "Customer", toclass: "Region" },
          },
        },
      },
      qaSortOrders: { d1: 2 },
      legacyAgents: [
        // 1. Unmodified zh-CN default seeded agent -> merges into `analysis` preset keeping original UUID.
        {
          id: defaultAgentId,
          domain_id: "d1",
          name: "数据分析智能体",
          description: "专用于业务数据分析的智能体，能够自动拆解问题维度并生成专业分析报告",
          execution_mode: "dimension",
          enabled_skill_ids: [],
          enabled_visualization_skill_ids: ["echarts", "network-graph"],
          enabled_mcp_service_names: [],
          enabled_action_ids: [],
          enabled_metric_view_ids: [],
          class_names: [],
          graph_scope: { mode: "panorama" },
          is_enabled: true,
          sort_order: 0,
          report_deliverable_enabled: true,
          created_at: 1000,
        },
        // 2. Custom loop agent with MCP (one valid + one broken), skills (one disabled, one converted, one executable),
        //    report_deliverable_enabled=false, subgraph BFS, and action/metric whitelists.
        {
          id: loopAgentId,
          domain_id: "d1",
          name: "销售循环助手",
          description: "销售域自定义",
          execution_mode: "loop",
          loop_prompt: "Focus on Q4 sales.",
          enabled_skill_ids: ["growth-rate-calc", "biz-glossary", "exec-only"],
          enabled_visualization_skill_ids: ["echarts", "leaflet", "admin-choropleth-map"],
          enabled_mcp_service_names: ["erp-mcp", "broken-mcp", "missing-mcp"],
          enabled_action_ids: ["act-1"],
          enabled_metric_view_ids: ["mv-1"],
          class_names: ["Order", "Customer", "Unrelated"],
          graph_scope: { mode: "subgraph", rootClassNames: ["Order"], maxDepth: 1 },
          is_enabled: true,
          sort_order: 1,
          report_deliverable_enabled: false,
          hot_report_enabled: false,
          summary_position: "top",
          created_at: 2000,
        },
        // 3. Customized dimension agent with custom stage prompts + enabled analysis_dimensions (#608 Q1(a)).
        {
          id: dimAgentId,
          domain_id: "d1",
          name: "财务维度分析",
          execution_mode: "dimension",
          analysis_dimension_prompt: "Always split by cost center.",
          summarizer_prompt: "Summarize variance in RMB.",
          conclusion_maker_prompt: "Highlight top 3 budget risks.",
          enabled_skill_ids: ["generate-ppt"],
          enabled_visualization_skill_ids: [],
          is_enabled: true,
          sort_order: 2,
          report_deliverable_enabled: false,
          created_at: 3000,
          dimensions: [
            {
              id: "dim-2",
              agent_id: dimAgentId,
              name: "成本中心",
              dimension_type: "categorical",
              dataset_field: "cost_center",
              sub_question_template: "按{{value}}分析费用",
              order: 2,
              is_enabled: true,
              created_at: 10,
            },
            {
              id: "dim-1",
              agent_id: dimAgentId,
              name: "停用维度",
              order: 1,
              is_enabled: false,
              created_at: 5,
            },
          ],
        },
        // 4. Explicitly disabled agent (#609: must stay enabled=false).
        {
          id: disabledAgentId,
          domain_id: "d1",
          name: "停用智能体",
          execution_mode: "loop",
          loop_prompt: "Disabled agent",
          is_enabled: false,
          sort_order: 3,
          created_at: 4000,
        },
        // 5. NULL is_enabled agent (#609: v4.1.9 SQL `is_enabled=true` excluded NULL, so must be enabled=false).
        {
          id: nullEnabledAgentId,
          domain_id: "d1",
          name: "空启停智能体",
          execution_mode: "loop",
          loop_prompt: "Null enabled agent",
          is_enabled: null,
          sort_order: 4,
          created_at: 5000,
        },
        // 6. Subgraph whose intersection with class_names is empty -> MUST REFUSE conversion to avoid widening to [].
        {
          id: badSubgraphAgentId,
          domain_id: "d1",
          name: "子图空交集智能体",
          execution_mode: "loop",
          loop_prompt: "Strict scope",
          class_names: ["CompletelyOutsideClass"],
          graph_scope: { mode: "subgraph", rootClassNames: ["Order"], maxDepth: 1 },
          is_enabled: true,
          sort_order: 5,
          created_at: 6000,
        },
        // 7. Non-UUID legacy ID -> deterministic UUIDv5.
        {
          id: "legacy-non-uuid-agent",
          domain_id: "d1",
          name: "老编号智能体",
          execution_mode: "loop",
          loop_prompt: "Legacy ID",
          is_enabled: true,
          sort_order: 6,
          created_at: 7000,
        },
      ],
    });

    // Presets check: all 5 presets created; analysis reused defaultAgentId; diagnosis & governance got role-specific models.
    const analysisPreset = db.agents.find((a) => a.domain_id === "d1" && a.kind === "analysis")!;
    expect(analysisPreset.id).toBe(defaultAgentId);
    expect(analysisPreset.model_selection).toEqual({ modelId: null });
    expect(analysisPreset.system_prompt).toBeNull();
    expect(analysisPreset.model_reference_migrated).toBe(true);
    // Explicitly enabled network-graph was preserved on matched analysis preset.
    expect(analysisPreset.skills.some((s) => s.name === "network-graph")).toBe(true);

    const diagPreset = db.agents.find((a) => a.domain_id === "d1" && a.kind === "ops-diagnosis")!;
    expect(diagPreset.model_selection).toEqual({ modelId: "diag-special" });
    expect(diagPreset.application_id).toBe("operations");

    const govPreset = db.agents.find((a) => a.domain_id === "d1" && a.kind === "knowledge-governance")!;
    expect(govPreset.model_selection).toEqual({ modelId: "gov-special" });

    // Custom loop agent checks.
    const loopRow = db.agents.find((a) => a.id === loopAgentId)!;
    expect(loopRow.kind).toBe(loopAgentId);
    expect(loopRow.application_id).toBe("agents");
    expect(loopRow.engine).toBe("pi");
    expect(loopRow.owner_id).toBeNull();
    expect(loopRow.execution_user_id).toBeNull();
    expect(loopRow.delegation_targets).toBeNull();
    expect(loopRow.enabled).toBe(true);
    expect(loopRow.sort_order).toBe(5);
    expect(loopRow.class_names).toEqual(["Order", "Customer"]);
    expect(loopRow.enabled_mcp_service_ids).toEqual([mcpUuid]);
    expect(loopRow.system_prompt).toBe("Focus on Q4 sales.");
    // growth-rate-calc was disabled in skill-states.json; admin-choropleth-map was defaultDisabled & not enabled;
    // exec-only was executable (archived); report_deliverable_enabled=false so no assistant-report;
    // leaflet was explicitly enabled in skill-states.json; biz-glossary was converted.
    expect(loopRow.skills.map((s) => s.name)).toEqual([
      "ontomato-analyst-assistant",
      "ontology-query",
      "knowledge-submit",
      "biz-glossary",
      "echarts",
      "leaflet",
    ]);
    const loopReport = result.agents.find((a) => a.sourceId === loopAgentId)!;
    expect(loopReport.missingMcpNames).toEqual(["broken-mcp", "missing-mcp"]);
    expect(loopReport.missingSkillIds).toEqual(["exec-only"]);
    expect(loopReport.legacyActionIds).toEqual(["act-1"]);
    expect(loopReport.legacyMetricViewIds).toEqual(["mv-1"]);
    expect(loopReport.materializedSubgraphCount).toBe(2);
    expect(loopReport.hotReportDisabled).toBe(true);
    expect(loopReport.summaryPositionTop).toBe(true);
    expect(loopReport.notices.some((n) => n.includes("act-1") && n.includes("mv-1"))).toBe(true);

    // Custom dimension agent checks (#608 Q1(a) deterministic section order; generate-ppt disabled by default so no report skill).
    const dimRow = db.agents.find((a) => a.id === dimAgentId)!;
    expect(dimRow.system_prompt).toContain("## 5.0 Base Guidance");
    expect(dimRow.system_prompt).toContain("## Analysis Dimension Planning (migrated from 4.1.9)\n\nAlways split by cost center.");
    expect(dimRow.system_prompt).toContain("## Dimension Report Summary (migrated from 4.1.9)\n\nSummarize variance in RMB.");
    expect(dimRow.system_prompt).toContain("## Cross-Dimension Conclusion (migrated from 4.1.9)\n\nHighlight top 3 budget risks.");
    expect(dimRow.system_prompt).toContain("## Custom Analysis Dimensions (migrated from 4.1.9)");
    expect(dimRow.system_prompt).toContain("成本中心");
    expect(dimRow.system_prompt).not.toContain("停用维度");
    expect(dimRow.skills.some((s) => s.name === "assistant-report")).toBe(false);
    expect(result.agents.find((a) => a.sourceId === dimAgentId)?.mergedDimensionSections).toBe(true);

    // #609 strict enabled fidelity: false and NULL both become enabled=false.
    expect(db.agents.find((a) => a.id === disabledAgentId)?.enabled).toBe(false);
    expect(db.agents.find((a) => a.id === nullEnabledAgentId)?.enabled).toBe(false);

    // Subgraph security hard gate: refused conversion & identity target: null.
    expect(db.agents.find((a) => a.id === badSubgraphAgentId)).toBeUndefined();
    expect(result.agents.find((a) => a.sourceId === badSubgraphAgentId)).toMatchObject({
      status: "skipped",
      reasonCode: "subgraph-empty-intersection",
      targetId: null,
    });
    expect(result.identities).toContainEqual({
      source: { kind: "agent", domainId: "d1", id: badSubgraphAgentId },
      target: null,
    });

    // Non-UUID deterministic UUIDv5 mapping.
    const nonUuidResult = result.agents.find((a) => a.sourceId === "legacy-non-uuid-agent")!;
    expect(nonUuidResult.status).toBe("converted");
    expect(nonUuidResult.targetId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.qaSortOrderNotices).toEqual([{ domainId: "d1", sortOrder: 2 }]);

    // Archived skill-states.json removed after DB commit.
    expect(fs.existsSync(path.join(domainDir, RETIRED_STATES_FILE))).toBe(false);
  });

  it("records 20261112 startup migrations so first startup skips them and leaves migrated skills intact (#608 Must-Fix 1)", async () => {
    const domainDir = path.join(domainSkillsRoot, "d1");
    writeFile(
      path.join(domainDir, RETIRED_STATES_FILE),
      JSON.stringify({ disabledSkills: [], enabledSkills: ["leaflet", "admin-choropleth-map", "generate-ppt"] }),
    );
    const agentId = "77777777-7777-4777-8777-777777777777";
    const db = new FakePostgresClient();

    await runOfflineAgentsAndSkillsUpgrade(db, {
      domains: ["d1"],
      domainSkillsRoot,
      legacyAgents: [
        {
          id: agentId,
          domain_id: "d1",
          name: "地图分析助手",
          execution_mode: "loop",
          loop_prompt: "Draw maps",
          enabled_skill_ids: ["generate-ppt"],
          enabled_visualization_skill_ids: ["leaflet", "admin-choropleth-map"],
          is_enabled: true,
          report_deliverable_enabled: false,
          created_at: 1000,
        },
      ],
    });

    // Both retired migrations must be recorded in schema_migrations, and skill-states.json removed.
    expect(db.migrations.has(SKILL_ENABLE_RETIREMENT_VERSION)).toBe(true);
    expect(db.migrations.has(REPORT_PPT_SKILL_VERSION)).toBe(true);
    expect(fs.existsSync(path.join(domainDir, RETIRED_STATES_FILE))).toBe(false);

    const beforeStartup = db.agents.map((row) => ({
      id: row.id,
      skills: row.skills.map(runtimeSkillKey),
    }));

    // Simulate 5.0 first startup checking schema_migrations before running the two 20261112 migrations.
    const isApplied = async (version: string) => {
      const res = await db.query('SELECT 1 FROM "schema_migrations" WHERE version = $1 LIMIT 1', [version]);
      return (res.rowCount ?? res.rows.length) > 0;
    };
    let skillRetirementRan = false;
    let reportPptRan = false;
    if (!(await isApplied(SKILL_ENABLE_RETIREMENT_VERSION))) {
      await migrateSkillEnableRetirement(db, domainSkillsRoot);
      skillRetirementRan = true;
    }
    if (!(await isApplied(REPORT_PPT_SKILL_VERSION))) {
      await migrateReportPptSkill(db);
      reportPptRan = true;
    }

    expect(skillRetirementRan).toBe(false);
    expect(reportPptRan).toBe(false);
    const afterStartup = db.agents.map((row) => ({
      id: row.id,
      skills: row.skills.map(runtimeSkillKey),
    }));
    expect(afterStartup).toEqual(beforeStartup);

    // Specifically confirm leaflet, admin-choropleth-map, and assistant-report survived.
    const migrated = db.agents.find((row) => row.id === agentId)!;
    expect(migrated.skills.map((s) => s.name)).toContain("leaflet");
    expect(migrated.skills.map((s) => s.name)).toContain("admin-choropleth-map");
    expect(migrated.skills.map((s) => s.name)).toContain("assistant-report");
  });

  it("is idempotent and never overwrites existing assistant_agents rows on rerun", async () => {
    const db = new FakePostgresClient();
    const existingCustomId = "88888888-8888-4888-8888-888888888888";
    const input = {
      domains: ["d1"],
      domainSkillsRoot,
      legacyAgents: [
        {
          id: existingCustomId,
          domain_id: "d1",
          name: "原有智能体",
          execution_mode: "loop",
          loop_prompt: "Original prompt",
          is_enabled: true,
          created_at: 1000,
        },
      ],
    };

    const first = await runOfflineAgentsAndSkillsUpgrade(db, input);
    expect(first.agents.find((a) => a.sourceId === existingCustomId)?.status).toBe("converted");

    // Mutate target row as if an operator edited it, then re-run: must preserve without overwriting.
    const stored = db.agents.find((a) => a.id === existingCustomId)!;
    stored.name = "人工修改后的名称";

    const second = await runOfflineAgentsAndSkillsUpgrade(db, input);
    expect(second.agents.find((a) => a.sourceId === existingCustomId)?.status).toBe("preserved");
    expect(second.presetAgents.every((p) => p.status === "preserved")).toBe(true);
    expect(db.agents.find((a) => a.id === existingCustomId)?.name).toBe("人工修改后的名称");
  });

  it("matches v4.1.9 default agent seeded via renderPrompt with dynamic server-time trailer and strips stale trailer from custom prompts", async () => {
    const db = new FakePostgresClient();
    const seededDefaultId = "99999999-9999-4999-8999-999999999991";
    const customWithTrailerId = "99999999-9999-4999-8999-999999999992";
    const serverTimeTrailer = [
      "## Current server time",
      "- Current server time: 2026/10/23 10:47:43",
      "- Current date: 2026-10-23",
      "- Time zone: Asia/Shanghai",
      "- ISO time: 2026-10-23T02:47:43.859Z",
      "",
      "IMPORTANT: Write the entire report in English.",
    ].join("\n");

    const renderedEnDim = [
      "# Analysis Expert Guidance",
      "",
      "You are a **senior data analysis expert**, skilled at breaking down complex business questions into concrete, executable data query requirements.",
      "",
      "## Core Principles",
      "",
      "1. **Data boundary principle**: all entities, attributes, and associations involved in the questions must genuinely exist in the dataset definition; fabricating any data field is strictly forbidden.",
      "2. **Executability principle**: each query question must be concrete, queryable, and de-duplicated, and can be directly handed to the query system for execution.",
      "3. **Coverage principle**: analysis dimensions should comprehensively cover the core concerns of the user's question, without omitting important perspectives.",
      "",
      "## Breakdown Approach",
      "",
      "- Prefer classic analysis perspectives such as **time trend**, **structural proportion**, **ranking comparison**, **anomalous fluctuation**",
      "- If the user's question explicitly specifies an analysis angle (e.g. \"by region\", \"by product line\"), follow it first",
      "- If the user's question does not explicitly specify an angle, expand from **4 analysis aspects** by default",
      "- Generate **4 to 6** query questions under each aspect",
      "- Query questions should be expressed as professional technical requirements, clearly conveying what to query and which metrics to focus on",
      "- Query questions use English",
      "",
      serverTimeTrailer,
    ].join("\n");

    const renderedEnSum = [
      "1) Structure requirements (not rigid, but must cover the major chapters):",
      "   - The report must include the following 6 level-1 chapter headings (any order allowed; each chapter may add arbitrary level-2/level-3 headings):",
      "     A) Scope and boundaries",
      "     B) Key findings",
      "     C) Structural differences and concentration points",
      "     D) Anomalies and risks",
      "     E) Management implications and recommendations",
      "     F) Data to supplement later",
      "   - You may freely organize section headings and expression within each chapter; headings may state the object/time/region/metric clearly, but quota wording such as \"at least / no fewer than / N items\" is forbidden.",
      "",
      "2) Minimum content requirements within chapters (keep delivery strength, avoid padding with empty talk):",
      "   - Key findings: recommend 3~7 items, each must be \"supported by a number excerpt\"",
      "   - Anomalies and risks: at least 2 types; if it cannot be judged, the reason and risk must be stated",
      "   - Management implications and recommendations: no fewer than 3 items, each clearly specifying \"action + target object + expected impact / verification method\"",
      "   - Data to supplement later: no fewer than 3 items (state clearly \"what to supplement, why, and which judgment it verifies\")",
      "",
      "3) A single data-source comparison table must be provided at the end of the report (mandatory):",
      "   | Analysis point | Corresponding analysis content | Data and key number excerpt | Chart location |",
      "   - \"Data and key number excerpt\" must come directly from the material, or write an auditable calculation formula (e.g.: A-B, A/B)",
      "   - \"Chart location\" writes \"see the chart immediately after this section's paragraph\" or \"no chart\"",
      "",
      "4) Output language: write the report using English.",
      "",
      serverTimeTrailer,
    ].join("\n");

    const renderedEnCon = [
      "1) Structure requirements (not rigid, but must cover the major chapters):",
      "   - The summary must include the following 5 level-1 chapter headings (any order allowed; each chapter may add arbitrary level-2/level-3 headings):",
      "     A) Cross-dimension core judgments",
      "     B) Commonalities and differences",
      "     C) Risks and uncertainties",
      "     D) Action recommendations",
      "     E) Data to supplement or verify next",
      "   - Headings may state the object/time/dimension clearly, but quota wording such as \"at least / no fewer than / N items\" is forbidden.",
      "",
      "2) Content strength (avoid empty talk):",
      "   - Cross-dimension core judgments: recommend 3~5 items (no more than 5), each supported by a number excerpt",
      "   - Risks and uncertainties: at least 3 items",
      "   - Action recommendations: no fewer than 5 items (action executable, object clear, verifiable)",
      "   - Data to supplement or verify next: at least 3 items",
      "",
      "3) A single unified data-source comparison table must be provided at the end (mandatory):",
      "   | Analysis point | Summary content covered | Data and key number excerpt | Chart location |",
      "   - Numbers and facts must come from the original text of each dimension report or a writable auditable calculation formula",
      "   - Chart location writes \"see the chart immediately after this section's paragraph\" or \"no chart\"",
      "",
      "4) Output language: write the report using English.",
      "",
      serverTimeTrailer,
    ].join("\n");

    const result = await runOfflineAgentsAndSkillsUpgrade(db, {
      domains: ["d1"],
      domainSkillsRoot,
      legacyAgents: [
        {
          id: seededDefaultId,
          domain_id: "d1",
          name: "Data Analysis Agent",
          description: "An agent for business data analysis that automatically decomposes questions into analysis dimensions and generates professional reports",
          execution_mode: "dimension",
          analysis_dimension_prompt: renderedEnDim,
          summarizer_prompt: renderedEnSum,
          conclusion_maker_prompt: renderedEnCon,
          enabled_visualization_skill_ids: ["echarts"],
          is_enabled: true,
          report_deliverable_enabled: true,
          created_at: 1000,
        },
        {
          id: customWithTrailerId,
          domain_id: "d1",
          name: "Custom Dimension Agent",
          execution_mode: "dimension",
          analysis_dimension_prompt: `Focus strictly on quarterly margin variance.\n\n## 当前服务器时间\n- 当前服务器时间：2026/10/23 10:47:43\n- 当前日期：2026-10-23`,
          is_enabled: true,
          created_at: 2000,
        },
      ],
    });

    // Seeded default agent with dynamic renderPrompt server-time trailer must merge into analysis preset.
    expect(result.agents.find((a) => a.sourceId === seededDefaultId)).toMatchObject({
      status: "matched-preset",
      targetId: seededDefaultId,
      targetKind: "analysis",
    });
    const analysisPreset = db.agents.find((a) => a.domain_id === "d1" && a.kind === "analysis")!;
    expect(analysisPreset.id).toBe(seededDefaultId);
    expect(db.agents.filter((a) => a.domain_id === "d1")).toHaveLength(6); // 5 presets + 1 custom

    // Customized dimension prompt keeps user guidance while stripping stale server-time trailer.
    const customRow = db.agents.find((a) => a.id === customWithTrailerId)!;
    expect(customRow.system_prompt).toContain("Focus strictly on quarterly margin variance.");
    expect(customRow.system_prompt).not.toContain("2026/10/23");
  });

  it("OSS offline-upgrade CLI installs runtime defaults before resolving Postgres connection", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
    const tsxCli = path.join(repoRoot, "apps/workbench/node_modules/tsx/dist/cli.mjs");
    const entry = path.join(repoRoot, "apps/workbench/src/offline-upgrade.ts");
    const inputPath = path.join(tempRoot, "cli-input.json");
    const outputPath = path.join(tempRoot, "cli-output.json");
    writeFile(inputPath, JSON.stringify({ domains: [], domainSkillsRoot, legacyAgents: [] }));

    const env = { ...process.env };
    delete env.DATABASE_URL;
    delete env.PG_CONNECTION_STRING;
    env.POSTGRES_HOST = "127.0.0.1";
    env.POSTGRES_PORT = "1";
    env.POSTGRES_USER = "test";
    env.POSTGRES_PASSWORD = "test";

    const run = spawnSync(process.execPath, [tsxCli, entry, "--input", inputPath, "--output", outputPath], {
      cwd: path.join(repoRoot, "apps/workbench"),
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).not.toContain("not installed");
    expect(run.stderr).toMatch(/ECONNREFUSED|connect|socket|AggregateError/i);
  });
});
