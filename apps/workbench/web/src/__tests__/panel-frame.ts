import { panelOverlayContainerKey, type DirectPanelRun } from "@ontomato/platform-shell";
import { beforeAll, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, defineComponent, h, ref, resolveComponent, type App, type Ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { definePanel, panelObjectRefSchema, type PanelManifest, type PanelOperationCall } from "@ontomato/contracts/panel-manifest";
import type { PanelHumanOperationPreparation } from "@ontomato/contracts/panel-agent";
import { formFieldPointer } from "@ontomato/contracts/form-fields";
import { directOwnerRead, panelReadParameterSchemas, type PanelFormDescription, type PanelFormSaveInput, type PanelRecord } from "@ontomato/contracts/panel-projection";
import { TRIGGER } from "@ontomato/contracts/platform-object-types";
import {
  PANEL_PERSONAL_STATE_PATH,
  PANEL_PERSONAL_STATE_READ_PATH,
  panelUsePath,
  productPanelReadRequestSchema,
  productPanelReadResponseSchema,
  type PanelHostMessage,
  type PanelPersonalStateReadRequest,
  type PanelPersonalStateWriteRequest,
} from "@ontomato/contracts/panel-host";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import { appsSdkCurrentSchema, type AppsSdkReleaseManifest } from "@ontomato/contracts/apps-sdk";
import type { PanelMemberSnapshot } from "@ontomato/contracts/product-subscriptions";
import { EXECUTION_CONTEXT_HEADER } from "@ontomato/contracts/execution-context";
import {
  platformScheduleFormSchema,
  platformSchedulesPath,
  platformTaskRunSchema,
  platformTaskSchema,
  type PlatformScheduleForm,
  type PlatformTaskRun,
} from "@ontomato/contracts/platform-schedules";
import { isApplicationPanelUse, type ApplicationEntryResolution, type ApplicationOpenResponse, type ApplicationPanelUse, type ProductPanel, type ProductProjection } from "@ontomato/contracts/product-panels";
import type { PlatformPreferences } from "@ontomato/platform-admin";
import { installAuthHost } from "@ontomato/workbench-ui/utils/auth";
import { installWorkbenchI18n, workbenchI18n } from "@ontomato/workbench-ui/i18n";
import publicEn from "@ontomato/workbench-ui/locales/en";
import ElementPlus from "element-plus";
import { messageConfig } from "element-plus/es/components/config-provider/index";
import type { Router } from "vue-router";
import elementEn from "element-plus/es/locale/lang/en";
import { installAppHost, installProductEmbedding, servePageComposer } from "../../../../../packages/platform-web/src/app-host";
import { useTemplateCompiler } from "../../../../../packages/platform-web/src/panel-module";
import { componentFor } from "../../../../../packages/apps-sdk/src/catalogue-components";
import { pageCounterKey, type PageCounter } from "../../../../../packages/agent-shell-ui/src/page-counter";
import { servePageComposerKey } from "../../../../../packages/agent-shell-ui/src/page-composer-entry";

import type { ConfirmPanelOperation, PanelHumanOperations } from "../../../../../packages/apps-sdk/src/panel/human-operations";
import { randomId } from "@ontomato/contracts/random-id";
import { runtimeSkillKey, runtimeSkillRefSchema, type RuntimeSkillRef } from "@ontomato/contracts/agent-runtime-skills";

// Disable ElMessage auto-close timers in frame tests so their 3s timeout cannot fire after
// happy-dom tears down requestAnimationFrame and trigger Vue transition onLeave errors.
messageConfig.duration = 0;

/**
 * Preloads the template compiler and heavy non-graph SDK components once per test file in `beforeAll`
 * (after any hoisted `vi.mock()` declarations) so cold Vite SFC transforms do not consume the first
 * test case's `vi.waitFor` / 5s budget. Tests that mock `@ontomato/foundation-ui/graph/g6` can call
 * `warmPanelComponents(...)` in `beforeAll` for graph components (`InstanceGraph`, `RecordGraph`).
 */
const CORE_PANEL_COMPONENTS = [
  "ObjectList",
  "ObjectForm",
  "ObjectSummary",
  "ObjectHeader",
  "InfoBanner",
  "SegmentedControl",
  "TypedValue",
  "GroupedGrid",
  "TestcaseWorkbench",
] as const;

export async function warmPanelComponents(...componentIds: readonly string[]): Promise<void> {
  await Promise.all([
    useTemplateCompiler(),
    ...componentIds.map((id) => componentFor(id)),
  ]);
}

beforeAll(async () => {
  await warmPanelComponents(...CORE_PANEL_COMPONENTS);
}, 30_000);
/*
 * A panel's frame inside the platform, for tests that run both ends for real: the platform's own app host and message
 * bridge, as the shell installs them, and on the frame's side the SDK's own modules. Only the browser is stood in for —
 * the frame sees the platform's window the way a sandboxed frame without `allow-same-origin` does — and the network is a
 * recorded `fetch` that answers what a test tells it to.
 */

export const READER = "reader-token";
export { TRIGGER };

const HERE = dirname(fileURLToPath(import.meta.url));
const examples = JSON.parse(
  readFileSync(join(HERE, "..", "..", "..", "..", "..", "packages", "contracts", "examples", "platform-schedules.json"), "utf8"),
) as Record<"creates" | "forms" | "runs", { name: string; response: Record<string, unknown> }[]>;
const example = (list: "creates" | "forms" | "runs", name: string) => examples[list].find((entry) => entry.name === name)!.response;

/** The reader's scheduled task: the contract's own operations-diagnosis example, as the trial's test task is. */
const operationsTrigger = platformTaskSchema.parse(example("creates", "operations-autotest"));
if (operationsTrigger.targetKind !== "application") throw new Error("Expected an operations application trigger");
export const task = operationsTrigger;

/** The task's application's form for what the task holds, as the operations application answers it. */
export const taskForm: PlatformScheduleForm = platformScheduleFormSchema.parse({
  ...example("forms", "operations-switch-back-to-autotest"),
  values: task.content,
  submittable: true,
});

/** What the form's changed note names for the case set: the owner's own label for the field. */
export const caseSetLabel = taskForm.fields.find((field) => field.key === "caseSetId")!.label;

export const inspectionTaskForm = platformScheduleFormSchema.parse(example("forms", "operations-switch-to-inspection"));

/** A manual run the service started for the task, as it answers "run now". */
export const run: PlatformTaskRun = platformTaskRunSchema.parse({
  ...example("runs", "agents-running"),
  taskId: task.id,
});

const current = {
  domainId: "domain-1",
  ownerId: "owner-1",
  revision: 1,
  createdAt: "2026-11-18T00:00:00.000Z",
  updatedAt: "2026-11-18T00:00:00.000Z",
  editable: false,
  visibility: "domain" as const,
};
const taskInput = { kind: "object" as const, objectType: TRIGGER };

type ProjectionFields = Pick<Exclude<ProductProjection, { componentId: "@ontomato/sdk:MetricChart" }>, "id" | "name" | "componentId" | "inputs" | "outputs" | "config" | "data" | "operations">;
const projection = (fields: ProjectionFields): ProductProjection => ({ ...current, description: fields.name, ...fields });

const trialProjections: ProjectionFields[] = [
  {
    id: "projection-schedules-summary",
    name: "Task summary",
    componentId: "@ontomato/sdk:ObjectSummary",
    inputs: { task: taskInput },
    outputs: {},
    config: { fields: ["application", "settings", "state", "nextRun"] },
    data: { record: { source: { object: { input: "task" } }, read: "record", params: {} } },
  },
  {
    id: "projection-schedules-tasks",
    name: "Scheduled tasks",
    componentId: "@ontomato/sdk:ObjectList",
    inputs: { value: taskInput },
    outputs: { selected: taskInput },
    config: {},
    data: { rows: { source: { type: { kind: "PlatformObjectType", id: TRIGGER } }, read: "list", params: {} } },
  },
  {
    id: "projection-schedules-form",
    name: "Task form",
    componentId: "@ontomato/sdk:ObjectForm",
    inputs: { task: taskInput, values: { kind: "json" }, changedField: { kind: "scalar", type: "string" } },
    outputs: {},
    config: {},
    data: { form: { source: { object: { input: "task" } }, read: "form", params: { values: { input: "values" }, changedField: { input: "changedField" } } } },
    operations: { save: { operation: { kind: "PlatformOperation", id: `${TRIGGER}.save` }, target: { input: "task" } } },
  },
  {
    id: "projection-schedules-run",
    name: "Run now",
    componentId: "@ontomato/sdk:OperationButton",
    inputs: { task: taskInput },
    outputs: {},
    config: { operation: "runNow" },
    data: {},
    operations: { runNow: { operation: { kind: "PlatformOperation", id: "triggers.runNow" }, target: { input: "task" } } },
  },
];

/** The trial's projections as Node returns their current records, by ID (`definitions.mjs`). */
export const projections: Record<string, ProductProjection> = Object.fromEntries(
  trialProjections.map((fields) => [fields.id, projection(fields)]),
);

const selectedTask = { selectedTask: { type: { kind: "object" as const, objectType: TRIGGER }, deepLink: true } };
const slot = (projectionId: string, input: string) => ({ target: { projectionId }, inputs: { [input]: { state: "selectedTask" } } });

/**
 * The scheduled tasks panel as it was written with code: HTML that places its four projections for the SDK in a frame.
 * The trial's own P is a direct panel now, drawn without a frame; these tests run the frame path that every panel with
 * a module still takes, so they keep the frame's markup here.
 */
export const framedTasksPanelHtml = `<style>
  [v-cloak] { display: none; }
  .panel { display: grid; gap: 12px; grid-template-columns: 260px 1fr; padding: 12px; }
  .side, .main { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
</style>
<div id="app" class="panel" v-cloak>
  <aside class="side">
    <sdk-card shadow="never">
      <template #header>Scheduled tasks</template>
      <projection slot="tasks"></projection>
    </sdk-card>
  </aside>
  <section class="main">
    <sdk-card shadow="never">
      <template #header>Selected task</template>
      <projection slot="summary"></projection>
    </sdk-card>
    <sdk-card shadow="never">
      <template #header>Task</template>
      <projection slot="form"></projection>
      <projection slot="run"></projection>
    </sdk-card>
  </section>
</div>
`;

/** The framed scheduled tasks panel's declaration: the list, the summary, the form and the run button. */
export const manifestP = definePanel({
  state: selectedTask,
  members: {
    tasks: {
      ...slot("projection-schedules-tasks", "value"),
      outputs: { selected: { state: "selectedTask" } },
    },
    summary: slot("projection-schedules-summary", "task"),
    form: slot("projection-schedules-form", "task"),
    run: slot("projection-schedules-run", "task"),
  },
});

/** Panel Q's declaration (`q/declaration.mjs`): the summary and nothing of P. */
export const manifestQ = definePanel({
  state: selectedTask,
  members: { summary: slot("projection-schedules-summary", "task") },
});

/** The old workspace sample version used by tests that still exercise that input. */
export const SDK_VERSION = `1.1.1-dev.${"0123456789abcdef".repeat(4)}`;

const sdkBasePath = "/apps-sdk/current";
export const SDK_MANIFEST_PATH = `${sdkBasePath}/sdk.json`;

/** The current release's static manifest, with files relative to the release directory. */
export const sdkManifest: AppsSdkReleaseManifest = {
  version: "1.2.0",
  product: "workbench",
  executionContext: 1,
  hostTransport: 1,
  messageBridge: 2,
  entries: {
    vue: "vue.js",
    "element-plus": "element-plus.js",
    "@ontomato/sdk": "sdk.js",
    "@ontomato/sdk/panel": "panel.js",
    "@ontomato/sdk/base": "base.js",
  },
  stylesheet: "styles/sdk.css",
  components: "components.json",
  check: "node/panel-check.mjs",
  packageComponents: "node/package-components.mjs",
  libraries: { vue: "3.5.0" },
  docs: "docs/index.md",
};

/** What Node answers for the SDK currently served to panels. */
export const currentSdk = () => Response.json(appsSdkCurrentSchema.parse({
  version: sdkManifest.version, digest: "a".repeat(64), publicBasePath: "", sdkBasePath,
  manifestPath: SDK_MANIFEST_PATH,
  componentsPath: `${sdkBasePath}/${sdkManifest.components}`,
  checkPath: `${sdkBasePath}/${sdkManifest.check}`,
  docsPath: `${sdkBasePath}/${sdkManifest.docs}`,
  referencePath: `${sdkBasePath}/docs/reference.md`,
}));

/** A panel's current record; its HTML has the element the SDK mounts into, and the test supplies the component. */
/**
 * The module of a panel written with code that places every member of its declaration, as an author's `panel.mjs` does:
 * the platform runs it in its own document, on its own Vue and SDK.
 */
export const PLACE_EVERY_MEMBER = `import { h, resolveComponent } from "vue";
import { mountPanel, usePanelContext } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const { manifest } = usePanelContext();
    return () => h("div", Object.keys(manifest.members).map(slot => h(resolveComponent("Projection"), { slot })));
  },
});
`;

export function panelRecord(
  id: string,
  name: string,
  manifest: PanelManifest,
  slots?: Record<string, Record<string, string>>,
): ProductPanel {
  if (!slots) {
    return { ...current, id, name, description: name, content: { html: '<div id="app"></div>', module: PLACE_EVERY_MEMBER }, manifest };
  }
  const nested = new Set(Object.values(slots).flatMap(map => Object.values(map)));
  const module = `import { h, resolveComponent } from "vue";
import { mountPanel, usePanelContext } from "@ontomato/sdk/panel";
const slotMap = ${JSON.stringify(slots)};
const nested = new Set(${JSON.stringify([...nested])});
await mountPanel({
  setup() {
    const { manifest } = usePanelContext();
    return () => {
      const Projection = resolveComponent("Projection");
      return h("div", Object.keys(manifest.members).filter(slot => !nested.has(slot)).map(slot => {
        const children = slotMap[slot];
        if (!children) return h(Projection, { slot });
        const slotFns = Object.fromEntries(Object.entries(children).map(([name, child]) => [name, () => h(Projection, { slot: child })]));
        return h(Projection, { slot }, slotFns);
      }));
    };
  },
});
`;
  return { ...current, id, name, description: name, content: { html: '<div id="app"></div>', module }, manifest };
}

/** A use relation of one of the trial's applications, as Java declares it. */
export function panelUse(id: string, pageKey: string, panelId: string, path: string): ApplicationPanelUse {
  return {
    id,     names: { en: String(id) },
    pageKey,
    panelId,
    path,
  };
}

/** What a panel application's host shows for one use relation: the relation and the panel's current record. */
/** What a frame registered outside any page does with a change its operations report: no page hears of it. */
export const ignoreChanges = () => {};

export const registered = (applicationId: string, use: ApplicationPanelUse, panel: ProductPanel) =>
  ({ kind: "registered", applicationId, use, panel }) as const;

/** Node's ordinary panel read only supplies the definition. */
export function panelAnswer(panel: ProductPanel, _request?: Sent) {
  return Response.json({ panel });
}

/** One request that reached the network, as the platform sent it for the frame. */
export interface Sent {
  method: string;
  path: string;
  search: string;
  credential: string | null;
  /** The execution context the request is marked with (`X-Ontomato-Execution-Context`), or null for a live request. */
  execution: string | null;
  body: unknown;
}

/**
 * Installs the platform as the shell starts it — the reader's identity, the app host and the message bridge — with the
 * network answering through `answer`. Returns what was sent, in order.
 */
/** `router` is the platform's, as its app host is installed with it: where a panel's own navigation goes at full page. */
export const panelReadPath = "/api/product-panels/read";
const panelReadBatchPath = "/api/product-panels/read-batch";

export function isPanelDataRead({ method, path }: Sent) {
  return method === "POST" && (path === panelReadPath || path === panelReadBatchPath);
}

/** The trigger's record as the registered read returns it in the frame's language. */
export const triggerRecord: PanelRecord = {
  primaryKey: task.id, label: task.title,
  fields: { application: task.appId, settings: "", state: "on", nextRun: task.nextRunAt ?? "" },
  fieldLabels: { application: "Application", settings: "Settings", state: "Status", nextRun: "Next run" },
};

export function isPanelDatum(request: Sent, dataName: string) {
  return request.method === "POST" && request.path === panelReadPath
    && (request.body as { dataName?: string }).dataName === dataName;
}

/** The mock registered form read returns panel fields and the revision that Save must echo. */
export function triggerForm(form: PlatformScheduleForm = taskForm): PanelFormDescription {
  return {
    fields: form.fields.map(field => ({
      path: formFieldPointer("/", field.key), label: field.label, required: field.required,
      defaultValue: field.defaultValue, help: field.help, readOnly: false, valueSchema: { type: "string" },
      ...(field.type === "select"
        ? { control: { kind: "select" as const, options: field.options }, refreshOnChange: field.refreshOnChange }
        : { control: { kind: "text" as const, multiline: field.multiline, placeholder: field.placeholder, maxLength: field.maxLength } }),
    })),
    values: form.values, errors: [], revision: task.revision,
    save: { method: "PUT", path: `${platformSchedulesPath}/${task.id}`, bodySchema: {} },
  };
}

function panelReadItems(request: Sent): Sent[] {
  if (request.path === panelReadPath) return [request];
  const { reads } = request.body as { reads: unknown[] };
  return reads.map(body => ({ ...request, path: panelReadPath, body }));
}

export function sentPanelReadItems(sent: readonly Sent[]) {
  return sent.filter(isPanelDataRead).flatMap(panelReadItems);
}

/** Answer the network read for a top-level member using the result schema its projection resolves. */
export function frameDatum(request: Sent, member: string, projection: ProductProjection) {
  if (request.method !== "POST" || request.path !== panelReadPath) return;
  const read = productPanelReadRequestSchema.parse(request.body);
  if (!("dataName" in read) || read.memberPath.at(-1)!.member !== member) return;
  expect(request.credential).toBe(READER);
  expect(read.source.kind).toBe("registered");
  expect(read.memberPath).toEqual([{ member }]);
  const { result } = directOwnerRead(projection, projection.data[read.dataName]!)!;
  return {
    ...read,
    ready(value: unknown) {
      const payload = result.schema.parse(value);
      const answer = result.empty?.(payload) ? { status: "empty" } : { status: "ready", value: payload };
      return Response.json(productPanelReadResponseSchema.parse(answer));
    },
  };
}

/** ObjectForm sends an authored target and form values on their declared input or runtime port. */
export function frameForm(request: Sent, member: string, projection: ProductProjection) {
  const read = frameDatum(request, member, projection);
  if (!read) return;
  const target = read.dataName === "createForm"
    ? { kind: "draft" as const }
    : { kind: "object" as const, ...panelObjectRefSchema.parse(read.inputs.agent) };
  const values = panelReadParameterSchemas.panelFormValues.optional().parse(read.inputs.values ?? read.runtimeParams?.values);
  const changedField = panelReadParameterSchemas.changedField.optional().parse(read.inputs.changedField ?? read.runtimeParams?.changedField) ?? null;
  return { ...read, target, values, changedField };
}

export function answerSkillPickerRead(
  request: Sent,
  projection: ProductProjection,
  agentTargets: readonly string[],
  catalogue: readonly { skill: RuntimeSkillRef; label: string }[],
): Response | undefined {
  const read = frameDatum(request, "skills", projection);
  if (!read) return;
  const { dataName, inputs, runtimeParams } = read;
  expect(agentTargets).toContain(inputs.agentTarget);
  const options = catalogue.map(({ skill, label }) => ({ primaryKey: runtimeSkillKey(skill), value: skill, label }));
  if (dataName === "options") return read.ready({ options });
  const selected = panelReadParameterSchemas.optionValues.parse(runtimeParams?.values).map(value => {
    const skill = runtimeSkillRefSchema.parse(value);
    const primaryKey = runtimeSkillKey(skill);
    return options.find(option => option.primaryKey === primaryKey) ??
      { primaryKey, value: skill, label: "Unavailable skill", unavailable: { reason: "This skill is not available to you." } };
  });
  return read.ready({ options: selected });
}

export function installPlatform(answer: (request: Sent) => Response | Promise<Response>, router: Router = createRouter({ history: createMemoryHistory(), routes: [] })) {
  const sent: Sent[] = [];
  installAuthHost({
    getToken: () => READER,
    getApiKey: () => null,
    getUserInfo: () => null,
    responseStatusError: () => null,
    verifySessionOnce: async () => "valid",
    handleAuthExpired: () => {},
  });
  installWorkbenchI18n({
    supported: ["en"],
    defaultLocale: "en",
    initialLocale: "en",
    switchEnabled: false,
    save: null,
    messages: { en: publicEn },
    elementLocale: () => elementEn,
  });
  installAppHost({
    credential: { type: "token", token: READER },
    preferences: { locale: ref("en"), theme: ref("light") } as PlatformPreferences,
    router,
    onAuthFailure: vi.fn(),
  });
  installProductEmbedding(createApp({}));
  const personalStates = new Map<string, Record<string, unknown>>();
  const personalScope = (body: PanelPersonalStateReadRequest | PanelPersonalStateWriteRequest) =>
    JSON.stringify([body.source, body.memberPath]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.href);
    const request: Sent = {
      method: init?.method ?? "GET",
      path: url.pathname,
      search: url.search,
      credential: new Headers(init?.headers).get("tk"),
      execution: new Headers(init?.headers).get(EXECUTION_CONTEXT_HEADER),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body instanceof FormData ? init.body : null),
    };
    sent.push(request);
    if (request.path === SDK_MANIFEST_PATH) return Response.json(sdkManifest);
    if (request.path === APPLICATION_ENTRY_PATH) {
      const response = await answer(request);
      return response.status === 404 ? resolveEntryFrom(answer, request) : response;
    }
    if (request.method === "POST" && request.path === `/api${PANEL_PERSONAL_STATE_READ_PATH}`) {
      const response = await answer(request);
      if (response.status !== 404) return response;
      const body = request.body as PanelPersonalStateReadRequest;
      const saved = personalStates.get(personalScope(body)) ?? {};
      return Response.json({
        values: Object.fromEntries(body.fields.flatMap((field) => (field in saved ? [[field, saved[field]]] : []))),
      });
    }
    if (request.method === "PUT" && request.path === `/api${PANEL_PERSONAL_STATE_PATH}`) {
      const response = await answer(request);
      if (response.status !== 404) return response;
      const body = request.body as PanelPersonalStateWriteRequest;
      const scope = personalScope(body);
      personalStates.set(scope, { ...(personalStates.get(scope) ?? {}), ...body.values });
      return Response.json({ values: body.values });
    }
    if (request.method === "POST" && request.path === panelReadBatchPath) {
      const response = await answer(request);
      if (response.status !== 404) return response;
      const results = await Promise.all(panelReadItems(request).map(async item => (await answer(item)).json()));
      return Response.json({ results });
    }
    return answer(request);
  });
  return sent;
}

export const APPLICATION_ENTRY_PATH = "/api/product-panels/application-entry";

export function applicationEntryPageContext(applicationId: string, use: ApplicationPanelUse): NonNullable<ApplicationEntryResolution["pageSkillContext"]> {
  return {
    applicationId,
    entryKey: use.id,
    pageKey: use.pageKey,
    useId: use.id,
    panelId: use.panelId,
    path: use.path,
    memberPath: [],
  };
}

/**
 * Java's \`resolve-entry\`, answered from the use relations a test declares for the application (its \`/panel-uses\`
 * answer) — the one table Java resolves an entry from: the entry at the asked path or the asked use relation, admitted,
 * and the application's menu of the entries that carry a name. An address no declared entry has is not found.
 */
async function resolveEntryFrom(answer: (request: Sent) => Response | Promise<Response>, request: Sent) {
  const query = new URLSearchParams(request.search);
  const path = query.get("path");
  const ask = (asked: Omit<Sent, "method" | "credential" | "execution" | "body">) =>
    answer({ ...request, method: "GET", body: null, ...asked });
  let applicationId = query.get("applicationId") ?? path?.match(/^\/applications\/([^/]+)/)?.[1] ?? null;
  if (!applicationId && path) {
    // A built-in application's entry at its native address: the application whose entries the shell's catalog lists it.
    applicationId = useApplicationCatalog().applications.value
      .find((app) => app.panelUses?.some((use) => panelUsePath(use.path) === path))?.id ?? null;
  }
  const notFound = (message: string) => Response.json({ success: false, error: { message } }, { status: 404 });
  if (!applicationId) return notFound(`No application has an entry at ${path}`);
  const listed = await ask({ path: `/api/data-query/platform/applications/${encodeURIComponent(applicationId)}/panel-uses`, search: "" });
  if (!listed.ok) return listed;
  const body = await listed.json();
  const uses = ((body.data ?? body).panelUses ?? []) as ApplicationPanelUse[];
  const useId = query.get("useId");
  const use = uses.find((candidate) => useId ? candidate.id === useId : panelUsePath(candidate.path) === path);
  if (!use) return notFound(`No entry of ${applicationId} at ${path ?? useId}`);
  // A \`panels\` application's frame panel and theme, where the test declares them beside its uses.
  const { framePanelId, theme, groups, names, singleEntry, allowStandalone } = (body.data ?? body) as {
    framePanelId?: string;
    theme?: unknown;
    groups?: unknown[];
    names?: Record<string, string>;
    singleEntry?: boolean;
    allowStandalone?: boolean;
  };
  const namedUses = uses.filter((one) => one.names);
  return Response.json({
    applicationId, use,
    allowStandalone: allowStandalone ?? true,
    frame: null,
    content: null,
    menu: { singleEntry: singleEntry ?? namedUses.length <= 1, ...(names ? { names } : {}), groups: groups ?? [], panelUses: namedUses },
    ...(framePanelId ? { framePanelId } : {}), ...(theme ? { theme } : {}),
    ...(isApplicationPanelUse(use) && { pageSkillContext: applicationEntryPageContext(applicationId, use) }),
  });
}

/** The answer a test gives for anything it did not expect. */
export const nothingAt = (request: Sent) =>
  Response.json({ error: { message: `Nothing at ${request.method} ${request.path}` } }, { status: 404 });

/** The frame as the panel host draws it: sandboxed with scripts only, in the platform's document. */
export function panelFrame() {
  const element = document.createElement("iframe");
  element.setAttribute("sandbox", "allow-scripts");
  document.body.append(element);
  return element.contentWindow!;
}

const ownParent = Object.getOwnPropertyDescriptor(window, "parent");

/**
 * Runs what follows as code inside `frame`: its `window.parent` is the platform's window as a sandboxed frame without
 * `allow-same-origin` sees it. It can post a message there and read nothing else; the post arrives a task later on the
 * platform's window, with the frame as its source and `null` as its origin, as a browser delivers it.
 */
export function inside(frame: Window) {
  const parent = new Proxy(
    {},
    {
      get(_target, property) {
        if (property !== "postMessage")
          throw new DOMException('Blocked a frame with origin "null" from accessing a cross-origin frame.', "SecurityError");
        return (data: unknown, _origin: string, transfer: MessagePort[] = []) => {
          const cloned = structuredClone(data);
          setTimeout(() =>
            window.dispatchEvent(new MessageEvent("message", { data: cloned, origin: "null", source: frame, ports: transfer })),
          );
        };
      },
    },
  );
  // The fixture runs the frame SDK in this window; deliver the host's messages to it as a browser would.
  frame.postMessage = (data: unknown) => {
    const cloned = structuredClone(data);
    setTimeout(() => window.dispatchEvent(new MessageEvent("message", { data: cloned, source: parent as Window })));
  };
  Object.defineProperty(window, "parent", { value: parent, configurable: true });
}

/** Writes the frame's document as the panel host does for a registered use: the panel's renderable definition and the run's facts. */
export function writePanelDocument(source: ReturnType<typeof registered>, url: string, state: PanelHostMessage["state"]) {
  const { applicationId, use, panel: { content, manifest, name } } = source;
  writeFrameDocument({
    kind: "panel-host-message", panel: { content, manifest }, pageKey: use.pageKey, use: { applicationId, useId: use.id }, url, label: name, state,
  });
}

/** Writes the frame's document from the run's facts the platform's panel host wrote for it. */
export function writeFrameDocument(message: PanelHostMessage) {
  // Happy DOM drops the # prefix when it serializes a slot attribute back to Vue's runtime template.
  document.body.insertAdjacentHTML("beforeend", message.panel.content.html.replace(/(<template\s+)#(?=[\w-])/g, "$1v-slot:"));
  const facts = document.createElement("script");
  facts.type = "application/json";
  facts.setAttribute("data-panel-host-message", "");
  facts.textContent = JSON.stringify(message);
  document.body.append(facts);
}

/** The run's facts in a frame document the platform's panel host wrote (`panelFrameDocument`). */
export function hostMessageOf(frameDocument: string): PanelHostMessage {
  const facts = /<script type="application\/json" data-panel-host-message>\n([\s\S]*?)\n<\/script>/.exec(frameDocument);
  if (!facts) throw new Error("The frame document carries no host message");
  return JSON.parse(facts[1]!) as PanelHostMessage;
}

/**
 * Mounts a page of the platform as the shell does — its router, its language and Element Plus — into the platform's
 * document, and gives back the element it is drawn in and the app.
 */
/** A page counter offering no agents: the page's own composer stays away unless a test gives it agents. */
const noAgents: PageCounter = {
  agents: async () => [],
  pageAgents: async () => ({ agents: [] }),
  preferredAgentId: ref(null),
  ask: () => { throw new Error("This test sends nothing from a page's composer"); },
};

/** What the platform gives every page: the composer registry it installs and the page counter its layout provides. */
export function providePlatform(app: App, counter: PageCounter = noAgents) {
  app.provide(servePageComposerKey, servePageComposer);
  app.provide(pageCounterKey, counter);
  return app;
}

/** Mounts a page as the platform does (`providePlatform`), with `counter` for its own composer, or one offering no agents. */
export function mountPlatformPage(
  render: () => ReturnType<typeof h>,
  router: Router,
  counter: PageCounter = noAgents,
  overlayContainer?: Ref<HTMLElement | null>,
) {
  const app = providePlatform(createApp({ render }).use(router).use(workbenchI18n()).use(ElementPlus), counter);
  const element = document.createElement("div");
  document.body.append(element);
  if (overlayContainer) app.provide(panelOverlayContainerKey, overlayContainer);
  app.mount(element);
  if (overlayContainer) overlayContainer.value = element;
  return { app, element };
}

/** The frame the platform's panel host drew, once it has its document. */
export async function panelHostFrame() {
  return vi.waitFor(
    () => {
      const found = document.querySelector<HTMLIFrameElement>("iframe.panel-host-frame");
      if (!found?.getAttribute("srcdoc")) throw new Error("The panel host has drawn no frame yet");
      return found;
    },
    { timeout: 5000 },
  );
}

/** A panel component that places the given slots' projections, as a panel's HTML does with `<projection slot>`. */
export function panelOf(...slots: string[]) {
  return defineComponent({
    render: () => h("div", slots.map((name) => h(resolveComponent("Projection"), { slot: name }))),
  });
}

/** A panel component that nests child projections inside parent projections' named Vue slots. */
export function panelWithSlots(
  slots: readonly string[],
  nested: Readonly<Record<string, Readonly<Record<string, string>>>>,
) {
  return defineComponent({
    render() {
      const Projection = resolveComponent("Projection");
      return h(
        "div",
        slots.map((name) => {
          const children = nested[name];
          if (!children) return h(Projection, { slot: name });
          const slotFns = Object.fromEntries(
            Object.entries(children).map(([slotName, child]) => [slotName, () => h(Projection, { slot: child })]),
          );
          return h(Projection, { slot: name }, slotFns);
        }),
      );
    },
  });
}

/** Puts the platform's window back as it was, after the frame's page went away. */
export function leaveFrame() {
  // The frame's context and bridge close their ports when its page goes away.
  window.dispatchEvent(new Event("pagehide"));
  if (ownParent) Object.defineProperty(window, "parent", ownParent);
  vi.restoreAllMocks();
  document.body.innerHTML = "";
}

/** Node's snapshot of a panel's revisions. */
export function panelSnapshot(panel: ProductPanel, current: Record<string, { revision: number }> = projections, _request?: Sent) {
  const revisions = new Map<string, number>();
  const members: PanelMemberSnapshot[] = [];
  for (const [member, { target }] of Object.entries(panel.manifest.members)) {
    if ("projectionId" in target) {
      const id = target.projectionId;
      const revision = current[id]!.revision;
      revisions.set(id, revision);
      members.push({ status: "ready", memberPath: [{ member }], target: { kind: "projection", id }, revision });
    }
  }
  return Response.json({
    panel: { id: panel.id, revision: panel.revision },
    projections: [...revisions].map(([id, revision]) => ({ id, revision })),
    members,
  });
}

/**
 * Panel application A with a panel that is the task's form alone: the page's address with the task selected, and what
 * the platform answers for the page, the panel, its projection, and its form read.
 */
export function liveFormScenario(fixedScope = false) {
  const projection = projections["projection-schedules-form"]!;
  const formProjection = fixedScope ? {
    ...projection,
    config: { ...projection.config, fixedFields: { "/scope": { state: "scope" } } },
  } : projection;
  const panel = panelRecord(
    "panel-schedules-form",
    "Task form (trial)",
    definePanel({
      state: {
        ...selectedTask,
        mode: { type: { kind: "scalar", type: "string" }, default: "view" },
        tab: { type: { kind: "scalar", type: "string" }, deepLink: true },
        search: { type: { kind: "scalar", type: "string" } },
        status: { type: { kind: "scalar", type: "string" } },
        checked: { type: { kind: "list", items: { kind: "object", objectType: TRIGGER } } },
        grantDialog: { type: { kind: "scalar", type: "boolean" } },
        ...(fixedScope ? { scope: { type: { kind: "scalar" as const, type: "string" as const }, default: "global" } } : {}),
      },
      members: { form: slot(formProjection.id, "task") },
    }),
  );
  panel.content.module = `import { h, resolveComponent, vShow, withDirectives } from "vue";
import { mountPanel, usePanelContext } from "@ontomato/sdk/panel";
await mountPanel({
  setup() {
    const { instance } = usePanelContext();
    instance.forms.bindInputState("form", "mode");
    const Projection = resolveComponent("Projection");
    return () => {
      const { mode, tab, search, status, checked, grantDialog } = instance.state.values.value;
      return h("div", [
        h("output", { "data-list": "" }, JSON.stringify({ search, status, checked })),
        tab ? h("section", { "data-tab": tab }) : null,
        mode === "edit"
          ? withDirectives(h("section", [h(Projection, { slot: "form" })]), [[vShow, !tab || tab === "definition"]])
          : h("button", { type: "button", "data-edit": "", onClick: () => instance.state.set("mode", "edit") }, "Edit"),
        grantDialog ? h("div", { role: "dialog", "data-grant": "" }) : null,
      ]);
    };
  },
});`;
  const use = panelUse("use-trial-a-form", "panels-trial-a-form", panel.id, "/applications/app-panels-trial-a/form");
  const address = `/applications/app-panels-trial-a/form?${new URLSearchParams({ selectedTask: task.id })}`;
  let formReads = 0;
  const answer = (request: Sent) => {
    if (request.path === "/api/data-query/platform/applications/app-panels-trial-a/panel-uses")
      return Response.json({
        success: true,
        data: { applicationId: "app-panels-trial-a", entry: { path: "/panels-trial-a", renderer: "panels" }, panelUses: [use] },
      });
    if (request.path === `/api/product-panels/${panel.id}`) return panelAnswer(panel, request);
    if (request.path === "/api/apps-sdk/current") return currentSdk();
    if (request.path === `/api/product-panels/${panel.id}/snapshot`) return panelSnapshot(panel, projections, request);
    if (request.path === `/api/product-projections/${formProjection.id}`)
      return Response.json({ projection: formProjection });
    if (request.path === "/api/product-panels/read") {
      const { operations, inputs, runtimeParams } = request.body as {
        operations?: true;
        inputs: { values?: Record<string, unknown> };
        runtimeParams?: { values?: Record<string, unknown> };
      };
      if (operations) {
        return Response.json({ status: "ready", value: {
          save: {
            kind: "form.save", handlerRef: `${TRIGGER}.save`, label: "Save", effect: "write",
            target: { source: "input", input: "task" }, inputSchema: {}, resultSchema: {}, batch: false,
          },
        } });
      }
      formReads += 1;
      const values = runtimeParams?.values ?? inputs.values ?? task.content;
      return Response.json({ status: "ready", value: {
        fields: [{
          path: "/caseSetId", label: caseSetLabel, required: false, readOnly: false, valueSchema: {},
          control: { kind: "select", options: [
            { value: task.content.caseSetId, label: "Regression (12)", description: null, disabled: false, disabledReason: null },
            { value: "set-smoke", label: "Smoke (8)", description: null, disabled: false, disabledReason: null },
          ] },
        }, {
          path: "/settings", label: "Settings", required: false, readOnly: false,
          valueSchema: { type: "object" }, control: { kind: "code", language: "json" },
        }],
        values, errors: [], revision: task.revision,
        save: { method: "PUT", path: `${platformSchedulesPath}/${task.id}`, bodySchema: {} },
      } });
    }
    return nothingAt(request);
  };
  return { panel, use, address, answer, formReads: () => formReads };
}

/** The coordinator of an instance a test builds by hand and runs no operation of: any call to it fails the test. */
const unused = () => Promise.reject(new Error("This test runs no operation of the panel"));
export const noOperations: {
  operations: PanelHumanOperations; confirmOperation: ConfirmPanelOperation; expandPageComposer: () => never; navigate: () => never;
  nested: () => never; readComponentPackage: () => never;
} = {
  operations: { describe: unused, read: unused, upload: unused, prepare: unused }, confirmOperation: unused,
  // A test that opens the page's composer gives its own; any other call to it fails the test.
  expandPageComposer: () => { throw new Error("This test opens no composer"); },
  navigate: () => { throw new Error("This test opens no address"); },
  nested: () => { throw new Error("This test places no panel from the panel's state"); },
  readComponentPackage: () => { throw new Error("This test draws no installed package's component"); },
};

/** The form save calls that reached the coordinator. */
/**
 * Answers a form's "discard what you have not saved?" with Discard, as a reader who means it does: a form throws its
 * changes away only once asked (原页面对照《智能体设置》, 2026-11-22).
 */
export async function confirmDiscard() {
  const box = await vi.waitFor(() => {
    const open = [...document.querySelectorAll<HTMLElement>(".el-message-box")].filter((item) => item.closest<HTMLElement>(".el-overlay")?.style.display !== "none");
    if (!open.length) throw new Error("The form did not ask before discarding");
    return open.at(-1)!;
  });
  [...box.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Discard")!.click();
  // The answer reaches the form once the question has closed.
  await vi.waitFor(() => {
    if (box.closest<HTMLElement>(".el-overlay")?.style.display !== "none") throw new Error("The question is still open");
  });
  await new Promise((resolve) => setTimeout(resolve));
}

export function formSaveCalls(sent: readonly Sent[]) {
  return sent.filter((request) => request.method === "POST" && request.path === "/api/panel-operations/intents")
    .map(({ body }) => (body as { call: { target: PanelOperationCall["target"]; input: PanelFormSaveInput } }).call);
}

/**
 * Node's coordinator for a person's writes, as the frame and its host reach it: the frame prepares one intent, the host
 * reads it back and dispatches it once, and `outcome` is what the owner's registered operation returned for it. Nothing
 * here needs confirming; the host's dialog is the host's own test.
 */
export function humanIntents(
  outcome: (operationId: string, call: PanelOperationCall) => unknown,
  target: { source: "input"; input: string } = { source: "input", input: "task" },
  { creates = false, admitted }: {
    creates?: boolean;
    /** What the owners admit each member, by local name, where it is more than a form's save (an action's button). */
    admitted?: (member: string, inputs: Record<string, unknown>) => Record<string, unknown>;
  } = {},
) {
  const prepared = new Map<string, { preparation: PanelHumanOperationPreparation; call: PanelOperationCall }>();
  return (request: Sent): Response | undefined => {
    // The form's save as its owner admits it for the member's inputs (`operations.save`): the chosen object's, a new
    // one's while none is chosen where the form creates, and none otherwise.
    if (request.method === "POST" && request.path === "/api/product-panels/read" && (request.body as { operations?: true }).operations) {
      const { memberPath, inputs } = request.body as { memberPath: { member: string }[]; inputs: Record<string, unknown> };
      const save = (admitted: object) => ({
        save: { kind: "form.save", handlerRef: "owner.write", label: "Write", effect: "write", target: admitted, inputSchema: {}, resultSchema: {}, batch: false },
      });
      const member = memberPath.at(-1)!.member;
      const value = admitted ? admitted(member, inputs)
        : inputs[target.input] ? save(target) : creates ? save({ source: "draft", slot: member }) : {};
      return Response.json({ status: "ready", value });
    }
    // The owner's write: one object it acts on, with nothing to confirm.
    if (request.method === "GET" && request.path === "/api/panel-operations/descriptor")
      return Response.json({ handlerRef: "owner.write", label: "Write", effect: "write", target, inputSchema: {}, resultSchema: {}, batch: false });
    if (request.method === "POST" && request.path === "/api/panel-operations/intents") {
      const { operationId, call } = request.body as { operationId: string; call: PanelOperationCall };
      const preparation = { intentId: randomId(), operationId, label: operationId, confirmation: { kind: "none" as const } };
      prepared.set(preparation.intentId, { preparation, call });
      return Response.json(preparation);
    }
    const read = /^\/api\/panel-operation-intents\/([^/?]+)$/.exec(request.path);
    if (read && request.method === "GET") return Response.json(prepared.get(read[1]!)?.preparation);
    const dispatch = /^\/api\/panel-operations\/intents\/([^/]+)\/dispatch$/.exec(request.path);
    if (dispatch && request.method === "POST") {
      const { preparation: { intentId, operationId }, call } = prepared.get(dispatch[1]!)!;
      return Response.json({ kind: "dispatched", intentId, outcome: outcome(operationId, call) });
    }
    return undefined;
  };
}

/**
 * A direct panel's run as a test hands it to the SDK: every report the host takes is a no-op and a failure is thrown,
 * unless the test gives its own. A report added to the run later gets its default here, and no test that does not
 * listen for it changes (the run gained `draftRefused` and `draftOpened` in one day, 2026-11-22, and each time a dozen
 * hand-built runs stopped compiling).
 */
export function directRun(given: Pick<DirectPanelRun, "pageKey" | "url" | "label" | "initial"> & Partial<DirectPanelRun>): DirectPanelRun {
  return {
    state: () => {}, context: () => {}, operations: () => {}, dirty: () => {},
    failed: (reason) => { throw reason; },
    ...given,
  };
}
