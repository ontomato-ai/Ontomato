import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { officePreviewCopyTargets } from "../agent-shell-ui/build/office-preview-static-copy.mjs";

test("the Office/PDF static asset manifest is shared, local, licensed and excludes the PDF sandbox", () => {
  const targets = officePreviewCopyTargets();
  const text = JSON.stringify(targets);
  assert.equal(text.includes("pdf.sandbox"), false);
  assert.equal(text.includes("http://"), false);
  assert.equal(text.includes("https://"), false);
  for (const required of [
    "office-preview/isolation", "office-preview/pptx", "office-preview/docx", "office-preview/pdf",
  ]) {
    assert.ok(targets.some((target) => target.dest === required), required);
  }
  for (const directory of ["office-preview/isolation", "office-preview/pptx", "office-preview/docx", "office-preview/pdf"]) {
    assert.ok(targets.some((target) => target.dest === directory && basename(target.src).startsWith("LICENSE")), `${directory} license`);
  }
  assert.ok(targets.some((target) => target.dest === "office-preview/docx" && basename(target.src) === "LICENSE.markdown"), "jszip license");
  assert.ok(targets.some((target) => target.src.endsWith("office-preview-frame.js")));
  assert.ok(targets.some((target) => target.src.endsWith("pdf.min.mjs")));
  assert.ok(targets.some((target) => target.src.endsWith("pdf.worker.min.mjs")));
  for (const directory of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
    const target = targets.find((item) => item.src.endsWith(`/${directory}/*`) && item.dest === `office-preview/pdf/${directory}`);
    assert.ok(target, directory);
    assert.ok(readdirSync(dirname(target.src)).some((name) => name.startsWith("LICENSE")), `${directory} license is inside the copied wildcard`);
  }
});

test("both browser product builds consume the one copy definition", () => {
  const sdkBuild = readFileSync(new URL("./build.mjs", import.meta.url), "utf8");
  const workbenchWeb = readFileSync(new URL("../../apps/workbench/web/vite.config.ts", import.meta.url), "utf8");
  for (const source of [sdkBuild, workbenchWeb]) {
    assert.equal(source.includes("office-preview-static-copy.mjs"), true);
    assert.equal(source.includes("officePreviewStaticCopyPlugin"), true);
  }
});
