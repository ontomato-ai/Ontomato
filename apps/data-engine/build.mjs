import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildJavaApp,
  JAVA_FLAGS,
  parseJavaArgs,
} from "../../scripts/data-engine/build-images.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)));
const repoRoot = resolve(appRoot, "../..");
const INSTALLED_ADAPTERS = [
  "postgresql",
  "mysql",
  "sqlserver",
  "duckdb",
  "neo4j",
  "elasticsearch",
  "mongodb",
  "clickhouse",
  "arangodb",
];
export const PUBLIC_ADAPTER_MODULES = [...INSTALLED_ADAPTERS, "gaussdb"];
const HELP =
  "Use make data-engine [ARCH=amd64|arm64] [PROMPT_LANG=en].\nBuilds the final datarag-opensource image, which runs as it is.";

export const app = {
  repoRoot,
  versionPom: resolve(repoRoot, "pom.xml"),
  sources: [{ id: "ontomato", root: repoRoot }],
  component: "datarag-opensource",
  promptLang: "en",
  supportedPromptLangs: ["en"],
  reactorDir: "ontomato",
  appModule: "apps/data-engine",
  appLibModules: [
    "packages/data-engine-core",
    ...INSTALLED_ADAPTERS.map((type) => `packages/data-adapters/${type}`),
    "apps/data-engine",
  ],
  excludeArtifactIds: [
    "data-engine-core",
    ...INSTALLED_ADAPTERS.map((type) => `data-adapter-${type}`),
    "data-engine-app",
  ].join(","),
  contextTrees: [
    {
      dest: "ontomato",
      root: repoRoot,
      paths: [
        "pom.xml",
        "mvnw",
        "mvnw.cmd",
        ".mvn",
        "packages/data-engine-core/pom.xml",
        "agent-skills/ontology-query",
        "agent-skills/knowledge-submit",
        "agent-skills/ontomato-analyst-assistant",
        "agent-skills/data-retrieval",
        "agent-skills/ontology-generation",
        "agent-skills/metricview-generation",
        "agent-skills/knowledge-governance",
        "packages/contracts/src/agent-artifact-markdown-prompt.json",
        "packages/contracts/src/agent-visibility-prompt.json",
        "packages/contracts/src/query-subgraph.schema.json",
        "packages/contracts/src/query-package.schema.json",
        "packages/contracts/src/authoring.java.schema.json",
        "packages/contracts/src/model-reasoning-levels.json",
        "packages/contracts/src/workbench-management-operations.json",
        "packages/contracts/src/fixed-product-access.json",
        "packages/contracts/query-subgraph.md",
        "packages/contracts/query-package.md",
        "packages/contracts/examples/query-subgraphs.json",
        "packages/contracts/examples/query-packages.json",
        "packages/contracts/src/service-logging-format.json",
        "packages/data-engine-core/src/main",
        // Every adapter depends on the shared contract tests in test scope, so Maven resolves it even with tests skipped.
        "packages/data-adapter-test-support/pom.xml",
        "packages/data-adapter-test-support/src/main",
        ...PUBLIC_ADAPTER_MODULES.flatMap((type) => [
          `packages/data-adapters/${type}/pom.xml`,
          `packages/data-adapters/${type}/src/main`,
        ]),
        "apps/data-engine/pom.xml",
        "apps/data-engine/src/main",
      ],
    },
  ],
  // No private export inputs: this component consumes the recipe's central export.
  secretExport: null,
  // Product startup files ride the payload at their fixed /app layout.
  bin: [
    [
      repoRoot,
      "scripts/data-engine/container-entrypoint.sh",
      "payload/bin/container-entrypoint.sh",
    ],
  ],
  resources: [
    [
      repoRoot,
      "packages/data-engine-core/conf-defaults",
      "payload/conf-defaults",
    ],
    [
      repoRoot,
      "packages/platform-schedules/resources/schedule-run-lang",
      "payload/conf-defaults/schedule-run-lang",
    ],
  ],
  labels: {},
  tagSuffix: "",
};

async function main(args) {
  const invocation = parseJavaArgs(args, JAVA_FLAGS);
  if (invocation.help) {
    console.log(HELP);
    return;
  }
  await buildJavaApp(app, invocation);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[build] ${error.message}`);
    process.exitCode = 1;
  });
