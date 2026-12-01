import { expect, it, vi } from "vitest";
import { ensureCoreSchemaBaseline } from "../../20260827-core-schema-baseline/schema";
import { migrateAnalysisConversationTurns } from "../migration";
import type { QueryableClient } from "../../helpers";

vi.mock("../../../postgres", () => ({ qualifiedTable: (name: string) => `"${name}"` }));

it("omits retired analysis_agents and analysis_dimensions from baseline and turn migrations", async () => {
  const statements: string[] = [];
  const client = {
    query: vi.fn(async (sql: string) => {
      statements.push(sql);
      return { rows: [] };
    }),
  } as unknown as QueryableClient;

  await ensureCoreSchemaBaseline(client);
  await migrateAnalysisConversationTurns(client);

  const combined = statements.join("\n");
  expect(combined).not.toMatch(/\banalysis_agents\b/i);
  expect(combined).not.toMatch(/\banalysis_dimensions\b/i);
  expect(combined).toContain('CREATE TABLE IF NOT EXISTS "analysis_tasks"');
  expect(combined).toContain('CREATE TABLE IF NOT EXISTS "analysis_task_turns"');
  expect(combined).toContain('ALTER TABLE "analysis_tasks"');
  expect(combined).toContain("report_deliverable_enabled");
});
