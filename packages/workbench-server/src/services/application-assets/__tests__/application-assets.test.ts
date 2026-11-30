import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as panelCheck from "@ontomato/contracts/panel-check";
import {
  APPLICATION_ASSET_MAX_FILE_BYTES,
  APPLICATION_ASSET_MAX_TOTAL_BYTES,
} from "@ontomato/contracts/application-assets";
import type { ProductPanelInput } from "@ontomato/contracts/product-panels";
import type { WorkspaceFile } from "@ontomato/contracts/workspaces";
import {
  assertPanelAssetReferencesExist,
  extractApplicationAssets,
  manifestFromApplicationAssets,
} from "../validate";
import {
  parseApplicationSource,
  serializeApplicationSource,
  type ApplicationSourceManifest,
} from "../../app-builder/source-codec";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
const WEBP_BYTES = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38]);

const sampleApplication: ApplicationSourceManifest = {
  declaration: {
    names: { en: "Media Demo" },
    descriptions: {},
    icon: "builder",
    groups: [],
  },
  entry: { path: "/applications/app-media", renderer: "panels" },
  initialOpenEntryIds: ["main"],
  framePanelId: "builtin-product-platform-frame",
  panelUses: [{
    id: "main",
    pageKey: "main",
    panelId: "panel-media",
    path: "/applications/app-media/main",
    names: { en: "Main" },
  }],
  delivery: { panels: ["panel-media"], projections: [], packages: [], agents: [], skills: [] },
};

const samplePanel: ProductPanelInput = {
  name: "Media Panel",
  description: "",
  visibility: "domain",
  manifest: { components: {}, state: {}, members: {} },
  content: {
    html: `<div id="app"><img src="app-asset:assets/hero.png" /></div>\n<style>.bg { background: url("app-asset:assets/bg.webp"); }</style>`,
    style: `.extra { background-image: url("app-asset:assets/hero.png"); }`,
  },
};

describe("application static assets codec & validation", () => {
  it("preserves exact binary asset bytes across serializeApplicationSource and parseApplicationSource", () => {
    const initialAssets = extractApplicationAssets([
      { path: "assets/hero.png", encoding: "base64", content: PNG_BYTES.toString("base64") },
      { path: "assets/bg.webp", encoding: "base64", content: WEBP_BYTES.toString("base64") },
    ]);
    const serialized = serializeApplicationSource({
      kind: "panel",
      appId: "app-media",
      application: sampleApplication,
      panels: [{ id: "panel-media", revision: 1, input: samplePanel }],
      projections: [],
      assets: initialAssets,
    });
    const parsed = parseApplicationSource(serialized);
    expect(parsed.kind).toBe("panel-app");
    if (parsed.kind !== "panel-app") return;
    expect(parsed.assets.map(a => a.path)).toEqual(["assets/bg.webp", "assets/hero.png"]);
    expect(parsed.assets.find(a => a.path === "assets/hero.png")!.bytes.equals(PNG_BYTES)).toBe(true);
    expect(parsed.assets.find(a => a.path === "assets/bg.webp")!.bytes.equals(WEBP_BYTES)).toBe(true);

    const manifest = manifestFromApplicationAssets(parsed.assets);
    expect(manifest["assets/hero.png"]).toMatchObject({ mime: "image/png", size: PNG_BYTES.byteLength });
    expect(manifest["assets/hero.png"]!.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects duplicate paths, unsupported extensions, spoofed magic bytes, empty files, and size limit violations", () => {
    const validFile: WorkspaceFile = { path: "assets/hero.png", encoding: "base64", content: PNG_BYTES.toString("base64") };
    expect(() => extractApplicationAssets([validFile, validFile])).toThrow(/Duplicate file path/);
    expect(() => extractApplicationAssets([
      { path: "assets/logo.svg", encoding: "utf8", content: "<svg></svg>" },
    ])).toThrow(/Unsupported asset type/);
    expect(() => extractApplicationAssets([
      { path: "assets/fake.png", encoding: "utf8", content: "<svg></svg>" },
    ])).toThrow(/does not match/);
    expect(() => extractApplicationAssets([
      { path: "assets/empty.png", encoding: "base64", content: "" },
    ])).toThrow(/is empty/);

    const oversized = Buffer.alloc(APPLICATION_ASSET_MAX_FILE_BYTES + 1);
    PNG_BYTES.copy(oversized);
    expect(() => extractApplicationAssets([
      { path: "assets/huge.png", encoding: "base64", content: oversized.toString("base64") },
    ])).toThrow(/exceeds the/);

    const chunk = Buffer.alloc(APPLICATION_ASSET_MAX_FILE_BYTES);
    PNG_BYTES.copy(chunk);
    const tail = Buffer.alloc(APPLICATION_ASSET_MAX_TOTAL_BYTES - 2 * APPLICATION_ASSET_MAX_FILE_BYTES + 1);
    PNG_BYTES.copy(tail);
    expect(() => extractApplicationAssets([
      { path: "assets/1.png", encoding: "base64", content: chunk.toString("base64") },
      { path: "assets/2.png", encoding: "base64", content: chunk.toString("base64") },
      { path: "assets/3.png", encoding: "base64", content: tail.toString("base64") },
    ])).toThrow(/total size/);
  });

  it("reports file and line details when a panel references a missing or disallowed asset", () => {
    expect(() => assertPanelAssetReferencesExist(
      [{
        fileLabelHtml: "panels/panel-media/panel.html",
        fileLabelStyle: "panels/panel-media/panel.css",
        html: `<div id="app">\n  <img src="app-asset:assets/missing.png">\n</div>`,
      }],
      new Set(["assets/hero.png"]),
    )).toThrow(/panels\/panel-media\/panel\.html:2:.*assets\/missing\.png/);

    expect(() => assertPanelAssetReferencesExist(
      [{
        fileLabelHtml: "panels/panel-media/panel.html",
        fileLabelStyle: "panels/panel-media/panel.css",
        html: `<div id="app"></div>`,
        style: `.bg {\n  background: url("app-asset:assets/icon.svg");\n}`,
      }],
      new Set(["assets/icon.svg"]),
    )).toThrow(/panels\/panel-media\/panel\.css:2:.*assets\/icon\.svg/);
  });

  it("validates application assets and panel references through the shared panel-check.mjs script", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../../../..");
    const { checkPanelWorkspace } = await import(
      path.resolve(repoRoot, "agent-skills/ontomato-app-builder/scripts/panel-check.mjs")
    );
    const catalogue = { version: "1.0.0", components: [] };
    const options = { checks: panelCheck, catalogue, version: "1.0.0" };

    const dir = await mkdtemp(path.join(os.tmpdir(), "app-assets-check-"));
    try {
      await mkdir(path.join(dir, "panels/panel-media"), { recursive: true });
      await mkdir(path.join(dir, "assets"), { recursive: true });
      await writeFile(path.join(dir, "application.json"), JSON.stringify(sampleApplication, null, 2));
      await writeFile(path.join(dir, "panels/panel-media/panel.json"), JSON.stringify({
        name: "Media Panel",
        description: "",
        visibility: "domain",
        manifest: { components: {}, state: {}, members: {} },
      }, null, 2));
      await writeFile(path.join(dir, "panels/panel-media/panel.html"), `<div id="app"><img src="app-asset:assets/hero.png" /></div>`);
      await writeFile(path.join(dir, "assets/hero.png"), PNG_BYTES);

      await expect(checkPanelWorkspace(dir, options)).resolves.toMatchObject({ status: "valid" });

      // Missing referenced asset fails with panel.html location.
      await writeFile(path.join(dir, "panels/panel-media/panel.html"), `<div id="app"><img src="app-asset:assets/missing.png" /></div>`);
      await expect(checkPanelWorkspace(dir, options)).rejects.toThrow(/panel\.html:1:.*assets\/missing\.png/);

      // Disallowed SVG file under assets/ fails even when panel.html is valid.
      await writeFile(path.join(dir, "panels/panel-media/panel.html"), `<div id="app"><img src="app-asset:assets/hero.png" /></div>`);
      await writeFile(path.join(dir, "assets/bad.svg"), "<svg></svg>");
      await expect(checkPanelWorkspace(dir, options)).rejects.toThrow(/Unsupported asset type/);
      await rm(path.join(dir, "assets/bad.svg"));

      // Symlink under assets/ is rejected.
      await symlink(path.join(dir, "assets/hero.png"), path.join(dir, "assets/link.png"));
      await expect(checkPanelWorkspace(dir, options)).rejects.toThrow(/symbolic links are not allowed/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
