import { execFileSync } from "node:child_process";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import webConfig from "../../../../vitest.config";

const referenceRevision = "16dd5a832722da9fdaa3e73e4e5f861360c7d2c4";
const repo = fileURLToPath(new URL("../../../../../../../", import.meta.url));
const sourcePrefix = "packages/agent-shell-ui/src";
const referenceRoot = resolve(repo, sourcePrefix);
const referenceEntry = "agent-session-legacy-reference";
const virtualEntry = "\0" + referenceEntry;
const referenceSuffix = "?agent-session-legacy";
const archived = new Set([
  "conversation.ts", "host.ts", "run-subscription.ts", "tools.ts", "useTaskProcess.ts", "view.ts",
  "__tests__/conversation-invariants.test.ts",
]);

/** Replay the original production code at the cutover revision, even after the browser path is removed. */
function legacyReference(): Plugin {
  return {
    name: referenceEntry,
    enforce: "pre",
    resolveId(source, importer) {
      if (source === referenceEntry) return virtualEntry;
      if (source === referenceEntry + "/invariants") {
        return resolve(referenceRoot, "__tests__/conversation-invariants.test.ts") + referenceSuffix;
      }
      const parent = importer === virtualEntry ? referenceRoot
        : importer?.endsWith(referenceSuffix) ? dirname(importer) : null;
      if (parent && source.startsWith(".")) {
        const file = resolve(parent, source + ".ts");
        if (archived.has(relative(referenceRoot, file))) return file + referenceSuffix;
      }
    },
    load(id) {
      if (id === virtualEntry) {
        return ["conversation", "host", "tools", "useTaskProcess", "view"].map(module => 'export * from "./' + module + '";').join("\n");
      }
      if (!id.endsWith(referenceSuffix)) return;
      const file = relative(referenceRoot, id.slice(0, -referenceSuffix.length));
      return execFileSync("git", ["show", referenceRevision + ":" + sourcePrefix + "/" + file], { cwd: repo, encoding: "utf8" });
    },
  };
}

export default defineConfig(async env => {
  const config = await (typeof webConfig === "function" ? webConfig(env) : webConfig);
  return {
    ...config,
    plugins: [legacyReference(), ...(config.plugins ?? [])],
    test: {
      ...config.test,
      environment: "happy-dom",
      include: ["src/__tests__/fixtures/agent-session-parity/agent-session-read-parity.parity.ts"],
    },
  };
});
