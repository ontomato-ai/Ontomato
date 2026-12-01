// Shared data-engine final-image builder. The app entry describes the product
// name, sources, resources and the edition's export inputs; the recipe
// (docker/data-engine/Dockerfile) owns the stages, the layer order and the
// runtime layout. One image is built per invocation: there is no separate
// runtime or app artifact, no compatibility lock and nothing to assemble later.
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildStamp,
  docker,
  imageCacheArgs,
  imageLabelValues,
  inspectImage,
  parseOptions,
  readRevision,
  sampleSources,
  stagingDirectory,
} from "../build-support.mjs";

export const JAVA_FLAGS = {
  "--arch": "value",
  "--prompt-lang": "value",
};
// This shared builder lives in the public repository, whose own license files
// every image ships, for either edition.
const PUBLIC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const RECIPE = join(PUBLIC_ROOT, "docker/data-engine/Dockerfile");
const ADAPTER_API_SOURCE = "packages/data-engine-core/src/main/java/io/ontomato/dataengine/dataAdapter/DataAdapterPluginApi.java";

export function readAdapterApiVersion(publicRoot = PUBLIC_ROOT) {
  const source = readFileSync(join(publicRoot, ADAPTER_API_SOURCE), "utf8");
  const match = /\bpublic\s+static\s+final\s+int\s+VERSION\s*=\s*(\d+)\s*;/.exec(source);
  if (!match) {
    throw new Error(`Could not read DataAdapterPluginApi.VERSION from ${ADAPTER_API_SOURCE}`);
  }
  return match[1];
}

// Resources are English under the plain name. An edition's other language is a `name.<lang>.ext`
// variant for one of its declared languages: the selected one replaces the plain file, the rest are dropped.
export function selectPromptLanguage(root, lang, langs) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const variant = /\.([^.]+)(\.[^.]+)$/.exec(entry.name);
    if (entry.isDirectory()) selectPromptLanguage(path, lang, langs);
    else if (entry.isFile() && variant && langs.includes(variant[1])) {
      if (variant[1] === lang) renameSync(path, join(root, entry.name.slice(0, variant.index) + variant[2]));
      else rmSync(path);
    }
  }
}
function copyFrom(root, source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(join(root, source), destination, { recursive: true });
}
function baseBuild(platform) {
  return ["buildx", "build", "--provenance=false", "--platform", platform];
}
function labelArgs(labels) {
  return Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
}

function reactorArgs(app) {
  return {
    REACTOR_DIR: app.reactorDir,
    APP_MODULE: app.appModule,
    APP_LIB_MODULES: app.appLibModules.join(" "),
    EXCLUDE_ARTIFACT_IDS: app.excludeArtifactIds,
  };
}

function buildPublicImage({ recipe, context, platform, tags, labels, args, reactor }) {
  docker([
    ...baseBuild(platform),
    ...imageCacheArgs(),
    "--build-arg", "MVNW_REPOURL",
    "--build-arg", "CI_MAVEN_SETTINGS",
    ...Object.entries({ ...reactor, ...args }).flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]),
    "--target", "image",
    "--load",
    ...labelArgs(labels),
    ...tags.flatMap((tag) => ["-t", tag]),
    "-f", recipe,
    context,
  ]);
}
function assertImage(image, arch, component, version, labels) {
  const inspected = inspectImage(image, `linux/${arch}`);
  const actual = inspected && inspected.Config.Labels ? inspected.Config.Labels : {};
  if (
    !inspected ||
    inspected.Os !== "linux" ||
    inspected.Architecture !== arch ||
    actual["io.ontomato.component"] !== component ||
    actual["org.opencontainers.image.version"] !== version ||
    Object.entries(labels).some(([key, value]) => actual[key] !== value)
  )
    throw new Error(`Built image identity mismatch: ${image}`);
}

// The build context: the source trees the Maven export compiles, the
// public license files, the tools the recipe binds into build-time
// RUN steps, and the product payload the final stage copies. A build source
// change therefore only changes files the export and the payload stages read.
function stageContext(app, arch, lang) {
  const context = stagingDirectory(app.repoRoot, "data-engine", arch);
  for (const tree of app.contextTrees)
    for (const path of tree.paths)
      copyFrom(tree.root, path, join(context, tree.dest, path));
  stageResources(app, context, lang);
  for (const [root, source, dest] of app.bin) copyFrom(root, source, join(context, dest));
  for (const name of ["LICENSE", "NOTICE"]) copyFrom(PUBLIC_ROOT, name, join(context, name));
  copyFrom(PUBLIC_ROOT, "scripts/third_party_notices.py", join(context, "tools/third_party_notices.py"));
  copyFrom(PUBLIC_ROOT, "scripts/data-engine/verify-image.py", join(context, "tools/verify-image.py"));
  return context;
}

// The entry's resources under `context`, shared by the final image and the host dev entry:
// copied in the listed order (a later source overwrites the same name), then the prompt
// language is selected once per target after all copies.
export function stageResources(app, context, lang) {
  for (const [root, source, dest] of app.resources) copyFrom(root, source, join(context, dest));
  for (const dest of new Set(app.resources.map(([, , dest]) => dest)))
    selectPromptLanguage(join(context, dest), lang, app.supportedPromptLangs);
}

// The one CLI parse: help returns before any Git, settings or Docker read; the
// entry prints its own help and interprets its additional flags.
export function parseJavaArgs(args, flags) {
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  return { help: false, parsed: parseOptions(args, flags) };
}

export async function buildJavaApp(app, { parsed }, buildImage = buildPublicImage) {
  const arch = parsed["--arch"];
  const lang = parsed["--prompt-lang"] ?? app.promptLang;
  if (!app.supportedPromptLangs.includes(lang))
    throw new Error(`Expected --prompt-lang ${app.supportedPromptLangs.join("|")}`);
  const version = readRevision(readFileSync(app.versionPom, "utf8"));
  const adapterApiVersion = readAdapterApiVersion();
  const stamp = buildStamp(version, app.repoRoot, sampleSources(app));
  const context = stageContext(app, arch, lang);
  const tag = `${app.component}:${stamp}${app.tagSuffix}-${arch}`;
  // An override edition carries its suffix into the deploy alias as well, so a
  // development build never claims the alias the deployment runs.
  const alias = `${app.component}:deploy${app.tagSuffix}-${arch}`;
  const extraLabels = {
    "io.ontomato.adapter-api-version": adapterApiVersion,
    ...app.labels,
  };
  console.log(`[build] ${app.component} ${tag} (prompt=${lang}, adapterApi=v${adapterApiVersion})`);
  buildImage({
    recipe: RECIPE,
    context,
    platform: `linux/${arch}`,
    tags: [tag, alias],
    labels: {
      ...imageLabelValues(app.component, version, stamp),
      ...extraLabels,
    },
    args: { ONTOMATO_PRODUCT_VERSION: version, ONTOMATO_PRODUCT_BUILD: stamp },
    reactor: reactorArgs(app),
    version,
  });
  assertImage(tag, arch, app.component, version, extraLabels);
}
