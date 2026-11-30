import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metricViewCommand } from "../agent-skills/metricview-generation/scripts/generation.mjs";

const runId = "00000000-0000-4000-8000-000000000002";
const env = { ONTOMATO_GENERATION_URL: "http://ontology.invalid/generation", ONTOMATO_EXECUTION_CALLBACK: "session-credential" };
test("MetricView business test sends exact file bytes and labels using package-relative paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "metricview-generation-"));
  try {
    const source = '{"answer":{"steps":[{}]}}';
    const program = join(dir, "query.json"), labels = join(dir, "labels.json");
    const testEnv = { ...env, ONTOMATO_OUTPUT_DIR: dir };
    await writeFile(program, source); await writeFile(labels, '{"total":"Total"}');
    let calls = 0;
    const result = await metricViewCommand(["test", program, "--column-labels", "@" + labels], testEnv, async (url, options) => {
      assert.equal(options.headers["X-Ontomato-Callback-Credential"], env.ONTOMATO_EXECUTION_CALLBACK);
      assert.equal(options.headers["X-Ontomato-Run-Id"], undefined);
      if (url.endsWith("/runtime-context")) return Response.json({ runId, kind: "metric" });
      calls++;
      assert.equal(url, `${env.ONTOMATO_GENERATION_URL}/${runId}/test`);
      const body = JSON.parse(options.body);
      assert.deepEqual(body, {
        files: [{ path: "query.json", content: source }],
        columnLabels: { total: "Total" },
      });
      assert.equal(options.redirect, "error");
      return Response.json({ result: "ok", error: null });
    });
    assert.equal(calls, 1); assert.equal(result.result, "ok");
    await writeFile(labels, "{");
    await assert.rejects(metricViewCommand(["test", program, "--column-labels", "@" + labels], testEnv,
      async () => assert.fail("Invalid JSON must not execute")), /labels\.json/);
    await assert.rejects(metricViewCommand(["begin"], env, async () => assert.fail("No gate creation")), /Commands:/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
