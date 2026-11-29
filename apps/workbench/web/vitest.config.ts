import { availableParallelism } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";
import { elementComponents } from "../../../packages/apps-sdk/element-components.mjs";
import { panelAppearance } from "../../../packages/apps-sdk/panel-appearance.mjs";
import { vitestTimeouts } from "../../../scripts/vitest-defaults";

const editionSource = fileURLToPath(new URL("./src/sdk-edition.ts", import.meta.url));
// A panel's own module imports the SDK by the specifier its frame's import map serves; a test running that module binds
// it to the SDK's source entry.
const panelEntry = fileURLToPath(new URL("../../../packages/apps-sdk/src/entries/panel.ts", import.meta.url));

const integration = process.env.WEB_INTEGRATION === "1";
// Cap Vitest worker threads so high-core local machines do not saturate the single main-thread
// Vite transform server. Empirical full-suite benchmarks under multi-line local load (192 files):
// - default 15 threads: collect 1240-2512s, 11-56 failures per run
// - maxWorkers=4: 85.15s wall (collect 154.1s, tests 145.8s) — matches 4-core GitHub Actions CI
// - maxWorkers=3: 108.42s wall (collect 142.3s, tests 145.8s)
// - maxWorkers=2: 169.18s wall (collect 151.9s, tests 147.7s)
// Override with VITEST_MAX_WORKERS when needed.
const rawMaxWorkers = process.env.VITEST_MAX_WORKERS?.trim();
const parsedMaxWorkers = rawMaxWorkers && /^[1-9]\d*$/.test(rawMaxWorkers) ? Number(rawMaxWorkers) : Number.NaN;
const maxWorkers = Number.isSafeInteger(parsedMaxWorkers)
  ? parsedMaxWorkers
  : Math.min(4, Math.max(1, availableParallelism()));
/**
 * The full-chain tests run the Node server and runtime in the same process as the page. Their modules are transformed
 * for the browser here, where `import.meta.url` is not a file URL, so the few that locate their own files by it are given
 * the file URL they have on disk.
 */
const serverFileUrls = {
  name: "server-file-urls",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!/\/packages\/(workbench-server|agent-runtime)\/src\//.test(id) || !code.includes("import.meta.url")) return null;
    return code.replaceAll("import.meta.url", JSON.stringify(pathToFileURL(id.split("?")[0]!).href));
  },
};

export default defineConfig(async () => ({
  plugins: [vue(), elementComponents(), await panelAppearance(editionSource), serverFileUrls],
  resolve: {
    // The apps SDK's sources name their product's edition by this module; the tests bind this product's, as build:sdk does.
    alias: [
      { find: /^apps-sdk:edition$/, replacement: editionSource },
      { find: /^@ontomato\/sdk\/panel$/, replacement: panelEntry },
    ],
  },
  server: {
    fs: {
      // Shared Vitest timeout setup lives at repository-root scripts/, outside apps/workbench/web.
      allow: [fileURLToPath(new URL("../../..", import.meta.url))],
    },
  },
  test: {
    ...vitestTimeouts(["./vitest.setup.ts"]),
    environment: integration ? "./integration-environment.ts" : "happy-dom",
    minWorkers: 1,
    maxWorkers,
    // The panel entrance's full chain runs against a real Node origin and PostgreSQL (`test:web:integration`); the
    // ordinary web tests need neither.
    include: [integration ? "src/**/__tests__/**/*.integration.test.ts" : "src/**/__tests__/**/*.test.ts"],
    exclude: integration ? [] : ["src/**/*.integration.test.ts"],
  },
}));
