import { PREVIEW_SDK_CAPABILITY } from "../contracts/src/execution-context.ts";
// Builds one product's apps SDK: `node build.mjs <edition module> <output root>`. The output root then holds exactly
// current.json and one release directory with the browser modules, the stylesheet, the docs, the examples and the Node
// module a check of panel sources runs. A platform serves the one release it ships at `/apps-sdk/current/`. The source
// facts come from the image builder in APPS_SDK_BUILD (scripts/workbench/build-images.mjs).
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, normalizePath } from "vite";
import { finalizeSdk, VERSION_PLACEHOLDER } from "./content-version.mjs";
import { CHECK, ENTRIES, STYLESHEET } from "./release-entries.mjs";
import { workbenchBrowserPlugins } from "./workbench-web-plugins.mjs";
import { writePackageComponentsRelease } from "./package-components-release.mjs";
import { sdkChunks } from "./sdk-chunks.mjs";
import {
  catalogueMarkdown,
  checkCatalogue,
  componentMetadata,
  componentPageMarkdown,
  componentPorts,
  exportedTypeDefinitions,
  referenceMarkdown,
  resolveDeclaredConfig,
  themeTokensMarkdown,
  uiPrimitivesMarkdown,
} from "./reference.mjs";
import { buildUiCatalogue } from "./ui-catalogue.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** The third-party libraries apps program against directly; their versions are part of an SDK version's contract. */
const LIBRARIES = ["vue", "element-plus", "echarts"];

function readFacts(text) {
  const facts = JSON.parse(text || "null");
  if (typeof facts?.product !== "string" || typeof facts.release !== "boolean")
    throw new Error("APPS_SDK_BUILD must be {product, release} from the image builder");
  return facts;
}

/** Every module, chunk and example shares one Vue: a second runtime would split reactivity and component identity. */
function oneVueRuntime() {
  return {
    name: "apps-sdk-one-vue-runtime",
    generateBundle(_options, bundle) {
      const runtimes = new Set();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const id of Object.keys(chunk.modules)) {
          const match = /^(.*\/@vue\/runtime-core)\//.exec(id);
          if (match) runtimes.add(match[1]);
        }
      }
      if (runtimes.size !== 1) this.error(`expected one Vue runtime in the SDK, found ${[...runtimes].join(", ") || "none"}`);
    },
  };
}

/** The page head of a hosted application at a root deployment; one deployed under a prefix takes the platform's sdkBasePath. */
function head() {
  const base = "/apps-sdk/current";
  const imports = Object.fromEntries(ENTRIES.map((entry) => [entry.specifier, `${base}/${entry.file}`]));
  return [
    `<link rel="stylesheet" href="${base}/${STYLESHEET}">`,
    `<script type="importmap">`,
    JSON.stringify({ imports }, null, 2),
    `</script>`,
  ].join("\n");
}

function render(text, version) {
  return text.replaceAll("{{head}}", head()).replaceAll("{{version}}", version);
}

const libraryVersion = (name) => JSON.parse(readFileSync(require.resolve(`${name}/package.json`), "utf8")).version;

/** What a check of panel sources needs from the release: the platform's own parsers and declarations, by these names. */
const CHECK_EXPORTS = [
  "APPS_SDK_PACKAGE_COMPONENTS_PATH", "appsSdkReleaseManifestSchema",
  "componentPackageComponentsSchema", "componentPackageManifestSchema",
  "panelManifestSchema", "panelDeclaredComponentsSchema", "panelDefinitionContentSchema", "productProjectionInputSchema",
  "panelTemplatePlacedMemberKeys", "panelMemberItemKeySchema",
  "panelRecordItemKey", "matchPanelRecordItemKey",
  "registerProductPanelRequestSchema", "registerProductProjectionRequestSchema", "directReadDeclaration", "platformObjectTypes",
  "panelReadParameterSchemas", "panelReadResultSchemas", "appsSdkComponentCatalogSchema",
  "panelComponentAcceptsResult", "panelComponentResultsSchema", "sdkGenericPanelReadResultIds",
  "appsSdkUiPrimitiveEntrySchema", "appsSdkUiDirectiveEntrySchema", "appsSdkThemeTokenEntrySchema",
  "panelAuthoringManifestSchema", "panelAuthoringMemberSchema", "expandPanelAuthoringMember", "bindPanelAuthoringChart",
  "CHART_PROJECTION_SOURCES_PATH", "chartProjectionLookupResponseSchema", "registerChartProjectionResponseSchema",
  "productProjectionResponseSchema",
  "productProjectionUsedBySchema", "PROJECTION_REUSE_PANEL_HEADER",
  "BUILTIN_PRODUCT_ID_PREFIX", "builtinProductIdSchema", "domainProductIdSchema", "isBuiltinProductId",
  "builtinApplicationPanelUseSchema", "builtinNativeEntrySchema", "frameConversationEntrySchema", "builtinProductPanelInputSchema", "builtinProductProjectionInputSchema",
  "panelModuleImports", "componentOfficialSpecifiers", "isComponentOfficialSpecifier", "componentModuleImports",
  "checkAuthoringDirectApiCalls", "checkAuthoringTemplate", "checkAuthoringScript", "checkAuthoringStyles", "checkAuthoringTheme",
  "checkProjectionConfigSources", "projectionPlacementGuidance",
  "SDK_UI_COMPONENTS", "SDK_UI_DIRECTIVES", "SDK_THEME_TOKENS", "SDK_RENAMED_EXPORTS", "SDK_UI_ENTRY_SPECIFIER",
  "applicationIconKeys", "domainApplicationIconKeys", "applicationCatalogueRecordSchema", "applicationIdentityUpdateSchema", "draftReadOperationIds",
  "COMPONENT_PACKAGES_PATH", "componentPackageNameSchema",
  "componentPackageDeclarationSchema", "componentPackageResponseSchema",
  "APPLICATION_ASSET_ALLOWED_EXTENSIONS", "APPLICATION_ASSET_HTML_ATTRIBUTES", "APPLICATION_ASSET_MAX_FILE_BYTES",
  "APPLICATION_ASSET_MAX_TOTAL_BYTES", "APPLICATION_ASSET_PREFIX", "APPLICATION_ASSET_ROOT", "APPLICATION_ASSET_SCHEME",
  "APPLICATION_ASSET_TYPES", "APPLICATION_ASSETS_API_PATH", "applicationAssetDigestSchema", "applicationAssetEntrySchema",
  "applicationAssetManifestResponseSchema", "applicationAssetManifestSchema", "applicationAssetMimeSchema",
  "applicationAssetPathSchema", "detectApplicationAssetMime", "isApplicationAssetSourcePath", "rewritePanelAssetReferences",
  "scanPanelContentAssetReferences", "scanPanelCssAssetReferences", "scanPanelHtmlAssetReferences",
  "validateApplicationAssetBytes", "validateApplicationAssetPath", "validateApplicationSourceTotalSize",
];

/** Only the draft requirement of registered platform operations is needed by the offline checker. */
async function draftReadOperationIds() {
  const workbench = join(HERE, "../../apps/workbench");
  const workbenchRequire = createRequire(join(workbench, "package.json"));
  const { register } = await import(pathToFileURL(workbenchRequire.resolve("tsx/esm/api")).href);
  const unregister = register();
  try {
    // Loading the registry initializes the skill registry, which expects the Workbench content layout.
    const { installContentLayout } = await import("../workbench-server/src/content/layout.ts");
    const { ossContentLayout } = await import("../../apps/workbench/src/content.ts");
    installContentLayout(ossContentLayout(join(workbench, "../..")));
    const { platformTypeEntries } = await import("../workbench-server/src/services/product-panels/type-table.ts");
    return [...platformTypeEntries().values()].flatMap(({ operations = [] }) =>
      operations.filter(({ effect, target }) => effect === "read" && target.source === "draft").map(({ id }) => id));
  } finally {
    unregister();
  }
}

/**
 * The contracts' panel check as one Node module with its dependencies inside, so a command line runs the release's own
 * parsers and declarations without the platform's sources. It is loaded once here, as a command line loads it.
 */
async function buildCheck(outDir) {
  const drafts = await draftReadOperationIds();
  await build({
    configFile: false,
    root: HERE,
    logLevel: "warn",
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: join(HERE, "../contracts/src/panel-check.ts"),
      outDir: join(outDir, dirname(CHECK)),
      emptyOutDir: false,
      target: "node22",
      minify: false,
      reportCompressedSize: false,
      rollupOptions: {
        output: {
          format: "es", entryFileNames: CHECK.slice(dirname(CHECK).length + 1), inlineDynamicImports: true,
          footer: `export const draftReadOperationIds = ${JSON.stringify(drafts)};`,
        },
      },
    },
  });
  const check = await import(pathToFileURL(join(outDir, CHECK)).href);
  const missing = CHECK_EXPORTS.filter((name) => !(name in check));
  if (missing.length) throw new Error(`${CHECK} does not export ${missing.join(", ")}`);
  return check;
}

async function main() {
  const [editionArg, outArg] = process.argv.slice(2);
  if (!editionArg || !outArg) throw new Error("usage: node build.mjs <edition module> <output root>");
  const facts = readFacts(process.env.APPS_SDK_BUILD);
  const base = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).version;
  const version = VERSION_PLACEHOLDER;
  const outRoot = resolve(outArg);
  const outDir = join(outRoot, version);
  rmSync(outRoot, { recursive: true, force: true });

  await build({
    configFile: false,
    root: HERE,
    base: "./",
    plugins: await workbenchBrowserPlugins(resolve(editionArg), { additional: [oneVueRuntime()] }),
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: {
      alias: [
        // The full build: apps write their templates in HTML, so the browser compiles them.
        { find: /^vue$/, replacement: require.resolve("vue/dist/vue.esm-bundler.js") },
        { find: /^apps-sdk:edition$/, replacement: resolve(editionArg) },
      ],
      dedupe: ["element-plus", "echarts", "vue-i18n"],
    },
    build: {
      outDir,
      emptyOutDir: true,
      reportCompressedSize: false,
      cssCodeSplit: false,
      // Vite starts a selected chunk and its static dependencies together, which matters in an HTTP/1.1 frame.
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: Object.fromEntries(ENTRIES.map((entry) => [entry.file.replace(/\.js$/, ""), join(HERE, entry.source)])),
        // These are browser-ready modules. Use Vite's full JS minification and keep the published entry exports.
        preserveEntrySignatures: "strict",
        treeshake: {
          // The Manager API also imports this factory for its own pages. The SDK needs its schemas only when it calls the factory.
          moduleSideEffects: (id) => id !== normalizePath(resolve(HERE, "../ontology-manager/src/clients/products.ts")),
        },
        output: {
          format: "es",
          entryFileNames: "[name].js",
          manualChunks: sdkChunks(HERE),
          onlyExplicitManualChunks: true,
          chunkFileNames: "chunks/[name]-[hash].js",
          assetFileNames: (asset) => (asset.name === "style.css" ? STYLESHEET : "assets/[name]-[hash][extname]"),
        },
      },
    },
  });

  const check = await buildCheck(outDir);
  const packageComponents = check.APPS_SDK_PACKAGE_COMPONENTS_PATH;
  writePackageComponentsRelease(outDir, packageComponents, CHECK);
  mkdirSync(join(outDir, "docs"), { recursive: true });
  writeFileSync(join(outDir, "docs/index.md"), render(readFileSync(join(HERE, "resources/docs/index.md"), "utf8"), version));
  const components = componentMetadata({ tsconfig: join(HERE, "tsconfig.json"), source: join(HERE, "src/catalogue.ts") });
  const contractsRequire = createRequire(join(HERE, "../contracts/package.json"));
  const { tsImport } = await import(pathToFileURL(contractsRequire.resolve("tsx/esm/api")).href);
  const { panelDataRuntimeParams } = await tsImport("./src/catalogue.ts", import.meta.url);
  components.find(({ metadata }) => metadata.componentId === "PanelData").metadata.data["*"].runtimeParams = panelDataRuntimeParams;
  // `@ontomato/sdk/ui` publishes the data-free UI primitives documented under `uiPrimitives` and `uiDirectives`.
  const publicEntries = ENTRIES.filter((entry) => entry.specifier.startsWith("@ontomato/") && entry.specifier !== "@ontomato/sdk/ui");
  checkCatalogue(publicEntries, components, HERE, join(HERE, "tsconfig.json"));
  // Each component's meaning, declared author-facing config list, and data are its catalogue declaration's; its ports
  // are read from its Vue source, as the reference reads them. Author-facing `config` emits strictly the props declared
  // in `catalogue.ts` (never auto-dumping host-only inputs, platform-fixed styles, or single-page knobs). The contract's
  // own schema accepts the catalogue before it ships, so a component this version cannot describe, or a datum naming a
  // read result no owner registers, fails the build rather than the reader.
  const ports = componentPorts({ root: HERE, tsconfig: join(HERE, "tsconfig.json"), entries: publicEntries });
  const { uiPrimitives, uiDirectives, themeTokens } = buildUiCatalogue();
  const catalogue = check.appsSdkComponentCatalogSchema.parse({
    version,
    components: components.map(({ metadata }) => {
      if (metadata.panelUsable === false) {
        throw new Error(
          `Catalogue component '${metadata.componentId}' cannot declare panelUsable: false; official SDK components must be panel-usable`,
        );
      }
      const { declaredProps, ports: templatePorts } = ports.get(`${metadata.module}#${metadata.exportName}`);
      const restMetadata = { ...metadata };
      delete restMetadata.configProps;
      const resolvedConfig = resolveDeclaredConfig(metadata, declaredProps, { requireDeclaration: true });
      // A component with no author-facing configuration declares none rather than an empty list.
      return { ...restMetadata, panelUsable: true, ...(resolvedConfig?.length ? { config: resolvedConfig } : {}), ports: templatePorts };
    }),
    uiPrimitives,
    uiDirectives,
    themeTokens,
  });
  writeFileSync(join(outDir, "components.json"), `${JSON.stringify(catalogue, null, 2)}\n`);
  // Two-layer component docs: a compact overview (`docs/components.md`) listing panel-usable components by group, plus
  // one standalone page per component (`docs/components/<ComponentId>.md`) with full data, config, slots, and events.
  const configTypes = exportedTypeDefinitions({ root: HERE, tsconfig: join(HERE, "tsconfig.json"), entries: publicEntries });
  writeFileSync(join(outDir, "docs/components.md"), render(catalogueMarkdown(version, catalogue), version));
  mkdirSync(join(outDir, "docs/components"), { recursive: true });
  for (const component of catalogue.components) {
    writeFileSync(
      join(outDir, "docs/components", `${component.componentId}.md`),
      render(componentPageMarkdown(version, component, configTypes), version),
    );
  }
  writeFileSync(join(outDir, "docs/components/ui-primitives.md"), render(uiPrimitivesMarkdown(version, catalogue), version));
  writeFileSync(join(outDir, "docs/components/theme-tokens.md"), render(themeTokensMarkdown(version, catalogue), version));
  writeFileSync(join(outDir, "docs/reference.md"), [
    `# @ontomato/sdk ${version}: reference`,
    "",
    "Generated from the sources of this version. Start with [index.md](index.md).",
    "",
    referenceMarkdown({ root: HERE, tsconfig: join(HERE, "tsconfig.json"), entries: publicEntries }),
  ].join("\n"));
  mkdirSync(join(outDir, "examples"));
  for (const name of readdirSync(join(HERE, "resources/examples")))
    writeFileSync(join(outDir, "examples", name), render(readFileSync(join(HERE, "resources/examples", name), "utf8"), version));

  writeFileSync(join(outDir, "sdk.json"), `${JSON.stringify(check.appsSdkReleaseManifestSchema.parse({
    version,
    product: facts.product,
    executionContext: PREVIEW_SDK_CAPABILITY,
    hostTransport: 1,
    messageBridge: 2,
    entries: Object.fromEntries(ENTRIES.map((entry) => [entry.specifier, entry.file])),
    stylesheet: STYLESHEET,
    components: "components.json",
    check: CHECK,
    packageComponents,
    libraries: Object.fromEntries(LIBRARIES.map((name) => [name, libraryVersion(name)])),
    docs: "docs/index.md",
  }), null, 2)}\n`);
  const finalVersion = finalizeSdk(outRoot, base, facts.release, packageComponents);
  console.log(`[apps-sdk] ${facts.product} ${finalVersion} -> ${outRoot}`);
}

main().catch((error) => {
  console.error(`[apps-sdk] ${error.stack ?? error.message}`);
  process.exitCode = 1;
});
