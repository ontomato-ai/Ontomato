import { z } from "zod";
import {
  DEFAULT_CHAT_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_RETRIES,
  DEFAULT_MODEL_TIMEOUT_SECONDS,
  modelCapabilitySchema,
  modelDescriptionResponseSchema,
  modelConnectionNameSchema,
  reasoningLevelSchema,
  modelConnectionWriteSchema,
  modelEntrySchema,
  modelNameSchema,
  modelOptionsSchema,
  modelSelectionSchema,
  reasoningSelectionSchema,
  modelProviderSchema,
  modelSettingsSchema,
  modelSettingsWriteSchema,
  ontologyAgentModelSchema,
  ontologyAgentModelsSchema,
  ontologyAgentModelWriteSchema,
  requiresApiBase,
  supportsEmbeddings,
  type ModelDescription,
  type ModelDescriptionResponse,
  type ModelConnection,
  type ModelConnectionWrite,
  type ModelEntry,
  type ModelOverrides,
  type ModelProvider,
  type ModelOptions,
  type ModelSelection,
  type ReasoningSelection,
  type ModelSettingsData,
  type ModelSettingsWrite,
  type OntologyAgentModel,
} from "@ontomato/contracts/model-settings";
import {
  runtimeModelDiscoveryRequestSchema,
  runtimeModelDiscoveryResponseSchema,
  runtimeModelTestRequestSchema,
  runtimeModelTestResponseSchema,
} from "@ontomato/contracts/runtime-model-test";
import { runtimeJsonObjectSchema, type RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { FormFieldError, PanelFormOption } from "@ontomato/contracts/form-fields";
import { DATA_QUERY_GATEWAY } from "@ontomato/contracts/panel-client-requests";
import { panelFormTargetSchema } from "@ontomato/contracts/panel-manifest";
import {
  panelFormSaveInputSchema,
  panelFormValuesSchema,
  type PanelFormDescription,
  type PanelFormField,
  type PanelFormRequest,
  type PanelRecord,
} from "@ontomato/contracts/panel-projection";
import {
  ADD_MODEL_ENTRY,
  DELETE_MODEL_CONNECTION,
  DELETE_MODEL_ENTRY,
  DISCOVER_MODEL_CONNECTION,
  MODEL_CONNECTION,
  MODEL_ENTRY,
  MODEL_OPTION,
  MODEL_USAGE,
  PAUSE_VECTOR_REBUILD,
  REBUILD_VECTORS,
  TEST_MODEL_CONNECTION,
} from "@ontomato/contracts/platform-object-types";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";
import { requireFormFieldNames } from "../../utils/form-field-names";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";
import {
  affected,
  ownerEnvelopeSchema,
  ownerWriteFailure,
  type DataQueryOperationHost,
} from "../product-panels/data-query-operations";
import { readViaJava, type JavaPanelRead } from "../product-panels/java-panel-reads";
import { ownerFactsRegistration, ownerReadRegistration, readyPayload, type RegisteredDataReadContext, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { operationHost } from "../product-panels/operation-host";
import type {
  PanelImpactInspector,
  PanelOperationActor,
  PanelOperationHost,
  PanelOperationTarget,
  PanelReadServerOperation,
  PanelRecordTarget,
  PanelServerOperation,
  SinglePanelOperationOutcome,
} from "../product-panels/server-operations";

/*
 * Domain model settings owner for the two platform-admin built-in panels (`model-connections` and `model-usage`).
 * Java's `ModelSettingsController` and `BusinessConfigController` authorize settings reads, writes, discovery, and tests.
 */

const DOMAIN_KEY = "domain";
const SAVE_CONNECTION_OP = `${MODEL_CONNECTION}.save`;
const SAVE_MODEL_OP = `${MODEL_ENTRY}.save`;
const SAVE_USAGE_OP = `${MODEL_USAGE}.save`;
const BACKGROUND_TASK_KINDS = ["quality", "describe", "explain", "metric"] as const;
type BackgroundTaskKind = (typeof BACKGROUND_TASK_KINDS)[number];
const FOLLOW_DOMAIN_DEFAULT = "@default";
const NO_MODEL_SELECTED = "@none";

function isBackgroundTaskKind(kind: string): kind is BackgroundTaskKind {
  return (BACKGROUND_TASK_KINDS as readonly string[]).includes(kind);
}

function ontologyAgentDisplayName(agent: OntologyAgentModel, locale?: string): string {
  if (isBackgroundTaskKind(agent.kind)) {
    return tForLocale(locale, `panels.modelSettings.usage.tasks.${agent.kind}.label`);
  }
  if (agent.kind === "retrieval") {
    return tForLocale(locale, "panels.agentDefinition.retrievalName");
  }
  return agent.name;
}

function decodeOptionalModelSelection(value: unknown): unknown {
  return value === null || value === undefined || value === "" || value === NO_MODEL_SELECTED ? null : value;
}

/** Per-provider UI labels and default base URL placeholders. Validation rules live in `@ontomato/contracts/model-settings`. */
export const PROVIDER_SPECS: Record<ModelProvider, {
  labelKey: string;
  apiBasePlaceholder: string;
}> = {
  openai: { labelKey: "panels.modelSettings.providers.openai", apiBasePlaceholder: "https://api.openai.com/v1" },
  azure: { labelKey: "panels.modelSettings.providers.azure", apiBasePlaceholder: "https://<resource>.openai.azure.com" },
  bigmodel: { labelKey: "panels.modelSettings.providers.bigmodel", apiBasePlaceholder: "https://open.bigmodel.cn/api/paas/v4" },
  volcengine: { labelKey: "panels.modelSettings.providers.volcengine", apiBasePlaceholder: "https://ark.cn-beijing.volces.com/api/v3" },
  deepseek: { labelKey: "panels.modelSettings.providers.deepseek", apiBasePlaceholder: "https://api.deepseek.com" },
  dashscope: { labelKey: "panels.modelSettings.providers.dashscope", apiBasePlaceholder: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  moonshot: { labelKey: "panels.modelSettings.providers.moonshot", apiBasePlaceholder: "https://api.moonshot.cn/v1" },
  custom_openai: { labelKey: "panels.modelSettings.providers.custom_openai", apiBasePlaceholder: "https://api.example.com/v1" },
  anthropic: { labelKey: "panels.modelSettings.providers.anthropic", apiBasePlaceholder: "https://api.anthropic.com" },
  gemini: { labelKey: "panels.modelSettings.providers.gemini", apiBasePlaceholder: "https://generativelanguage.googleapis.com/v1beta" },
};

const nullable = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform((value) => value ?? null);
const rebuildProgress = { total: z.number().int().nonnegative(), done: z.number().int().nonnegative() };
const vectorRebuildFailureSchema = z.object({
  phase: z.enum(["CLEAR", "READ", "EMBED", "SAVE"]),
  itemType: nullable(z.enum(["KNOWLEDGE", "EXAMPLE", "SPLIT_EXAMPLE", "ACTION", "METRIC_VIEW", "RESOURCE"])),
  itemId: nullable(z.string()),
  reason: z.string(),
});
export const vectorRebuildStatusSchema = z.union([
  z.object({
    configured: z.literal(false),
    state: nullable(z.null()),
    total: nullable(z.null()),
    done: nullable(z.null()),
    error: nullable(z.null()),
  }),
  z.object({ ...rebuildProgress, configured: z.literal(true), state: z.literal("FAILED"), error: vectorRebuildFailureSchema }),
  z.object({
    ...rebuildProgress,
    configured: z.literal(true),
    state: z.enum(["READY", "PENDING", "RUNNING", "PAUSING", "PAUSED", "INTERRUPTED"]),
    error: z.null().optional().transform(() => null),
  }),
]);
export type VectorRebuildStatus = z.output<typeof vectorRebuildStatusSchema>;

const headerRowSchema = z.object({ name: z.string(), value: z.string() }).strict();
const connectionFormValuesSchema = z.object({
  name: z.string(),
  provider: modelProviderSchema,
  apiBase: z.string().optional(),
  apiKey: z.string(),
}).strict();
const connectionEditFormValuesSchema = connectionFormValuesSchema.partial({ apiKey: true });
type ConnectionFormValues = z.infer<typeof connectionFormValuesSchema>;

const DIRECTORY_WIRE = "@directory";
const directoryValueFields = ["capabilities", "reasoningWire", "reasoningLevels"] as const;
const directoryValuesSchema = z.object({
  capabilities: z.array(modelCapabilitySchema),
  reasoningWire: z.string(),
  reasoningLevels: z.array(reasoningLevelSchema),
}).strict();

const modelFormValuesSchema = z.object({
  name: z.string(),
  model: z.string(),
  type: z.enum(["chat", "embedding"]),
  contextWindow: z.number().nullable().optional(),
  maxOutputTokens: z.number().nullable().optional(),
  capabilities: z.array(modelCapabilitySchema).nullish(),
  reasoningWire: z.string().nullish(),
  reasoningLevels: z.array(reasoningLevelSchema).nullish(),
  extraHeaders: z.array(headerRowSchema).optional(),
  additionalRequestParameters: z.string().optional(),
  modelMatch: z.string().optional(),
  reasoningPreview: z.string().optional(),
  directoryValues: directoryValuesSchema.optional(),
  directoryOverrides: z.array(z.enum(directoryValueFields)).optional(),
  temperature: z.number().nullable().optional(),
  topP: z.number().nullable().optional(),
  dimensions: z.number().nullable().optional(),
  timeoutSeconds: z.number().nullable().optional(),
  maxRetries: z.number().nullable().optional(),
}).strict();
type ModelFormValues = z.infer<typeof modelFormValuesSchema>;

const usageFormValuesSchema = z.object({
  defaultModel: z.string().nullable().optional(),
  defaultReasoningLevel: reasoningSelectionSchema.nullable().optional(),
  embeddingModel: z.string().nullable().optional(),
  taskModels: z.record(z.string().min(1)).optional(),
  taskReasoningLevels: z.record(reasoningSelectionSchema.nullable()).optional(),
}).strict();

const saveInputSchema = panelFormSaveInputSchema.omit({ revision: true }).strict();
const emptyInputSchema = z.object({}).strict();
const savedKeySchema = z.object({ id: z.string().min(1) }).strict();

const connectionTargetSchema = z.object({
  kind: z.literal("object"),
  objectType: z.literal(MODEL_CONNECTION),
  primaryKey: modelConnectionNameSchema,
}).strict();
const connectionSaveTargetSchema = z.discriminatedUnion("kind", [connectionTargetSchema, panelFormTargetSchema.options[1]]);
const modelTargetSchema = z.object({
  kind: z.literal("object"),
  objectType: z.literal(MODEL_ENTRY),
  primaryKey: modelNameSchema,
}).strict();
const usageTargetSchema = z.object({
  kind: z.literal("object"),
  objectType: z.literal(MODEL_USAGE),
  primaryKey: z.literal(DOMAIN_KEY),
}).strict();

const discoverInputSchema = z.object({
  draft: panelFormValuesSchema,
  parameters: runtimeJsonObjectSchema.optional(),
}).strict();
const draftTestInputSchema = z.object({
  draft: panelFormValuesSchema,
  parameters: z.object({
    modelName: modelNameSchema,
    prompt: z.string().optional(),
  }).strict(),
}).strict();
const rowTestInputSchema = z.object({
  modelName: modelNameSchema,
  prompt: z.string().optional(),
}).strict();
const testInputSchema = z.union([draftTestInputSchema, rowTestInputSchema]);

async function requestOwnerEnvelope(
  host: DataQueryOperationHost,
  path: string,
  body?: unknown,
  method?: "GET" | "POST" | "PUT",
) {
  const init = body === undefined
    ? { method: method ?? "GET" }
    : { method: method ?? "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const response = await host.request(`${DATA_QUERY_GATEWAY}${path}`, init);
  const envelope = ownerEnvelopeSchema.parse(await response.json());
  const { status } = response;
  if (status === 401 || status === 403) {
    const code = typeof envelope.code === "string" ? envelope.code : (status === 401 ? "UNAUTHENTICATED" : "FORBIDDEN");
    throw new HttpError(status, envelope.message ?? `Owner request failed: ${path}`, code);
  }
  return { status, envelope };
}

async function ownerData<T>(
  host: DataQueryOperationHost,
  path: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  body?: unknown,
): Promise<T> {
  const { status, envelope } = await requestOwnerEnvelope(host, path, body);
  if (!envelope.success) {
    const failure = ownerWriteFailure(envelope, "MODEL_SETTINGS_UNAVAILABLE", `Owner request failed: ${path}`);
    throw new HttpError(status >= 400 ? status : 422, failure.message, failure.code);
  }
  return schema.parse(envelope.data);
}

async function ownerWrite(
  host: DataQueryOperationHost,
  path: string,
  body: unknown,
  failureCode: string,
  fallbackMessage: string,
): Promise<{ ok: true; data: unknown } | { ok: false; outcome: Extract<SinglePanelOperationOutcome, { kind: "refusal" | "failure" }> }> {
  const { envelope } = await requestOwnerEnvelope(host, path, body);
  if (!envelope.success) return { ok: false, outcome: ownerWriteFailure(envelope, failureCode, fallbackMessage) };
  return { ok: true, data: envelope.data };
}

async function readSettings(host: DataQueryOperationHost): Promise<ModelSettingsData> {
  return ownerData(host, "/model-settings", modelSettingsSchema);
}

async function saveSettings(
  host: DataQueryOperationHost,
  write: ModelSettingsWrite,
): Promise<{ ok: true; data: ModelSettingsData } | { ok: false; outcome: Extract<SinglePanelOperationOutcome, { kind: "refusal" | "failure" }> }> {
  const result = await ownerWrite(host, "/model-settings/save", write, "MODEL_SETTINGS_SAVE_FAILED", "Unable to save model settings");
  if (!result.ok) return result;
  return { ok: true, data: modelSettingsSchema.parse(result.data) };
}

async function readOntologyAgents(host: DataQueryOperationHost): Promise<OntologyAgentModel[]> {
  return (await ownerData(host, "/ontology/ai/agent-models", ontologyAgentModelsSchema)).agents;
}

async function saveOntologyAgentModel(
  host: DataQueryOperationHost,
  agentId: string,
  modelSelection: ModelSelection,
): Promise<{ ok: true; data: OntologyAgentModel } | { ok: false; outcome: Extract<SinglePanelOperationOutcome, { kind: "refusal" | "failure" }> }> {
  const body = ontologyAgentModelWriteSchema.parse({ modelSelection });
  const { envelope } = await requestOwnerEnvelope(
    host,
    `/ontology/ai/agent-models/${encodeURIComponent(agentId)}`,
    body,
    "PUT",
  );
  if (!envelope.success) {
    return { ok: false, outcome: ownerWriteFailure(envelope, "MODEL_SETTINGS_SAVE_FAILED", "Unable to save task model selection") };
  }
  return { ok: true, data: ontologyAgentModelSchema.parse(envelope.data) };
}

async function readVectorRebuild(host: DataQueryOperationHost): Promise<VectorRebuildStatus> {
  return ownerData(host, "/businessConfig/vectorRebuildStatus", vectorRebuildStatusSchema);
}

function issueCode(issue: z.ZodIssue): FormFieldError["code"] {
  if (
    issue.code === z.ZodIssueCode.invalid_enum_value
    || issue.code === z.ZodIssueCode.invalid_literal
    || issue.code === z.ZodIssueCode.invalid_union_discriminator
  ) {
    return "invalid_option";
  }
  if (issue.code === z.ZodIssueCode.invalid_type) {
    if (issue.received === "undefined" || issue.received === "null") return "required";
    if (issue.expected === "number") return "invalid_number";
    if (issue.expected === "array") return "invalid_array";
    if (issue.expected === "object") return "invalid_object";
  }
  if (issue.code === z.ZodIssueCode.too_small && issue.type === "string" && issue.minimum === 1) return "required";
  if ((issue.code === z.ZodIssueCode.too_small || issue.code === z.ZodIssueCode.too_big) && issue.type === "number") {
    return "invalid_number";
  }
  if (issue.code === z.ZodIssueCode.too_big && issue.type === "string") return "value_too_long";
  return "invalid_format";
}

function mapZodIssues(
  issues: readonly z.ZodIssue[],
  fieldFor: (path: readonly (string | number)[]) => string = (path) => `/${path.join("/")}`,
): FormFieldError[] {
  return issues.map((issue) => ({
    field: fieldFor(issue.path),
    code: issueCode(issue),
    message: issue.message,
  }));
}

function parseExtraHeaders(rawHeaders: unknown, locale?: string): {
  extraHeaders?: Record<string, string>;
  headerIndexByName: Map<string, number>;
  errors: FormFieldError[];
} {
  const headerIndexByName = new Map<string, number>();
  if (rawHeaders === undefined) return { headerIndexByName, errors: [] };
  const rows = z.array(headerRowSchema).safeParse(rawHeaders);
  if (!rows.success) {
    return {
      headerIndexByName,
      errors: mapZodIssues(rows.error.issues, (path) => `/extraHeaders${path.length ? `/${path.join("/")}` : ""}`),
    };
  }
  const errors: FormFieldError[] = [];
  const extraHeaders: Record<string, string> = {};
  for (let i = 0; i < rows.data.length; i++) {
    const row = rows.data[i]!;
    const headerName = row.name.trim();
    if (!headerName) {
      if (row.value.trim()) {
        errors.push({ field: `/extraHeaders/${i}/name`, code: "required", message: tForLocale(locale, "panels.modelSettings.errors.headerNameRequired") });
      }
      continue;
    }
    if (headerIndexByName.has(headerName)) {
      errors.push({ field: `/extraHeaders/${i}/name`, code: "already_exists", message: tForLocale(locale, "panels.modelSettings.errors.headerDuplicate", { name: headerName }) });
      continue;
    }
    headerIndexByName.set(headerName, i);
    extraHeaders[headerName] = row.value;
  }
  return {
    ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
    headerIndexByName,
    errors,
  };
}

function providerLabel(provider: ModelProvider, locale?: string): string {
  return tForLocale(locale, PROVIDER_SPECS[provider].labelKey);
}

function modelsForConnection(settings: ModelSettingsData, connectionName: string): [string, ModelEntry][] {
  return Object.entries(settings.models).filter(([, entry]) => entry.connection === connectionName);
}

function toConnectionFormValues(name: string, connection: ModelConnection): ConnectionFormValues {
  return {
    name,
    provider: connection.provider,
    apiBase: connection.apiBase ?? "",
    apiKey: "",
  };
}

function connectionDraftApiKey(value: unknown, saved: ModelConnection | undefined): unknown {
  return saved && (value === "" || value === undefined) ? saved.apiKey : value;
}

function parseConnectionDraft(
  raw: Record<string, unknown>,
  creating: boolean,
  existingName: string | null,
  settings: ModelSettingsData,
  locale?: string,
): {
  values: Record<string, unknown>;
  connectionName: string;
  connection?: ModelConnectionWrite;
  errors: FormFieldError[];
} {
  const values: Record<string, unknown> = creating ? raw : { ...raw, name: existingName! };
  const errors: FormFieldError[] = [];

  let connectionName = existingName ?? "";
  if (creating) {
    const parsedName = modelConnectionNameSchema.safeParse(values.name);
    if (!parsedName.success) {
      errors.push(...mapZodIssues(parsedName.error.issues, () => "/name"));
    } else if (Object.hasOwn(settings.connections, parsedName.data)) {
      errors.push({
        field: "/name",
        code: "already_exists",
        message: tForLocale(locale, "panels.modelSettings.errors.connectionNameTaken", { name: parsedName.data }),
      });
    } else {
      connectionName = parsedName.data;
    }
  }

  const apiBase = values.apiBase === "" || values.apiBase === null || values.apiBase === undefined
    ? undefined
    : values.apiBase;
  const parsed = modelConnectionWriteSchema.safeParse({
    provider: values.provider,
    ...(apiBase !== undefined ? { apiBase } : {}),
    apiKey: connectionDraftApiKey(values.apiKey, existingName === null ? undefined : settings.connections[existingName]),
  });
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path.length > 0 ? `/${issue.path.join("/")}` : "/apiKey";
      const code = issue.code === z.ZodIssueCode.custom && issue.path[0] === "apiBase" && apiBase === undefined
        ? "required"
        : issueCode(issue);
      errors.push({ field, code, message: issue.message });
    }
  }

  if (!creating && existingName && parsed.success && !supportsEmbeddings(parsed.data.provider)) {
    const hasEmbedding = modelsForConnection(settings, existingName).some(([, entry]) => entry.type === "embedding");
    if (hasEmbedding) {
      errors.push({ field: "/provider", code: "invalid_option", message: tForLocale(locale, "panels.modelSettings.errors.providerNoEmbeddings") });
    }
  }

  return {
    values,
    connectionName,
    ...(errors.length === 0 && parsed.success ? { connection: parsed.data } : {}),
    errors,
  };
}

function buildConnectionForm(
  creating: boolean,
  existingName: string | null,
  settings: ModelSettingsData,
  inputs: Pick<PanelFormRequest, "values">,
  locale?: string,
): PanelFormDescription {
  const baseValues: ConnectionFormValues = creating
    ? { name: "", provider: "openai", apiBase: "", apiKey: "" }
    : toConnectionFormValues(existingName!, settings.connections[existingName!]!);
  const merged = { ...baseValues, ...(inputs.values ?? {}) };
  const evaluated = parseConnectionDraft(merged, creating, existingName, settings, locale);
  const parsedProvider = modelProviderSchema.safeParse(evaluated.values.provider);
  const apiBaseRequired = parsedProvider.success ? requiresApiBase(parsedProvider.data) : false;
  const apiBasePlaceholder = parsedProvider.success ? PROVIDER_SPECS[parsedProvider.data].apiBasePlaceholder : undefined;
  const hasExistingEmbedding = !creating
    && existingName !== null
    && modelsForConnection(settings, existingName).some(([, entry]) => entry.type === "embedding");
  const embeddingProviderMismatch = hasExistingEmbedding
    && parsedProvider.success
    && !supportsEmbeddings(parsedProvider.data);
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);

  const fields: PanelFormField[] = [
    {
      path: "/name",
      label: t("panels.modelSettings.fields.connectionName"),
      help: t("panels.modelSettings.fields.connectionNameHelp"),
      required: true,
      readOnly: !creating,
      valueSchema: cachedZodToRuntimeJsonSchema(modelConnectionNameSchema),
      control: { kind: "text", placeholder: "openai-main" },
    },
    {
      path: "/provider",
      label: t("panels.modelSettings.fields.provider"),
      help: t("panels.modelSettings.fields.providerHelp"),
      ...(embeddingProviderMismatch
        ? { warning: t("panels.modelSettings.errors.providerNoEmbeddings") }
        : {}),
      required: true,
      readOnly: false,
      refreshOnChange: true,
      valueSchema: cachedZodToRuntimeJsonSchema(modelProviderSchema),
      control: {
        kind: "select",
        options: modelProviderSchema.options.map((value) => ({
          value,
          label: providerLabel(value, locale),
          description: null,
          disabled: false,
          disabledReason: null,
        })),
      },
    },
    {
      path: "/apiBase",
      label: t("panels.modelSettings.fields.apiBase"),
      help: apiBaseRequired
        ? t("panels.modelSettings.fields.apiBaseHelpRequired")
        : t("panels.modelSettings.fields.apiBaseHelpOptional"),
      required: apiBaseRequired,
      readOnly: false,
      fullWidth: true,
      valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
      control: { kind: "text", ...(apiBasePlaceholder ? { placeholder: apiBasePlaceholder } : {}) },
    },
    {
      path: "/apiKey",
      label: t("panels.modelSettings.fields.apiKey"),
      help: creating
        ? t("panels.modelSettings.fields.apiKeyHelpCreate")
        : t("panels.modelSettings.fields.apiKeyHelpEdit"),
      required: creating,
      readOnly: false,
      fullWidth: true,
      valueSchema: cachedZodToRuntimeJsonSchema(creating ? z.string().min(1) : z.string()),
      control: { kind: "text", secret: true, placeholder: "sk-..." },
    },

  ];

  // Report errors only once the user has started editing (or on existing invalid values).
  const errors = inputs.values ? evaluated.errors : [];
  return {
    values: evaluated.values as Record<string, RuntimeJsonValue>,
    fields,
    errors,
    save: {
      method: "POST",
      path: "/api/data-query/model-settings/save",
      bodySchema: cachedZodToRuntimeJsonSchema(creating ? connectionFormValuesSchema : connectionEditFormValuesSchema),
    },
  };
}

function toModelFormValues(name: string, entry: ModelEntry): ModelFormValues {
  return {
    name,
    model: entry.model,
    type: entry.type,
    contextWindow: entry.contextWindow ?? null,
    maxOutputTokens: entry.maxOutputTokens ?? null,
    capabilities: entry.type === "chat" ? entry.overrides?.capabilities ?? null : null,
    reasoningWire: entry.type === "chat" ? entry.overrides?.reasoningWire ?? null : null,
    reasoningLevels: entry.type === "chat" ? entry.overrides?.reasoningLevels ?? null : null,
    extraHeaders: Object.entries(entry.extraHeaders ?? {}).map(([headerName, value]) => ({ name: headerName, value })),
    additionalRequestParameters: entry.additionalRequestParameters ? JSON.stringify(entry.additionalRequestParameters, null, 2) : "",
    temperature: entry.temperature ?? null,
    topP: entry.topP ?? null,
    dimensions: entry.type === "embedding" ? entry.dimensions : null,
    timeoutSeconds: entry.timeoutSeconds ?? null,
    maxRetries: entry.maxRetries ?? null,
  };
}

function directoryValues(description: ModelDescription | undefined): z.infer<typeof directoryValuesSchema> {
  return {
    capabilities: description?.directoryCapabilities ?? [],
    reasoningWire: description?.directoryWire?.ref ?? DIRECTORY_WIRE,
    reasoningLevels: description?.directoryReasoningLevels ?? [],
  };
}

function sameDirectoryValue(value: unknown, baseline: unknown): boolean {
  if (Array.isArray(value) && Array.isArray(baseline))
    return value.length === baseline.length && baseline.every(item => value.includes(item));
  return value === baseline;
}

function normalizeDraftDirectoryValues(raw: Record<string, unknown>, changedField?: string | null): Record<string, unknown> {
  const previous = directoryValuesSchema.optional().parse(raw.directoryValues);
  if (!previous) return raw;
  const priorOverrides = z.array(z.enum(directoryValueFields)).optional().parse(raw.directoryOverrides);
  return { ...raw, ...Object.fromEntries(directoryValueFields
    .filter(field => sameDirectoryValue(raw[field], previous[field])
      && (changedField === `/${field}` || !priorOverrides?.includes(field)))
    .map(field => [field, null])) };
}

async function normalizeSavedOverrides(
  host: PanelOperationHost, target: { kind: "connection" | "model"; name: string }, entry: ModelEntry,
): Promise<ModelEntry> {
  if (entry.type !== "chat" || !entry.overrides) return entry;
  const { owner, credentials } = host.executor;
  const { results } = await readViaJava(owner, [{
    source: { kind: "direct" },
    call: { type: MODEL_CONNECTION, name: "describe", parameters: { target, model: entry } },
  }], credentials);
  const { description } = modelDescriptionResponseSchema.parse(readyPayload(results[0]!).payload);
  const baseline = directoryValues(description);
  const overrides = Object.fromEntries(Object.entries(entry.overrides)
    .filter(([key, value]) => !sameDirectoryValue(value, baseline[key as keyof ModelOverrides])));
  const { overrides: _overrides, ...model } = entry;
  return Object.keys(overrides).length ? { ...model, overrides } : model;
}

function parseModelEntryDraft(raw: Record<string, unknown>, connectionName: string, locale?: string) {
  const defined = (value: unknown) => value !== null && value !== undefined;
  const errors: FormFieldError[] = [];
  const headers = parseExtraHeaders(raw.extraHeaders, locale);
  errors.push(...headers.errors);
  let additionalRequestParameters: RuntimeJsonValue | undefined;
  const requestParameters = z.string().optional().safeParse(raw.additionalRequestParameters);
  if (!requestParameters.success) {
    errors.push(...mapZodIssues(requestParameters.error.issues, () => "/additionalRequestParameters"));
  } else if (requestParameters.data?.trim()) {
    try {
      additionalRequestParameters = JSON.parse(requestParameters.data);
    } catch (error) {
      errors.push({ field: "/additionalRequestParameters", code: "invalid_format", message: (error as SyntaxError).message });
    }
  }
  const overrides = {
    ...(defined(raw.capabilities) && { capabilities: raw.capabilities }),
    ...(defined(raw.reasoningWire) && raw.reasoningWire !== DIRECTORY_WIRE && { reasoningWire: raw.reasoningWire }),
    ...(defined(raw.reasoningLevels) && { reasoningLevels: raw.reasoningLevels }),
  };
  const common = {
    connection: connectionName,
    model: raw.model,
    ...(headers.extraHeaders && { extraHeaders: headers.extraHeaders }),
    ...(additionalRequestParameters !== undefined && { additionalRequestParameters }),
    ...(defined(raw.timeoutSeconds) ? { timeoutSeconds: raw.timeoutSeconds } : {}),
    ...(defined(raw.maxRetries) ? { maxRetries: raw.maxRetries } : {}),
  };
  const candidate = raw.type === "embedding"
    ? {
      ...common,
      type: raw.type,
      dimensions: raw.dimensions === null ? undefined : raw.dimensions,
    }
    : {
      ...common,
      type: raw.type,
      ...(defined(raw.contextWindow) ? { contextWindow: raw.contextWindow } : {}),
      ...(defined(raw.maxOutputTokens) ? { maxOutputTokens: raw.maxOutputTokens } : {}),
      ...(Object.keys(overrides).length && { overrides }),
      ...(defined(raw.temperature) ? { temperature: raw.temperature } : {}),
      ...(defined(raw.topP) ? { topP: raw.topP } : {}),
    };

  const parsedEntry = modelEntrySchema.safeParse(candidate);
  if (!parsedEntry.success) {
    errors.push(...mapZodIssues(parsedEntry.error.issues, (path) => {
      const [first, second] = path;
      if (first === "extraHeaders" && typeof second === "string")
        return `/extraHeaders/${headers.headerIndexByName.get(second)}/value`;
      if (first === "overrides") return `/${second}`;
      return `/${path.length ? path.join("/") : "type"}`;
    }));
  }

  return { parsedEntry, errors };
}

function parseModelDraft(
  raw: Record<string, unknown>,
  connectionName: string,
  existingModelName: string | null,
  settings: ModelSettingsData,
  locale?: string,
): {
  values: Record<string, unknown>;
  modelName: string;
  entry?: ModelEntry;
  errors: FormFieldError[];
} {
  const errors: FormFieldError[] = [];
  const parsedName = modelNameSchema.safeParse(raw.name);
  let modelName = "";
  if (!parsedName.success) {
    errors.push(...mapZodIssues(parsedName.error.issues, () => "/name"));
  } else if (parsedName.data !== existingModelName && Object.hasOwn(settings.models, parsedName.data)) {
    errors.push({
      field: "/name",
      code: "already_exists",
      message: tForLocale(locale, "panels.modelSettings.errors.modelNameTaken", { name: parsedName.data }),
    });
  } else {
    modelName = parsedName.data;
  }

  const { parsedEntry, errors: entryErrors } = parseModelEntryDraft(raw, connectionName, locale);
  errors.push(...entryErrors);

  if (parsedEntry.success && modelName) {
    const check = modelSettingsWriteSchema.safeParse({
      connections: settings.connections,
      models: { [modelName]: parsedEntry.data },
      defaultModel: null,
      embeddingModel: null,
    });
    if (!check.success) {
      for (const issue of check.error.issues) {
        if (issue.path[0] === "models" && issue.path[1] === modelName && issue.path.length > 2) {
          const rest = issue.path.slice(2);
          errors.push({
            field: `/${rest.join("/")}`,
            code: rest[0] === "type" ? "invalid_option" : issueCode(issue),
            message: issue.message,
          });
        }
      }
    }
  }

  return {
    values: raw,
    modelName,
    ...(errors.length === 0 && parsedEntry.success ? { entry: parsedEntry.data } : {}),
    errors,
  };
}

function buildModelForm(
  connectionName: string,
  existingModelName: string | null,
  settings: ModelSettingsData,
  inputs: { values?: PanelFormRequest["values"]; changedField?: string | null },
  locale?: string,
  described?: ModelDescriptionResponse,
): PanelFormDescription {
  const connection = settings.connections[connectionName];
  if (!connection) throw new HttpError(404, `Connection '${connectionName}' not found`, "NOT_FOUND");
  const creating = existingModelName === null;
  const baseValues: ModelFormValues = creating
    ? {
      name: "",
      model: "",
      type: "chat",
      contextWindow: null,
      maxOutputTokens: null,
      capabilities: null,
      reasoningWire: null,
      reasoningLevels: null,
      extraHeaders: [],
      additionalRequestParameters: "",
      temperature: null,
      topP: null,
      dimensions: null,
      timeoutSeconds: null,
      maxRetries: null,
    }
    : toModelFormValues(existingModelName, settings.models[existingModelName]!);

  const merged = { ...baseValues, ...normalizeDraftDirectoryValues(inputs.values ?? {}, inputs.changedField) };
  const evaluated = parseModelDraft(merged, connectionName, existingModelName, settings, locale);
  const embeddingAllowed = supportsEmbeddings(connection.provider);
  const isEmbedding = evaluated.values.type === "embedding";
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);

  const directory = described?.description ?? (existingModelName !== null ? settings.descriptions?.[existingModelName] : undefined);
  const baseline = directoryValues(directory);
  const draftValues = evaluated.values as PanelFormDescription["values"];
  const current = {
    capabilities: draftValues.capabilities ?? baseline.capabilities,
    reasoningWire: draftValues.reasoningWire ?? baseline.reasoningWire,
    reasoningLevels: draftValues.reasoningLevels ?? baseline.reasoningLevels,
  };
  const overridden = directoryValueFields.filter(field => draftValues[field] != null && draftValues[field] !== DIRECTORY_WIRE);
  const followDirectory = t("panels.modelSettings.followDirectory");
  const directoryHelp = (field: typeof directoryValueFields[number], values: string) =>
    overridden.includes(field) ? t("panels.modelSettings.directoryBaseline", { values }) : followDirectory;
  const directoryProvider = modelProviderSchema.safeParse(directory?.providerId);
  const directoryWireLabel = directory?.directoryWire?.fields.length
    ? [
      directoryProvider.success ? providerLabel(directoryProvider.data, locale) : directory?.providerId,
      directory.directoryWire.fields.join(", "),
    ].filter(Boolean).join(" · ")
    : followDirectory;
  const options = (values: readonly string[], label: (value: string) => string): PanelFormOption[] =>
    values.map(value => ({ value, label: label(value), description: null, disabled: false, disabledReason: null }));
  const reasoningOptions = options(reasoningLevelSchema.options, value => t(`panels.modelSettings.reasoning.${value}`));
  const showReasoning = !isEmbedding && directory?.capabilities.includes("reasoning");
  const previewText = described?.preview.map(row => [
    `${row.endpoint} · ${row.selected ? t(`panels.modelSettings.reasoning.${row.selected}`) : "—"} → ${row.actual ? t(`panels.modelSettings.reasoning.${row.actual}`) : "—"}`,
    ...(row.max_tokens != null ? [t("panels.modelSettings.preview.limit", { n: row.max_tokens })] : []),
    row.error ?? (Object.keys(row.before ?? {}).length || Object.keys(row.after ?? {}).length
      ? JSON.stringify({ before: row.before, after: row.after }, null, 2)
      : t("panels.modelSettings.preview.omit")),
  ].join("\n")).join("\n\n") ?? "";
  const fields: PanelFormField[] = [
    {
      path: "/type",
      label: t("panels.modelSettings.fields.modelType"),
      required: true,
      readOnly: false,
      refreshOnChange: true,
      fullWidth: true,
      valueSchema: cachedZodToRuntimeJsonSchema(z.enum(["chat", "embedding"])),
      control: {
        kind: "select",
        presentation: "radio",
        options: [
          { value: "chat", label: t("panels.modelSettings.types.chat"), description: null, disabled: false, disabledReason: null },
          {
            value: "embedding",
            label: t("panels.modelSettings.types.embedding"),
            description: null,
            disabled: !embeddingAllowed,
            disabledReason: embeddingAllowed ? null : t("panels.modelSettings.errors.providerNoEmbeddings"),
          },
        ],
      },
    },
    {
      path: "/name",
      label: t("panels.modelSettings.fields.modelName"),
      help: t("panels.modelSettings.fields.modelNameHelp"),
      required: true,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(modelNameSchema),
      control: { kind: "text", placeholder: "gpt-4o" },
    },
    {
      path: "/model",
      refreshOnChange: true,
      label: t("panels.modelSettings.fields.upstreamModel"),
      help: t("panels.modelSettings.fields.upstreamModelHelp"),
      required: true,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(z.string().trim().min(1)),
      control: { kind: "text", placeholder: "gpt-4o" },
    },
    {
      path: "/modelMatch",
      ...(!showReasoning && directory?.wireError && { warning: directory.wireError }),
      label: t("panels.modelSettings.fields.modelMatch"),
      readOnly: true,
      required: false,
      fullWidth: true,
      valueSchema: { type: "string" },
      control: { kind: "text" },
    },
    ...(!isEmbedding ? [{
      path: "/capabilities",
      label: t("panels.modelSettings.fields.capabilities"),
      help: directoryHelp("capabilities", baseline.capabilities.map(value =>
        `${MODEL_CAPABILITY_ICONS[value]} ${t(`panels.modelSettings.capability.${value}`)}`).join(", ") || "—"),
      readOnly: false,
      required: false,
      fullWidth: true,
      section: "capabilities",
      refreshOnChange: true,
      valueSchema: cachedZodToRuntimeJsonSchema(z.array(modelCapabilitySchema).nullable()),
      control: {
        kind: "select" as const, multiple: true, collapseTags: false,
        placeholder: overridden.includes("capabilities") ? "—" : followDirectory,
        options: modelCapabilitySchema.options.map(value => ({
          value, label: `${MODEL_CAPABILITY_ICONS[value]} ${t(`panels.modelSettings.capability.${value}`)}`,
          description: t(`panels.modelSettings.capability.${value}.help`), disabled: false, disabledReason: null,
        })),
      },
    }] : []),
    ...(isEmbedding
      ? [{
        path: "/dimensions",
        label: t("panels.modelSettings.fields.dimensions"),
        help: t("panels.modelSettings.fields.dimensionsHelp"),
        section: "parameters",
          required: true,
        readOnly: false,
        fullWidth: true,
        valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().positive()),
        control: { kind: "number" as const, presentation: "stepper" as const, min: 1, precision: 0 },
      }]
      : [
        {
          path: "/contextWindow",
          label: t("panels.modelSettings.fields.contextWindow"),
          help: t("panels.modelSettings.fields.contextWindowHelp", { defaultWindow: DEFAULT_CHAT_CONTEXT_WINDOW.toLocaleString() }),
          section: "parameters",
      required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().positive().nullable()),
          control: { kind: "number" as const, presentation: "stepper" as const, placeholder: String(DEFAULT_CHAT_CONTEXT_WINDOW), min: 1, precision: 0 },
        },
        {
          path: "/maxOutputTokens",
          refreshOnChange: true,
          label: t("panels.modelSettings.fields.maxOutputTokens"),
          help: t("panels.modelSettings.fields.maxOutputTokensHelp"),
          section: "parameters",
      required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().positive().nullable()),
          control: { kind: "number" as const, presentation: "stepper" as const, placeholder: t("panels.modelSettings.upstreamDefault"), min: 1, precision: 0 },
        },
        {
          path: "/temperature",
          label: t("panels.modelSettings.fields.temperature"),
          help: t("panels.modelSettings.fields.temperatureHelp"),
          section: "parameters",
      required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.number().min(0).max(2).nullable()),
          control: { kind: "number" as const, presentation: "stepper" as const, placeholder: t("panels.modelSettings.upstreamDefault"), min: 0, max: 2, step: 0.1 },
        },
        {
          path: "/topP",
          label: t("panels.modelSettings.fields.topP"),
          help: t("panels.modelSettings.fields.topPHelp"),
          section: "parameters",
      required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.number().min(0).max(1).nullable()),
          control: { kind: "number" as const, presentation: "stepper" as const, placeholder: t("panels.modelSettings.upstreamDefault"), min: 0, max: 1, step: 0.1 },
        },
      ]),
    {
      path: "/timeoutSeconds",
      label: t("panels.modelSettings.fields.timeoutSeconds"),
      help: t("panels.modelSettings.fields.timeoutSecondsHelp", { seconds: DEFAULT_MODEL_TIMEOUT_SECONDS }),
      section: "parameters",
      required: false,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().positive().nullable()),
      control: { kind: "number", presentation: "stepper", placeholder: String(DEFAULT_MODEL_TIMEOUT_SECONDS), min: 1, step: 10, precision: 0 },
    },
    {
      path: "/maxRetries",
      label: t("panels.modelSettings.fields.maxRetries"),
      help: t("panels.modelSettings.fields.maxRetriesHelp", { count: DEFAULT_MODEL_MAX_RETRIES }),
      section: "parameters",
      required: false,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().nonnegative().nullable()),
      control: { kind: "number", presentation: "stepper", placeholder: String(DEFAULT_MODEL_MAX_RETRIES), min: 0, precision: 0 },
    },
    ...(showReasoning ? [{
      path: "/reasoningWire",
      label: t("panels.modelSettings.fields.reasoningWire"),
      warning: directory?.wireError,
      help: directoryHelp("reasoningWire", directoryWireLabel),
      required: false,
      readOnly: false,
      fullWidth: true,
      section: "reasoning",
      refreshOnChange: true,
      valueSchema: cachedZodToRuntimeJsonSchema(z.string().nullable()),
      control: {
        kind: "select" as const, filterable: true,
        options: [
          { value: baseline.reasoningWire, label: directoryWireLabel, description: null, disabled: false, disabledReason: null },
          ...(directory?.wireOptions.filter(wire => wire.ref !== baseline.reasoningWire).map(wire => ({
            value: wire.ref, label: [wire.provider, wire.endpoints.join(", "), wire.fields.join(", ")].filter(Boolean).join(" · "),
            description: wire.fields.join(", "), disabled: false, disabledReason: null,
          })) ?? []),
        ],
      },
    }, {
      path: "/reasoningLevels",
      label: t("panels.modelSettings.fields.reasoningLevels"),
      help: directoryHelp("reasoningLevels", baseline.reasoningLevels.map(value =>
        t(`panels.modelSettings.reasoning.${value}`)).join(", ") || "—"),
      required: false,
      readOnly: false,
      fullWidth: true,
      section: "reasoning",
      refreshOnChange: true,
      valueSchema: cachedZodToRuntimeJsonSchema(z.array(reasoningLevelSchema).nullable()),
      control: {
        kind: "select" as const, multiple: true, collapseTags: false, options: reasoningOptions,
        placeholder: overridden.includes("reasoningLevels") ? "—" : followDirectory,
      },
    }, {
      path: "/reasoningPreview",
      label: t("panels.modelSettings.fields.reasoningPreview"),
      required: false,
      readOnly: true,
      fullWidth: true,
      section: "reasoning",
      valueSchema: { type: "string" } as const,
      control: { kind: "code" as const, language: "text" as const },
    }] : []),
    {
      path: "/extraHeaders",
      label: t("panels.modelSettings.fields.extraHeaders"),
      help: t("panels.modelSettings.fields.modelExtraHeadersHelp"),
      required: false,
      readOnly: false,
      fullWidth: true,
      section: "request",
      valueSchema: cachedZodToRuntimeJsonSchema(z.array(headerRowSchema)),
      control: {
        kind: "object-array",
        presentation: "inline",
        addLabel: t("panels.modelSettings.fields.addHeader"),
        itemFields: [
          {
            path: "/name",
            label: t("panels.modelSettings.fields.headerName"),
            required: true,
            readOnly: false,
            valueSchema: cachedZodToRuntimeJsonSchema(z.string().min(1)),
            control: { kind: "text", placeholder: "X-Custom-Header" },
          },
          {
            path: "/value",
            label: t("panels.modelSettings.fields.headerValue"),
            required: false,
            readOnly: false,
            valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
            control: { kind: "text", placeholder: "value" },
          },
        ],
      },
    },
    {
      path: "/additionalRequestParameters",
      label: t("panels.modelSettings.fields.additionalRequestParameters"),
      help: t("panels.modelSettings.fields.additionalRequestParametersHelp"),
      required: false,
      readOnly: false,
      fullWidth: true,
      section: "request",
      refreshOnChange: true,
      valueSchema: { type: "string" },
      control: { kind: "code", language: "json" },
    },
  ];

  const errors = inputs.values ? evaluated.errors : [];
  return {
    values: {
      ...draftValues,
      ...(!isEmbedding && { ...current, directoryValues: baseline, directoryOverrides: overridden }),
      modelMatch: directory ? [t(`panels.modelSettings.match.${directory.match}`), directory.providerId, directory.modelId]
        .filter(Boolean).join(" · ") : "",
      reasoningPreview: previewText,
    },
    sections: [
      ...(!isEmbedding ? [{ key: "capabilities", title: t("panels.modelSettings.tabs.capabilities") }] : []),
      { key: "parameters", title: t("panels.modelSettings.tabs.parameters") },
      ...(showReasoning ? [{ key: "reasoning", title: t("panels.modelSettings.tabs.reasoning") }] : []),
      { key: "request", title: t("panels.modelSettings.tabs.request") },
    ],
    fields,
    errors,
    save: {
      method: "POST",
      path: "/api/data-query/model-settings/save",
      bodySchema: cachedZodToRuntimeJsonSchema(modelFormValuesSchema),
    },
  };
}

const MODEL_CAPABILITY_ICONS = { vision: "◉", reasoning: "✦", toolUse: "⚒" } as const;

function modelSpecsSummary(entry: ModelEntry, description: ModelDescription | undefined, locale?: string): PanelRecord["fields"][string] {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  if (entry.type === "embedding")
    return { kind: "json", value: { text: t("panels.modelSettings.specs.dimensions", { n: entry.dimensions }) } };
  const window = entry.contextWindow ?? DEFAULT_CHAT_CONTEXT_WINDOW;
  return { kind: "json", value: {
    text: window % 1024 === 0 ? `${window / 1024}K` : window.toLocaleString(),
    capabilities: description?.capabilities.map(value => ({
      icon: MODEL_CAPABILITY_ICONS[value], label: t(`panels.modelSettings.capability.${value}`),
    })) ?? [],
  } };
}

function vectorRebuildMessage(status: VectorRebuildStatus, locale?: string): string {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  if (!status.configured) return t("panels.modelSettings.vectorRebuild.unconfigured");
  const progress = { done: status.done, total: status.total };
  if (status.state === "FAILED") {
    const { phase, itemType, itemId, reason } = status.error;
    const type = itemType === null ? "" : t(`panels.modelSettings.vectorRebuild.types.${itemType}`);
    const step = t(`panels.modelSettings.vectorRebuild.steps.${phase}`, { type, id: itemId ?? "" });
    return t("panels.modelSettings.vectorRebuild.failed", { ...progress, step, reason });
  }
  return t(`panels.modelSettings.vectorRebuild.messages.${status.state}`, progress);
}

function vectorRebuildTone(status: VectorRebuildStatus): "info" | "warning" | "danger" | "success" {
  if (!status.configured) return "info";
  if (status.state === "READY") return "success";
  if (status.state === "FAILED") return "danger";
  if (status.state === "RUNNING" || status.state === "PAUSING") return "info";
  return "warning";
}

function connectionState(connection: ModelConnection, modelCount: number): "ready" | "incomplete" | "draft" {
  const hasKey = Boolean(connection.apiKey && connection.apiKey.trim() !== "");
  if (!hasKey) return "draft";
  const hasBase = !requiresApiBase(connection.provider) || Boolean(connection.apiBase && connection.apiBase.trim() !== "");
  return hasBase && modelCount > 0 ? "ready" : "incomplete";
}

function connectionRecord(name: string, connection: ModelConnection, settings: ModelSettingsData, locale?: string): PanelRecord {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  const connectionModels = modelsForConnection(settings, name);
  const count = connectionModels.length;
  const providerText = providerLabel(connection.provider, locale);
  const summary = `${providerText} · ${t("panels.modelSettings.modelCount", { count })}`;
  const state = connectionState(connection, count);
  const statusTone = state === "ready" ? "success" : state === "incomplete" ? "warning" : "default";
  const existingModelIds = [...new Set(connectionModels.flatMap(([modelName, entry]) => [modelName, entry.model]))];
  return {
    primaryKey: name,
    label: name,
    subtitle: summary,
    fields: {
      provider: connection.provider,
      providerLabel: providerText,
      apiBase: connection.apiBase ?? "",
      modelCount: String(count),
      summary,
      status: state,
      statusLabel: t(`panels.modelSettings.connectionStates.${state}`),
    },
    fieldLabels: {
      providerLabel: t("panels.modelSettings.fields.provider"),
      apiBase: t("panels.modelSettings.fields.apiBase"),
      modelCount: t("panels.modelSettings.fields.models"),
      statusLabel: t("panels.modelSettings.fields.status"),
    },
    tones: {
      statusLabel: statusTone,
    },
    outputs: {
      provider: connection.provider,
      supportsEmbeddings: supportsEmbeddings(connection.provider),
      modelCount: count,
      existingModelIds: JSON.stringify(existingModelIds),
    },
  };
}

type ModelSettingsReadParams = Pick<PanelFormRequest, "values"> & { primaryKey: string };

function presentModelConnections(locale?: string) {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  return {
    list(settings: ModelSettingsData): PanelRecord[] {
      return Object.entries(settings.connections).map(([name, connection]) =>
        connectionRecord(name, connection, settings, locale));
    },

    record(settings: ModelSettingsData, { primaryKey }: ModelSettingsReadParams): PanelRecord {
      const connection = settings.connections[primaryKey];
      if (!connection) throw new HttpError(404, `Connection '${primaryKey}' not found`, "NOT_FOUND");
      return connectionRecord(primaryKey, connection, settings, locale);
    },

    form(settings: ModelSettingsData, inputs: ModelSettingsReadParams): PanelFormDescription {
      const { primaryKey } = inputs;
      if (!settings.connections[primaryKey]) throw new HttpError(404, `Connection '${primaryKey}' not found`, "NOT_FOUND");
      return buildConnectionForm(false, primaryKey, settings, inputs, locale);
    },

    createForm(settings: ModelSettingsData, inputs: Pick<PanelFormRequest, "values">): PanelFormDescription {
      return buildConnectionForm(true, null, settings, inputs, locale);
    },

    models(settings: ModelSettingsData, { primaryKey }: ModelSettingsReadParams): PanelRecord[] {
      if (!settings.connections[primaryKey]) throw new HttpError(404, `Connection '${primaryKey}' not found`, "NOT_FOUND");
      return modelsForConnection(settings, primaryKey).map(([modelName, entry]): PanelRecord => {
        const defaultTag = modelName === settings.defaultModel
          ? t("panels.modelSettings.tags.defaultChat")
          : modelName === settings.embeddingModel
            ? t("panels.modelSettings.tags.defaultEmbedding")
            : "";
        return {
          primaryKey: modelName,
          className: MODEL_ENTRY,
          label: modelName,
          subtitle: entry.model,
          fields: {
            nameParts: [modelName, entry.model, defaultTag],
            upstreamModel: entry.model,
            type: entry.type,
            typeLabel: t(`panels.modelSettings.types.${entry.type}`),
            specs: modelSpecsSummary(entry, settings.descriptions?.[modelName], locale),
            defaultTag,
          },
          fieldLabels: {
            nameParts: t("panels.modelSettings.fields.modelName"),
            upstreamModel: t("panels.modelSettings.fields.upstreamModel"),
            typeLabel: t("panels.modelSettings.fields.modelType"),
            specs: t("panels.modelSettings.fields.specs"),
            defaultTag: t("panels.modelSettings.fields.defaultRole"),
          },
        };
      });
    },
  };
}

function presentModelEntries(locale?: string) {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  return {
    record(settings: ModelSettingsData, { primaryKey }: ModelSettingsReadParams): PanelRecord {
      const entry = settings.models[primaryKey];
      if (!entry) throw new HttpError(404, `Model '${primaryKey}' not found`, "NOT_FOUND");
      return {
        primaryKey,
        label: primaryKey,
        subtitle: entry.model,
        fields: {
          connection: entry.connection,
          upstreamModel: entry.model,
          typeLabel: t(`panels.modelSettings.types.${entry.type}`),
          specs: modelSpecsSummary(entry, settings.descriptions?.[primaryKey], locale),
        },
        fieldLabels: {
          connection: t("panels.modelSettings.fields.connectionName"),
          upstreamModel: t("panels.modelSettings.fields.upstreamModel"),
          typeLabel: t("panels.modelSettings.fields.modelType"),
          specs: t("panels.modelSettings.fields.specs"),
        },
      };
    },
  };
}

function modelSettingsFormInputs(params: Record<string, unknown>): Pick<PanelFormRequest, "values"> {
  const values = panelFormValuesSchema.optional().parse(params.values);
  requireFormFieldNames(values, "values");
  return { values };
}

const modelUsageFactsSchema = z.object({ settings: modelSettingsSchema, agentModels: ontologyAgentModelsSchema });
const modelUsageFormFactsSchema = modelUsageFactsSchema.extend({
  modelOptions: modelOptionsSchema,
  retrieverEditable: z.boolean(),
});

function prepareModelUsageFacts(
  render: (settings: ModelSettingsData, agents: OntologyAgentModel[]) => PanelRecord[] | PanelFormDescription,
) {
  return {
    call: { type: MODEL_USAGE, name: "settingsAndAgents", parameters: {} } satisfies NonNullable<JavaPanelRead["call"]>,
    present(payload: unknown) {
      const { settings, agentModels } = modelUsageFactsSchema.parse(payload);
      return render(settings, agentModels.agents);
    },
  };
}

export function prepareModelSettingsRead(
  { typeId, method, primaryKey }: { typeId: string; method: string; primaryKey?: string },
  params: Record<string, unknown>,
  locale?: string,
) {
  if (typeId === MODEL_CONNECTION && method === "usages")
    return prepareModelUsageFacts((settings, agents) => presentConnectionUsages(primaryKey!, settings, agents, locale));
  if (typeId === MODEL_USAGE && method === "form") {
    const inputs = modelSettingsFormInputs(params);
    requireDomainKey(primaryKey!);
    return {
      call: { type: MODEL_USAGE, name: "settingsAndAgents", parameters: { usageForm: true } },
      present(payload: unknown) {
        const { settings, agentModels, modelOptions, retrieverEditable } = modelUsageFormFactsSchema.parse(payload);
        return presentModelUsageForm(settings, agentModels.agents, modelOptions, retrieverEditable, inputs, locale);
      },
    };
  }
  if (typeId === MODEL_USAGE && method === "vectorRebuild") {
    requireDomainKey(primaryKey!);
    return {
      call: { type: MODEL_USAGE, name: method, parameters: {} } satisfies NonNullable<JavaPanelRead["call"]>,
      present: (payload: unknown) => presentVectorRebuild(vectorRebuildStatusSchema.parse(payload), locale),
    };
  }
  type Presenter = (settings: ModelSettingsData, inputs: ModelSettingsReadParams) => unknown;
  const presenters: Record<string, Presenter> | undefined = typeId === MODEL_CONNECTION ? presentModelConnections(locale)
    : typeId === MODEL_ENTRY ? presentModelEntries(locale) : undefined;
  if (!presenters || !Object.hasOwn(presenters, method)) return;
  const render = presenters[method];
  const form = method === "form" || method === "createForm";
  const inputs = form ? modelSettingsFormInputs(params) : {};
  return {
    // The owner reads domain settings. Draft form values are used only for presentation in Node.
    call: { type: MODEL_CONNECTION, name: "settings", parameters: {} } satisfies NonNullable<JavaPanelRead["call"]>,
    present: (payload: unknown) => render(modelSettingsSchema.parse(payload), { primaryKey: primaryKey!, ...inputs }),
  };
}

function requireDomainKey(primaryKey: string) {
  if (primaryKey !== DOMAIN_KEY) throw new HttpError(404, "Domain model usage not found", "NOT_FOUND");
}

function usageFormValues(
  settings: ModelSettingsData,
  agents: readonly OntologyAgentModel[],
): z.infer<typeof usageFormValuesSchema> {
  return {
    defaultModel: settings.defaultModel ?? NO_MODEL_SELECTED,
    ...(settings.defaultReasoningLevel !== undefined && { defaultReasoningLevel: settings.defaultReasoningLevel }),
    embeddingModel: settings.embeddingModel ?? NO_MODEL_SELECTED,
    taskModels: Object.fromEntries(agents.map(({ kind, modelSelection }) =>
      [kind, modelSelection.modelId ?? FOLLOW_DOMAIN_DEFAULT])),
    taskReasoningLevels: Object.fromEntries(agents.flatMap(({ kind, modelSelection }) =>
      modelSelection.reasoningLevel === undefined ? [] : [[kind, modelSelection.reasoningLevel]])),
  };
}

function unsupportedReasoning(level: unknown, levels: readonly ReasoningSelection[]) {
  return level != null && level !== "default" && !levels.some(option => option === level);
}

function reasoningError(field: string, locale?: string): FormFieldError {
  return { field, code: "invalid_option", message: tForLocale(locale, "panels.modelSettings.usage.reasoningUnavailable") };
}

function parseUsageDraft(
  raw: Record<string, unknown>,
  settings: ModelSettingsData,
  agents: readonly OntologyAgentModel[],
  submittedFields?: readonly string[],
  locale?: string,
): {
  next?: ModelSettingsWrite;
  taskUpdates: Array<{ agent: OntologyAgentModel; selection: ModelSelection }>;
  errors: FormFieldError[];
} {
  const submitted = (field: string, parent?: string) => submittedFields === undefined
    || submittedFields.includes(field) || (parent !== undefined && submittedFields.includes(parent));
  const defaultReasoningLevel = submitted("/defaultReasoningLevel")
    && (submittedFields !== undefined || Object.hasOwn(raw, "defaultReasoningLevel"))
    ? raw.defaultReasoningLevel ?? undefined
    : settings.defaultReasoningLevel;
  const checked = modelSettingsWriteSchema.safeParse({
    ...settingsWriteFromData(settings),
    defaultModel: submitted("/defaultModel") ? decodeOptionalModelSelection(raw.defaultModel) : settings.defaultModel,
    defaultReasoningLevel,
    embeddingModel: submitted("/embeddingModel") ? decodeOptionalModelSelection(raw.embeddingModel) : settings.embeddingModel,
  });
  const errors: FormFieldError[] = checked.success
    ? []
    : checked.error.issues.map(issue => ({
      field: `/${issue.path.join("/")}`,
      code: issue.code === z.ZodIssueCode.custom ? "invalid_option" : issueCode(issue),
      message: issue.message,
    }));
  const taskUpdates: Array<{ agent: OntologyAgentModel; selection: ModelSelection }> = [];
  if (!checked.success) return { taskUpdates, errors };

  const next = checked.data;
  const levelsFor = (name: string | null) => name === null ? [] : settings.descriptions?.[name]?.levels ?? [];
  if ((next.defaultModel !== null || next.defaultReasoningLevel !== settings.defaultReasoningLevel)
    && (next.defaultModel !== settings.defaultModel || next.defaultReasoningLevel !== settings.defaultReasoningLevel)
    && unsupportedReasoning(next.defaultReasoningLevel, levelsFor(next.defaultModel))) {
    errors.push(reasoningError("/defaultReasoningLevel", locale));
  }

  const taskMaps = usageFormValuesSchema.pick({ taskModels: true, taskReasoningLevels: true }).safeParse({
    taskModels: raw.taskModels,
    taskReasoningLevels: raw.taskReasoningLevels,
  });
  if (!taskMaps.success) {
    errors.push(...taskMaps.error.issues.map(issue => ({
      field: `/${issue.path.join("/")}`, code: "invalid_option" as const, message: issue.message,
    })));
    return { next, taskUpdates, errors };
  }
  const { taskModels, taskReasoningLevels: taskLevels } = taskMaps.data;
  for (const agent of agents) {
    const { kind, modelSelection: previous } = agent;
    const modelPath = `/taskModels/${kind}`;
    const levelPath = `/taskReasoningLevels/${kind}`;
    const incomingModel = submitted(modelPath, "/taskModels") ? taskModels?.[kind] : undefined;
    const modelId = incomingModel === FOLLOW_DOMAIN_DEFAULT ? null
      : incomingModel === undefined ? previous.modelId : incomingModel;
    const reasoningLevel = submitted(levelPath, "/taskReasoningLevels")
      && (submittedFields !== undefined || (taskLevels !== undefined && Object.hasOwn(taskLevels, kind)))
      ? taskLevels?.[kind] ?? undefined : previous.reasoningLevel;
    const parsed = modelSelectionSchema.safeParse({ modelId, reasoningLevel });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(issue.path[0] === "reasoningLevel" ? reasoningError(levelPath, locale) : {
          field: modelPath, code: "invalid_option",
          message: tForLocale(locale, "panels.modelSettings.usage.unavailableReason"),
        });
      }
      continue;
    }
    const selection = parsed.data;
    const changed = selection.modelId !== previous.modelId || selection.reasoningLevel !== previous.reasoningLevel;
    if (changed && selection.modelId !== null && settings.models[selection.modelId]?.type !== "chat") {
      errors.push({
        field: modelPath,
        code: "invalid_option",
        message: tForLocale(locale, "panels.modelSettings.usage.missingWarning", { name: selection.modelId }),
      });
      continue;
    }
    const usesNewDefault = selection.modelId === null && next.defaultModel !== null && next.defaultModel !== settings.defaultModel;
    if ((changed || usesNewDefault) && unsupportedReasoning(selection.reasoningLevel, levelsFor(selection.modelId ?? next.defaultModel))) {
      errors.push(reasoningError(levelPath, locale));
      continue;
    }
    if (changed) taskUpdates.push({ agent, selection });
  }

  return { next, taskUpdates, errors };
}

function presentConnectionUsages(
  primaryKey: string, settings: ModelSettingsData, agents: readonly OntologyAgentModel[], locale?: string,
): PanelRecord[] {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  if (!settings.connections[primaryKey]) throw new HttpError(404, `Connection '${primaryKey}' not found`, "NOT_FOUND");
  const names = new Set(modelsForConnection(settings, primaryKey).map(([modelName]) => modelName));
  const rows: PanelRecord[] = [];
  const fieldLabels = {
    where: t("panels.modelSettings.usages.where"),
    model: t("panels.modelSettings.usages.model"),
  };
  if (settings.defaultModel && names.has(settings.defaultModel)) {
    const where = t("panels.modelSettings.fields.defaultModel");
    rows.push({
      primaryKey: `default:${settings.defaultModel}`,
      label: where,
      fields: { where, model: settings.defaultModel },
      fieldLabels,
    });
  }
  if (settings.embeddingModel && names.has(settings.embeddingModel)) {
    const where = t("panels.modelSettings.fields.embeddingModel");
    rows.push({
      primaryKey: `embedding:${settings.embeddingModel}`,
      label: where,
      fields: { where, model: settings.embeddingModel },
      fieldLabels,
    });
  }
  for (const agent of agents) {
    const ref = agent.modelSelection.modelId;
    if (ref && names.has(ref)) {
      const where = ontologyAgentDisplayName(agent, locale);
      rows.push({
        primaryKey: `agent:${agent.id}`,
        label: where,
        fields: { where, model: ref },
        fieldLabels,
      });
    }
  }
  return rows;
}

function presentModelUsageForm(
  settings: ModelSettingsData, ontologyAgents: readonly OntologyAgentModel[],
  modelOptions: ModelOptions, retrieverEditable: boolean,
  inputs: Pick<PanelFormRequest, "values">, locale?: string,
): PanelFormDescription {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  const chatModels = Object.entries(settings.models).filter(([, entry]) => entry.type === "chat");
  const embeddingModels = Object.entries(settings.models).filter(([, entry]) => entry.type === "embedding");

  const baseValues = usageFormValues(settings, ontologyAgents);
  const taskModels = {
    ...baseValues.taskModels,
    ...z.record(z.string()).optional().parse(inputs.values?.taskModels),
  };
  const values: PanelFormDescription["values"] = inputs.values ? { ...inputs.values, taskModels } : baseValues;
  const taskLevels = z.record(z.unknown()).optional().parse(values.taskReasoningLevels);
  const chatLevels = new Map(modelOptions.models.flatMap(option =>
    option.type === "chat" ? [[option.name, option.levels ?? []] as const] : []));
  const levelLabel = (value: unknown) => value === "default" || value == null
    ? t("panels.modelSettings.usage.reasoningDefault")
    : t(`panels.modelSettings.reasoning.${String(value)}`);
  function reasoningField(
    path: string, section: string, model: string | undefined, value: unknown,
    placeholder: string, readOnly = false,
  ): PanelFormField {
    const levels = model === undefined ? [] : chatLevels.get(model) ?? [];
    const unavailable = unsupportedReasoning(value, levels);
    return {
      path, section,
      label: t("panels.modelSettings.usage.reasoningLevel"),
      required: false,
      readOnly,
      refreshOnChange: path === "/defaultReasoningLevel" || unavailable,
      ...(unavailable && { warning: reasoningError(path, locale).message }),
      valueSchema: cachedZodToRuntimeJsonSchema(reasoningSelectionSchema),
      control: {
        kind: "select", placeholder,
        options: [...new Set<ReasoningSelection>(["default", ...levels])].map(value => ({
          value, label: levelLabel(value), description: null, disabled: false, disabledReason: null,
        })),
      },
    };
  }

  const rawDefault = decodeOptionalModelSelection(values.defaultModel);
  const defaultModel = typeof rawDefault === "string" ? rawDefault : undefined;
  const rawEmbedding = decodeOptionalModelSelection(values.embeddingModel);
  const embeddingModel = typeof rawEmbedding === "string" ? rawEmbedding : undefined;

  const baseChatOptions: PanelFormOption[] = chatModels
    .map(([name, entry]) => ({
      value: name,
      label: name,
      description: `${entry.connection} · ${entry.model}`,
      disabled: false,
      disabledReason: null,
    }));
  const defaultChatOptions: PanelFormOption[] = [
    {
      value: NO_MODEL_SELECTED,
      label: t("panels.modelSettings.usage.noDefaultChat"),
      description: null,
      disabled: false,
      disabledReason: null,
    },
    ...baseChatOptions,
  ];
  const chatMissing = !!defaultModel && !chatModels.some(([name]) => name === defaultModel);
  if (chatMissing) {
    defaultChatOptions.push({
      value: defaultModel,
      label: t("panels.modelSettings.usage.unavailable", { name: defaultModel }),
      description: null,
      disabled: true,
      disabledReason: t("panels.modelSettings.usage.unavailableReason"),
    });
  }

  const embeddingOptions: PanelFormOption[] = [
    {
      value: NO_MODEL_SELECTED,
      label: t("panels.modelSettings.usage.noEmbedding"),
      description: null,
      disabled: false,
      disabledReason: null,
    },
    ...embeddingModels.map(([name, entry]) => ({
      value: name,
      label: `${name} · ${t("panels.modelSettings.specs.dimensions", { n: entry.type === "embedding" ? entry.dimensions : 0 })}`,
      description: `${entry.connection} · ${entry.model}`,
      disabled: false,
      disabledReason: null,
    })),
  ];
  const embeddingMissing = !!embeddingModel && !embeddingModels.some(([name]) => name === embeddingModel);
  if (embeddingMissing) {
    embeddingOptions.push({
      value: embeddingModel,
      label: t("panels.modelSettings.usage.unavailable", { name: embeddingModel }),
      description: null,
      disabled: true,
      disabledReason: t("panels.modelSettings.usage.unavailableReason"),
    });
  }

  const followDefaultLabel = defaultModel
    ? t("panels.modelSettings.usage.followDefaultNamed", { name: defaultModel })
    : t("panels.modelSettings.usage.followDefault");
  const embeddingHelp = embeddingModel && !embeddingMissing
    ? `${t("panels.modelSettings.fields.embeddingModelHelp")} ${t("panels.modelSettings.fields.embeddingRebuildHint")}`
    : t("panels.modelSettings.fields.embeddingModelHelp");

  const fields: PanelFormField[] = [
    {
      path: "/defaultModel",
      section: "defaults",
      label: t("panels.modelSettings.fields.defaultModel"),
      help: t("panels.modelSettings.fields.defaultModelHelp"),
      required: false,
      readOnly: false,
      refreshOnChange: true,
      ...(chatMissing
        ? { warning: t("panels.modelSettings.usage.missingWarning", { name: defaultModel }) }
        : !defaultModel
          ? { warning: t("panels.modelSettings.usage.defaultChatUnset") }
          : {}),
      valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
      control: { kind: "select", options: defaultChatOptions, placeholder: t("panels.modelSettings.usage.noDefaultChat") },
    },
    reasoningField("/defaultReasoningLevel", "defaults", defaultModel, values.defaultReasoningLevel, levelLabel("default")),
    {
      path: "/embeddingModel",
      section: "defaults",
      label: t("panels.modelSettings.fields.embeddingModel"),
      help: embeddingHelp,
      required: false,
      readOnly: false,
      refreshOnChange: true,
      ...(embeddingMissing ? { warning: t("panels.modelSettings.usage.missingWarning", { name: embeddingModel }) } : {}),
      valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
      control: { kind: "select", options: embeddingOptions, placeholder: t("panels.modelSettings.usage.noEmbedding") },
    },
  ];

  for (const agent of ontologyAgents) {
    const { kind } = agent;
    const background = isBackgroundTaskKind(kind);
    const section = background ? "backgroundTasks" : "ontologyAgents";
    const readOnly = kind === "retrieval" && !retrieverEditable;
    const selected = taskModels[kind]!;
    const followsDefault = selected === FOLLOW_DOMAIN_DEFAULT;
    const taskOptions: PanelFormOption[] = [
      {
        value: FOLLOW_DOMAIN_DEFAULT,
        label: followDefaultLabel,
        description: null,
        disabled: false,
        disabledReason: null,
      },
      ...baseChatOptions,
    ];
    const taskMissing = selected !== FOLLOW_DOMAIN_DEFAULT && !chatModels.some(([name]) => name === selected);
    if (taskMissing) {
      taskOptions.push({
        value: selected,
        label: t("panels.modelSettings.usage.unavailable", { name: selected }),
        description: null,
        disabled: true,
        disabledReason: t("panels.modelSettings.usage.unavailableReason"),
      });
    }
    fields.push({
      path: `/taskModels/${kind}`,
      section,
      label: ontologyAgentDisplayName(agent, locale),
      ...(background && { help: t(`panels.modelSettings.usage.tasks.${kind}.help`) }),
      required: true,
      readOnly,
      refreshOnChange: true,
      defaultValue: FOLLOW_DOMAIN_DEFAULT,
      ...(taskMissing ? { warning: t("panels.modelSettings.usage.missingWarning", { name: selected }) } : {}),
      valueSchema: cachedZodToRuntimeJsonSchema(z.string().min(1)),
      control: { kind: "select", options: taskOptions },
    }, reasoningField(
      `/taskReasoningLevels/${kind}`, section, followsDefault ? defaultModel : selected, taskLevels?.[kind],
      followsDefault
        ? t("panels.modelSettings.usage.reasoningFollowDomain", { level: levelLabel(values.defaultReasoningLevel) })
        : t("panels.modelSettings.usage.reasoningFollowModel"),
      readOnly,
    ));
  }

  const sections = [
    { key: "defaults", title: t("panels.modelSettings.usage.sections.defaults") },
    ...(ontologyAgents.some(agent => isBackgroundTaskKind(agent.kind))
      ? [{
        key: "backgroundTasks",
        title: t("panels.modelSettings.usage.sections.backgroundTasks"),
        hint: t("panels.modelSettings.usage.sections.backgroundTasksHint"),
      }]
      : []),
    ...(ontologyAgents.some(agent => !isBackgroundTaskKind(agent.kind))
      ? [{ key: "ontologyAgents", title: t("panels.modelSettings.usage.sections.ontologyAgents") }]
      : []),
  ];

  return {
    sections,
    values,
    fields,
    errors: [],
    save: {
      method: "POST",
      path: "/api/data-query/model-settings/save",
      bodySchema: cachedZodToRuntimeJsonSchema(usageFormValuesSchema),
    },
  };
}

function presentVectorRebuild(status: VectorRebuildStatus, locale?: string): PanelRecord {
  const t = (key: string, params?: Record<string, unknown>) => tForLocale(locale, key, params);
  const state = status.state ?? "";
  const stateLabel = status.configured && status.state
    ? t(`panels.modelSettings.vectorRebuild.states.${status.state}`)
    : t("panels.modelSettings.vectorRebuild.states.UNCONFIGURED");
  const progress = status.configured ? `${status.done} / ${status.total}` : "-";
  const message = vectorRebuildMessage(status, locale);
  const tone = vectorRebuildTone(status);
  const alive = status.state === "RUNNING" || status.state === "PAUSING";
  const canRebuild = status.state === "PENDING" || status.state === "READY";
  const canResume = status.state === "PAUSED" || status.state === "FAILED" || status.state === "INTERRUPTED";
  const canPause = status.state === "RUNNING";

  return {
    primaryKey: DOMAIN_KEY,
    label: stateLabel,
    subtitle: message,
    fields: { stateLabel, progress, message, tone },
    fieldLabels: {
      stateLabel: t("panels.modelSettings.vectorRebuild.state"),
      progress: t("panels.modelSettings.vectorRebuild.progress"),
      message: t("panels.modelSettings.vectorRebuild.detail"),
    },
    tones: { stateLabel: tone, tone },
    outputs: { configured: status.configured, state, tone, alive, canRebuild, canResume, canPause },
  };
}

function buildConnectionDraftFromForm(
  draft: Record<string, unknown>,
  settings: ModelSettingsData,
): { connectionName: string; connection: ModelConnectionWrite } {
  const apiBase = draft.apiBase === "" || draft.apiBase === null || draft.apiBase === undefined
    ? undefined
    : draft.apiBase;
  const saved = typeof draft.name === "string" ? settings.connections[draft.name] : undefined;
  const parsed = runtimeModelDiscoveryRequestSchema.safeParse({
    connectionName: draft.name,
    connection: {
      provider: draft.provider,
      ...(apiBase !== undefined ? { apiBase } : {}),
      apiKey: connectionDraftApiKey(draft.apiKey, saved),
    },
  });
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid connection draft", "INVALID_REQUEST");
  }
  return { connectionName: parsed.data.connectionName, connection: parsed.data.connection };
}

const deleteConnectionImpact: PanelImpactInspector = {
  handlerRef: `${DELETE_MODEL_CONNECTION}.inspect-impact`,
  async inspect(host, calls) {
    const target = calls[0]!.target as PanelRecordTarget;
    const [settings, agents] = await Promise.all([
      readSettings(host),
      readOntologyAgents(host),
    ]);
    const removedModels = modelsForConnection(settings, target.primaryKey).map(([name]) => name);
    const removedSet = new Set(removedModels);
    const notes: string[] = [];
    if (removedModels.length > 0) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.connectionModels", { count: removedModels.length }));
    }
    if (settings.defaultModel && removedSet.has(settings.defaultModel)) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.clearsDefaultChat", { name: settings.defaultModel }));
    }
    if (settings.embeddingModel && removedSet.has(settings.embeddingModel)) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.clearsEmbedding", { name: settings.embeddingModel }));
    }
    const affectedAgents = agents.filter((agent) => agent.modelSelection.modelId && removedSet.has(agent.modelSelection.modelId));
    if (affectedAgents.length > 0) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.affectedAgents", { names: affectedAgents.map((a) => ontologyAgentDisplayName(a, host.locale)).join(", ") }));
    }
    const base = tForLocale(host.locale, "panels.modelSettings.impact.deleteConnection", { name: target.primaryKey });
    return {
      summary: notes.length > 0 ? `${base} ${notes.join(" ")}` : base,
      objects: [{ target: { objectType: MODEL_CONNECTION, primaryKey: target.primaryKey }, label: target.primaryKey }],
      total: 1,
    };
  },
};

const deleteModelImpact: PanelImpactInspector = {
  handlerRef: `${DELETE_MODEL_ENTRY}.inspect-impact`,
  async inspect(host, calls) {
    const target = calls[0]!.target as PanelRecordTarget;
    const [settings, agents] = await Promise.all([
      readSettings(host),
      readOntologyAgents(host),
    ]);
    const notes: string[] = [];
    if (settings.defaultModel === target.primaryKey) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.clearsDefaultChat", { name: target.primaryKey }));
    }
    if (settings.embeddingModel === target.primaryKey) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.clearsEmbedding", { name: target.primaryKey }));
    }
    const affectedAgents = agents.filter((agent) => agent.modelSelection.modelId === target.primaryKey);
    if (affectedAgents.length > 0) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.affectedAgents", { names: affectedAgents.map((a) => ontologyAgentDisplayName(a, host.locale)).join(", ") }));
    }
    const base = tForLocale(host.locale, "panels.modelSettings.impact.deleteModel", { name: target.primaryKey });
    return {
      summary: notes.length > 0 ? `${base} ${notes.join(" ")}` : base,
      objects: [{ target: { objectType: MODEL_ENTRY, primaryKey: target.primaryKey }, label: target.primaryKey }],
      total: 1,
    };
  },
};

const saveModelImpact: PanelImpactInspector = {
  handlerRef: `${SAVE_MODEL_OP}.inspect-impact`,
  async inspect(host, calls) {
    const call = calls[0]!;
    if (!call.target || call.target.kind !== "object") return null;
    const currentName = call.target.primaryKey;
    const [settings, agents] = await Promise.all([
      readSettings(host),
      readOntologyAgents(host),
    ]);
    const existing = settings.models[currentName];
    if (!existing) return null;
    const { values } = saveInputSchema.parse(call.input);
    const evaluated = parseModelDraft(
      { ...toModelFormValues(currentName, existing), ...values },
      existing.connection,
      currentName,
      settings,
      host.locale,
    );
    if (!evaluated.entry) return null;
    const nextName = evaluated.modelName;
    const nextEntry = evaluated.entry;
    const notes: string[] = [];
    if (nextEntry.type !== existing.type) {
      if (settings.defaultModel === currentName && nextEntry.type !== "chat") {
        notes.push(tForLocale(host.locale, "panels.modelSettings.impact.clearsDefaultChat", { name: currentName }));
      }
      if (settings.embeddingModel === currentName && nextEntry.type !== "embedding") {
        notes.push(tForLocale(host.locale, "panels.modelSettings.impact.clearsEmbedding", { name: currentName }));
      }
    }
    if (
      existing.type === "embedding" &&
      nextEntry.type === "embedding" &&
      settings.embeddingModel === currentName &&
      nextEntry.dimensions !== existing.dimensions
    ) {
      notes.push(tForLocale(host.locale, "panels.modelSettings.impact.embeddingDimensionsChanged"));
    }
    if (nextName !== currentName) {
      const affectedAgents = agents.filter((agent) => agent.modelSelection.modelId === currentName);
      if (affectedAgents.length > 0) {
        notes.push(tForLocale(host.locale, "panels.modelSettings.impact.renameAffectsAgents", {
          from: currentName,
          to: nextName,
          names: affectedAgents.map((a) => ontologyAgentDisplayName(a, host.locale)).join(", "),
        }));
      }
    }
    if (notes.length === 0) return null;
    return {
      summary: notes.join(" "),
      objects: [{ target: { objectType: MODEL_ENTRY, primaryKey: currentName }, label: currentName }],
      total: 1,
    };
  },
};

const saveUsageImpact: PanelImpactInspector = {
  handlerRef: `${SAVE_USAGE_OP}.inspect-impact`,
  async inspect(host, calls) {
    const settings = await readSettings(host);
    const { values, submittedFields } = saveInputSchema.parse(calls[0]!.input);
    const evaluated = parseUsageDraft(values, settings, [], submittedFields, host.locale);
    if (!evaluated.next || evaluated.errors.length > 0) return null;
    const nextDefault = evaluated.next.defaultModel;
    const nextEmbedding = evaluated.next.embeddingModel;
    const notes: string[] = [];
    if (nextDefault !== settings.defaultModel) {
      notes.push(
        nextDefault === null
          ? tForLocale(host.locale, "panels.modelSettings.impact.clearDefaultChat")
          : tForLocale(host.locale, "panels.modelSettings.impact.changeDefaultChat", { name: nextDefault }),
      );
    }
    if (nextEmbedding !== settings.embeddingModel) {
      notes.push(
        nextEmbedding === null
          ? tForLocale(host.locale, "panels.modelSettings.impact.embeddingClear")
          : settings.embeddingModel === null
            ? tForLocale(host.locale, "panels.modelSettings.impact.embeddingSet", { name: nextEmbedding })
            : tForLocale(host.locale, "panels.modelSettings.impact.embeddingChange", { name: nextEmbedding }),
      );
    }
    if (notes.length === 0) return null;
    return {
      summary: notes.join(" "),
      objects: [{ target: { objectType: MODEL_USAGE, primaryKey: DOMAIN_KEY }, label: tForLocale(host.locale, "panels.modelSettings.usageTitle") }],
      total: 1,
    };
  },
};

const rebuildVectorsImpact: PanelImpactInspector = {
  handlerRef: `${REBUILD_VECTORS}.inspect-impact`,
  async inspect(host) {
    const status = await readVectorRebuild(host);
    if (status.state !== "PENDING") return null;
    return {
      summary: tForLocale(host.locale, "panels.modelSettings.impact.rebuildVectors"),
      objects: [{ target: { objectType: MODEL_USAGE, primaryKey: DOMAIN_KEY }, label: tForLocale(host.locale, "panels.modelSettings.usageTitle") }],
      total: 1,
    };
  },
};

function settingsWriteFromData(settings: ModelSettingsData): ModelSettingsWrite {
  return {
    connections: { ...settings.connections },
    models: { ...settings.models },
    defaultModel: settings.defaultModel,
    defaultReasoningLevel: settings.defaultReasoningLevel,
    embeddingModel: settings.embeddingModel,
  };
}

export const modelSettingsServerOperations: readonly PanelServerOperation[] = [
  {
    handlerRef: SAVE_CONNECTION_OP,
    labelKey: "panels.modelSettings.operations.saveConnection",
    kind: "form.save",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformObjectType", id: MODEL_CONNECTION },
    targetType: MODEL_CONNECTION,
    targetSchema: connectionSaveTargetSchema,
    inputSchema: saveInputSchema,
    resultSchema: savedKeySchema,
    draftInput: (input) => saveInputSchema.parse(input).values,
    create: true,
    async execute(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      const settings = await readSettings(host);
      const { values } = saveInputSchema.parse(input);
      const creating = target.kind === "draft";
      const existingName = target.kind === "object" ? target.primaryKey : null;
      if (!creating && !settings.connections[existingName!]) {
        return { kind: "refusal", code: "NOT_FOUND", message: `Connection '${existingName}' not found` };
      }
      const base = creating ? {} : toConnectionFormValues(existingName!, settings.connections[existingName!]!);
      const evaluated = parseConnectionDraft({ ...base, ...values }, creating, existingName, settings, host.locale);
      if (evaluated.errors.length > 0 || !evaluated.connection) {
        return {
          kind: "refusal",
          code: "INVALID_CONNECTION",
          message: evaluated.errors[0]?.message ?? "Invalid connection",
          errors: evaluated.errors,
        };
      }
      const next = settingsWriteFromData(settings);
      next.connections[evaluated.connectionName] = evaluated.connection;
      const checked = modelSettingsWriteSchema.safeParse(next);
      if (!checked.success) {
        return { kind: "refusal", code: "INVALID_MODEL_SETTINGS", message: checked.error.issues[0]?.message ?? "Invalid model settings" };
      }
      const saved = await saveSettings(host, checked.data);
      if (!saved.ok) return saved.outcome;
      return {
        kind: "success",
        data: { id: evaluated.connectionName },
        ...(creating && { created: { objectType: MODEL_CONNECTION, primaryKey: evaluated.connectionName } }),
        affected: affected(MODEL_CONNECTION, evaluated.connectionName, [MODEL_CONNECTION, MODEL_ENTRY, MODEL_USAGE, MODEL_OPTION]),
      };
    },
  },
  {
    handlerRef: DELETE_MODEL_CONNECTION,
    labelKey: "panels.modelSettings.operations.deleteConnection",
    kind: "action",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformOperation", id: DELETE_MODEL_CONNECTION },
    targetType: MODEL_CONNECTION,
    targetSchema: connectionTargetSchema,
    inputSchema: emptyInputSchema,
    resultSchema: emptyInputSchema,
    targetInput: "connection",
    inspectImpact: deleteConnectionImpact,
    targetLabel: async (_host, target) => target.primaryKey,
    async execute(host: PanelOperationHost, target: PanelOperationTarget): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Deleting a connection requires a selected connection");
      const settings = await readSettings(host);
      if (!settings.connections[target.primaryKey]) {
        return { kind: "refusal", code: "NOT_FOUND", message: `Connection '${target.primaryKey}' not found` };
      }
      const next = settingsWriteFromData(settings);
      delete next.connections[target.primaryKey];
      const removed = new Set<string>();
      for (const [modelName, entry] of Object.entries(next.models)) {
        if (entry.connection === target.primaryKey) {
          delete next.models[modelName];
          removed.add(modelName);
        }
      }
      if (next.defaultModel && removed.has(next.defaultModel)) next.defaultModel = null;
      if (next.embeddingModel && removed.has(next.embeddingModel)) next.embeddingModel = null;
      const saved = await saveSettings(host, next);
      if (!saved.ok) return saved.outcome;
      return {
        kind: "success",
        data: {},
        affected: {
          ...affected(MODEL_CONNECTION, target.primaryKey, [MODEL_CONNECTION, MODEL_ENTRY, MODEL_USAGE, MODEL_OPTION]),
          removed: [{ objectType: MODEL_CONNECTION, primaryKey: target.primaryKey }],
        },
      };
    },
  },
  {
    handlerRef: DISCOVER_MODEL_CONNECTION,
    labelKey: "panels.modelSettings.operations.discoverModels",
    kind: "action",
    effect: "read",
    batch: false,
    binding: { kind: "PlatformOperation", id: DISCOVER_MODEL_CONNECTION },
    target: { source: "none" },
    targetSchema: z.undefined(),
    inputSchema: discoverInputSchema,
    resultSchema: z.object({ kind: z.literal("json"), value: runtimeModelDiscoveryResponseSchema }).strict(),
    async execute(host: PanelOperationHost, call) {
      const settings = await readSettings(host);
      const { draft } = discoverInputSchema.parse(call.input);
      const request = buildConnectionDraftFromForm(draft, settings);
      const value = await ownerData(host, "/model-settings/discover", runtimeModelDiscoveryResponseSchema, request);
      return { kind: "json", value };
    },
  } satisfies PanelReadServerOperation,
  {
    handlerRef: TEST_MODEL_CONNECTION,
    labelKey: "panels.modelSettings.operations.testModel",
    kind: "action",
    effect: "read",
    batch: false,
    binding: { kind: "PlatformOperation", id: TEST_MODEL_CONNECTION },
    target: { source: "none" },
    targetSchema: z.undefined(),
    inputSchema: testInputSchema,
    resultSchema: z.object({ kind: z.literal("json"), value: runtimeModelTestResponseSchema }).strict(),
    async execute(host: PanelOperationHost, call) {
      const settings = await readSettings(host);
      const parsed = testInputSchema.parse(call.input);
      let connectionName: string;
      let connection: ModelConnectionWrite;
      let modelName: string;
      let prompt: string | undefined;
      if ("draft" in parsed) {
        const built = buildConnectionDraftFromForm(parsed.draft, settings);
        connectionName = built.connectionName;
        connection = built.connection;
        modelName = parsed.parameters.modelName;
        prompt = parsed.parameters.prompt;
      } else {
        modelName = parsed.modelName;
        prompt = parsed.prompt;
        const targetModel = settings.models[modelName];
        if (!targetModel) throw new HttpError(404, `Model '${modelName}' not found`, "NOT_FOUND");
        const savedConnection = settings.connections[targetModel.connection];
        if (!savedConnection) throw new HttpError(404, `Connection '${targetModel.connection}' not found`, "NOT_FOUND");
        connectionName = targetModel.connection;
        connection = savedConnection;
      }
      const existing = settings.models[modelName];
      if (!existing) throw new HttpError(404, `Model '${modelName}' not found`, "NOT_FOUND");
      const request = runtimeModelTestRequestSchema.parse({
        connectionName,
        connection,
        model: { ...existing, connection: connectionName },
        ...(prompt ? { prompt } : {}),
      });
      const value = await ownerData(host, "/model-settings/test", runtimeModelTestResponseSchema, request);
      return { kind: "json", value };
    },
  } satisfies PanelReadServerOperation,
  {
    handlerRef: ADD_MODEL_ENTRY,
    labelKey: "panels.modelSettings.operations.addModel",
    kind: "form.save",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformOperation", id: ADD_MODEL_ENTRY },
    targetType: MODEL_CONNECTION,
    targetSchema: connectionTargetSchema,
    inputSchema: saveInputSchema,
    resultSchema: savedKeySchema,
    draftInput: (input) => saveInputSchema.parse(input).values,
    async execute(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Adding a model requires a selected connection");
      const settings = await readSettings(host);
      if (!settings.connections[target.primaryKey]) {
        return { kind: "refusal", code: "NOT_FOUND", message: `Connection '${target.primaryKey}' not found` };
      }
      const { values } = saveInputSchema.parse(input);
      const evaluated = parseModelDraft(values, target.primaryKey, null, settings, host.locale);
      if (evaluated.errors.length > 0 || !evaluated.entry) {
        return {
          kind: "refusal",
          code: "INVALID_MODEL",
          message: evaluated.errors[0]?.message ?? "Invalid model",
          errors: evaluated.errors,
        };
      }
      const next = settingsWriteFromData(settings);
      next.models[evaluated.modelName] = await normalizeSavedOverrides(host, { kind: "connection", name: target.primaryKey }, evaluated.entry);
      const checked = modelSettingsWriteSchema.safeParse(next);
      if (!checked.success) {
        return { kind: "refusal", code: "INVALID_MODEL_SETTINGS", message: checked.error.issues[0]?.message ?? "Invalid model settings" };
      }
      const saved = await saveSettings(host, checked.data);
      if (!saved.ok) return saved.outcome;
      return {
        kind: "success",
        data: { id: evaluated.modelName },
        created: { objectType: MODEL_ENTRY, primaryKey: evaluated.modelName },
        affected: affected(MODEL_CONNECTION, target.primaryKey, [MODEL_CONNECTION, MODEL_ENTRY, MODEL_USAGE, MODEL_OPTION]),
      };
    },
  },
  {
    handlerRef: SAVE_MODEL_OP,
    labelKey: "panels.modelSettings.operations.saveModel",
    kind: "form.save",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformObjectType", id: MODEL_ENTRY },
    targetType: MODEL_ENTRY,
    targetSchema: modelTargetSchema,
    inputSchema: saveInputSchema,
    resultSchema: savedKeySchema,
    draftInput: (input) => saveInputSchema.parse(input).values,
    inspectImpact: saveModelImpact,
    async execute(host: PanelOperationHost, target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Updating a model requires a selected model");
      const settings = await readSettings(host);
      const existing = settings.models[target.primaryKey];
      if (!existing) return { kind: "refusal", code: "NOT_FOUND", message: `Model '${target.primaryKey}' not found` };
      if (!settings.connections[existing.connection]) {
        return { kind: "refusal", code: "NOT_FOUND", message: `Connection '${existing.connection}' not found` };
      }
      const { values } = saveInputSchema.parse(input);
      const merged = { ...toModelFormValues(target.primaryKey, existing), ...values };
      const evaluated = parseModelDraft(merged, existing.connection, target.primaryKey, settings, host.locale);
      if (evaluated.errors.length > 0 || !evaluated.entry) {
        return {
          kind: "refusal",
          code: "INVALID_MODEL",
          message: evaluated.errors[0]?.message ?? "Invalid model",
          errors: evaluated.errors,
        };
      }
      const next = settingsWriteFromData(settings);
      if (evaluated.modelName !== target.primaryKey) {
        delete next.models[target.primaryKey];
        if (next.defaultModel === target.primaryKey) next.defaultModel = evaluated.modelName;
        if (next.embeddingModel === target.primaryKey) next.embeddingModel = evaluated.modelName;
      }
      next.models[evaluated.modelName] = await normalizeSavedOverrides(host, { kind: "model", name: target.primaryKey }, evaluated.entry);
      if (next.defaultModel && next.models[next.defaultModel]?.type !== "chat") next.defaultModel = null;
      if (next.embeddingModel && next.models[next.embeddingModel]?.type !== "embedding") next.embeddingModel = null;

      const checked = modelSettingsWriteSchema.safeParse(next);
      if (!checked.success) {
        return { kind: "refusal", code: "INVALID_MODEL_SETTINGS", message: checked.error.issues[0]?.message ?? "Invalid model settings" };
      }
      const saved = await saveSettings(host, checked.data);
      if (!saved.ok) return saved.outcome;
      return {
        kind: "success",
        data: { id: evaluated.modelName },
        affected: affected(MODEL_ENTRY, evaluated.modelName, [MODEL_CONNECTION, MODEL_ENTRY, MODEL_USAGE, MODEL_OPTION]),
      };
    },
  },
  {
    handlerRef: DELETE_MODEL_ENTRY,
    labelKey: "panels.modelSettings.operations.deleteModel",
    kind: "action",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformOperation", id: DELETE_MODEL_ENTRY },
    targetType: MODEL_ENTRY,
    targetSchema: modelTargetSchema,
    inputSchema: emptyInputSchema,
    resultSchema: emptyInputSchema,
    targetInput: "model",
    inspectImpact: deleteModelImpact,
    targetLabel: async (_host, target) => target.primaryKey,
    async execute(host: PanelOperationHost, target: PanelOperationTarget): Promise<SinglePanelOperationOutcome> {
      if (target.kind !== "object") throw new Error("Deleting a model requires a selected model");
      const settings = await readSettings(host);
      if (!settings.models[target.primaryKey]) {
        return { kind: "refusal", code: "NOT_FOUND", message: `Model '${target.primaryKey}' not found` };
      }
      const next = settingsWriteFromData(settings);
      delete next.models[target.primaryKey];
      if (next.defaultModel === target.primaryKey) next.defaultModel = null;
      if (next.embeddingModel === target.primaryKey) next.embeddingModel = null;
      const saved = await saveSettings(host, next);
      if (!saved.ok) return saved.outcome;
      return {
        kind: "success",
        data: {},
        affected: {
          ...affected(MODEL_ENTRY, target.primaryKey, [MODEL_CONNECTION, MODEL_ENTRY, MODEL_USAGE, MODEL_OPTION]),
          removed: [{ objectType: MODEL_ENTRY, primaryKey: target.primaryKey }],
        },
      };
    },
  },
  {
    handlerRef: SAVE_USAGE_OP,
    labelKey: "panels.modelSettings.operations.saveUsage",
    kind: "form.save",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformObjectType", id: MODEL_USAGE },
    targetType: MODEL_USAGE,
    targetSchema: usageTargetSchema,
    inputSchema: saveInputSchema,
    resultSchema: usageFormValuesSchema,
    draftInput: (input) => saveInputSchema.parse(input).values,
    inspectImpact: saveUsageImpact,
    async execute(host: PanelOperationHost, _target: PanelOperationTarget, input: Record<string, unknown>): Promise<SinglePanelOperationOutcome> {
      const [settings, ontologyAgents] = await Promise.all([
        readSettings(host),
        readOntologyAgents(host),
      ]);
      const { values, submittedFields } = saveInputSchema.parse(input);
      const evaluated = parseUsageDraft(values, settings, ontologyAgents, submittedFields, host.locale);
      if (evaluated.errors.length > 0 || !evaluated.next) {
        return {
          kind: "refusal",
          code: "INVALID_MODEL_USAGE",
          message: evaluated.errors[0]?.message ?? "Invalid model selection",
          errors: evaluated.errors,
        };
      }
      let savedSettings = settings;
      const defaultsChanged = evaluated.next.defaultModel !== settings.defaultModel
        || evaluated.next.defaultReasoningLevel !== settings.defaultReasoningLevel
        || evaluated.next.embeddingModel !== settings.embeddingModel;
      if (defaultsChanged) {
        const saved = await saveSettings(host, evaluated.next);
        if (!saved.ok) return saved.outcome;
        savedSettings = saved.data;
      }
      const updatedAgents = new Map(ontologyAgents.map(agent => [agent.id, agent]));
      for (const update of evaluated.taskUpdates) {
        const savedTask = await saveOntologyAgentModel(host, update.agent.id, update.selection);
        if (!savedTask.ok) return savedTask.outcome;
        updatedAgents.set(update.agent.id, savedTask.data);
      }
      return {
        kind: "success",
        data: usageFormValues(savedSettings, [...updatedAgents.values()]),
        affected: affected(MODEL_USAGE, DOMAIN_KEY, [MODEL_USAGE, MODEL_CONNECTION, MODEL_OPTION]),
      };
    },
  },
  {
    handlerRef: REBUILD_VECTORS,
    labelKey: "panels.modelSettings.operations.rebuildVectors",
    kind: "action",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformOperation", id: REBUILD_VECTORS },
    targetType: MODEL_USAGE,
    targetSchema: usageTargetSchema,
    inputSchema: emptyInputSchema,
    resultSchema: emptyInputSchema,
    targetInput: "usage",
    targetLabel: async (host) => tForLocale(host.locale, "panels.modelSettings.usageTitle"),
    inspectImpact: rebuildVectorsImpact,
    async execute(host: PanelOperationHost): Promise<SinglePanelOperationOutcome> {
      const result = await ownerWrite(host, "/businessConfig/rebuildVectors", {}, "VECTOR_REBUILD_FAILED", "Unable to start vector rebuild");
      if (!result.ok) return result.outcome;
      return { kind: "success", data: {}, affected: affected(MODEL_USAGE, DOMAIN_KEY, [MODEL_USAGE]) };
    },
  },
  {
    handlerRef: PAUSE_VECTOR_REBUILD,
    labelKey: "panels.modelSettings.operations.pauseVectorRebuild",
    kind: "action",
    effect: "write",
    batch: false,
    binding: { kind: "PlatformOperation", id: PAUSE_VECTOR_REBUILD },
    targetType: MODEL_USAGE,
    targetSchema: usageTargetSchema,
    inputSchema: emptyInputSchema,
    resultSchema: emptyInputSchema,
    targetInput: "usage",
    targetLabel: async (host) => tForLocale(host.locale, "panels.modelSettings.usageTitle"),
    async execute(host: PanelOperationHost): Promise<SinglePanelOperationOutcome> {
      const result = await ownerWrite(host, "/businessConfig/pauseVectorRebuild", {}, "VECTOR_REBUILD_PAUSE_FAILED", "Unable to pause vector rebuild");
      if (!result.ok) return result.outcome;
      return { kind: "success", data: {}, affected: affected(MODEL_USAGE, DOMAIN_KEY, [MODEL_USAGE]) };
    },
  },
];

function prepareRegisteredModelSettingsRead(context: RegisteredDataReadContext) {
  return prepareModelSettingsRead(context.selection, context.params, context.credentials.locale);
}

function prepareModelFormFacts(context: RegisteredDataReadContext, creating: boolean) {
  const name = context.selection.primaryKey!;
  const target = { kind: creating ? "connection" : "model", name };
  const inputs = modelSettingsFormInputs(context.params);
  const values = inputs.values;
  const changedField = z.string().nullish().parse(context.params.changedField);
  const locale = context.credentials.locale;
  const draft = values && parseModelEntryDraft(normalizeDraftDirectoryValues(values, changedField), creating ? name : "draft", locale);
  const parameters = draft?.parsedEntry.success && draft.errors.length === 0
    ? { target, model: draft.parsedEntry.data, preview: true }
    : (!creating && !values ? { target, preview: true } : undefined);
  return {
    facts: [
      { call: { type: MODEL_CONNECTION, name: "settings", parameters: {} } },
      ...(parameters ? [{ call: { type: MODEL_CONNECTION, name: "describe",
        parameters: runtimeJsonObjectSchema.parse(parameters) } }] : []),
    ],
    present(_viewer: unknown, results: readonly Parameters<typeof readyPayload>[0][]) {
      const settings = modelSettingsSchema.parse(readyPayload(results[0]!).payload);
      const model = creating ? undefined : settings.models[name];
      if (!creating && !model) throw new HttpError(404, `Model '${name}' not found`, "NOT_FOUND");
      const preview = parameters ? modelDescriptionResponseSchema.parse(readyPayload(results[1]!).payload) : undefined;
      return buildModelForm(creating ? name : model!.connection, creating ? null : name, settings, { ...inputs, changedField }, locale, preview);
    },
  };
}

export const modelSettingsDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ownerFactsRegistration(MODEL_CONNECTION, "createModelForm", context => prepareModelFormFacts(context, true)),
  ownerFactsRegistration(MODEL_ENTRY, "form", context => prepareModelFormFacts(context, false)),
  ...(["list", "record", "form", "createForm", "models", "usages"] as const).map(method =>
    ownerReadRegistration(MODEL_CONNECTION, method, prepareRegisteredModelSettingsRead)),
  ...(["record"] as const).map(method =>
    ownerReadRegistration(MODEL_ENTRY, method, prepareRegisteredModelSettingsRead)),
  ...(["form", "vectorRebuild"] as const).map(method =>
    ownerReadRegistration(MODEL_USAGE, method, prepareRegisteredModelSettingsRead)),
];
