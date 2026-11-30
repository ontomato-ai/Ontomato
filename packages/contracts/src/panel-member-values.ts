import { z } from "zod";
import { runtimeJsonValueSchema } from "./agent-runtime-values";
import { formFieldErrorSchema } from "./form-fields";
import { platformOntologyLayers } from "./platform-object-identifiers";

/* The registered manifest describes a panel instance's state, placements, ports and events. Resource owners
 * describe their own operations. A frame and a direct instance consume the same registered declaration. */

export const key = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !["__proto__", "constructor", "prototype"].includes(value), "Reserved key");

export const panelObjectIdentitySchema = z.object({
  objectType: key,
  primaryKey: z.string().min(1).max(1000),
}).strict();

export type PanelObjectIdentity = z.infer<typeof panelObjectIdentitySchema>;

/** A flat reference into the current panel's content.messages. */
export const panelMessageKeySchema = z.string().min(1);

const ontologyTypeId = z.string().min(1).max(200);

export const ontologyObjectTypeSchema = z.object({ kind: z.literal("object"), objectType: ontologyTypeId }).strict();

const ontologyScalarTypeSchema = z.object({
  kind: z.literal("scalar"), type: z.enum(["string", "number", "boolean", "date"]),
}).strict();

export const ontologyChildObjectTypeSchema = z.object({
  kind: z.literal("child-object"), parentType: ontologyTypeId, collection: key,
}).strict();

export type OntologyChildObjectType = z.infer<typeof ontologyChildObjectTypeSchema>;

const explicitObjectUnionTypeSchema = z.object({
  kind: z.literal("object-union"),
  objectTypes: z.array(ontologyTypeId).nonempty(),
}).strict();

const layeredObjectUnionTypeSchema = z.object({
  kind: z.literal("object-union"),
  layers: z.array(z.enum(platformOntologyLayers)).nonempty(),
}).strict();

/** One selected object drawn from the declared layers, explicit types, or both. */
export const ontologyObjectUnionTypeSchema = z.union([
  explicitObjectUnionTypeSchema,
  layeredObjectUnionTypeSchema,
  layeredObjectUnionTypeSchema.merge(explicitObjectUnionTypeSchema),
]);

export type OntologyObjectUnionType = z.infer<typeof ontologyObjectUnionTypeSchema>;

export const panelListItemTypeSchema = z.union([
  ontologyObjectTypeSchema,
  ontologyObjectUnionTypeSchema,
  ontologyScalarTypeSchema,
]);

export const panelListTypeSchema = z.object({ kind: z.literal("list"), items: panelListItemTypeSchema }).strict();

/** The vocabulary for consumers that bind only a single known object type or a scalar. */
export const singleOntologyParameterTypeSchema = z.discriminatedUnion("kind", [
  ontologyObjectTypeSchema, ontologyScalarTypeSchema,
]);

/** Projection ports may carry scalar values, object identities, child identities or an instance's checked collection. */
export const ontologyParameterTypeSchema = z.union([
  singleOntologyParameterTypeSchema,
  ontologyObjectUnionTypeSchema,
  ontologyChildObjectTypeSchema,
  panelListTypeSchema,
]);

export type OntologyParameterType = z.infer<typeof ontologyParameterTypeSchema>;

/**
 * Where a slot's input value comes from: one field of this panel's state. A slot never reads another panel's state, and
 * an instance's own selection is what its slots see.
 */
export const panelStateRefSchema = z.object({ state: key }).strict();

export type PanelStateRef = z.infer<typeof panelStateRefSchema>;

export const panelStateFieldRefSchema = z.object({
  state: key,
  field: z.enum(["primaryKey", "objectType"]),
}).strict();

export type PanelStateFieldRef = z.infer<typeof panelStateFieldRefSchema>;

const panelReadOperationFormFieldRefSchema = z.object({
  slot: key,
  path: formFieldErrorSchema.shape.field,
}).strict();

const panelOperationInputRefSchema = z.union([
  panelStateRefSchema,
  z.object({ formField: panelReadOperationFormFieldRefSchema }).strict(),
]);

/** Values supplied by the placing panel to a read operation. */
export const panelReadOperationInputsSchema = z.object({
  draft: z.object({ slot: key }).strict().optional(),
  parameters: z.union([
    panelOperationInputRefSchema,
    z.object({ fields: z.record(key, panelOperationInputRefSchema) }).strict(),
  ]),
  bindingId: panelOperationInputRefSchema.optional(),
}).strict();

export type PanelReadOperationInputs = z.infer<typeof panelReadOperationInputsSchema>;

/**
 * An operation as the agent and the header both receive it. `handlerRef` names an operation the SDK publishes; it is
 * never a URL, SQL or function source, so a described operation is one somebody registered (overall design 5.1). The
 * SDK receives the owner's admitted operation description. A state operation comes from the panel's own declaration.
 */
export const panelOperationIdSchema = z.string().min(1);

/** The owner's reason, in the reader's language, that this operation would currently be refused. */
export const panelOperationUnavailableSchema = z.object({
  reason: z.string().min(1).max(500),
}).strict();

/** An existing record or the form's create target, using the operation's existing draft identity. */
export const panelFormTargetSchema = z.discriminatedUnion("kind", [
  panelObjectIdentitySchema.extend({ kind: z.literal("object") }),
  z.object({ kind: z.literal("draft"), id: z.string().min(1).max(200).optional() }).strict(),
]);

export type PanelFormTarget = z.infer<typeof panelFormTargetSchema>;

export const panelOperationCallSchema = z
  .object({
    /** The object the call acts on: an ontology reference, or a draft target that may not exist yet. */
    target: panelFormTargetSchema.nullable(),
    /** What the caller supplies, by the operation's `inputSchema`; a form save's is the owner's form values. */
    input: z.record(key, z.unknown()).default({}),
  })
  .strict();

export type PanelOperationCall = z.infer<typeof panelOperationCallSchema>;

const themeOverridesByMode = z.record(key, z.string().trim());

/** Applications, panels and placements override the same public design tokens. */
export const panelThemeOverridesSchema = z.object({
  light: themeOverridesByMode.optional(),
  dark: themeOverridesByMode.optional(),
}).strict();

export type PanelThemeOverrides = z.infer<typeof panelThemeOverridesSchema>;

export const panelFixedMemberTargetSchema = z.union([
  z.object({ projectionId: key }).strict(),
  z.object({ panelId: key }).strict(),
]);

export type PanelFixedMemberTarget = z.infer<typeof panelFixedMemberTargetSchema>;

const panelIdCandidates = z.object({ panelIds: z.array(key).nonempty() }).strict();

const projectionIdCandidates = z.object({ projectionIds: z.array(key).nonempty() }).strict();

const objectDetailCandidates = z.object({ rule: z.literal("objectDetail") }).strict();

const usableCandidates = z.object({ rule: z.literal("usable") }).strict();

export const panelPlacementCandidatesSchema = z.union([
  panelIdCandidates, projectionIdCandidates, objectDetailCandidates, usableCandidates,
]);

export const panelCurrentEntryTargetSchema = z.object({
  fromPlatform: z.literal("currentEntry"), candidates: z.object({ rule: z.literal("applicationEntry") }).strict(),
}).strict();

export const panelMemberTargetSchema = z.union([
  panelFixedMemberTargetSchema,
  z.object({ fromState: key, candidates: panelPlacementCandidatesSchema }).strict(),
  panelCurrentEntryTargetSchema,
]);

export type PanelMemberTarget = z.infer<typeof panelMemberTargetSchema>;

export const literalValue = z.object({ literal: runtimeJsonValueSchema }).strict();

export const panelMemberOutputRefSchema = z.object({
  member: key,
  name: key,
  path: formFieldErrorSchema.shape.field.optional(),
}).strict();

export type PanelMemberOutputRef = z.infer<typeof panelMemberOutputRefSchema>;

export const panelMemberInputSchema = z.union([
  literalValue,
  panelStateRefSchema,
  panelStateFieldRefSchema,
  z.object({ output: panelMemberOutputRefSchema }).strict(),
]);

export type PanelMemberInput = z.infer<typeof panelMemberInputSchema>;

export const placementPorts = {
  inputs: z.record(key, panelMemberInputSchema).optional(),
  outputs: z.record(key, panelStateRefSchema).optional(),
  theme: panelThemeOverridesSchema.optional(),
};

export const panelPlacementTypeSchema = z.object({
  kind: z.literal("placement"), candidates: panelPlacementCandidatesSchema,
}).strict();

/** Typed grid layout port with optional column/row bounds and allowed group/item IDs. */
export const panelGridLayoutTypeSchema = z.object({
  kind: z.literal("grid-layout"),
  columns: z.number().int().min(1).max(24).optional(),
  maxRowSpan: z.number().int().min(1).max(24).optional(),
  groupIds: z.array(key).nonempty().optional(),
  itemIds: z.array(key).nonempty().optional(),
}).strict();

export type PanelGridLayoutType = z.infer<typeof panelGridLayoutTypeSchema>;

/** Generic structured JSON state (e.g. graph coordinates, date ranges, or personal UI layout preferences). */
export const panelJsonTypeSchema = z.object({ kind: z.literal("json") }).strict();

export const directPanelPortTypeSchema = z.union([
  ontologyParameterTypeSchema, panelPlacementTypeSchema, panelGridLayoutTypeSchema, panelJsonTypeSchema,
]);

export type DirectPanelPortType = z.infer<typeof directPanelPortTypeSchema>;

export const panelOperationDraftSchema = z.object({ slot: key }).strict();

export type PanelOperationDraft = z.infer<typeof panelOperationDraftSchema>;

export const panelMemberSchema = z.object({
  target: panelMemberTargetSchema,
  ...placementPorts,
  readOperationInputs: z.record(key, panelReadOperationInputsSchema).optional(),
  /** Maps a bound write operation's local name to the form member in this panel whose draft it submits. */
  operationDrafts: z.record(key, panelOperationDraftSchema).optional(),
}).strict();

export type PanelMember = z.infer<typeof panelMemberSchema>;

export const panelMembersPayloadSchema = z.record(key, panelMemberSchema);
