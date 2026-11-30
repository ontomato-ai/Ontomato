import {
  id, path, applicationPanelUsePathSchema, productNameSchema, editableDefinitionFields,
  applicationPanelUseSchema, type ApplicationPanelUse, type BuiltinNativeEntry,
  type FrameConversationEntry, panelApplicationEntryUseSchema, applicationMenuEntrySchema,
  type ApplicationMenuEntry, applicationEntryMenuSchema, applicationDeliverySchema,
  applicationEntrySettings, productProjectionUsedBySchema, productPanelUsedBySchema,
} from "./product-catalogue-values";
import { z } from "zod";
import { initialEntryRootSchema } from "./entry-dependencies";
import { objectPublicationAccessSchema } from "./object-publication";
import { domainComponentIdSchema, domainComponentRuntimeSchema } from "./domain-component-runtime";
import { runtimeSkillRefSchema } from "./agent-runtime-skills";
import {
  panelChildObjectIdentitySchema, panelFormTargetSchema, panelManifestSchema, panelMessageKeySchema,
  panelObjectRefSchema, panelThemeOverridesSchema,
} from "./panel-manifest";
import {
  directProjectionPortsSchema, directReadDeclaration, panelReadParameterId, validateDirectProjection,
  type DirectProjectionPorts,
} from "./panel-projection";
import { METRIC_VIEW, platformObjectTypes, platformOperationOwners } from "./platform-object-types";
import { applicationAssetManifestSchema } from "./application-assets";
import { applicationMetadataSchema } from "./application-metadata";
import { domainApplicationIconSchema } from "./application-icons";
import { pageSkillContextSchema } from "./page-context";
import { type RuntimeJsonValue } from "./agent-runtime-values";
import { dashboardCardRequestSchema, dashboardChartFileSchema } from "./dashboard";
import { productCatalogCursorSchema } from "./product-catalog-query";
import {
  builtinProductIdSchema, domainProductIdParamsSchema, domainProductIdSchema, isDomainComponentId,
} from "./product-record-id";
export {
  applicationPanelUsePathSchema, productVisibilitySchema, type ProductVisibility,
  applicationPanelInputsSchema, type ApplicationPanelInputs, applicationPanelPageComposerSchema,
  type ApplicationPanelPageComposer, applicationPanelUseSchema, type ApplicationPanelUse,
  builtinNativeEntrySchema, type BuiltinNativeEntry, frameConversationEntrySchema,
  type FrameConversationEntry, panelApplicationEntryUseSchema, applicationMenuEntrySchema,
  type ApplicationMenuEntry, applicationEntryMenuSchema, type ApplicationEntryMenu,
  applicationDeliverySchema, type ApplicationDelivery, productProjectionUsedBySchema,
  productPanelUsedBySchema, type ProductProjectionUsedBy, type ProductPanelUsedBy,
  applicationPanelUsesResponseSchema, type ApplicationPanelUsesResponse,
  applicationPanelUsesManagementSchema, type ApplicationPanelUsesManagement,
} from "./product-catalogue-values";
export { chartProjectionTemplateSchema } from "./dashboard";
export { ontologyElementRefSchema, type OntologyElementRef } from "./ontology-element-ref";
export {
  productCatalogQuerySchema,
  productProjectionCatalogQuerySchema,
  productProjectionComponentFilterSchema,
  productProjectionObjectTypeFilterSchema,
  type ProductCatalogQuery,
  type ProductProjectionCatalogQuery,
} from "./product-catalog-query";
export {
  BUILTIN_PRODUCT_ID_PREFIX, builtinProductIdSchema, domainProductIdParamsSchema, domainProductIdSchema,
  isBuiltinProductId, productCurrentIdParamsSchema,
} from "./product-record-id";

const currentRecordFields = {
  /** Compare on save only; this does not identify a retained or published definition. */
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
};

const domainProductRecordFields = {
  ...currentRecordFields,
  id: domainProductIdSchema,
  domainId: id,
  ownerId: id,
  editable: z.boolean(),
};
/** A platform product has no domain or user owner and is read-only at runtime. */
const builtinProductRecordFields = {
  ...currentRecordFields,
  id: builtinProductIdSchema,
  domainId: z.null(),
  ownerId: z.null(),
  editable: z.literal(false),
};
const builtinVisibility = z.literal("platform");

export const METRIC_CHART_COMPONENT = "@ontomato/sdk:MetricChart";
export const AGENT_CHAT_COMPONENT = "@ontomato/sdk:AgentChat";
export const chartProjectionSourceSchema = dashboardCardRequestSchema;
export type ChartProjectionSource = z.infer<typeof chartProjectionSourceSchema>;

const projectionDefinition = directProjectionPortsSchema.extend(editableDefinitionFields);
const ordinaryProjectionDefinition = projectionDefinition.extend({
  componentId: projectionDefinition.shape.componentId.refine(
    componentId => componentId !== METRIC_CHART_COMPONENT, "Register a chart through its source card",
  ),
});
const chartProjectionDefinition = projectionDefinition.extend({
  componentId: z.literal(METRIC_CHART_COMPONENT),
  metricId: id,
});

export const productProjectionInputSchema = z.union([
  ordinaryProjectionDefinition.superRefine(validateDirectProjection),
  chartProjectionDefinition.superRefine(validateDirectProjection),
]);
export type ProductProjectionInput = z.infer<typeof productProjectionInputSchema>;

function containsObjectIdentity(value: RuntimeJsonValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(containsObjectIdentity);
  if (panelObjectRefSchema.safeParse(value).success || panelFormTargetSchema.options[0].safeParse(value).success
    || panelChildObjectIdentitySchema.safeParse(value).success) return true;
  const skill = runtimeSkillRefSchema.safeParse(value);
  return (skill.success && skill.data.namespace.kind === "domain") || Object.values(value).some(containsObjectIdentity);
}

const domainProjectionBinding = (field: string) => `Platform-supplied projections cannot bind a domain object: ${field}`;
/** Read parameters whose literal is the identity of an existing object within its owner. */
const domainIdentityParameters: ReadonlySet<string> = new Set(["scheduledRunId", "taskId", "runId"]);

function validateBuiltinProjection(projection: DirectProjectionPorts, ctx: z.RefinementCtx) {
  validateDirectProjection(projection, ctx);
  const reject = (path: string[]) => ctx.addIssue({
    code: z.ZodIssueCode.custom, path, message: domainProjectionBinding(path.join(".")),
  });
  if (projection.conversationEntry?.target.kind === "id") reject(["conversationEntry", "target", "id"]);
  for (const [side, ports] of Object.entries({ inputs: projection.inputs, outputs: projection.outputs })) {
    for (const [name, port] of Object.entries(ports)) {
      const objectType = port.kind === "object"
        ? port.objectType
        : port.kind === "list" && port.items.kind === "object"
          ? port.items.objectType
          : undefined;
      if (objectType !== undefined && objectType !== "@any" && !Object.hasOwn(platformObjectTypes, objectType)) reject([side, name]);
    }
  }
  for (const [name, datum] of Object.entries(projection.data)) {
    const source = datum.source;
    if ("type" in source && source.type.kind !== "PlatformObjectType") reject(["data", name, "source", "type"]);
    if ("object" in source && "literal" in source.object) reject(["data", name, "source", "object", "literal"]);
    const declaration = directReadDeclaration(projection, datum);
    for (const [param, value] of Object.entries(datum.params)) {
      if (!("literal" in value)) continue;
      const parameter = declaration && panelReadParameterId(declaration, param);
      const scopedType = (parameter === "className" || parameter === "ontologyType")
        && typeof value.literal === "string" && !Object.hasOwn(platformObjectTypes, value.literal);
      const scopedIdentity = parameter !== undefined && domainIdentityParameters.has(parameter);
      const heldChoices = parameter === "optionValues" && Array.isArray(value.literal) && value.literal.length > 0;
      if (scopedType || scopedIdentity || heldChoices || containsObjectIdentity(value.literal))
        reject(["data", name, "params", param, "literal"]);
    }
  }
  for (const [name, binding] of Object.entries(projection.operations ?? {})) {
    if (binding.operation.kind === "Action") reject(["operations", name, "operation", "id"]);
    if (binding.target && "literal" in binding.target) reject(["operations", name, "target", "literal"]);
    for (const [param, value] of Object.entries(binding.params ?? {})) {
      if ("literal" in value && containsObjectIdentity(value.literal))
        reject(["operations", name, "params", param, "literal"]);
    }
  }
  for (const [key, value] of Object.entries(projection.config)) {
    if (containsObjectIdentity(value)) reject(["config", key]);
  }
}

const builtinProjectionDefinition = projectionDefinition.extend({
  visibility: builtinVisibility,
  componentId: projectionDefinition.shape.componentId.refine(
    componentId => !isDomainComponentId(componentId), domainProjectionBinding("componentId"),
  ),
});
export const builtinProductProjectionInputSchema = builtinProjectionDefinition.superRefine(validateBuiltinProjection);
export type BuiltinProductProjectionInput = z.infer<typeof builtinProductProjectionInputSchema>;

export const chartProjectionSchema = chartProjectionDefinition.extend(domainProductRecordFields).superRefine(validateDirectProjection);
export const productProjectionSchema = z.union([
  chartProjectionSchema,
  ordinaryProjectionDefinition.extend(domainProductRecordFields).superRefine(validateDirectProjection),
  builtinProjectionDefinition.extend(builtinProductRecordFields).superRefine(validateBuiltinProjection),
]);
export type ProductProjection = z.infer<typeof productProjectionSchema>;
export const currentProjectionRecordSchema = productProjectionSchema;
export type CurrentProjectionRecord = ProductProjection;
export const directProjectionInputSchema = productProjectionInputSchema;
export type DirectProjectionInput = ProductProjectionInput;
export const directProjectionSchema = productProjectionSchema;
export type DirectProjection = ProductProjection;

const panelContentByteLimit = 256 * 1024;
const panelText = z.string().refine(value => new TextEncoder().encode(value).byteLength <= panelContentByteLimit,
  "Panel text must not exceed 256 KiB");
/** The flat panel message key used as the localized panel name by the host. */
export const PANEL_NAME_MESSAGE_KEY = "panel.name";

/** Panel-authored text, by locale and literal flat key, using the platform's named interpolation syntax. */
export const panelMessagesSchema = z.record(z.string().min(1), z.record(panelMessageKeySchema, z.string()))
  .refine(messages => new TextEncoder().encode(JSON.stringify(messages)).byteLength <= panelContentByteLimit,
    "Panel messages must not exceed 256 KiB")
  .superRefine((messages, ctx) => {
    for (const [locale, entries] of Object.entries(messages)) {
      const name = entries[PANEL_NAME_MESSAGE_KEY];
      if (name !== undefined && !productNameSchema.safeParse(name).success) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [locale, PANEL_NAME_MESSAGE_KEY],
          message: "A localized panel name must contain 1 to 200 characters" });
      }
    }
  });
export type PanelMessages = z.infer<typeof panelMessagesSchema>;

/** The shared sources of a registered panel or workspace candidate. */
export const productPanelContentSchema = z.object({
  html: panelText,
  module: panelText.optional(),
  style: panelText.optional(),
  recipes: panelText.optional(),
  messages: panelMessagesSchema.optional(),
}).strict();
export type ProductPanelContent = z.infer<typeof productPanelContentSchema>;

export const panelDefinitionContentSchema = z.object({
  content: productPanelContentSchema,
  manifest: panelManifestSchema,
  theme: panelThemeOverridesSchema.optional(),
  template: z.boolean().optional(),
}).strict();

export type PanelDefinitionContent = z.infer<typeof panelDefinitionContentSchema>;
export const productPanelInputSchema = panelDefinitionContentSchema.extend(editableDefinitionFields);
export type ProductPanelInput = z.infer<typeof productPanelInputSchema>;

function validateBuiltinPanel(panel: PanelDefinitionContent, ctx: z.RefinementCtx) {
  const reject = (path: (string | number)[]) => ctx.addIssue({
    code: z.ZodIssueCode.custom, path, message: `Platform-supplied panels cannot bind a domain object: ${path.join(".")}`,
  });
  for (const [name, member] of Object.entries(panel.manifest.members)) {
    const { target, inputs } = member;
    const path = ["manifest", "members", name];
    if ("projectionId" in target && !builtinProductIdSchema.safeParse(target.projectionId).success)
      reject([...path, "target", "projectionId"]);
    if ("panelId" in target && !builtinProductIdSchema.safeParse(target.panelId).success)
      reject([...path, "target", "panelId"]);
    if ("candidates" in target && "panelIds" in target.candidates) {
      target.candidates.panelIds.forEach((panelId, index) => {
        if (!builtinProductIdSchema.safeParse(panelId).success) reject([...path, "target", "candidates", "panelIds", index]);
      });
    }
    for (const [port, input] of Object.entries(inputs ?? {})) {
      if ("literal" in input && containsObjectIdentity(input.literal)) reject([...path, "inputs", port, "literal"]);
    }
  }
  for (const [name, state] of Object.entries(panel.manifest.state)) {
    if (state.default !== undefined && containsObjectIdentity(state.default)) reject(["manifest", "state", name, "default"]);
  }
  for (const name of Object.keys(panel.manifest.components ?? {})) {
    reject(["manifest", "components", name]);
  }
}

const builtinPanelDefinition = productPanelInputSchema.extend({ visibility: builtinVisibility });
export const builtinProductPanelInputSchema = builtinPanelDefinition.superRefine(validateBuiltinPanel);
export type BuiltinProductPanelInput = z.infer<typeof builtinProductPanelInputSchema>;

export const productPanelSchema = z.discriminatedUnion("visibility", [
  productPanelInputSchema.extend(domainProductRecordFields),
  builtinPanelDefinition.extend(builtinProductRecordFields),
]).superRefine((panel, ctx) => {
  if (panel.visibility === "platform") validateBuiltinPanel(panel, ctx);
});
export type ProductPanel = z.infer<typeof productPanelSchema>;
export const currentPanelRecordSchema = productPanelSchema;

/** Resolve a panel's localized name or its stored default. */
export function productPanelDisplayName(panel: Pick<ProductPanel, "name" | "content">, locale: string, defaultLocale: string): string {
  const messages = panel.content.messages;
  return messages?.[locale]?.[PANEL_NAME_MESSAGE_KEY]?.trim()
    || messages?.[defaultLocale]?.[PANEL_NAME_MESSAGE_KEY]?.trim()
    || panel.name;
}

/** An entry shipped by the platform must point to a panel shipped by the platform. */
export const builtinApplicationPanelUseSchema = applicationPanelUseSchema.extend({ panelId: builtinProductIdSchema });

export function isNativeApplicationEntry(entry: ApplicationMenuEntry): entry is BuiltinNativeEntry {
  return "kind" in entry && entry.kind === "native";
}

export function isFrameConversationEntry(entry: ApplicationMenuEntry): entry is FrameConversationEntry {
  return "kind" in entry && entry.kind === "frame-conversation";
}

/** The platform's one standard conversation implementation mounted for an application's frame-conversation entry. */
export const PLATFORM_CONVERSATION_PANEL_ID = "builtin-product-agents-conversation";

export function isApplicationPanelUse(entry: ApplicationMenuEntry): entry is ApplicationPanelUse {
  return "panelId" in entry;
}

export const panelUseRefSchema = z.object({ applicationId: id, useId: id }).strict();
export type PanelUseRef = z.infer<typeof panelUseRefSchema>;

export const applicationEntryResolutionQuerySchema = z.union([
  z.object({ path: applicationPanelUsePathSchema }).strict(),
  panelUseRefSchema,
]);
export type ApplicationEntryResolutionQuery = z.infer<typeof applicationEntryResolutionQuerySchema>;

export const applicationEntryResolutionSchema = z.object({
  applicationId: id,
  use: applicationMenuEntrySchema,
  framePanelId: id.optional(),
  theme: panelThemeOverridesSchema.optional(),
  menu: applicationEntryMenuSchema,
  pageSkillContext: pageSkillContextSchema.optional(),
}).strict();
export type ApplicationEntryResolution = z.infer<typeof applicationEntryResolutionSchema>;

/** Only the host hands this context to an application's frame. */
export const currentApplicationEntrySchema = panelUseRefSchema.extend({
  pageKey: applicationPanelUseSchema.shape.pageKey,
  panelId: applicationPanelUseSchema.shape.panelId.optional(),
  kind: z.enum(["panel", "native", "frame-conversation"]).optional(),
  path: applicationPanelUsePathSchema,
}).readonly();
export type CurrentApplicationEntry = z.infer<typeof currentApplicationEntrySchema>;

export const applicationFrameContextSchema = z.object({
  currentEntry: currentApplicationEntrySchema,
  menu: applicationEntryMenuSchema,
}).strict().readonly();
export type ApplicationFrameContext = z.infer<typeof applicationFrameContextSchema>;

export function applicationFrameContextOf({ applicationId, use, menu }: ApplicationEntryResolution): ApplicationFrameContext {
  const { id: useId, pageKey, path } = use;
  const placement = isApplicationPanelUse(use) ? { kind: "panel", panelId: use.panelId } : { kind: use.kind };
  return applicationFrameContextSchema.parse({ currentEntry: { applicationId, useId, pageKey, path, ...placement }, menu });
}

/** Origin of reads on a frame's own members. Resolve the granted frame from the application use. */
export const applicationFrameSourceSchema = panelUseRefSchema.extend({ kind: z.literal("frame") });
export type ApplicationFrameSource = z.infer<typeof applicationFrameSourceSchema>;

export const APPLICATION_PANEL_REFERENCES_PATH = "/internal/product-panels/validate-references";
/** The platform service authenticates the Java caller. The independently authenticated registrant must match this header. */
export const APPLICATION_REGISTRANT_HEADER = "X-Ontomato-Application-Registrant";
export const applicationIconValidationRequestSchema = z.object({
  kind: z.literal("icon"),
  domainId: id,
  icon: domainApplicationIconSchema,
}).strict();

/** Registration requires the registrant's USE of the declared roots and frame, and validates the fixed closure. */
export const applicationPanelReferencesRequestSchema = z.object({
  domainId: id,
  /** Target application ID when validating a domain application's panel and asset closure. */
  applicationId: id.optional(),
  /** Submit on creation or when the icon changes. Unchanged stored values are not checked here. */
  icon: domainApplicationIconSchema.optional(),
  framePanelId: id.optional(),
  frameConversationEntryIds: z.array(id).optional(),
  initialOpenEntries: z.array(initialEntryRootSchema).optional(),
  uses: z.array(applicationPanelUseSchema.pick({ id: true, panelId: true, inputs: true, defaultAgent: true, pageComposer: true }).extend({
    icon: domainApplicationIconSchema.optional(),
  })),
  theme: applicationEntrySettings.theme,
  delivery: applicationDeliverySchema.pick({ panels: true, projections: true }),
}).strict();
export type ApplicationPanelReferencesRequest = z.infer<typeof applicationPanelReferencesRequestSchema>;

/** The Java declaration is the sole takeover authority, including for legacy writers. */
export const panelApplicationEntrySchema = z.object({
  path,
  renderer: z.literal("panels"),
}).strict();
export type PanelApplicationEntry = z.infer<typeof panelApplicationEntrySchema>;

export const applicationFrameReadQuerySchema = panelUseRefSchema.extend({ source: applicationFrameSourceSchema.shape.kind });
/** Frame reads take a registered use as routing input; they do not read entrance skill context. */
export const productPanelReadQuerySchema = z.union([
  z.object({}).strict(),
  applicationFrameReadQuerySchema,
]);
export const productPanelSnapshotQuerySchema = productPanelReadQuerySchema;
export type ProductPanelReadQuery = z.infer<typeof productPanelReadQuerySchema>;

const includeProjectionsQuery = { includeProjections: z.literal("1").optional() };
/** A registered placement can supply the entry's declared inputs for bundling. */
export const productPanelGetQuerySchema = z.union([
  z.object({ ...includeProjectionsQuery, view: z.literal("1").optional() }).strict(),
  applicationFrameReadQuerySchema.extend(includeProjectionsQuery).strict(),
  panelUseRefSchema.extend({ source: z.literal("registered"), includeProjections: z.literal("1"), view: z.literal("1").optional() }),
]);
export type ProductPanelGetQuery = z.infer<typeof productPanelGetQuerySchema>;

/** The source card owner creates chart projections; ordinary updates may only edit chart metadata. */
export const registerProductProjectionRequestSchema = z.union([
  ordinaryProjectionDefinition.extend({ revision: z.number().int().nonnegative(), publicationAccess: objectPublicationAccessSchema.optional() }).superRefine(validateDirectProjection),
  z.object({ ...editableDefinitionFields, componentId: z.literal(METRIC_CHART_COMPONENT), revision: currentRecordFields.revision }).strict(),
]);
export type RegisterProductProjectionRequest = z.infer<typeof registerProductProjectionRequestSchema>;
export const registerDirectProjectionRequestSchema = registerProductProjectionRequestSchema;

/** GET and PUT return the same current record; neither accepts a historical revision selector. */
export const productProjectionResponseSchema = z.object({ projection: currentProjectionRecordSchema }).strict();
export type ProductProjectionResponse = z.infer<typeof productProjectionResponseSchema>;

/** The authorized render read may include source for the one component the projection names. */
export const productProjectionRenderResponseSchema = productProjectionResponseSchema.extend({
  domainComponent: domainComponentRuntimeSchema.optional(),
});
export type ProductProjectionRenderResponse = z.infer<typeof productProjectionRenderResponseSchema>;

/**
 * Source registration accepts only the card identity. The owner authorizes the source and derives the binding,
 * inputs, and stable projection identity in the caller's domain. The initial projection is private, with the card's
 * name and an empty description. Subsequent sharing uses existing grants. Re-registering returns the same identity.
 */
export const registerChartProjectionRequestSchema = chartProjectionSourceSchema;
export const registerChartProjectionResponseSchema = z.object({ projection: chartProjectionSchema }).strict();

/**
 * Lookup first checks source readability with the dashboard owner. An accessible card without a registration returns
 * null. For a registered projection, the product grant check either authorizes returning its identity or refuses the request.
 */
export const chartProjectionLookupResponseSchema = z.object({ projectionId: id.nullable() }).strict();

/** The projection's edit grant permits updating the source template's drawing. */
export const updateChartProjectionSourceRequestSchema = z.object({
  chartFile: dashboardChartFileSchema.pick({ content: true }),
}).strict();

/** Dashboard edits and deletes refuse removal of a referenced source card. Account cleanup removes its registered projections with the card. */
export const CHART_SOURCE_IN_USE = "CHART_SOURCE_IN_USE";
export const chartSourceInUseErrorSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  code: z.literal(CHART_SOURCE_IN_USE),
  details: z.object({ projectionIds: z.array(id).nonempty() }).strict(),
}).strict();

export const registerProductPanelRequestSchema = productPanelInputSchema.extend({
  publicationAccess: objectPublicationAccessSchema.optional(),
  revision: z.number().int().nonnegative(),
});
export type RegisterProductPanelRequest = z.infer<typeof registerProductPanelRequestSchema>;

/**
 * One projection bundled into a panel record read (`?includeProjections=1`): either the authorized render
 * payload, or a per-member 403/404 isolation state so one unavailable member does not fail the whole panel read.
 */
export const unavailablePanelProjectionSchema = z.object({
  status: z.literal("unavailable"),
  httpStatus: z.union([z.literal(403), z.literal(404)]),
  message: z.string(),
}).strict();

export const bundledPanelProjectionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    projection: currentProjectionRecordSchema,
    domainComponent: domainComponentRuntimeSchema.optional(),
  }).strict(),
  unavailablePanelProjectionSchema,
]);
export type BundledPanelProjection = z.infer<typeof bundledPanelProjectionSchema>;

export const productPanelResponseSchema = z.object({
  panel: currentPanelRecordSchema,
  projections: z.record(id, bundledPanelProjectionSchema).optional(),
  /** Author-registered components declared in `panel.manifest.components` for direct template/slot rendering. */
  domainComponents: z.record(domainComponentIdSchema, domainComponentRuntimeSchema).optional(),
  /** Current published asset manifest for the consuming application, when read in an application context. */
  applicationAssets: applicationAssetManifestSchema.optional(),
}).strict();
export type ProductPanelResponse = z.infer<typeof productPanelResponseSchema>;

export const APPLICATION_OPEN_PATH = "/product-panels/application-entry";
export const applicationOpenResponseSchema = applicationEntryResolutionSchema.extend({
  allowStandalone: z.boolean(),
  frame: productPanelResponseSchema.nullable(),
  content: productPanelResponseSchema.nullable(),
});
export type ApplicationOpenResponse = z.infer<typeof applicationOpenResponseSchema>;

const productCurrentSummarySchema = z.object({
  ...editableDefinitionFields,
  id: domainProductRecordFields.id,
  ownerId: domainProductRecordFields.ownerId,
  updatedAt: currentRecordFields.updatedAt,
  revision: currentRecordFields.revision,
  editable: domainProductRecordFields.editable,
}).strict();
const builtinProductCurrentSummarySchema = productCurrentSummarySchema.extend({
  id: builtinProductRecordFields.id,
  ownerId: builtinProductRecordFields.ownerId,
  visibility: builtinVisibility,
  editable: builtinProductRecordFields.editable,
});
const panelSummaryFields = {
  ...panelDefinitionContentSchema.pick({ template: true }).shape,
  /** Derived count of declared members in the panel's manifest. */
  memberCount: z.number().int().nonnegative().optional(),
};
const projectionSummaryFields = {
  ...projectionDefinition.pick({ componentId: true }).shape,
  /** Derived object types bound by the projection's existing data, operation, or chart bindings. */
  objectTypes: z.array(z.string().min(1)).optional(),
};

/** Platform operation IDs owned by the given platform object type, used when matching operation-bound projections. */
export function platformOperationsOwnedByType(objectType: string): string[] {
  const entry = Object.hasOwn(platformObjectTypes, objectType) ? platformObjectTypes[objectType] : undefined;
  return entry?.operations ? [...entry.operations] : [];
}

/** Declared ontology layer for a platform object type, or null for customer ontology classes and unknown IDs. */
export function platformLayerOfObjectType(objectType: string): string | null {
  const entry = Object.hasOwn(platformObjectTypes, objectType) ? platformObjectTypes[objectType] : undefined;
  return entry?.layer ?? null;
}

function addConcreteBoundObjectType(target: Set<string>, value: unknown) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "@any" || trimmed === "@binding" || trimmed.startsWith("@data:")) return;
  target.add(trimmed);
}

function collectInputPortObjectTypes(target: Set<string>, port: unknown) {
  if (!port || typeof port !== "object" || Array.isArray(port)) return;
  const record = port as Record<string, unknown>;
  if (record.kind === "object") {
    addConcreteBoundObjectType(target, record.objectType);
    return;
  }
  if (record.kind === "child-object") {
    addConcreteBoundObjectType(target, record.parentType);
    return;
  }
  if (record.kind === "list") {
    const items = record.items;
    if (items && typeof items === "object" && !Array.isArray(items) && (items as Record<string, unknown>).kind === "object") {
      addConcreteBoundObjectType(target, (items as Record<string, unknown>).objectType);
    }
    return;
  }
  if (record.kind === "object-union") {
    if (Array.isArray(record.objectTypes)) {
      for (const item of record.objectTypes) addConcreteBoundObjectType(target, item);
    }
    if (Array.isArray(record.layers)) {
      const layerSet = new Set(record.layers.filter((item): item is string => typeof item === "string"));
      for (const [typeId, declaration] of Object.entries(platformObjectTypes)) {
        if (declaration.layer && layerSet.has(declaration.layer)) target.add(typeId);
      }
    }
  }
}

/**
 * Derive the sorted unique object type IDs bound by a projection definition from its existing facts:
 * data sources (type, literal object, input port), operation targets/platform-operation owners, and chart metricId.
 */
export function projectionBoundObjectTypes(definition: unknown): string[] {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return [];
  const def = definition as Record<string, unknown>;
  const inputs = def.inputs && typeof def.inputs === "object" && !Array.isArray(def.inputs)
    ? (def.inputs as Record<string, unknown>)
    : {};
  const types = new Set<string>();

  if (def.data && typeof def.data === "object" && !Array.isArray(def.data)) {
    for (const datum of Object.values(def.data as Record<string, unknown>)) {
      if (!datum || typeof datum !== "object" || Array.isArray(datum)) continue;
      const source = (datum as Record<string, unknown>).source;
      if (!source || typeof source !== "object" || Array.isArray(source)) continue;
      const src = source as Record<string, unknown>;
      if (src.type && typeof src.type === "object" && !Array.isArray(src.type)) {
        addConcreteBoundObjectType(types, (src.type as Record<string, unknown>).id);
        continue;
      }
      if (src.object && typeof src.object === "object" && !Array.isArray(src.object)) {
        const obj = src.object as Record<string, unknown>;
        if (obj.literal && typeof obj.literal === "object" && !Array.isArray(obj.literal)) {
          addConcreteBoundObjectType(types, (obj.literal as Record<string, unknown>).className);
        } else if (typeof obj.input === "string") {
          collectInputPortObjectTypes(types, inputs[obj.input]);
        }
      }
    }
  }

  if (def.operations && typeof def.operations === "object" && !Array.isArray(def.operations)) {
    for (const binding of Object.values(def.operations as Record<string, unknown>)) {
      if (!binding || typeof binding !== "object" || Array.isArray(binding)) continue;
      const opBinding = binding as Record<string, unknown>;
      if (opBinding.target && typeof opBinding.target === "object" && !Array.isArray(opBinding.target)) {
        const target = opBinding.target as Record<string, unknown>;
        if (target.literal && typeof target.literal === "object" && !Array.isArray(target.literal)) {
          addConcreteBoundObjectType(types, (target.literal as Record<string, unknown>).className);
        } else if (typeof target.input === "string") {
          collectInputPortObjectTypes(types, inputs[target.input]);
        }
      }
      if (opBinding.operation && typeof opBinding.operation === "object" && !Array.isArray(opBinding.operation)) {
        const op = opBinding.operation as Record<string, unknown>;
        if (op.kind === "PlatformOperation" && typeof op.id === "string") {
          addConcreteBoundObjectType(types, platformOperationOwners.get(op.id));
        }
      }
    }
  }

  if (typeof def.metricId === "string" && def.metricId.trim().length > 0) {
    types.add(METRIC_VIEW);
  }

  return [...types].sort();
}
export const productPanelSummarySchema = z.discriminatedUnion("visibility", [
  productCurrentSummarySchema.extend(panelSummaryFields),
  builtinProductCurrentSummarySchema.extend(panelSummaryFields),
]);
export const productProjectionSummarySchema = z.discriminatedUnion("visibility", [
  productCurrentSummarySchema.extend(projectionSummaryFields),
  builtinProductCurrentSummarySchema.extend(projectionSummaryFields),
]);
export type ProductPanelSummary = z.infer<typeof productPanelSummarySchema>;
export type ProductProjectionSummary = z.infer<typeof productProjectionSummarySchema>;

const productCataloguePageSchema = z.object({
  nextCursor: productCatalogCursorSchema.nullable(),
  /** Total visible items matching the query filters, ignoring pagination cursor and page limit. */
  total: z.number().int().nonnegative().optional(),
}).strict();
export const productPanelListResponseSchema = productCataloguePageSchema.extend({
  items: z.array(productPanelSummarySchema),
  /** Only records this catalogue read is authorized to list can appear here. */
  unavailableItems: z.array(z.object({ id, reason: z.string().min(1), revision: currentRecordFields.revision.optional() }).strict()).optional(),
});
export const productProjectionListResponseSchema = productCataloguePageSchema.extend({
  items: z.array(productProjectionSummarySchema),
});
export type ProductPanelListResponse = z.infer<typeof productPanelListResponseSchema>;
export type ProductProjectionListResponse = z.infer<typeof productProjectionListResponseSchema>;

export const deleteProductCurrentQuerySchema = z.object({
  revision: z.coerce.number().pipe(currentRecordFields.revision),
}).strict();
/** A panel may be removed by ID even when its stored definition cannot supply a revision to the reader. */
export const deleteProductPanelQuerySchema = deleteProductCurrentQuerySchema.partial();
export const deleteProductCurrentResponseSchema = z.object({ success: z.literal(true) }).strict();
export const deleteProductPanelResponseSchema = deleteProductCurrentResponseSchema.extend({
  deletedProjectionIds: z.array(id),
  retainedProjectionIdsWithoutEdit: z.array(id),
});

/** Copy returns the same response shape as reading the new current record. */
export const copyProductCurrentRequestSchema = domainProductIdParamsSchema.extend({
  name: editableDefinitionFields.name,
});
/** A guarded update is allowed only while this panel is the projection's sole user. */
export const PROJECTION_REUSE_PANEL_HEADER = "X-Ontomato-Projection-Reuse-Panel";

export const PRODUCT_IN_USE = "PRODUCT_IN_USE";
const productInUseErrorSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  code: z.literal(PRODUCT_IN_USE),
}).strict();
export const productProjectionInUseErrorSchema = productInUseErrorSchema.extend({
  details: productProjectionUsedBySchema,
});
export const productPanelInUseErrorSchema = productInUseErrorSchema.extend({
  details: productPanelUsedBySchema,
});


/** Diagnostic-only rewrite guidance for member-read shapes retired from the 5.0 development line. */
export const retiredProductReadResultGuidance = {
  productProjectionList: "productProjectionList has retired from member reads; bind the projection catalogue's query read and consume panelRecordQuery. The catalogue API keeps its own complete summary contract.",
  productPanelList: "productPanelList has retired from member reads; bind the panel catalogue's query read and consume panelRecordQuery. The catalogue API keeps unavailable items outside visible rows.",
  productProjectionRecord: "productProjectionRecord has retired from member reads; bind the projection record read and consume panelRecord. Full projection definitions remain the projection owner's editing contract.",
  productPanelRecord: "productPanelRecord has retired from member reads; bind the panel record read and consume panelRecord. Full panel definitions remain the panel owner's editing contract.",
} as const;

/** Java GET/PUT /platform/applications/:applicationId/panel-uses. */
export const applicationPanelUsesParamsSchema = z.object({ applicationId: id }).strict();

/**
 * Create a panels application or replace an existing panels application's use relations.
 * Java rejects an existing application whose entry renderer is not panels: this API cannot perform a takeover.
 */
export const registerApplicationPanelUsesRequestSchema = z.object({
  entry: panelApplicationEntrySchema,
  panelUses: z.array(panelApplicationEntryUseSchema),
  /** Required when creating an application; omitted updates retain existing metadata. */
  declaration: applicationMetadataSchema.optional(),
  /** Entries to grant to the domain's default policy on first registration. */
  initialOpenEntryIds: z.array(applicationPanelUseSchema.shape.id).optional(),
  /** Whether the application allows standalone open (`standalone=1`) and exposes an external link; defaults to true. */
  allowStandalone: z.boolean().optional(),
  ...applicationEntrySettings,
}).strict();
export type RegisterApplicationPanelUsesRequest = z.infer<typeof registerApplicationPanelUsesRequestSchema>;

/** Internal product subscription branch; readers reload the ID from its current owner. */
export const productDefinitionChangedEventSchema = z.object({
  kind: z.literal("definition-changed"),
  domainId: id,
  target: z.object({ kind: z.enum(["projection", "panel"]), id }).strict(),
}).strict();
export type ProductDefinitionChangedEvent = z.infer<typeof productDefinitionChangedEventSchema>;
