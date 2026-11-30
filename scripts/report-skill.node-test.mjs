import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { reportCoverImage, reportCoverMaxBytes } from "../packages/workbench-server/report-skill/cover-image.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const server = path.join(root, "packages/workbench-server");

before(async () => {
  await promisify(execFile)(process.execPath, [path.join(server, "report-skill/build.mjs")], { cwd: root });
});

test("recognizes bounded PNG and JPEG covers and rejects malformed or oversized images", () => {
  const png = Buffer.alloc(45);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]).copy(png);
  png.writeUInt32BE(10, 16);
  png.writeUInt32BE(20, 20);
  Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]).copy(png, 33);
  const jpeg = Buffer.from([255, 216, 255, 192, 0, 17, 8, 0, 20, 0, 10, 3, 1, 17, 0, 2, 17, 0, 3, 17, 0, 255, 218, 0, 2, 0, 255, 217]);
  assert.deepEqual(reportCoverImage(png), { extension: "png", width: 10, height: 20 });
  assert.deepEqual(reportCoverImage(jpeg), { extension: "jpg", width: 10, height: 20 });
  assert.equal(reportCoverImage(Buffer.concat([png, Buffer.from([0])])), undefined);
  jpeg.writeUInt16BE(0xffff, 7);
  jpeg.writeUInt16BE(0xffff, 9);
  assert.equal(reportCoverImage(jpeg), undefined);
  assert.equal(reportCoverImage(Buffer.alloc(reportCoverMaxBytes + 1)), undefined);
});

for (const report of ["outputs/reports/sample/report.md", "outputs/reports/acceptance.md", "outputs/reports/sample/analysis.md"]) {
test(`rejects omitted evidence for ${report} before reading fonts`, async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "report-skill-coverage-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const dataset = "outputs/omitted.dataset.json";
  await mkdir(path.join(workspace, path.dirname(report)), { recursive: true });
  await writeFile(path.join(workspace, report), `# Report\n\n![Evidence](${dataset})\n`);
  await writeFile(path.join(workspace, "slides.json"), JSON.stringify({ report, title: "Report", slides: [
    { layout: "text", title: "Summary", bullets: ["Conclusion"] },
  ] }));
  await assert.rejects(promisify(execFile)(process.execPath, [
    path.join(server, "resources/runtime-skills/assistant-report/scripts/render.cjs"), "slides.json",
  ], { cwd: workspace }), (error) => {
    assert.notEqual(error.code, 0);
    assert.ok(error.stderr.includes(dataset), error.stderr);
    return true;
  });
});
}
