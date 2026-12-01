import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { stringify as stringifyYaml } from "yaml";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";
import {
  runtimeSkillKey,
  runtimeSkillRefSchema,
  runtimeSkillSelectionSchema,
  standardSkillFrontmatterSchema,
  type RuntimeSkillRef,
  type RuntimeSkillSelection,
} from "@ontomato/contracts/agent-runtime-skills";
import { assistantAgentDefinitionSchema } from "@ontomato/contracts/assistant-chat";
import { runtimeRelativePathSchema } from "@ontomato/contracts/agent-runtime-values";
import type { ModelSelection } from "@ontomato/contracts/model-settings";
import { defaultAssistantSkills } from "../config/assistant-defaults";
import { promptSources, publicSkillsRoot } from "../content/layout";
import { SkillScanner } from "../core/skills/discovery/scanner";
import { parseSkillMarkdown, parseSkillMarkdownFrontmatter } from "../core/skills/manifest";
import { parseSkillPackage, readSkillPackage } from "../core/skills/package";
import { resolveLocale } from "../i18n";
import { qualifiedTable as table } from "../infrastructure/postgres";
import type { QueryableClient } from "../infrastructure/postgres-migrations/helpers";
import { ensureAssistantSchema } from "../infrastructure/postgres-migrations/20261028-assistant/schema";
import { ensureAssistantDefaultPromptSchema } from "../infrastructure/postgres-migrations/20261105-assistant-default-prompts/schema";
import {
  REPORT_PPT_SKILL_NAME,
  REPORT_PPT_SKILL_VERSION,
} from "../infrastructure/postgres-migrations/20261112-report-ppt-skill/migration";
import {
  RETIRED_STATES_FILE,
  SKILL_ENABLE_RETIREMENT_NAME,
  SKILL_ENABLE_RETIREMENT_VERSION,
} from "../infrastructure/postgres-migrations/20261112-skill-enable-retirement/migration";
import { ensureAgentExecutionSchema } from "../infrastructure/postgres-migrations/20261117-agent-execution/schema";
import { presetAgents } from "../services/assistant/preset-definitions";
import { builtinSkillEntries } from "../services/skills/builtin-catalog";

// Deterministic DNS namespace UUID used only when a legacy non-UUID agent ID must be converted.
const LEGACY_AGENT_UUID_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

// Five public skills that shipped with `defaultEnabled: false` in v4.1.9.
const LEGACY_DEFAULT_DISABLED_PUBLIC_SKILLS = new Set([
  "generate-ppt",
  "admin-choropleth-map",
  "leaflet",
  "network-graph",
  "quality-trace-graph",
]);

// Legacy v4.1.9 public skills that continue to exist under provider:workbench in 5.0.
const SURVIVING_PUBLIC_WORKBENCH_SKILLS = new Set([
  "growth-rate-calc",
  "echarts",
  "leaflet",
  "admin-choropleth-map",
  "network-graph",
  "quality-trace-graph",
]);

const LEGACY_PUBLIC_VISUALIZATION_SKILLS = new Set([
  "echarts",
  "leaflet",
  "admin-choropleth-map",
  "network-graph",
  "quality-trace-graph",
]);

const LEGACY_PPT_SKILLS = new Set(["generate-ppt", "ppt-generation"]);

// Core 5.0 skills required by every migrated data-analysis agent.
const CORE_ANALYST_SKILLS: readonly RuntimeSkillSelection[] = [
  { namespace: { kind: "provider", provider: "ontology" }, name: "ontomato-analyst-assistant", preload: true },
  { namespace: { kind: "provider", provider: "ontology" }, name: "ontology-query" },
  { namespace: { kind: "provider", provider: "ontology" }, name: "knowledge-submit" },
];

const ASSISTANT_REPORT_SKILL: RuntimeSkillSelection = {
  namespace: { kind: "provider", provider: "workbench" },
  name: "assistant-report",
};

// SHA-256 digests of shipped v4.1.9 default agent names (en, zh-CN, zh-TW, de, fr, it, ja, ar).
const LEGACY_DEFAULT_AGENT_NAME_HASHES = new Set([
  "2c221ef517828ba97071e7324f03f0ab23bbd00fc9cf02f0f0c90602c504f128",
  "fd1458740afd4ce3321121f4900e0447b048919d00f6c40638dd09e5cbbebb41",
  "ce8096c2620dd34d775cf1c66503121376f442619481d7565f82f935bbf2eba4",
  "721298c879d6f015dedab4e2e4b3e493f58f94da4de30f4ee5e2827eddea8a5c",
  "fcce8dcabaae3a7963e360aac23e0005310b99f25ccadffc5f4725d2bb9cd21d",
  "f752e582d0df89eb9f4be2cd427387fbfa29e6fff80d46bd7282d5879091bef4",
  "081cbac202661c3e6acda6a35dc141376861226c256c344774aa109b4e6d45cf",
  "e0ee58c78b368329582fc18afc5c7949ac4bf2eec9ba9b9a1365d67de8367b83",
]);

// SHA-256 digests of shipped v4.1.9 default agent descriptions across all locales.
const LEGACY_DEFAULT_AGENT_DESCRIPTION_HASHES = new Set([
  "15572862aef2a8e258d038724670a1ea72416e4ceae00371e385a72cfd521764",
  "fb8749be545a524b939aabbe104fe2b820846ddb929036eca147e9dbcfbb8552",
  "78475e78cbb55c9a7773755529865e526fc3a236bfdd4a0ddd4dc93bc746dabc",
  "77c4d20ef21d459a609519745cfb4212d5543f3380c17515a8e7ac73b2721eaf",
  "548301399ac35c83c9ec0100e5f18511d87d209eacf7a5fab3ada0cf4b01c899",
  "413cc63a90a9c141eda935b34f464818d715cd7551e79537d727cf2535e5417b",
  "6e4868cff8035babf0289f7a2a312831c37d1fc4bae3e6a89f8cb30c6c69d0ce",
  "f5385034b0a20ba3bdbbbaefa19abad4eaf18df820e4eb0f056297d0df6f6817",
]);

// SHA-256 digests of shipped v4.1.9 stage prompt templates (EN + Enterprise zh-CN,
// both raw `{{language}}` templates and rendered with all 8 v4.1.9 locale language names).
const LEGACY_DEFAULT_ANALYSIS_DIMENSION_PROMPT_HASHES = new Set([
  // OSS EN template (raw + 8 locales)
  "210def3cafb6a608f70721aa6fa3789b4f55d1f074cc0f9e3b4ed48a1707a49b",
  "2d6fa71fa0f5b292cdf8a1b1e1f9aeadefcada2596a290ea641398fec77c7da7",
  "2e2973091a57e5a13908e6cb8a766b2f633a47936bbc15f60668d9f8c0bb5bad",
  "5e20daffe759c0adc10618358f816bacd1529f4ba5385ce89e88f804c7cebc49",
  "761f97fa1f9a26dd4a86ace17919a4a5d37741e9ba17bb07c02d55b697456d61",
  "9253ce2bf598e424c65cde70158b0923dccf9b968739e8cce2a13c79df03e4b1",
  "a74d90115b2a370ecabc42471fa012dac378ae17b0a0f17101f36c6a8bdb5c40",
  "a9dead534345722c386611da131a3a15db611a23eb992a495806881573a11bcc",
  "ec83fa2b29cc9835f948653821da95d205351d53fdd2446e005e3d7c917752de",
  // Enterprise zh-CN template (raw + 8 locales)
  "12db451e33c8258dbb2b8bbd3167cadc2dcb6feedadb3c363392e44c44e174e4",
  "1a66e28e516eb5a941f9f375990429f8c8c6b30e44a61375f56585b1a23ee4da",
  "2c68fc0c30c23248ff43f69dc3dd629e2121f96e298f1d3d26ac1201b9d6d0f4",
  "37924b61ef225e84dbf2c55385009eb9481fa64fb318054c5f89d4b3ea9412b4",
  "4be48582dac5a978f27577d4bfd3273c8e5446d808e13331686c353900081888",
  "89fb5bee5b263f0029b024d2add44d8ac772bcf4d3090013f0493abe2a91b2eb",
  "a1a80d0f136f0614146273f86fb5d2251ceb4413cb966885974ce9e986be21e7",
  "b8b945248cf754c646ff4ac46349f3b69f10a1a23fc95dd7b1967c139363625b",
  "fb53f0e4ee284bac10f56e85d162860a6dff792aa8eb6e4a2373111e50463b1f",
]);
const LEGACY_DEFAULT_SUMMARIZER_PROMPT_HASHES = new Set([
  // OSS EN template (raw + 8 locales)
  "025a9a717ff57331d4a7b1a6fab42424c77742e0f6f85aa40a53ddc938ae63d7",
  "2995c892362e13ea825ec411c14ddf9354d0c22d652e30f789ee781abbe8c73c",
  "49201dc17405930e15309cafce3b57b67e6d5434997274d48800d77ab85b8960",
  "67d69e97fe67608802f018bdc280ddb6a76131476a2bcbaaedcd864efc8558d2",
  "6e51402c7198b59566984f3ce28ead8d0cd18449b57ab38a0fecf4cb31e07547",
  "744d3a09ed4c69d7a6195c7c1660fc600d7c8b9fe90f5b4d7b814c2670e57cd2",
  "91f4140bcf4c517812999cafe4ff39be4a2dad44707b71c8c9e80e9c69903da1",
  "c490fa9213aa0f8b802c793103ff61362d33b229e4aacbccfa7c7da1f38a0e24",
  "ef5de4d1849440e4f9bab6f6de407d546174bd614a82f64ce32ead1f89c81eeb",
  // Enterprise zh-CN template (raw + 8 locales)
  "1d2308de2ef66bd91ccdf0a44147c2b2c47b341dcdbd870cda7bec9e1eb8d34d",
  "2f472bb8bf31fe1dc637fd10d7b9591622384ca797f907abd811e1cbbdf11256",
  "754254cfc19af205fc6019b21be13a6d70dbcdb140b60b4826f7ac2f9fd5d3cb",
  "9b175eaaf6cb3d6c4c7c8e7e67db671332fc782bf181c47667c54ce5164649a4",
  "abc3a43f3b7f7143b78507db55c3308c2fecff2b50a418a961e8efdff99b80cf",
  "bfaf441c27deb1e171df5dea3c932c8fdb6473a381c7e3b1af8f25d58a2640a1",
  "cb8dce44e38876907275863f08b6c212582cd10f446f2b60dd16aa33eac5309d",
  "db3597b190e14768df1edd5a5551b0ab3f4a790843332fe684da8b0e8e4e5cd4",
  "e73d63e2b6d9c64e9ebcc418168abe4cc311c4bfdcc06b3f92fafb6ee8dee7ac",
]);
const LEGACY_DEFAULT_CONCLUSION_MAKER_PROMPT_HASHES = new Set([
  // OSS EN template (raw + 8 locales)
  "2311edf74d898fde3a20a2eb18ea80e0bf32b645f70b2bd0301415d502e74f21",
  "3486873b524f9829dcec8f4d3c37c0420ef491cd9d26523270d1b129701a00b4",
  "52908254943d3722f69bbf28c1b204203a9e35a23b6b9c30b97e37efa75dfe67",
  "69be9242f84e402d3278d0023c1900026b10209a8cce725b5105790b407647bf",
  "6e171f26fd9a913aa988a7fe13c73c6183fefa48f79f28b356f6fd12ad9fd4ef",
  "78c0ccb9567cb372c26fc983e4947cfd459ccb2c4074b0fa2fd4beb11305bb9b",
  "9179080f8f7d106f40e04889b00322b7ba8d1b391078c8954383b8f84f30b033",
  "a0e2d5562d550d2d1d16442e0f051796262185db3251bf7c446aab972de0605a",
  "c42bf96ee6df3782b411f0e75530b09d983f74b316f69939f8ea4a6203c4b2d9",
  // Enterprise zh-CN template (raw + 8 locales)
  "1489cb0598d2a4d5690d127b4b10c448ce79e9650a3164dc622b7970b4296ef5",
  "1d3f28021ff96803f03d0aa6af65629db3dc6cb44e8fb7aa4251856599b0b1d3",
  "47462e4bc67ce2fce3bcb519d625f976b54d9c2a1464706b25afc1e6d1fdc85f",
  "5269df1b45365a1bb0422176c07f3ec5981e6f785adc647db919ac2cde783004",
  "5c292510211dfb87dd71747b295b1d35a3c3c956aa189a8ab9a217c7f5c8612f",
  "6ae64a3c881002581d742f82cc2d6714aafe89b0b448a240feb63003fc1ff2c7",
  "a38da29968ce8009bbb74a950694a2a7232317af2c706df6091d310189caf4e8",
  "a9b9a209c33b3523f796ba11eea51729ff1f6b62fdf64b8158e03aa0f28aaa03",
  "ae2158b38188a7541bfdfd9eb3c6c2f74f6016817755d6ab881a08ae3c72b396",
]);

// v4.1.9 renderPrompt() unconditionally appended a dynamic server-time reference
// (`## Current server time` / `## 当前服务器时间`) and trailing language instruction
// when seeding default agent prompts. Strip that generated trailer before comparing
// against shipped templates or merging into 5.0 system prompts.
const LEGACY_RENDERED_TIME_TRAILER_RE = /\n+## (?:Current [Ss]erver [Tt]ime|\u5f53\u524d\u670d\u52a1\u5668\u65f6\u95f4)\n[\s\S]*$/;

const uuidSchema = z.string().uuid();

const promptSectionHeadingsSchema = z.object({
  baseGuidance: z.string().min(1).default("5.0 Base Guidance"),
  dimensionPlanning: z.string().min(1).default("Analysis Dimension Planning (migrated from 4.1.9)"),
  dimensionSummary: z.string().min(1).default("Dimension Report Summary (migrated from 4.1.9)"),
  conclusionSynthesis: z.string().min(1).default("Cross-Dimension Conclusion (migrated from 4.1.9)"),
  customDimensions: z.string().min(1).default("Custom Analysis Dimensions (migrated from 4.1.9)"),
  dimensionTypeLabel: z.string().min(1).default("Type"),
  datasetFieldLabel: z.string().min(1).default("Field"),
  valuesLabel: z.string().min(1).default("Values"),
  subQuestionTemplateLabel: z.string().min(1).default("Sub-question template"),
});

type PromptSectionHeadings = z.output<typeof promptSectionHeadingsSchema>;

const legacyAnalysisDimensionSchema = z.object({
  id: z.string(),
  agent_id: z.string(),
  name: z.string(),
  dimension_type: z.string().nullable().optional(),
  values: z.unknown().optional(),
  value_source: z.string().nullable().optional(),
  dataset_field: z.string().nullable().optional(),
  sub_question_template: z.string().nullable().optional(),
  order: z.number().nullable().optional(),
  is_enabled: z.boolean().nullable().optional(),
  created_at: z.union([z.number(), z.string()]).nullable().optional(),
});

const legacyAnalysisAgentSchema = z.object({
  id: z.string(),
  domain_id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  execution_mode: z.string().nullable().optional(),
  loop_prompt: z.string().nullable().optional(),
  analysis_dimension_prompt: z.string().nullable().optional(),
  summarizer_prompt: z.string().nullable().optional(),
  conclusion_maker_prompt: z.string().nullable().optional(),
  enabled_skill_ids: z.array(z.string()).nullable().optional(),
  enabled_visualization_skill_ids: z.array(z.string()).nullable().optional(),
  enabled_mcp_service_names: z.array(z.string()).nullable().optional(),
  enabled_action_ids: z.array(z.string()).nullable().optional(),
  enabled_metric_view_ids: z.array(z.string()).nullable().optional(),
  class_names: z.array(z.string()).nullable().optional(),
  graph_scope: z.unknown().optional(),
  is_enabled: z.boolean().nullable().optional(),
  sort_order: z.number().nullable().optional(),
  report_deliverable_enabled: z.boolean().nullable().optional(),
  hot_report_enabled: z.boolean().nullable().optional(),
  summary_position: z.string().nullable().optional(),
  created_at: z.union([z.number(), z.string()]).nullable().optional(),
  updated_at: z.union([z.number(), z.string()]).nullable().optional(),
  dimensions: z.array(legacyAnalysisDimensionSchema).optional(),
});

export const offlineAgentsAndSkillsInputSchema = z.object({
  domains: z.array(z.string().min(1)),
  domainSkillsRoot: z.string().min(1),
  defaultLocale: z.string().optional(),
  promptSectionHeadings: promptSectionHeadingsSchema.optional(),
  modelRoles: z.record(z.record(z.string().nullable())).default({}),
  domainDefaultModels: z.record(z.string().nullable()).optional(),
  mcpServices: z.record(z.record(z.string().nullable())).default({}),
  ontologyRules: z.record(z.unknown()).default({}),
  legacyAgents: z.array(legacyAnalysisAgentSchema).default([]),
  qaSortOrders: z.record(z.number().int()).default({}),
});

export type OfflineAgentsAndSkillsInput = z.input<typeof offlineAgentsAndSkillsInputSchema>;
export type ParsedOfflineAgentsAndSkillsInput = z.output<typeof offlineAgentsAndSkillsInputSchema>;
export type LegacyAnalysisAgentInput = z.output<typeof legacyAnalysisAgentSchema>;
export type LegacyAnalysisDimensionInput = z.output<typeof legacyAnalysisDimensionSchema>;

export interface IdentityRecord {
  source: { kind: "skill" | "agent" | "preset-agent"; domainId: string | null; id: string };
  target: { kind: "skill" | "agent"; domainId: string; id: string } | null;
}

export interface SkillMigrationResult {
  domainId: string | null;
  skillId: string;
  sourceRelativePath: string;
  status: "converted" | "preserved" | "skipped" | "superseded";
  targetRelativePath: string | null;
  reasonCode: string;
  detail: string;
}

export interface AgentMigrationResult {
  domainId: string | null;
  sourceId: string;
  name: string;
  targetId: string | null;
  targetKind: string | null;
  enabled: boolean | null;
  status: "converted" | "matched-preset" | "preserved" | "skipped";
  reasonCode: string;
  mergedDimensionSections: boolean;
  dimensionPromptUnmodified: boolean;
  materializedSubgraphCount: number | null;
  hotReportDisabled: boolean;
  summaryPositionTop: boolean;
  notices: string[];
  missingMcpNames: string[];
  missingSkillIds: string[];
  legacyActionIds: string[];
  legacyMetricViewIds: string[];
}

export interface PresetAgentMigrationResult {
  domainId: string;
  kind: string;
  targetId: string;
  status: "created" | "matched-legacy-default" | "preserved";
  modelSelection: ModelSelection;
  matchedLegacyAgentId: string | null;
}

export interface QaSortOrderNotice {
  domainId: string;
  sortOrder: number;
}

export interface OfflineAgentsAndSkillsResult {
  skills: SkillMigrationResult[];
  agents: AgentMigrationResult[];
  presetAgents: PresetAgentMigrationResult[];
  identities: IdentityRecord[];
  qaSortOrderNotices: QaSortOrderNotice[];
  retiredMigrationsRecorded: string[];
}

interface DomainSkillEnablement {
  disabledSkills: Set<string>;
  enabledSkills: Set<string>;
  packageDefaultEnabled: Map<string, boolean>;
}

interface DiscoveredLegacyPackage {
  directory: string;
  relativePath: string;
  skillMdPath: string | null;
  manifestJsonPath: string | null;
  dirName: string;
  isTopLevel: boolean;
}

function normalizePromptText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function stripLegacyRenderedPromptTrailer(text: string): string {
  return normalizePromptText(text).replace(LEGACY_RENDERED_TIME_TRAILER_RE, "").trim();
}

function normalizedSha256(text: string): string {
  return createHash("sha256").update(normalizePromptText(text), "utf8").digest("hex");
}

function normalizeStringList(values: readonly string[] | null | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function decodeDomainDir(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

function toTimestampNumber(value: number | string | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function deterministicAgentUuid(domainId: string, legacyId: string): string {
  if (uuidSchema.safeParse(legacyId).success) return legacyId;
  return uuidv5(`ontomato:v4.1.9-to-5.0:agent:${domainId}:${legacyId}`, LEGACY_AGENT_UUID_NAMESPACE);
}

/** Read the shipped 5.0 analysis default prompt directly from read-only content sources without mutating data/prompts. */
function readBundledAnalysisDefaultPrompt(locale?: string): string {
  const sources = promptSources();
  const normalizedLocale = locale ? resolveLocale(locale) : undefined;
  const candidates: string[] = [];
  if (normalizedLocale) candidates.push(path.join("locales", normalizedLocale, "assistant", "analysis", "system.md"));
  candidates.push(path.join("assistant", "analysis", "system.md"));

  for (const relative of candidates) {
    for (const source of sources) {
      if (source.to === ".") {
        const direct = path.join(source.from, relative);
        if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
          return fs.readFileSync(direct, "utf8").trim();
        }
      } else if (source.to === relative && fs.existsSync(source.from) && fs.statSync(source.from).isFile()) {
        return fs.readFileSync(source.from, "utf8").trim();
      }
    }
  }
  return "";
}

function isSkillEnabledInLegacyDomain(
  skillId: string,
  state: DomainSkillEnablement | undefined,
): boolean {
  if (state?.disabledSkills.has(skillId)) return false;
  if (state?.enabledSkills.has(skillId)) return true;
  if (state?.packageDefaultEnabled.has(skillId)) {
    return state.packageDefaultEnabled.get(skillId) !== false;
  }
  if (LEGACY_DEFAULT_DISABLED_PUBLIC_SKILLS.has(skillId)) return false;
  return true;
}

function parseLegacySkillStates(domainDir: string): DomainSkillEnablement {
  const result: DomainSkillEnablement = {
    disabledSkills: new Set<string>(),
    enabledSkills: new Set<string>(),
    packageDefaultEnabled: new Map<string, boolean>(),
  };
  const file = path.join(domainDir, RETIRED_STATES_FILE);
  if (!fs.existsSync(file)) return result;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      disabledSkills?: unknown;
      enabledSkills?: unknown;
    };
    if (Array.isArray(parsed.disabledSkills)) {
      for (const item of parsed.disabledSkills) {
        if (typeof item === "string" && item.trim()) result.disabledSkills.add(item.trim());
      }
    }
    if (Array.isArray(parsed.enabledSkills)) {
      for (const item of parsed.enabledSkills) {
        if (typeof item === "string" && item.trim()) result.enabledSkills.add(item.trim());
      }
    }
  } catch {
    // Malformed skill-states.json is already archived by the caller; fall back to manifest defaults.
  }
  return result;
}

function removeIfSymlinkOrCollectPackages(
  domainDir: string,
  domainId: string | null,
  domainDirName: string,
  skillResults: SkillMigrationResult[],
): DiscoveredLegacyPackage[] {
  const packages: DiscoveredLegacyPackage[] = [];

  const walk = (currentDir: string, depth: number) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = path.posix.join(domainDirName, path.relative(domainDir, fullPath).split(path.sep).join("/"));
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        fs.rmSync(fullPath, { force: true });
        skillResults.push({
          domainId,
          skillId: entry.name,
          sourceRelativePath: relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "symlink-removed",
          detail: "Symbolic links are disallowed by the 5.0 skill scanner; removed from active scan tree after archive",
        });
        continue;
      }
      if (!stat.isDirectory()) continue;

      const skillMd = path.join(fullPath, "SKILL.md");
      const manifestJson = path.join(fullPath, "manifest.json");
      const hasSkillMd = fs.existsSync(skillMd) && !fs.lstatSync(skillMd).isSymbolicLink();
      const hasManifestJson = fs.existsSync(manifestJson) && !fs.lstatSync(manifestJson).isSymbolicLink();
      if (hasSkillMd || hasManifestJson) {
        packages.push({
          directory: fullPath,
          relativePath,
          skillMdPath: hasSkillMd ? skillMd : null,
          manifestJsonPath: hasManifestJson ? manifestJson : null,
          dirName: entry.name,
          isTopLevel: depth === 0,
        });
        continue;
      }
      walk(fullPath, depth + 1);
    }
  };

  walk(domainDir, 0);
  return packages;
}

interface ParsedLegacySkillInfo {
  name: string;
  description: string;
  type: "knowledge" | "executable" | "standard-v5" | "unknown";
  defaultEnabled?: boolean;
  title?: string;
  version?: string;
  body: string;
  alreadyStandardV5: boolean;
}

function inspectLegacySkillPackage(
  pkg: DiscoveredLegacyPackage,
): { ok: true; info: ParsedLegacySkillInfo } | { ok: false; nameGuess: string; reason: string } {
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  if (pkg.skillMdPath) {
    let rawMarkdown: string;
    try {
      rawMarkdown = decode.decode(fs.readFileSync(pkg.skillMdPath));
    } catch {
      return { ok: false, nameGuess: pkg.dirName, reason: "SKILL.md is not valid UTF-8" };
    }

    // Check first whether this package already satisfies the strict 5.0 standard schema.
    try {
      const standard = parseSkillMarkdown(rawMarkdown);
      if (standard) {
        const metaDefault = standard.manifest.metadata?.["ontomato.defaultEnabled"];
        return {
          ok: true,
          info: {
            name: standard.manifest.name,
            description: standard.manifest.description,
            type: "standard-v5",
            defaultEnabled: metaDefault === "false" ? false : undefined,
            title: standard.manifest.metadata?.["ontomato.title"],
            body: standard.content,
            alreadyStandardV5: true,
          },
        };
      }
    } catch {
      // Fall through to legacy 4.1.9 frontmatter parsing.
    }

    try {
      const parsed = parseSkillMarkdownFrontmatter(rawMarkdown);
      if (parsed && parsed.frontmatter && typeof parsed.frontmatter === "object" && !Array.isArray(parsed.frontmatter)) {
        const fm = parsed.frontmatter as Record<string, unknown>;
        const name = typeof fm.name === "string" ? fm.name.trim() : pkg.dirName;
        const description = typeof fm.description === "string" ? fm.description.trim() : "";
        const rawType = typeof fm.type === "string" ? fm.type.trim() : "";
        const type = rawType === "knowledge" || rawType === "executable" ? rawType : "unknown";
        const defaultEnabled = typeof fm.defaultEnabled === "boolean" ? fm.defaultEnabled : undefined;
        const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : undefined;
        const version = typeof fm.version === "string" && fm.version.trim() ? fm.version.trim() : undefined;
        return {
          ok: true,
          info: { name, description, type, defaultEnabled, title, version, body: parsed.content, alreadyStandardV5: false },
        };
      }
    } catch (error) {
      return { ok: false, nameGuess: pkg.dirName, reason: `Invalid SKILL.md frontmatter: ${String(error)}` };
    }
  }

  // Fallback for legacy pre-4.1.9 manifest.json packages.
  if (pkg.manifestJsonPath) {
    try {
      const legacy = JSON.parse(decode.decode(fs.readFileSync(pkg.manifestJsonPath))) as Record<string, unknown>;
      const name = typeof legacy.id === "string" ? legacy.id.trim() : (typeof legacy.name === "string" ? legacy.name.trim() : pkg.dirName);
      const description = typeof legacy.description === "string" ? legacy.description.trim() : "";
      const rawType = typeof legacy.type === "string" ? legacy.type.trim() : "";
      const type = rawType === "knowledge" || rawType === "executable" ? rawType : "unknown";
      const defaultEnabled = typeof legacy.defaultEnabled === "boolean" ? legacy.defaultEnabled : undefined;
      const title = typeof legacy.title === "string" && legacy.title.trim() ? legacy.title.trim() : undefined;
      const version = typeof legacy.version === "string" && legacy.version.trim() ? legacy.version.trim() : undefined;
      const body = pkg.skillMdPath ? decode.decode(fs.readFileSync(pkg.skillMdPath)) : "";
      return {
        ok: true,
        info: { name, description, type, defaultEnabled, title, version, body, alreadyStandardV5: false },
      };
    } catch (error) {
      return { ok: false, nameGuess: pkg.dirName, reason: `Invalid manifest.json: ${String(error)}` };
    }
  }

  return { ok: false, nameGuess: pkg.dirName, reason: "Missing valid SKILL.md frontmatter" };
}

function collectUtf8PackageFiles(
  packageDir: string,
  rewrittenSkillMd: string,
): { ok: true; files: { path: string; content: string }[] } | { ok: false; reason: string } {
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const files: { path: string; content: string }[] = [{ path: "SKILL.md", content: rewrittenSkillMd }];
  const seen = new Set<string>(["SKILL.md"]);

  const walk = (currentDir: string, prefix = ""): string | null => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(currentDir, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) return `Package contains symbolic link: ${relative}`;
      if (stat.isDirectory()) {
        const err = walk(fullPath, relative);
        if (err) return err;
        continue;
      }
      if (!stat.isFile()) return `Package contains non-regular file: ${relative}`;
      if (relative === "SKILL.md" || relative === "manifest.json") continue;
      const normalized = runtimeRelativePathSchema.safeParse(relative);
      if (!normalized.success) return `Invalid relative path for 5.0 package: ${relative}`;
      if (seen.has(normalized.data)) return `Duplicate relative path in package: ${normalized.data}`;
      let content: string;
      try {
        content = decode.decode(fs.readFileSync(fullPath));
      } catch {
        return `Non-UTF-8 or binary file in package: ${relative}`;
      }
      seen.add(normalized.data);
      files.push({ path: normalized.data, content });
    }
    return null;
  };

  const error = walk(packageDir);
  if (error) return { ok: false, reason: error };
  return { ok: true, files };
}

function renderStandardSkillMarkdown(info: ParsedLegacySkillInfo): string {
  const metadata: Record<string, string> = { "ontomato.migratedFrom": "4.1.9" };
  if (info.title) metadata["ontomato.title"] = info.title;
  if (info.version) metadata.version = info.version;
  const frontmatter = standardSkillFrontmatterSchema.parse({
    name: info.name,
    description: info.description,
    metadata,
  });
  const yamlText = stringifyYaml(frontmatter).trimEnd();
  const body = info.body.startsWith("\n") ? info.body.slice(1) : info.body;
  return `---\n${yamlText}\n---\n${body}`;
}

function removeEmptyLegacyDirs(domainDir: string): void {
  const cleanDir = (dir: string) => {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) cleanDir(path.join(dir, entry.name));
    }
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
  for (const legacyDir of ["knowledge", "executable", ".trash"]) {
    const full = path.join(domainDir, legacyDir);
    if (legacyDir === ".trash") {
      fs.rmSync(full, { recursive: true, force: true });
    } else {
      cleanDir(full);
    }
  }
}

async function migrateCustomerSkillsPhase(
  input: ParsedOfflineAgentsAndSkillsInput,
  reservedNames: Set<string>,
  identities: IdentityRecord[],
  identityKeys: Set<string>,
): Promise<{
  results: SkillMigrationResult[];
  enablements: Map<string, DomainSkillEnablement>;
  convertedDomainSkills: Map<string, Set<string>>;
  touchedDomainDirs: string[];
}> {
  const results: SkillMigrationResult[] = [];
  const enablements = new Map<string, DomainSkillEnablement>();
  const convertedDomainSkills = new Map<string, Set<string>>();
  const touchedDomainDirs: string[] = [];
  const validDomainSet = new Set(input.domains);

  const recordSkillIdentity = (domainId: string | null, oldName: string, targetName: string | null) => {
    const key = JSON.stringify(["skill", domainId, oldName]);
    if (identityKeys.has(key)) return;
    identityKeys.add(key);
    identities.push({
      source: { kind: "skill", domainId, id: oldName },
      target: targetName && domainId ? { kind: "skill", domainId, id: targetName } : null,
    });
  };

  if (!fs.existsSync(input.domainSkillsRoot)) {
    return { results, enablements, convertedDomainSkills, touchedDomainDirs };
  }

  const rootEntries = fs.readdirSync(input.domainSkillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of rootEntries) {
    if (entry.name.startsWith(".")) continue;
    const domainDir = path.join(input.domainSkillsRoot, entry.name);
    const stat = fs.lstatSync(domainDir);
    if (stat.isSymbolicLink()) {
      fs.rmSync(domainDir, { force: true });
      results.push({
        domainId: null,
        skillId: entry.name,
        sourceRelativePath: entry.name,
        status: "skipped",
        targetRelativePath: null,
        reasonCode: "symlink-removed",
        detail: "Symbolic link under domain-skills root removed after archive",
      });
      continue;
    }
    if (!stat.isDirectory()) continue;

    const decodedDomain = decodeDomainDir(entry.name);
    const domainId = decodedDomain && decodedDomain.trim() ? decodedDomain.trim() : null;
    const enablement = parseLegacySkillStates(domainDir);
    if (domainId) enablements.set(domainId, enablement);
    touchedDomainDirs.push(domainDir);

    const discovered = removeIfSymlinkOrCollectPackages(domainDir, domainId, entry.name, results);
    const inspected = discovered.map((pkg) => ({ pkg, parsed: inspectLegacySkillPackage(pkg) }));

    // Capture manifest defaultEnabled for every discovered package before any disk changes.
    for (const item of inspected) {
      if (item.parsed.ok && item.parsed.info.defaultEnabled !== undefined) {
        enablement.packageDefaultEnabled.set(item.parsed.info.name, item.parsed.info.defaultEnabled);
      }
    }

    const byName = new Map<string, typeof inspected>();
    for (const item of inspected) {
      const nameKey = item.parsed.ok ? item.parsed.info.name : item.parsed.nameGuess;
      const bucket = byName.get(nameKey) ?? [];
      bucket.push(item);
      byName.set(nameKey, bucket);
    }

    const domainConverted = new Set<string>();
    if (domainId) convertedDomainSkills.set(domainId, domainConverted);

    for (const [nameKey, bucket] of byName.entries()) {
      if (!domainId || !validDomainSet.has(domainId)) {
        for (const item of bucket) {
          fs.rmSync(item.pkg.directory, { recursive: true, force: true });
          results.push({
            domainId,
            skillId: nameKey,
            sourceRelativePath: item.pkg.relativePath,
            status: "skipped",
            targetRelativePath: null,
            reasonCode: "unknown-domain",
            detail: "Domain does not exist; archived and removed from active scan tree",
          });
        }
        recordSkillIdentity(domainId, nameKey, null);
        continue;
      }

      // Preserve an existing valid flat 5.0 package without overwriting (idempotency).
      const existingTopLevel = bucket.find(
        (item) => item.pkg.isTopLevel && item.parsed.ok && item.parsed.info.alreadyStandardV5 && item.pkg.dirName === item.parsed.info.name,
      );
      if (existingTopLevel && existingTopLevel.parsed.ok) {
        let topLevelValid = true;
        try {
          await readSkillPackage(existingTopLevel.pkg.directory, {
            namespace: { kind: "domain", domainId },
            name: existingTopLevel.parsed.info.name,
          });
        } catch {
          topLevelValid = false;
        }
        if (topLevelValid) {
          domainConverted.add(existingTopLevel.parsed.info.name);
          results.push({
            domainId,
            skillId: existingTopLevel.parsed.info.name,
            sourceRelativePath: existingTopLevel.pkg.relativePath,
            status: "preserved",
            targetRelativePath: path.posix.join(entry.name, existingTopLevel.parsed.info.name),
            reasonCode: "already-standard",
            detail: "Existing valid 5.0 standard skill package preserved",
          });
          recordSkillIdentity(domainId, existingTopLevel.parsed.info.name, existingTopLevel.parsed.info.name);
          for (const extra of bucket) {
            if (extra === existingTopLevel) continue;
            fs.rmSync(extra.pkg.directory, { recursive: true, force: true });
            results.push({
              domainId,
              skillId: existingTopLevel.parsed.info.name,
              sourceRelativePath: extra.pkg.relativePath,
              status: "skipped",
              targetRelativePath: null,
              reasonCode: "duplicate-legacy-removed",
              detail: "Nested legacy copy removed because valid 5.0 flat package already exists",
            });
          }
          continue;
        }
      }

      // Duplicate legacy packages in the same domain: never guess.
      if (bucket.length > 1) {
        for (const item of bucket) {
          fs.rmSync(item.pkg.directory, { recursive: true, force: true });
          results.push({
            domainId,
            skillId: nameKey,
            sourceRelativePath: item.pkg.relativePath,
            status: "skipped",
            targetRelativePath: null,
            reasonCode: "duplicate-skill-name",
            detail: "Duplicate skill name in the same domain; archived and removed from active scan tree",
          });
        }
        recordSkillIdentity(domainId, nameKey, null);
        continue;
      }

      const [item] = bucket;
      if (!item.parsed.ok) {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: nameKey,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "invalid-manifest",
          detail: item.parsed.reason,
        });
        recordSkillIdentity(domainId, nameKey, null);
        continue;
      }

      const { info } = item.parsed;

      if (reservedNames.has(info.name) || LEGACY_PPT_SKILLS.has(info.name)) {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "superseded",
          targetRelativePath: null,
          reasonCode: "builtin-skill-superseded",
          detail: "Superseded by 5.0 built-in/public skill; legacy domain copy archived and removed",
        });
        continue;
      }

      // Executable customer skills are never auto-wrapped (#608 Q2(a)).
      if (info.type === "executable") {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "executable-not-auto-migrated",
          detail: "Legacy in-process executable skill cannot be mechanically wrapped for the 5.0 sandbox CLI; archived and removed",
        });
        recordSkillIdentity(domainId, info.name, null);
        continue;
      }

      if (info.type !== "knowledge" && info.type !== "standard-v5") {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "unsupported-skill-type",
          detail: "Unrecognized legacy skill type; archived and removed",
        });
        recordSkillIdentity(domainId, info.name, null);
        continue;
      }

      if (!runtimeSkillRefSchema.shape.name.safeParse(info.name).success) {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "invalid-skill-name",
          detail: "Skill name violates 5.0 identifier pattern or max length (64)",
        });
        recordSkillIdentity(domainId, info.name, null);
        continue;
      }

      if (!info.description || info.description.length > 1024) {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "invalid-skill-description",
          detail: "Skill description is empty or exceeds 1024 characters",
        });
        recordSkillIdentity(domainId, info.name, null);
        continue;
      }

      const rewrittenSkillMd = info.alreadyStandardV5
        ? fs.readFileSync(item.pkg.skillMdPath!, "utf8")
        : renderStandardSkillMarkdown(info);
      const collected = collectUtf8PackageFiles(item.pkg.directory, rewrittenSkillMd);
      if (!collected.ok) {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "invalid-package-files",
          detail: collected.reason,
        });
        recordSkillIdentity(domainId, info.name, null);
        continue;
      }

      const skillRef: RuntimeSkillRef = { namespace: { kind: "domain", domainId }, name: info.name };
      try {
        parseSkillPackage(collected.files, skillRef);
      } catch (error) {
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        results.push({
          domainId,
          skillId: info.name,
          sourceRelativePath: item.pkg.relativePath,
          status: "skipped",
          targetRelativePath: null,
          reasonCode: "schema-validation-failed",
          detail: `Failed 5.0 package validation: ${String(error)}`,
        });
        recordSkillIdentity(domainId, info.name, null);
        continue;
      }

      const targetDir = path.join(domainDir, info.name);
      const tempDir = path.join(domainDir, `.upgrade-tmp-${randomUUID()}`);
      try {
        fs.mkdirSync(tempDir, { recursive: true });
        for (const file of collected.files) {
          const dest = path.join(tempDir, file.path);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, file.content, "utf8");
        }
        await readSkillPackage(tempDir, skillRef);
        fs.rmSync(item.pkg.directory, { recursive: true, force: true });
        if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
        fs.renameSync(tempDir, targetDir);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }

      domainConverted.add(info.name);
      results.push({
        domainId,
        skillId: info.name,
        sourceRelativePath: item.pkg.relativePath,
        status: "converted",
        targetRelativePath: path.posix.join(entry.name, info.name),
        reasonCode: "converted",
        detail: "Converted to 5.0 standard knowledge skill package",
      });
      recordSkillIdentity(domainId, info.name, info.name);
    }

    removeEmptyLegacyDirs(domainDir);

    // Post-check with the real 5.0 SkillScanner + readSkillPackage to guarantee zero poison pills remain.
    if (domainId && validDomainSet.has(domainId)) {
      const scanned = await new SkillScanner(domainDir).scan();
      for (const meta of scanned) {
        await readSkillPackage(meta.path, { namespace: { kind: "domain", domainId }, name: meta.id });
      }
    }
  }

  return { results, enablements, convertedDomainSkills, touchedDomainDirs };
}

function resolveGraphScopeClassNames(
  graphScope: unknown,
  configuredClassNames: readonly string[],
  ontologyRule: unknown,
): { ok: true; classNames: string[]; materializedSubgraphCount: number | null } | { ok: false; reasonCode: string; reason: string } {
  const configured = normalizeStringList(configuredClassNames);
  if (!graphScope || typeof graphScope !== "object") {
    return { ok: true, classNames: configured, materializedSubgraphCount: null };
  }
  const raw = graphScope as { mode?: unknown; rootClassNames?: unknown; maxDepth?: unknown };
  if (raw.mode !== "subgraph") {
    return { ok: true, classNames: configured, materializedSubgraphCount: null };
  }

  const roots = Array.isArray(raw.rootClassNames)
    ? normalizeStringList(raw.rootClassNames.filter((v): v is string => typeof v === "string"))
    : [];
  if (roots.length === 0) {
    return {
      ok: false,
      reasonCode: "subgraph-missing-roots",
      reason: "Subgraph scope has no valid rootClassNames; refused to avoid widening to unrestricted class scope",
    };
  }

  const maxDepth = typeof raw.maxDepth === "number" && Number.isInteger(raw.maxDepth) && raw.maxDepth >= 0
    ? raw.maxDepth
    : 1;

  if (!ontologyRule || typeof ontologyRule !== "object") {
    return {
      ok: false,
      reasonCode: "subgraph-missing-ontology",
      reason: "Missing same-domain ontology rule (json_rule) to expand subgraph scope; refused to avoid widening scope",
    };
  }

  const ruleObj = ontologyRule as { relationship_rule?: unknown };
  const relations = ruleObj.relationship_rule && typeof ruleObj.relationship_rule === "object"
    ? (ruleObj.relationship_rule as Record<string, { fromclass?: unknown; toclass?: unknown }>)
    : {};

  // Exact undirected BFS from v4.1.9 packages/workbench-server/src/services/analysis-agent/config/graph-scope.ts.
  const adjacency = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    if (!from || !to) return;
    const neighbors = adjacency.get(from) ?? new Set<string>();
    neighbors.add(to);
    adjacency.set(from, neighbors);
  };
  for (const relation of Object.values(relations)) {
    if (!relation || typeof relation !== "object") continue;
    const from = typeof relation.fromclass === "string" ? relation.fromclass.trim() : "";
    const to = typeof relation.toclass === "string" ? relation.toclass.trim() : "";
    addEdge(from, to);
    addEdge(to, from);
  }

  const expanded = new Set<string>(roots);
  let frontier = new Set<string>(roots);
  for (let depth = 0; depth < maxDepth; depth++) {
    const next = new Set<string>();
    for (const className of frontier) {
      for (const neighbor of adjacency.get(className) ?? []) {
        if (!expanded.has(neighbor)) {
          expanded.add(neighbor);
          next.add(neighbor);
        }
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }

  const effective = configured.length > 0
    ? configured.filter((name) => expanded.has(name))
    : [...expanded];

  // Hard security gate: in 5.0 an empty class_names array grants unrestricted access to all classes.
  if (effective.length === 0) {
    return {
      ok: false,
      reasonCode: "subgraph-empty-intersection",
      reason: "Subgraph expansion intersected with configured class_names is empty; refused to avoid widening to unrestricted class scope",
    };
  }

  return { ok: true, classNames: effective, materializedSubgraphCount: effective.length };
}

function isUnmodifiedLegacyDefaultAgent(agent: LegacyAnalysisAgentInput): boolean {
  const name = (agent.name ?? "").trim();
  if (!name || !LEGACY_DEFAULT_AGENT_NAME_HASHES.has(normalizedSha256(name))) return false;

  const description = (agent.description ?? "").trim();
  if (description && !LEGACY_DEFAULT_AGENT_DESCRIPTION_HASHES.has(normalizedSha256(description))) return false;

  if (agent.icon && agent.icon.trim()) return false;
  if ((agent.execution_mode ?? "dimension") !== "dimension") return false;
  if (agent.loop_prompt && agent.loop_prompt.trim()) return false;

  // Strict v4.1.9 enabled check (#609): only explicit true is enabled.
  if (agent.is_enabled !== true) return false;
  if (agent.report_deliverable_enabled === false) return false;

  const dimPrompt = stripLegacyRenderedPromptTrailer(agent.analysis_dimension_prompt ?? "");
  if (dimPrompt && !LEGACY_DEFAULT_ANALYSIS_DIMENSION_PROMPT_HASHES.has(normalizedSha256(dimPrompt))) return false;

  const sumPrompt = stripLegacyRenderedPromptTrailer(agent.summarizer_prompt ?? "");
  if (sumPrompt && !LEGACY_DEFAULT_SUMMARIZER_PROMPT_HASHES.has(normalizedSha256(sumPrompt))) return false;

  const conPrompt = stripLegacyRenderedPromptTrailer(agent.conclusion_maker_prompt ?? "");
  if (conPrompt && !LEGACY_DEFAULT_CONCLUSION_MAKER_PROMPT_HASHES.has(normalizedSha256(conPrompt))) return false;

  if ((agent.dimensions ?? []).length > 0) return false;
  if (normalizeStringList(agent.enabled_mcp_service_names).length > 0) return false;
  if (normalizeStringList(agent.enabled_action_ids).length > 0) return false;
  if (normalizeStringList(agent.enabled_metric_view_ids).length > 0) return false;
  if (normalizeStringList(agent.class_names).length > 0) return false;

  if (agent.graph_scope && typeof agent.graph_scope === "object") {
    const mode = (agent.graph_scope as { mode?: unknown }).mode;
    if (mode !== undefined && mode !== "panorama") return false;
  }

  if (normalizeStringList(agent.enabled_skill_ids).length > 0) return false;

  const vizSkills = normalizeStringList(agent.enabled_visualization_skill_ids);
  if (vizSkills.some((id) => !LEGACY_PUBLIC_VISUALIZATION_SKILLS.has(id))) return false;

  return true;
}

function buildSystemPrompt(
  agent: LegacyAnalysisAgentInput,
  baseAnalysisPrompt: string,
  headings: PromptSectionHeadings,
): { systemPrompt: string; mergedDimensionSections: boolean; dimensionPromptUnmodified: boolean; notices: string[] } {
  const notices: string[] = [];
  const mode = (agent.execution_mode ?? "dimension").trim() || "dimension";

  if (mode === "loop") {
    const loopPrompt = normalizePromptText(agent.loop_prompt ?? "");
    return {
      systemPrompt: loopPrompt || baseAnalysisPrompt,
      mergedDimensionSections: false,
      dimensionPromptUnmodified: false,
      notices,
    };
  }

  const dimPrompt = stripLegacyRenderedPromptTrailer(agent.analysis_dimension_prompt ?? "");
  const sumPrompt = stripLegacyRenderedPromptTrailer(agent.summarizer_prompt ?? "");
  const conPrompt = stripLegacyRenderedPromptTrailer(agent.conclusion_maker_prompt ?? "");

  const customDimPrompt = dimPrompt && !LEGACY_DEFAULT_ANALYSIS_DIMENSION_PROMPT_HASHES.has(normalizedSha256(dimPrompt))
    ? dimPrompt
    : null;
  const customSumPrompt = sumPrompt && !LEGACY_DEFAULT_SUMMARIZER_PROMPT_HASHES.has(normalizedSha256(sumPrompt))
    ? sumPrompt
    : null;
  const customConPrompt = conPrompt && !LEGACY_DEFAULT_CONCLUSION_MAKER_PROMPT_HASHES.has(normalizedSha256(conPrompt))
    ? conPrompt
    : null;

  const enabledDimensions = [...(agent.dimensions ?? [])]
    .filter((dim) => dim.is_enabled === true)
    .sort((a, b) => {
      const orderDiff = (a.order ?? 0) - (b.order ?? 0);
      if (orderDiff !== 0) return orderDiff;
      const createdDiff = toTimestampNumber(a.created_at) - toTimestampNumber(b.created_at);
      if (createdDiff !== 0) return createdDiff;
      return a.id.localeCompare(b.id);
    });

  if (!customDimPrompt && !customSumPrompt && !customConPrompt && enabledDimensions.length === 0) {
    notices.push("Legacy 3-stage dimension orchestration without custom stage prompts switched to 5.0 single-loop default prompt");
    return {
      systemPrompt: baseAnalysisPrompt,
      mergedDimensionSections: false,
      dimensionPromptUnmodified: true,
      notices,
    };
  }

  // Deterministic fixed section heading order required by #608 Q1(a).
  const sections: string[] = [];
  if (baseAnalysisPrompt) {
    sections.push(`## ${headings.baseGuidance}\n\n${baseAnalysisPrompt}`);
  }
  if (customDimPrompt) {
    sections.push(`## ${headings.dimensionPlanning}\n\n${customDimPrompt}`);
  }
  if (customSumPrompt) {
    sections.push(`## ${headings.dimensionSummary}\n\n${customSumPrompt}`);
  }
  if (customConPrompt) {
    sections.push(`## ${headings.conclusionSynthesis}\n\n${customConPrompt}`);
  }
  if (enabledDimensions.length > 0) {
    const dimLines = enabledDimensions.map((dim, index) => {
      const details: string[] = [`${index + 1}. **${dim.name.trim() || dim.id}**`];
      if (dim.dimension_type?.trim()) details.push(`${headings.dimensionTypeLabel}: ${dim.dimension_type.trim()}`);
      if (dim.dataset_field?.trim()) details.push(`${headings.datasetFieldLabel}: ${dim.dataset_field.trim()}`);
      if (dim.values !== undefined && dim.values !== null) {
        const serialized = JSON.stringify(dim.values);
        if (serialized && serialized !== "[]" && serialized !== "{}") {
          details.push(`${headings.valuesLabel}: ${serialized}`);
        }
      }
      if (dim.sub_question_template?.trim()) {
        details.push(`${headings.subQuestionTemplateLabel}: ${dim.sub_question_template.trim()}`);
      }
      return details.join("; ");
    });
    sections.push(`## ${headings.customDimensions}\n\n${dimLines.join("\n")}`);
  }

  notices.push("Merged legacy 3-stage dimension prompts/dimensions into a single 5.0 system prompt; review output behavior after upgrade");
  return {
    systemPrompt: sections.join("\n\n"),
    mergedDimensionSections: true,
    dimensionPromptUnmodified: false,
    notices,
  };
}

function resolveModelSelectionForRole(
  domainId: string,
  roleName: string | null,
  modelRoles: Record<string, Record<string, string | null>>,
  domainDefaultModels: Record<string, string | null>,
): ModelSelection {
  if (!roleName) return { modelId: null };
  const resolved = modelRoles[domainId]?.[roleName] ?? null;
  if (!resolved) return { modelId: null };
  const domainDefault = domainDefaultModels[domainId] ?? null;
  if (domainDefault && resolved === domainDefault) return { modelId: null };
  return { modelId: resolved };
}

function resolveMigratedAgentSkills(
  domainId: string,
  agent: LegacyAnalysisAgentInput,
  enablement: DomainSkillEnablement | undefined,
  convertedSkills: Set<string>,
): { skills: RuntimeSkillSelection[]; missingSkillIds: string[] } {
  const selections: RuntimeSkillSelection[] = [];
  const seenKeys = new Set<string>();
  const seenNames = new Set<string>();
  const missingSkillIds: string[] = [];

  const addSkill = (selection: RuntimeSkillSelection) => {
    const parsed = runtimeSkillSelectionSchema.parse(selection);
    const key = runtimeSkillKey(parsed);
    if (seenKeys.has(key) || seenNames.has(parsed.name)) return;
    seenKeys.add(key);
    seenNames.add(parsed.name);
    selections.push(parsed);
  };

  for (const core of CORE_ANALYST_SKILLS) addSkill(core);

  const rawSelected = normalizeStringList([
    ...(agent.enabled_skill_ids ?? []),
    ...(agent.enabled_visualization_skill_ids ?? []),
  ]);

  let hadEffectiveLegacyPpt = false;
  const effectiveLegacySkills: string[] = [];
  for (const skillId of rawSelected) {
    if (!isSkillEnabledInLegacyDomain(skillId, enablement)) continue;
    if (LEGACY_PPT_SKILLS.has(skillId)) {
      hadEffectiveLegacyPpt = true;
      continue;
    }
    effectiveLegacySkills.push(skillId);
  }

  if (agent.report_deliverable_enabled !== false || hadEffectiveLegacyPpt) {
    addSkill(ASSISTANT_REPORT_SKILL);
  }

  for (const skillId of effectiveLegacySkills) {
    if (SURVIVING_PUBLIC_WORKBENCH_SKILLS.has(skillId)) {
      addSkill({ namespace: { kind: "provider", provider: "workbench" }, name: skillId });
      continue;
    }
    if (convertedSkills.has(skillId)) {
      addSkill({ namespace: { kind: "domain", domainId }, name: skillId });
      continue;
    }
    missingSkillIds.push(skillId);
  }

  return { skills: selections, missingSkillIds };
}

function resolveAnalysisPresetSkills(
  agent: LegacyAnalysisAgentInput,
  enablement: DomainSkillEnablement | undefined,
): RuntimeSkillSelection[] {
  const base = presetAgents.find((p) => p.kind === "analysis")?.skills ?? defaultAssistantSkills;
  const selections: RuntimeSkillSelection[] = [];
  const seenKeys = new Set<string>();
  const seenNames = new Set<string>();

  const addSkill = (selection: RuntimeSkillSelection) => {
    const key = runtimeSkillKey(selection);
    if (seenKeys.has(key) || seenNames.has(selection.name)) return;
    seenKeys.add(key);
    seenNames.add(selection.name);
    selections.push(selection);
  };

  for (const skill of base) {
    if (
      skill.namespace.kind === "provider" &&
      skill.namespace.provider === "workbench" &&
      LEGACY_PUBLIC_VISUALIZATION_SKILLS.has(skill.name) &&
      enablement?.disabledSkills.has(skill.name)
    ) {
      continue;
    }
    addSkill(skill);
  }

  for (const vizId of normalizeStringList(agent.enabled_visualization_skill_ids)) {
    if (
      LEGACY_PUBLIC_VISUALIZATION_SKILLS.has(vizId) &&
      isSkillEnabledInLegacyDomain(vizId, enablement)
    ) {
      addSkill({ namespace: { kind: "provider", provider: "workbench" }, name: vizId });
    }
  }

  return selections;
}

async function loadDomainDefaultModelsFromRuntimeTable(
  client: QueryableClient,
  provided?: Record<string, string | null>,
): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = { ...(provided ?? {}) };
  const rawSchema = process.env.AGENT_RUNTIME_SCHEMA?.trim() || "agent_runtime";
  const runtimeSchema = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rawSchema) ? rawSchema : "agent_runtime";
  try {
    const exists = await client.query(
      `SELECT to_regclass('${runtimeSchema}.model_settings') IS NOT NULL AS present`,
    );
    if (exists.rows[0]?.present) {
      const rows = (
        await client.query(
          `SELECT domain_id, settings->>'defaultModel' AS default_model FROM "${runtimeSchema}"."model_settings"`,
        )
      ).rows as { domain_id: string; default_model: string | null }[];
      for (const row of rows) {
        if (!(row.domain_id in result)) {
          result[row.domain_id] = row.default_model ?? null;
        }
      }
    }
  } catch {
    // Ignore when agent_runtime schema is absent (e.g., synthetic unit tests supplying domainDefaultModels directly).
  }
  return result;
}

async function ensureSchemaMigrationsTable(client: QueryableClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${table("schema_migrations")} (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function recordRetiredMigration(client: QueryableClient, version: string, name: string): Promise<void> {
  await client.query(
    `INSERT INTO ${table("schema_migrations")} (version, name, applied_at)
     VALUES ($1, $2, NOW()) ON CONFLICT (version) DO NOTHING`,
    [version, name],
  );
}

/**
 * Run the 4.1.9 -> 5.0 offline migration for customer skills and agent definitions.
 * Owns 5.0 schema creation, standard skill validation, assistant_agents persistence,
 * and retired startup-migration ledger bookkeeping with zero HTTP/network activity.
 */
export async function runOfflineAgentsAndSkillsUpgrade(
  client: QueryableClient,
  rawInput: OfflineAgentsAndSkillsInput,
): Promise<OfflineAgentsAndSkillsResult> {
  const input = offlineAgentsAndSkillsInputSchema.parse(rawInput);
  const headings = promptSectionHeadingsSchema.parse(input.promptSectionHeadings ?? {});
  const validDomains = [...new Set(input.domains)];
  const validDomainSet = new Set(validDomains);
  const identities: IdentityRecord[] = [];
  const identityKeys = new Set<string>();

  const pushIdentity = (record: IdentityRecord) => {
    const key = JSON.stringify([record.source.kind, record.source.domainId, record.source.id]);
    if (identityKeys.has(key)) return;
    identityKeys.add(key);
    identities.push(record);
  };

  // Discover all reserved 5.0 platform and public skill names for collision checks.
  const reservedNames = new Set<string>();
  for (const builtin of builtinSkillEntries()) reservedNames.add(builtin.skill.name);
  try {
    const publicRoot = publicSkillsRoot();
    if (fs.existsSync(publicRoot)) {
      for (const pub of await new SkillScanner(publicRoot, true).scan()) {
        reservedNames.add(pub.id);
      }
    }
  } catch {
    for (const name of SURVIVING_PUBLIC_WORKBENCH_SKILLS) reservedNames.add(name);
  }

  // Sub-phase A: Customer skills on disk (preserving skill-states.json until DB commits).
  const skillPhase = await migrateCustomerSkillsPhase(input, reservedNames, identities, identityKeys);

  // Ensure target 5.0 tables/columns exist using the owner DDL helpers.
  await ensureSchemaMigrationsTable(client);
  await ensureAssistantSchema(client);
  await ensureAgentExecutionSchema(client);
  await ensureAssistantDefaultPromptSchema(client);

  const domainDefaultModels = await loadDomainDefaultModelsFromRuntimeTable(client, input.domainDefaultModels);
  const baseAnalysisPrompt = readBundledAnalysisDefaultPrompt(input.defaultLocale);

  const agentResults: AgentMigrationResult[] = [];
  const presetResults: PresetAgentMigrationResult[] = [];
  const qaSortOrderNotices: QaSortOrderNotice[] = [];

  for (const [domainId, sortOrder] of Object.entries(input.qaSortOrders).sort(([a], [b]) => a.localeCompare(b))) {
    if (sortOrder !== 0) {
      qaSortOrderNotices.push({ domainId, sortOrder });
    }
  }

  const agentsByDomain = new Map<string, LegacyAnalysisAgentInput[]>();
  for (const row of input.legacyAgents) {
    const domainId = row.domain_id?.trim() || null;
    if (!domainId || !validDomainSet.has(domainId)) {
      agentResults.push({
        domainId,
        sourceId: row.id,
        name: (row.name ?? "").trim(),
        targetId: null,
        targetKind: null,
        enabled: null,
        status: "skipped",
        reasonCode: "unknown-domain",
        mergedDimensionSections: false,
        dimensionPromptUnmodified: false,
        materializedSubgraphCount: null,
        hotReportDisabled: false,
        summaryPositionTop: false,
        notices: ["Domain is empty or unknown; archived and skipped"],
        missingMcpNames: [],
        missingSkillIds: [],
        legacyActionIds: normalizeStringList(row.enabled_action_ids),
        legacyMetricViewIds: normalizeStringList(row.enabled_metric_view_ids),
      });
      pushIdentity({ source: { kind: "agent", domainId, id: row.id }, target: null });
      continue;
    }
    const list = agentsByDomain.get(domainId) ?? [];
    list.push(row);
    agentsByDomain.set(domainId, list);
  }

  const retiredMigrationsRecorded = [SKILL_ENABLE_RETIREMENT_VERSION, REPORT_PPT_SKILL_VERSION];

  await client.query("BEGIN");
  try {
    for (const domainId of validDomains) {
      const existingRows = (
        await client.query(
          `SELECT id::text AS id, kind FROM ${table("assistant_agents")} WHERE domain_id = $1`,
          [domainId],
        )
      ).rows as { id: string; kind: string }[];
      const existingByKind = new Map(existingRows.map((r) => [r.kind, r.id]));
      const existingById = new Map(existingRows.map((r) => [r.id, r.kind]));

      const domainAgents = [...(agentsByDomain.get(domainId) ?? [])].sort((a, b) => {
        const orderDiff = (a.sort_order ?? 0) - (b.sort_order ?? 0);
        if (orderDiff !== 0) return orderDiff;
        const createdDiff = toTimestampNumber(b.created_at) - toTimestampNumber(a.created_at);
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });

      const unmodifiedDefaults = domainAgents
        .filter(isUnmodifiedLegacyDefaultAgent)
        .sort((a, b) => {
          const createdDiff = toTimestampNumber(a.created_at) - toTimestampNumber(b.created_at);
          if (createdDiff !== 0) return createdDiff;
          return a.id.localeCompare(b.id);
        });
      const matchedDefaultAgent = unmodifiedDefaults[0] ?? null;

      const enablement = skillPhase.enablements.get(domainId);
      const convertedSkills = skillPhase.convertedDomainSkills.get(domainId) ?? new Set<string>();

      // 1. Materialize / preserve all 5 platform preset agents for this domain.
      for (const [presetIndex, preset] of presetAgents.entries()) {
        const roleForPreset =
          preset.kind === "regular" || preset.kind === "analysis"
            ? "general"
            : preset.kind === "knowledge-governance"
              ? "knowledgeGovernance"
              : preset.kind === "ops-diagnosis"
                ? "diagnosis"
                : null;
        const modelSelection = resolveModelSelectionForRole(
          domainId,
          roleForPreset,
          input.modelRoles,
          domainDefaultModels,
        );

        const alreadyPresentId = existingByKind.get(preset.kind);
        if (alreadyPresentId) {
          presetResults.push({
            domainId,
            kind: preset.kind,
            targetId: alreadyPresentId,
            status: "preserved",
            modelSelection,
            matchedLegacyAgentId: preset.kind === "analysis" && matchedDefaultAgent ? matchedDefaultAgent.id : null,
          });
          pushIdentity({
            source: { kind: "preset-agent", domainId, id: preset.kind },
            target: { kind: "agent", domainId, id: alreadyPresentId },
          });
          if (preset.kind === "analysis" && matchedDefaultAgent) {
            agentResults.push({
              domainId,
              sourceId: matchedDefaultAgent.id,
              name: (matchedDefaultAgent.name ?? "").trim(),
              targetId: alreadyPresentId,
              targetKind: "analysis",
              enabled: true,
              status: "matched-preset",
              reasonCode: "matched-existing-analysis-preset",
              mergedDimensionSections: false,
              dimensionPromptUnmodified: false,
              materializedSubgraphCount: null,
              hotReportDisabled: false,
              summaryPositionTop: false,
              notices: ["Unmodified 4.1.9 default analysis agent aligned to existing 5.0 Analyst preset"],
              missingMcpNames: [],
              missingSkillIds: [],
              legacyActionIds: [],
              legacyMetricViewIds: [],
            });
            pushIdentity({
              source: { kind: "agent", domainId, id: matchedDefaultAgent.id },
              target: { kind: "agent", domainId, id: alreadyPresentId },
            });
          }
          continue;
        }

        const matchedThisPreset = preset.kind === "analysis" ? matchedDefaultAgent : null;
        const targetId = matchedThisPreset
          ? deterministicAgentUuid(domainId, matchedThisPreset.id)
          : randomUUID();
        const skills = matchedThisPreset
          ? resolveAnalysisPresetSkills(matchedThisPreset, enablement)
          : [...preset.skills];
        const icon = "icon" in preset ? (preset.icon ?? null) : null;

        const inserted = (
          await client.query(
            `INSERT INTO ${table("assistant_agents")}
               (id, domain_id, kind, name, description, icon, enabled, system_prompt,
                model_selection, skills, class_names, enabled_mcp_service_ids,
                delegation_targets, sort_order, execution_user_id, engine, owner_id,
                application_id, model_reference_migrated)
             VALUES ($1::uuid, $2, $3, $4, $5, $6, true, NULL,
                     $7::jsonb, $8::jsonb, '[]'::jsonb, '[]'::jsonb,
                     NULL, $9, NULL, 'pi', NULL, $10, true)
             ON CONFLICT (domain_id, kind) DO NOTHING
             RETURNING id::text AS id`,
            [
              targetId,
              domainId,
              preset.kind,
              preset.name,
              preset.description,
              icon,
              JSON.stringify(modelSelection),
              JSON.stringify(skills),
              presetIndex,
              preset.applicationId,
            ],
          )
        ).rows as { id: string }[];

        const actualId = inserted[0]?.id ?? existingByKind.get(preset.kind) ?? targetId;
        existingByKind.set(preset.kind, actualId);
        existingById.set(actualId, preset.kind);

        presetResults.push({
          domainId,
          kind: preset.kind,
          targetId: actualId,
          status: matchedThisPreset ? "matched-legacy-default" : "created",
          modelSelection,
          matchedLegacyAgentId: matchedThisPreset?.id ?? null,
        });
        pushIdentity({
          source: { kind: "preset-agent", domainId, id: preset.kind },
          target: { kind: "agent", domainId, id: actualId },
        });

        if (matchedThisPreset) {
          agentResults.push({
            domainId,
            sourceId: matchedThisPreset.id,
            name: (matchedThisPreset.name ?? "").trim(),
            targetId: actualId,
            targetKind: "analysis",
            enabled: true,
            status: "matched-preset",
            reasonCode: "matched-analysis-preset",
            mergedDimensionSections: false,
            dimensionPromptUnmodified: false,
            materializedSubgraphCount: null,
            hotReportDisabled: false,
            summaryPositionTop: false,
            notices: ["Unmodified 4.1.9 default analysis agent merged into 5.0 Analyst preset preserving original ID"],
            missingMcpNames: [],
            missingSkillIds: [],
            legacyActionIds: [],
            legacyMetricViewIds: [],
          });
          pushIdentity({
            source: { kind: "agent", domainId, id: matchedThisPreset.id },
            target: { kind: "agent", domainId, id: actualId },
          });
        }
      }

      // 2. Migrate remaining custom/customized 4.1.9 analysis_agents rows.
      let customRank = 0;
      for (const row of domainAgents) {
        if (matchedDefaultAgent && row.id === matchedDefaultAgent.id) continue;

        const name = (row.name ?? "").trim();
        const legacyActionIds = normalizeStringList(row.enabled_action_ids);
        const legacyMetricViewIds = normalizeStringList(row.enabled_metric_view_ids);

        if (!name) {
          agentResults.push({
            domainId,
            sourceId: row.id,
            name: "",
            targetId: null,
            targetKind: null,
            enabled: null,
            status: "skipped",
            reasonCode: "blank-name",
            mergedDimensionSections: false,
            dimensionPromptUnmodified: false,
            materializedSubgraphCount: null,
            hotReportDisabled: false,
            summaryPositionTop: false,
            notices: ["Agent name is blank; archived and skipped"],
            missingMcpNames: [],
            missingSkillIds: [],
            legacyActionIds,
            legacyMetricViewIds,
          });
          pushIdentity({ source: { kind: "agent", domainId, id: row.id }, target: null });
          continue;
        }

        const targetId = deterministicAgentUuid(domainId, row.id);
        // Strict v4.1.9 enabled semantics (#609): only explicit true is enabled; false and NULL stay disabled.
        const enabled = row.is_enabled === true;

        if (existingById.has(targetId)) {
          const preservedKind = existingById.get(targetId)!;
          agentResults.push({
            domainId,
            sourceId: row.id,
            name,
            targetId,
            targetKind: preservedKind,
            enabled,
            status: "preserved",
            reasonCode: "target-already-exists",
            mergedDimensionSections: false,
            dimensionPromptUnmodified: false,
            materializedSubgraphCount: null,
            hotReportDisabled: false,
            summaryPositionTop: false,
            notices: ["Existing target agent definition preserved without overwrite"],
            missingMcpNames: [],
            missingSkillIds: [],
            legacyActionIds,
            legacyMetricViewIds,
          });
          pushIdentity({
            source: { kind: "agent", domainId, id: row.id },
            target: { kind: "agent", domainId, id: targetId },
          });
          customRank++;
          continue;
        }

        const scope = resolveGraphScopeClassNames(
          row.graph_scope,
          row.class_names ?? [],
          input.ontologyRules[domainId],
        );
        if (!scope.ok) {
          agentResults.push({
            domainId,
            sourceId: row.id,
            name,
            targetId: null,
            targetKind: null,
            enabled: null,
            status: "skipped",
            reasonCode: scope.reasonCode,
            mergedDimensionSections: false,
            dimensionPromptUnmodified: false,
            materializedSubgraphCount: null,
            hotReportDisabled: false,
            summaryPositionTop: false,
            notices: [scope.reason],
            missingMcpNames: [],
            missingSkillIds: [],
            legacyActionIds,
            legacyMetricViewIds,
          });
          pushIdentity({ source: { kind: "agent", domainId, id: row.id }, target: null });
          continue;
        }

        const promptBuild = buildSystemPrompt(row, baseAnalysisPrompt, headings);
        const notices = [...promptBuild.notices];
        if (scope.materializedSubgraphCount !== null) {
          notices.push(`Materialized dynamic subgraph scope into ${scope.materializedSubgraphCount} static ontology classes`);
        }
        if (legacyActionIds.length > 0 || legacyMetricViewIds.length > 0) {
          notices.push(
            `Legacy per-agent allowlist retired (actions=[${legacyActionIds.join(", ")}], metrics=[${legacyMetricViewIds.join(", ")}]); 5.0 uses caller object permissions`,
          );
        }
        const hotReportDisabled = row.hot_report_enabled === false;
        const summaryPositionTop = row.summary_position === "top";
        if (hotReportDisabled) {
          notices.push("Legacy hot_report_enabled=false retired in 5.0");
        }
        if (summaryPositionTop) {
          notices.push("Legacy summary_position=top retired in 5.0");
        }

        const { skills, missingSkillIds } = resolveMigratedAgentSkills(domainId, row, enablement, convertedSkills);
        if (missingSkillIds.length > 0) {
          notices.push(`Removed unavailable or unconverted skill references: ${missingSkillIds.join(", ")}`);
        }

        const enabledMcpServiceIds: string[] = [];
        const seenMcpIds = new Set<string>();
        const missingMcpNames: string[] = [];
        for (const oldMcpName of normalizeStringList(row.enabled_mcp_service_names)) {
          const mappedUuid = input.mcpServices[domainId]?.[oldMcpName] ?? null;
          if (mappedUuid && uuidSchema.safeParse(mappedUuid).success) {
            if (!seenMcpIds.has(mappedUuid)) {
              seenMcpIds.add(mappedUuid);
              enabledMcpServiceIds.push(mappedUuid);
            }
          } else {
            missingMcpNames.push(oldMcpName);
          }
        }
        if (missingMcpNames.length > 0) {
          notices.push(`Removed unmigrated or missing MCP service references: ${missingMcpNames.join(", ")}`);
        }

        const modelSelection = resolveModelSelectionForRole(
          domainId,
          "general",
          input.modelRoles,
          domainDefaultModels,
        );
        const sortOrder = presetAgents.length + customRank;
        const description = row.description ?? "";
        const icon = row.icon ?? null;

        assistantAgentDefinitionSchema.parse({
          id: targetId,
          name,
          description,
          icon,
          enabled,
          applicationId: "agents",
          executionUserId: null,
          engine: "pi",
          modelSelection,
          skills,
          classNames: scope.classNames,
          enabledMcpServiceIds,
          delegationTargets: null,
          sortOrder,
          systemPrompt: promptBuild.systemPrompt,
        });

        await client.query(
          `INSERT INTO ${table("assistant_agents")}
             (id, domain_id, kind, name, description, icon, enabled, system_prompt,
              model_selection, skills, class_names, enabled_mcp_service_ids,
              delegation_targets, sort_order, execution_user_id, engine, owner_id,
              application_id, model_reference_migrated)
           VALUES ($1::uuid, $2, ($1::uuid)::text, $3, $4, $5, $6, $7,
                   $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb,
                   NULL, $12, NULL, 'pi', NULL, 'agents', true)
           ON CONFLICT (id) DO NOTHING`,
          [
            targetId,
            domainId,
            name,
            description,
            icon,
            enabled,
            promptBuild.systemPrompt,
            JSON.stringify(modelSelection),
            JSON.stringify(skills),
            JSON.stringify(scope.classNames),
            JSON.stringify(enabledMcpServiceIds),
            sortOrder,
          ],
        );

        existingById.set(targetId, targetId);
        customRank++;

        agentResults.push({
          domainId,
          sourceId: row.id,
          name,
          targetId,
          targetKind: targetId,
          enabled,
          status: "converted",
          reasonCode: "converted",
          mergedDimensionSections: promptBuild.mergedDimensionSections,
          dimensionPromptUnmodified: promptBuild.dimensionPromptUnmodified,
          materializedSubgraphCount: scope.materializedSubgraphCount,
          hotReportDisabled,
          summaryPositionTop,
          notices,
          missingMcpNames,
          missingSkillIds,
          legacyActionIds,
          legacyMetricViewIds,
        });
        pushIdentity({
          source: { kind: "agent", domainId, id: row.id },
          target: { kind: "agent", domainId, id: targetId },
        });
      }
    }

    // Record the two retired startup migrations in the same transaction (#608 Must-Fix 1).
    await recordRetiredMigration(client, SKILL_ENABLE_RETIREMENT_VERSION, SKILL_ENABLE_RETIREMENT_NAME);
    await recordRetiredMigration(client, REPORT_PPT_SKILL_VERSION, REPORT_PPT_SKILL_NAME);

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }

  // Remove archived skill-states.json files only after the DB transaction has committed.
  for (const domainDir of skillPhase.touchedDomainDirs) {
    fs.rmSync(path.join(domainDir, RETIRED_STATES_FILE), { force: true });
    if (fs.existsSync(domainDir) && fs.readdirSync(domainDir).length === 0) {
      const decoded = decodeDomainDir(path.basename(domainDir));
      if (!decoded || !validDomainSet.has(decoded.trim())) {
        fs.rmdirSync(domainDir);
      }
    }
  }

  return {
    skills: skillPhase.results,
    agents: agentResults,
    presetAgents: presetResults,
    identities,
    qaSortOrderNotices,
    retiredMigrationsRecorded,
  };
}

function parseCliArgs(argv: readonly string[]): { inputPath?: string; outputPath?: string } {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--input" && argv[i + 1]) {
      inputPath = argv[++i];
    } else if (arg === "--output" && argv[i + 1]) {
      outputPath = argv[++i];
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { inputPath, outputPath };
}

/** Shared CLI entrypoint invoked by both OSS and Enterprise offline-upgrade wrappers. */
export async function runOfflineAgentsAndSkillsCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { inputPath, outputPath } = parseCliArgs(argv);
  const rawJson = inputPath ? fs.readFileSync(inputPath, "utf8") : fs.readFileSync(0, "utf8");
  const payload = offlineAgentsAndSkillsInputSchema.parse(JSON.parse(rawJson));

  const { closePostgres, getPostgresPool } = await import("../infrastructure/postgres");
  const pool = getPostgresPool();
  const client = await pool.connect();
  try {
    const result = await runOfflineAgentsAndSkillsUpgrade(client, payload);
    const serialized = JSON.stringify(result, null, 2);
    if (outputPath) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, serialized, "utf8");
    } else {
      process.stdout.write(serialized + "\n");
    }
  } finally {
    client.release();
    await closePostgres();
  }
}
