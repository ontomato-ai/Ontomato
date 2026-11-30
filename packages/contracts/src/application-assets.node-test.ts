import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APPLICATION_ASSET_MAX_FILE_BYTES,
  APPLICATION_ASSET_MAX_TOTAL_BYTES,
  detectApplicationAssetMime,
  rewritePanelAssetReferences,
  scanPanelContentAssetReferences,
  validateApplicationAssetBytes,
  validateApplicationAssetPath,
  validateApplicationSourceTotalSize,
} from "./application-assets";

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38]);
const GIF_BYTES = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
const WEBM_BYTES = Uint8Array.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x8b,
  0x42, 0x86, 0x81, 0x01,
  0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
]);
const MKV_BYTES = Uint8Array.from([
  0x1a, 0x45, 0xdf, 0xa3, 0x8f,
  0x42, 0x86, 0x81, 0x01,
  0x42, 0x82, 0x88, 0x6d, 0x61, 0x74, 0x72, 0x6f, 0x73, 0x6b, 0x61,
]);

test("detectApplicationAssetMime recognizes only PNG, JPEG, WebP, GIF, and WebM magic bytes", () => {
  assert.equal(detectApplicationAssetMime(PNG_BYTES), "image/png");
  assert.equal(detectApplicationAssetMime(JPEG_BYTES), "image/jpeg");
  assert.equal(detectApplicationAssetMime(WEBP_BYTES), "image/webp");
  assert.equal(detectApplicationAssetMime(GIF_BYTES), "image/gif");
  assert.equal(detectApplicationAssetMime(WEBM_BYTES), "video/webm");
  assert.equal(detectApplicationAssetMime(MKV_BYTES), null);
  assert.equal(detectApplicationAssetMime(new TextEncoder().encode("<svg></svg>")), null);
  assert.equal(detectApplicationAssetMime(Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])), null);
  assert.equal(detectApplicationAssetMime(Uint8Array.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01])), null);
});

test("validateApplicationAssetPath enforces assets/ root, traversal safety, and v1 extension whitelist", () => {
  assert.deepEqual(validateApplicationAssetPath("assets/hero.png"), {
    ok: true,
    path: "assets/hero.png",
    extension: ".png",
    mime: "image/png",
  });
  assert.deepEqual(validateApplicationAssetPath("assets/video/demo.WEBM"), {
    ok: true,
    path: "assets/video/demo.WEBM",
    extension: ".webm",
    mime: "video/webm",
  });

  for (const unsupported of ["assets/logo.svg", "assets/clip.mp4", "assets/font.woff2", "assets/data.json", "assets/noext"]) {
    const res = validateApplicationAssetPath(unsupported);
    assert.equal(res.ok, false, unsupported);
    if (!res.ok) assert.equal(res.code, "UNSUPPORTED_ASSET_TYPE");
  }

  for (const invalid of [
    "hero.png",
    "/assets/hero.png",
    "assets/../secret.png",
    "assets/./hero.png",
    "assets/.git/hero.png",
    "assets/sub//hero.png",
    "assets/hero.png?v=1",
    "assets/hero.png#hash",
    "assets\\hero.png",
    "assets/hero\0.png",
  ]) {
    const res = validateApplicationAssetPath(invalid);
    assert.equal(res.ok, false, invalid);
    if (!res.ok) assert.equal(res.code, "INVALID_ASSET_PATH");
  }
});

test("validateApplicationAssetBytes rejects empty files, magic mismatch, and oversized files", () => {
  assert.equal(validateApplicationAssetBytes("assets/a.png", PNG_BYTES).ok, true);
  assert.equal(validateApplicationAssetBytes("assets/b.jpg", JPEG_BYTES).ok, true);
  assert.equal(validateApplicationAssetBytes("assets/c.webp", WEBP_BYTES).ok, true);
  assert.equal(validateApplicationAssetBytes("assets/d.gif", GIF_BYTES).ok, true);
  assert.equal(validateApplicationAssetBytes("assets/e.webm", WEBM_BYTES).ok, true);

  const empty = validateApplicationAssetBytes("assets/empty.png", new Uint8Array());
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.code, "EMPTY_ASSET_FILE");

  const spoofed = validateApplicationAssetBytes("assets/fake.png", JPEG_BYTES);
  assert.equal(spoofed.ok, false);
  if (!spoofed.ok) assert.equal(spoofed.code, "ASSET_CONTENT_MISMATCH");

  const svgDisguised = validateApplicationAssetBytes("assets/xss.png", new TextEncoder().encode("<svg onload=alert(1)/>"));
  assert.equal(svgDisguised.ok, false);
  if (!svgDisguised.ok) assert.equal(svgDisguised.code, "ASSET_CONTENT_MISMATCH");

  const oversized = new Uint8Array(APPLICATION_ASSET_MAX_FILE_BYTES + 1);
  oversized.set(PNG_BYTES);
  const tooBig = validateApplicationAssetBytes("assets/huge.png", oversized);
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.code, "ASSET_FILE_TOO_LARGE");

  const totalExceeded = validateApplicationSourceTotalSize([
    { path: "assets/one.png", size: APPLICATION_ASSET_MAX_FILE_BYTES },
    { path: "assets/two.png", size: APPLICATION_ASSET_MAX_FILE_BYTES },
    { path: "assets/three.png", size: APPLICATION_ASSET_MAX_TOTAL_BYTES - 2 * APPLICATION_ASSET_MAX_FILE_BYTES + 1 },
  ]);
  assert.equal(totalExceeded.ok, false);
  if (!totalExceeded.ok) assert.equal(totalExceeded.code, "SOURCE_TOTAL_TOO_LARGE");
});

test("scanPanelContentAssetReferences finds static HTML and CSS literals while ignoring scripts and comments", () => {
  const html = [
    `<div id="app">`,
    `  <!-- <img src="app-asset:assets/commented.png"> -->`,
    `  <img src="app-asset:assets/hero.png" srcset="app-asset:assets/hero.png 1x, app-asset:assets/hero-2x.webp 2x">`,
    `  <video poster="app-asset:assets/poster.jpg"><source src="app-asset:assets/clip.webm"></video>`,
    `  <div style="background-image: url('app-asset:assets/inline-bg.gif')"></div>`,
    `  <img :src="dynamicExpr" src="/static/other.png">`,
    `</div>`,
    `<style>`,
    `  /* background: url("app-asset:assets/commented-css.png"); */`,
    `  .banner { background-image: url(app-asset:assets/style-tag.png); }`,
    `</style>`,
    `<script>`,
    `  const ignored = "app-asset:assets/script-runtime.png";`,
    `</script>`,
  ].join("\n");
  const style = `.card { background: url("app-asset:assets/panel-css.jpeg"); }`;

  const scanned = scanPanelContentAssetReferences({ html, style }, { html: "panels/p/panel.html", style: "panels/p/panel.css" });
  assert.deepEqual(
    scanned.all.map(ref => ({
      file: ref.file,
      location: ref.location,
      path: ref.valid ? ref.assetPath : undefined,
      valid: ref.valid,
    })),
    [
      { file: "panels/p/panel.html", location: "html-attr", path: "assets/hero.png", valid: true },
      { file: "panels/p/panel.html", location: "html-srcset", path: "assets/hero.png", valid: true },
      { file: "panels/p/panel.html", location: "html-srcset", path: "assets/hero-2x.webp", valid: true },
      { file: "panels/p/panel.html", location: "html-attr", path: "assets/poster.jpg", valid: true },
      { file: "panels/p/panel.html", location: "html-attr", path: "assets/clip.webm", valid: true },
      { file: "panels/p/panel.html", location: "html-inline-style", path: "assets/inline-bg.gif", valid: true },
      { file: "panels/p/panel.html", location: "html-style-tag", path: "assets/style-tag.png", valid: true },
      { file: "panels/p/panel.css", location: "css", path: "assets/panel-css.jpeg", valid: true },
    ],
  );

  const rewrittenHtml = rewritePanelAssetReferences(html, scanned.htmlReferences, assetPath => `blob:${assetPath}`);
  assert.ok(rewrittenHtml.includes(`src="blob:assets/hero.png"`));
  assert.ok(rewrittenHtml.includes(`srcset="blob:assets/hero.png 1x, blob:assets/hero-2x.webp 2x"`));
  assert.ok(rewrittenHtml.includes(`poster="blob:assets/poster.jpg"`));
  assert.ok(rewrittenHtml.includes(`url('blob:assets/inline-bg.gif')`));
  assert.ok(rewrittenHtml.includes(`url(blob:assets/style-tag.png)`));
  assert.ok(rewrittenHtml.includes(`const ignored = "app-asset:assets/script-runtime.png";`));
  assert.ok(rewrittenHtml.includes(`<!-- <img src="app-asset:assets/commented.png"> -->`));

  const rewrittenStyle = rewritePanelAssetReferences(style, scanned.styleReferences, assetPath => `blob:${assetPath}`);
  assert.equal(rewrittenStyle, `.card { background: url("blob:assets/panel-css.jpeg"); }`);
});

test("scanPanelContentAssetReferences flags invalid asset paths and unsupported types with file and line info", () => {
  const html = `<div id="app">\n  <img src="app-asset:assets/vector.svg">\n  <img src="app-asset:../escape.png">\n</div>`;
  const scanned = scanPanelContentAssetReferences({ html }, { html: "panels/p/panel.html" });
  assert.equal(scanned.all.length, 2);
  assert.equal(scanned.all[0]!.valid, false);
  assert.equal(scanned.all[0]!.line, 2);
  if (!scanned.all[0]!.valid) assert.equal(scanned.all[0]!.code, "UNSUPPORTED_ASSET_TYPE");
  assert.equal(scanned.all[1]!.valid, false);
  assert.equal(scanned.all[1]!.line, 3);
  if (!scanned.all[1]!.valid) assert.equal(scanned.all[1]!.code, "INVALID_ASSET_PATH");
});
