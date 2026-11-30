import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { components } from "../../../../../apps-sdk/src/catalogue";
import { installContentLayout } from "../../../content/layout";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("../../../infrastructure/postgres-transaction", () => ({
  transaction: (action: (client: { query: typeof query }) => unknown) => action({ query }),
}));
vi.mock("../../app-builder/sdk", () => ({
  readCurrentAppSdkComponents: async () => ({
    version: "test",
    digest: "0".repeat(64),
    catalogue: {
      version: "test",
      components: components.map((component) => ({
        ...component,
        ports: { props: [], slots: [], events: [] },
      })),
    },
  }),
}));

installContentLayout({
  runtimeRoot: process.cwd(),
  publicSkillsRoot: process.cwd(),
  prompts: [],
  knowledgeRoot: process.cwd(),
  runtimeResources: [],
});

const { readBuiltinProducts } = await import("../../product-panels/builtin-products");
const { validateBuiltinApplicationReferences } = await import("../register");
const { workbenchApplications } = await import("../builtins");

type Row = { id: string; definition: unknown; domainId: null; ownerId: null; revision: number; createdAt: Date; updatedAt: Date };
let rows: Map<string, Row>;

async function stageShippedPanels() {
  const bundle = await mkdtemp(path.join(os.tmpdir(), "builtin-startup-validation-"));
  const index: string[] = [];
  const packages = path.resolve(__dirname, "../../../../..");
  for (const member of ["ontology-manager", "platform-admin", "platform-schedules", "platform-shell", "workbench-ui"]) {
    const source = path.join(packages, member, "resources/builtin-panels");
    const owner = path.join(bundle, member);
    await mkdir(owner, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      await symlink(path.join(source, entry.name), path.join(owner, entry.name));
      index.push(`${member}/${entry.name}`);
    }
  }
  await writeFile(path.join(bundle, "index.json"), JSON.stringify(index.sort()));
  return bundle;
}

beforeEach(() => {
  vi.resetAllMocks();
  rows = new Map();
  query.mockImplementation(async (sql: string, args: unknown[] = []) => {
    if (sql.startsWith('SELECT NULL::text AS "domainId"') && (sql.includes("builtin_product_panels") || sql.includes("builtin_product_projections"))) {
      const kind = sql.includes("builtin_product_panels") ? "panel" : "projection";
      const ids = sql.includes("ANY") ? args[0] as string[] : [String(args[0])];
      return { rows: ids.map(id => rows.get(`${kind}:${id}`)).filter(Boolean) };
    }
    if (sql.startsWith("INSERT INTO product_panel_entry_dependencies")) return { rows: [] };
    return { rows: [] };
  });
});

it("validates the shipped built-in application registration chain without an ops frame", async () => {
  const bundle = await stageShippedPanels();
  try {
    const products = await readBuiltinProducts(bundle);
    for (const [id, definition] of products.panels)
      rows.set(`panel:${id}`, { id, definition, domainId: null, ownerId: null, revision: 1, createdAt: new Date(0), updatedAt: new Date(0) });
    for (const [id, definition] of products.projections)
      rows.set(`projection:${id}`, { id, definition, domainId: null, ownerId: null, revision: 1, createdAt: new Date(0), updatedAt: new Date(0) });

    await expect(validateBuiltinApplicationReferences(workbenchApplications)).resolves.toBeUndefined();
  } finally {
    await rm(bundle, { recursive: true, force: true });
  }
});
