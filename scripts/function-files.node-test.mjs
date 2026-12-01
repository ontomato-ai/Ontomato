import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectFunctionFiles } from "../packages/agent-skill-scripts/src/shared/function-files.mjs";
import { generationCommand } from "../agent-skills/ontology-generation/scripts/generation.mjs";
import { metricViewCommand } from "../agent-skills/metricview-generation/scripts/generation.mjs";

const files = [
  { path: "helpers/calc.py", content: "total = 2\n" },
  { path: "main.py", content: "# ontomato-python:2\nfrom helpers.calc import total\nprint(total)\n" },
  { path: "queries/employees.json", content: '{"answer":{"steps":[{}]}}\n' },
];

async function withFiles(check) {
  const dir = await mkdtemp(join(tmpdir(), "function-files-"));
  try {
    for (const folder of ["helpers", "queries"]) await mkdir(join(dir, folder));
    for (const { path, content } of files) await writeFile(join(dir, path), content);
    return await check(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("collects exactly the listed files with relative paths and rejects links and traversal", () =>
  withFiles(async dir => {
    const entry = join(dir, "main.py");
    const query = join(dir, "queries/employees.json");
    assert.deepEqual(await collectFunctionFiles([query, entry], dir), files.slice(1));

    const link = join(dir, "linked.py");
    await symlink(entry, link);
    await assert.rejects(collectFunctionFiles([entry, link], dir), /links/);
    await assert.rejects(collectFunctionFiles([join(dir, "../outside.py")], dir), /must be under/);
  }));

test("both generation clients submit the full source bundle and keep nested paths", () =>
  withFiles(async dir => {
    const runId = "00000000-0000-4000-8000-000000000001";
    const env = {
      ONTOMATO_GENERATION_URL: "http://ontology.invalid/generation",
      ONTOMATO_EXECUTION_CALLBACK: "fixture",
      ONTOMATO_OUTPUT_DIR: dir,
    };
    const source = [...files].reverse().map(({ path }) => join(dir, path));
    for (const [command, kind] of [[generationCommand, "action"], [metricViewCommand, "metric"]]) {
      const result = await command(["test", ...source], env, async (url, options) => {
        if (url.endsWith("/runtime-context")) return Response.json({ runId, kind });
        assert.equal(url, `${env.ONTOMATO_GENERATION_URL}/${runId}/test`);
        assert.deepEqual(JSON.parse(options.body), { files });
        return Response.json({ result: "ok" });
      });
      assert.equal(result.result, "ok");
    }
  }));
