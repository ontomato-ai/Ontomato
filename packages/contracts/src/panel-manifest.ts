import {
  key, panelObjectIdentitySchema, panelMessageKeySchema, ontologyObjectTypeSchema,
  type OntologyObjectUnionType, panelStateRefSchema, type PanelStateRef, type PanelStateFieldRef,
  panelOperationIdSchema, panelOperationUnavailableSchema, panelFixedMemberTargetSchema,
  type PanelMemberTarget, literalValue, placementPorts, directPanelPortTypeSchema,
  type DirectPanelPortType, panelMembersPayloadSchema,
} from "./panel-member-values";
import { z } from "zod";
import { runtimeJsonObjectSchema, runtimeJsonValueSchema } from "./agent-runtime-values";
import {
  panelMemberItemKeySchema, panelObjectRefSchema, type PanelMemberItemKey, type PanelObjectRef,
} from "./panel-object-ref";
import { PRODUCT_PANEL, PRODUCT_PROJECTION, platformHasChildCollection, platformObjectTypes } from "./platform-object-types";
import { domainComponentIdSchema } from "./domain-component-runtime";
export {
  panelObjectIdentitySchema, type PanelObjectIdentity, panelMessageKeySchema,
  ontologyChildObjectTypeSchema, type OntologyChildObjectType, ontologyObjectUnionTypeSchema,
  type OntologyObjectUnionType, panelListItemTypeSchema, panelListTypeSchema,
  singleOntologyParameterTypeSchema, ontologyParameterTypeSchema, type OntologyParameterType,
  panelStateRefSchema, type PanelStateRef, panelStateFieldRefSchema, type PanelStateFieldRef,
  panelReadOperationInputsSchema, type PanelReadOperationInputs, panelOperationIdSchema,
  panelOperationUnavailableSchema, panelFormTargetSchema, type PanelFormTarget, panelOperationCallSchema,
  type PanelOperationCall, panelThemeOverridesSchema, type PanelThemeOverrides,
  panelFixedMemberTargetSchema, type PanelFixedMemberTarget, panelPlacementCandidatesSchema,
  panelCurrentEntryTargetSchema, panelMemberTargetSchema, type PanelMemberTarget,
  panelMemberOutputRefSchema, type PanelMemberOutputRef, panelMemberInputSchema, type PanelMemberInput,
  panelPlacementTypeSchema, panelGridLayoutTypeSchema, type PanelGridLayoutType, panelJsonTypeSchema,
  directPanelPortTypeSchema, type DirectPanelPortType, panelOperationDraftSchema, type PanelOperationDraft,
  panelMemberSchema, type PanelMember, panelMembersPayloadSchema,
} from "./panel-member-values";

export {
  panelMemberItemKeySchema,
  panelObjectRefSchema,
  type PanelMemberItemKey,
  type PanelObjectRef,
};

/** A child's key is unique within its owner's parent record, regardless of the view that presents it. */
export const panelChildObjectIdentitySchema = z.object({
  parent: panelObjectIdentitySchema,
  primaryKey: panelObjectIdentitySchema.shape.primaryKey,
}).strict();
export type PanelChildObjectIdentity = z.infer<typeof panelChildObjectIdentitySchema>;

const undeclaredCollection = { path: ["collection"], message: "Undeclared child collection for this parent type" };

/** The owner reads a collection within a specific parent record. */
export const panelChildCollectionQuerySchema = z.object({
  parent: panelObjectIdentitySchema,
  collection: key,
}).strict().refine(({ parent, collection }) => !parent.objectType.startsWith("platform:") || platformHasChildCollection(parent.objectType, collection), undeclaredCollection);
export type PanelChildCollectionQuery = z.infer<typeof panelChildCollectionQuerySchema>;

/** Resolve layer selectors against the current type declarations, keeping the selector in the stored manifest. */
export function objectUnionTypes(field: OntologyObjectUnionType): readonly string[] {
  const layers = "layers" in field ? field.layers : undefined;
  const layeredTypes = layers === undefined ? [] : Object.entries(platformObjectTypes)
    .filter(([, { layer }]) => layer !== undefined && layers.includes(layer))
    .map(([id]) => id);
  return [...new Set([...layeredTypes, ...("objectTypes" in field ? field.objectTypes : [])])];
}

export function matchesObjectType(field: OntologyObjectUnionType | z.infer<typeof ontologyObjectTypeSchema>, className: string): boolean {
  return field.kind === "object"
    ? field.objectType === "@any" || field.objectType === className
    : objectUnionTypes(field).includes(className);
}

/** Values that can cross the address and deep-link state boundary. */
export const panelDeepLinkStateValueSchema = runtimeJsonValueSchema;
export type PanelDeepLinkStateValue = z.infer<typeof panelDeepLinkStateValueSchema>;

/** Checked identities belong to the instance. The declared field supplies the object type of every member. */
export const panelObjectCollectionValueSchema = z.array(panelObjectRefSchema);

export const panelStateValueSchema = runtimeJsonValueSchema;
export type PanelStateValue = z.infer<typeof panelStateValueSchema>;

export function panelStateInputType(
  ref: PanelStateRef | PanelStateFieldRef, type: DirectPanelPortType | undefined,
): DirectPanelPortType | undefined {
  if (!("field" in ref)) return type;
  if (type?.kind === "object" || type?.kind === "object-union" || type?.kind === "child-object")
    return { kind: "scalar", type: "string" };
}

export function panelStateIdentityField(
  field: PanelStateFieldRef["field"], value: PanelObjectRef | PanelChildObjectIdentity | null | undefined,
): string | undefined {
  if (value == null) return undefined;
  if (field === "primaryKey") return value.primaryKey;
  return "parent" in value ? value.parent.objectType : value.className;
}

/**
 * What an operation does, which decides who may invoke it and how: a form save keeps the draft's unsaved/save/discard
 * cycle, an action is an explicit business operation (run now, disable, delete), and a state change is presentation or
 * navigation whose only effect is a value in an instance (overall design 5.1, 5.2).
 */
export const panelOperationKindSchema = z.enum(["form.save", "action", "state"]);
export type PanelOperationKind = z.infer<typeof panelOperationKindSchema>;

/**
 * An operation targets the instance's selected object or checked object list, or a form's draft target.
 */
export const panelOperationTargetSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("state"), state: key }).strict(),
  z.object({ source: z.literal("draft"), slot: key }).strict(),
  z.object({ source: z.literal("literal"), literal: panelObjectRefSchema }).strict(),
  z.object({ source: z.literal("row") }).strict(),
  z.object({ source: z.literal("none") }).strict(),
]);
export type PanelOperationTarget = z.infer<typeof panelOperationTargetSchema>;
export const panelOperationSchema = z
  .object({
    id: panelOperationIdSchema,
    label: z.string().min(1).max(200),
    kind: panelOperationKindSchema,
    unavailable: panelOperationUnavailableSchema.optional(),
    /** The parameters the operation takes, by name; a form save's parameters are the owner's form fields, read live. */
    inputSchema: runtimeJsonObjectSchema.default({}),
    /** Absent on a state operation: what it changes is the panel's own state, not an object. */
    target: panelOperationTargetSchema.optional(),
    /** The slot whose projection publishes this operation; absent on a state operation. */
    slot: key.optional(),
    /** The authorized placement of a nested publisher, relative to the opened panel. */
    memberPath: z.lazy(() => panelMemberPathSchema.nonempty()).optional(),
    handlerRef: z.string().min(1).max(300),
  })
  .strict()
  .superRefine((operation, ctx) => {
    if (operation.kind === "state") return;
    if (!operation.target)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["target"], message: `Operation '${operation.id}' must name the object it acts on` });
    if (!operation.slot)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slot"], message: `Operation '${operation.id}' must name the slot that publishes it` });
  });
export type PanelOperation = z.infer<typeof panelOperationSchema>;

/**
 * The ID of an operation a projection publishes: the slot it sits in and the operation's own name, so two instances of
 * one panel and two panels using one projection describe the same operation the same way.
 */
export function panelOperationId(member: string | readonly string[], operation: string) {
  const members = typeof member === "string" ? [member] : member;
  return [...members, operation].join(".");
}

/**
 * A state or navigation operation the panel declares itself: the effects it has are its own state, and it needs no
 * projection behind it.
 */
export const panelStateOperationSchema = z
  .object({
    id: key,
    labelKey: panelMessageKeySchema.max(200),
    kind: z.literal("state"),
    /** The fields it sets, by name, with the value each takes; a state operation writes nothing else. */
    sets: z.record(key, panelStateValueSchema).default({}),
  })
  .strict();
export type PanelStateOperation = z.infer<typeof panelStateOperationSchema>;

/**
 * A request to open one panel instance at a state: the application's panel use (its address and permission live on the
 * relation) and the deep-linkable state fields to restore. It is what an agent's `open` and a link both carry; a form
 * never travels here, only through the draft product (overall design 3.4).
 */
export const panelOpenRequestSchema = z
  .object({
    useId: z.string().min(1).max(200),
    state: z.record(key, panelDeepLinkStateValueSchema).default({}),
  })
  .strict();
export type PanelOpenRequest = z.infer<typeof panelOpenRequestSchema>;

export function candidateProjectionIds(target: PanelMemberTarget): readonly string[] {
  return "fromState" in target && "projectionIds" in target.candidates ? target.candidates.projectionIds : [];
}
const itemValue = z.object({ item: z.literal(true) }).strict();
const commandInputSchema = z.union([literalValue, panelStateRefSchema, itemValue]);
export const panelPlacementSchema = z.object({
  id: key,
  target: panelFixedMemberTargetSchema,
  inputs: z.record(key, commandInputSchema).optional(),
  outputs: placementPorts.outputs,
  theme: placementPorts.theme,
}).strict();
export type PanelPlacement = z.infer<typeof panelPlacementSchema>;

export const panelMemberPathSegmentSchema = z.object({
  member: key,
  itemKey: panelMemberItemKeySchema.optional(),
  selection: z.union([
    z.object({ stateValue: runtimeJsonValueSchema, target: panelFixedMemberTargetSchema }).strict(),
    z.object({ placement: panelPlacementSchema.pick({ id: true, target: true }) }).strict(),
  ]).optional(),
}).strict();
export const panelMemberPathSchema = z.array(panelMemberPathSegmentSchema);
export type PanelMemberPath = z.infer<typeof panelMemberPathSchema>;

/** One positioned item inside a typed `grid-layout` state value. */
export const panelGridLayoutItemSchema = z.object({
  id: key,
  colSpan: z.number().int().min(1).max(24),
  rowSpan: z.number().int().min(1).max(24),
  hidden: z.boolean().optional(),
}).strict();
export type PanelGridLayoutItem = z.infer<typeof panelGridLayoutItemSchema>;

/** One ordered group inside a typed `grid-layout` state value. */
export const panelGridLayoutGroupSchema = z.object({
  id: key,
  title: z.string().min(1).max(200).optional(),
  items: z.array(panelGridLayoutItemSchema),
}).strict();
export type PanelGridLayoutGroup = z.infer<typeof panelGridLayoutGroupSchema>;

/** Runtime value carried by a typed `grid-layout` state port. */
export const panelGridLayoutValueSchema = z.object({
  groups: z.array(panelGridLayoutGroupSchema),
}).strict();
export type PanelGridLayoutValue = z.infer<typeof panelGridLayoutValueSchema>;

/** Shapes reserved for the owners of a sub-object position and a live query selection. */
export const panelLocationTypeSchema = z.object({
  kind: z.literal("location"), objectType: key, positionType: key,
}).strict();
export const panelObjectSetTypeSchema = z.object({ kind: z.literal("object-set"), objectType: key }).strict();

export function matchesDirectPanelValue(type: DirectPanelPortType, value: unknown): boolean {
  if (value === null) return true;
  switch (type.kind) {
    case "object":
    case "object-union": {
      const ref = panelObjectRefSchema.safeParse(value);
      return ref.success && matchesObjectType(type, ref.data.className);
    }
    case "child-object": {
      const ref = panelChildObjectIdentitySchema.safeParse(value);
      return ref.success && ref.data.parent.objectType === type.parentType;
    }
    case "list":
      return Array.isArray(value) && value.every(item => item !== null && matchesDirectPanelValue(type.items, item));
    case "json":
      return runtimeJsonValueSchema.safeParse(value).success;
    case "grid-layout": {
      const parsed = panelGridLayoutValueSchema.safeParse(value);
      if (!parsed.success) return false;
      const maxColumns = type.columns ?? 24;
      const maxRowSpan = type.maxRowSpan ?? 24;
      const allowedGroups = type.groupIds ? new Set(type.groupIds) : null;
      const allowedItems = type.itemIds ? new Set(type.itemIds) : null;
      const seenGroups = new Set<string>();
      const seenItems = new Set<string>();
      for (const group of parsed.data.groups) {
        if (seenGroups.has(group.id)) return false;
        seenGroups.add(group.id);
        if (allowedGroups && !allowedGroups.has(group.id)) return false;
        for (const item of group.items) {
          if (seenItems.has(item.id)) return false;
          seenItems.add(item.id);
          if (allowedItems && !allowedItems.has(item.id)) return false;
          if (item.colSpan > maxColumns || item.rowSpan > maxRowSpan) return false;
        }
      }
      return true;
    }
    case "placement": {
      const placement = panelPlacementSchema.safeParse(value);
      if (!placement.success) return false;
      if ("rule" in type.candidates) return true; // Dynamic candidates are resolved by their trusted owner.
      if ("panelIds" in type.candidates)
        return "panelId" in placement.data.target && type.candidates.panelIds.includes(placement.data.target.panelId);
      return "projectionId" in placement.data.target && type.candidates.projectionIds.includes(placement.data.target.projectionId);
    }
    case "scalar":
      if (type.type === "date") return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
      return typeof value === type.type && (typeof value !== "number" || Number.isFinite(value));
  }
}

const FLAT_OBJECT_REF_SEPARATOR = "~";

function decodeFlatObjectRef(raw: string, expectedObjectType?: string): PanelObjectRef | null {
  if (!raw.trim()) return null;
  if (expectedObjectType !== undefined && expectedObjectType !== "@any") {
    const prefix = `${expectedObjectType}${FLAT_OBJECT_REF_SEPARATOR}`;
    if (raw.startsWith(prefix)) {
      const primaryKey = raw.slice(prefix.length);
      return primaryKey.length > 0 ? { className: expectedObjectType, primaryKey } : null;
    }
    // Reject values explicitly tagged with another className (e.g. `platform:Other~id`).
    if (raw.includes(FLAT_OBJECT_REF_SEPARATOR)) return null;
    return { className: expectedObjectType, primaryKey: raw };
  }
  const sep = raw.indexOf(FLAT_OBJECT_REF_SEPARATOR);
  if (sep <= 0 || sep === raw.length - 1) return null;
  return { className: raw.slice(0, sep), primaryKey: raw.slice(sep + 1) };
}

function decodeFlatChildObjectRef(
  raw: string,
  parentType: string,
  siblingParentKey?: string,
): PanelChildObjectIdentity | null {
  const prefix = `${parentType}${FLAT_OBJECT_REF_SEPARATOR}`;
  const rest = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  const sep = rest.indexOf(FLAT_OBJECT_REF_SEPARATOR);
  if (sep < 0) {
    if (siblingParentKey && rest.length > 0) {
      return { parent: { objectType: parentType, primaryKey: siblingParentKey }, primaryKey: rest };
    }
    return null;
  }
  if (sep === 0 || sep === rest.length - 1) return null;
  const parentKey = rest.slice(0, sep);
  const primaryKey = rest.slice(sep + 1);
  if (!parentKey || !primaryKey) return null;
  return { parent: { objectType: parentType, primaryKey: parentKey }, primaryKey };
}

/**
 * When a manifest declares a unique `deepLink` field of `kind: "object"` matching `parentType`, return that state
 * field's name so parent-scoped object and child-object URL parameters can omit the redundant parent prefix.
 */
export function uniqueDeepLinkParentStateKey(
  manifest: Pick<PanelManifest, "state"> | undefined,
  parentType: string,
): string | undefined {
  if (!manifest) return undefined;
  const matches = Object.entries(manifest.state)
    .filter(([, field]) => field.deepLink && field.type.kind === "object" && field.type.objectType === parentType)
    .map(([name]) => name);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Parent object type whose primary key scopes a field's URL shorthand, if any. */
export function parentScopedObjectType(type: DirectPanelPortType): string | undefined {
  if (type.kind === "child-object") return type.parentType;
  if (type.kind === "object") return platformObjectTypes[type.objectType]?.parentKeyType;
  return undefined;
}

function resolveScopedObjectCandidate(
  raw: string,
  objectType: string,
  siblingParentKey?: string,
): PanelObjectRef | null {
  const decoded = decodeFlatObjectRef(raw, objectType);
  if (!decoded) return null;
  if (!platformObjectTypes[objectType]?.parentKeyType) return decoded;
  if (decoded.primaryKey.includes("/")) return decoded;
  if (!siblingParentKey) return null;
  return {
    className: objectType,
    primaryKey: `${encodeURIComponent(siblingParentKey)}/${encodeURIComponent(decoded.primaryKey)}`,
  };
}

/**
 * Normalizes a single externally supplied (URL / deep-link) state value against a declared field type:
 * - Scalar query strings are coerced to their declared `number` / `boolean` / `date` / `string` types.
 *   An explicit empty query value (`""`, from `?name=`) decodes to `""` for `string` and `null` for nullable
 *   `number` / `boolean` / `date` / `object` / `object-union` / `child-object` fields so cleared non-null defaults
 *   round-trip without bouncing back.
 * - Single fixed-type `kind: "object"` accepts either bare `primaryKey` or `objectType~primaryKey` (or an object ref);
 *   when the object type declares `parentKeyType`, a bare local key expands against `siblingParentKey`.
 * - Multi-type `kind: "object-union"` accepts `className~primaryKey` (or an object ref) verified against allowed types.
 * - `kind: "child-object"` accepts `parentKey~primaryKey`, `parentType~parentKey~primaryKey`, a bare local key paired
 *   with `siblingParentKey`, or a child identity object.
 * - `kind: "list"` decodes an explicit empty query value (`""`, from `?name=`) as `[]` (used when clearing a non-empty
 *   list default), and otherwise accepts a
 *   single query value or repeated query values, normalizing every non-null element.
 * - Any value that does not match the declared field type is rejected so callers can safely ignore malformed URLs.
 */
export function normalizeExternalPanelValue(
  type: DirectPanelPortType,
  value: unknown,
  siblingParentKey?: string,
): { ok: true; value: PanelDeepLinkStateValue } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  switch (type.kind) {
    case "scalar": {
      if (Array.isArray(value)) return { ok: false };
      if (type.type === "string") return typeof value === "string" ? { ok: true, value } : { ok: false };
      if (value === "") return { ok: true, value: null };
      if (type.type === "date") {
        return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)
          ? { ok: true, value }
          : { ok: false };
      }
      if (type.type === "number") {
        if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value };
        if (typeof value === "string" && value.trim() !== "") {
          const parsedNumber = Number(value);
          if (Number.isFinite(parsedNumber)) return { ok: true, value: parsedNumber };
        }
        return { ok: false };
      }
      if (typeof value === "boolean") return { ok: true, value };
      if (value === "true") return { ok: true, value: true };
      if (value === "false") return { ok: true, value: false };
      return { ok: false };
    }
    case "object": {
      if (Array.isArray(value)) return { ok: false };
      if (value === "") return { ok: true, value: null };
      const candidate = typeof value === "string"
        ? resolveScopedObjectCandidate(value, type.objectType, siblingParentKey)
        : value;
      if (!candidate) return { ok: false };
      const parsed = panelDeepLinkStateValueSchema.safeParse(candidate);
      return parsed.success && matchesDirectPanelValue(type, parsed.data)
        ? { ok: true, value: parsed.data }
        : { ok: false };
    }
    case "object-union": {
      if (Array.isArray(value)) return { ok: false };
      if (value === "") return { ok: true, value: null };
      const candidate = typeof value === "string" ? decodeFlatObjectRef(value) : value;
      if (!candidate) return { ok: false };
      const parsed = panelDeepLinkStateValueSchema.safeParse(candidate);
      return parsed.success && matchesDirectPanelValue(type, parsed.data)
        ? { ok: true, value: parsed.data }
        : { ok: false };
    }
    case "child-object": {
      if (Array.isArray(value)) return { ok: false };
      if (value === "") return { ok: true, value: null };
      const candidate = typeof value === "string"
        ? decodeFlatChildObjectRef(value, type.parentType, siblingParentKey)
        : value;
      if (!candidate) return { ok: false };
      const parsed = panelDeepLinkStateValueSchema.safeParse(candidate);
      return parsed.success && matchesDirectPanelValue(type, parsed.data)
        ? { ok: true, value: parsed.data }
        : { ok: false };
    }
    case "list": {
      if (value === "") return { ok: true, value: [] };
      const rawItems = Array.isArray(value) ? value : [value];
      const normalizedItems: PanelDeepLinkStateValue[] = [];
      for (const item of rawItems) {
        if (item === null) return { ok: false };
        const normalized = normalizeExternalPanelValue(type.items, item, siblingParentKey);
        if (!normalized.ok || normalized.value === null) return { ok: false };
        normalizedItems.push(normalized.value);
      }
      return { ok: true, value: normalizedItems };
    }
    case "json":
    case "placement":
    case "grid-layout": {
      const parsed = panelDeepLinkStateValueSchema.safeParse(value);
      return parsed.success && matchesDirectPanelValue(type, parsed.data)
        ? { ok: true, value: parsed.data }
        : { ok: false };
    }
  }
}

/** The concise external form one declared state field accepts, for one-line rejection messages. */
export function externalPanelValueExpectation(type: DirectPanelPortType): string {
  switch (type.kind) {
    case "object":
      return type.objectType === "@any"
        ? "an object reference such as 'platform:ObjectType~celestial_body'"
        : `an object reference of type ${type.objectType}, written as '<primaryKey>' or '${type.objectType}~<primaryKey>'`;
    case "object-union": {
      const allowed = objectUnionTypes(type);
      const example = allowed[0] ?? "platform:ObjectType";
      return `an object reference written as '<className>~<primaryKey>' (for example '${example}~celestial_body'; allowed types: ${allowed.join(", ")})`;
    }
    case "child-object":
      return `a child object reference in collection '${type.collection}', written as '<parentKey>~<primaryKey>'`;
    case "list":
      return `a list whose items are ${externalPanelValueExpectation(type.items)}`;
    case "scalar":
      if (type.type === "string") return "a string";
      if (type.type === "number") return "a number or a numeric string";
      if (type.type === "boolean") return "a boolean, 'true', or 'false'";
      return "a date string such as '2026-01-31'";
    case "json":
      return "a JSON value of the declared shape";
    case "placement":
      return "a placement object of the declared shape";
    case "grid-layout":
      return "a grid layout object of the declared shape";
  }
}

function normalizeExternalPanelStateValues(
  manifest: Pick<PanelManifest, "state">,
  patch: Readonly<Record<string, unknown>>,
  baseState: Readonly<Record<string, unknown>>,
  options: {
    readonly deepLinkOnly: boolean;
    readonly atomic: boolean;
    readonly unavailableFields?: readonly string[];
  },
): {
  value: Record<string, PanelDeepLinkStateValue>;
  error?: { name: string; message: string };
} {
  const result: Record<string, PanelDeepLinkStateValue> = {};
  const deferred: [string, unknown, PanelStateField][] = [];
  const reject = (name: string, type: DirectPanelPortType) => ({
    value: result,
    error: {
      name,
      message: `Invalid value for state '${name}': expected ${externalPanelValueExpectation(type)}`,
    },
  });
  for (const [name, value] of Object.entries(patch)) {
    const field = Object.hasOwn(manifest.state, name) ? manifest.state[name] : undefined;
    if (!field) {
      if (options.deepLinkOnly) continue;
      const declared = Object.keys(manifest.state).filter(candidate => !options.unavailableFields?.includes(candidate));
      const available = declared.length ? `; declared public state fields: ${declared.join(", ")}` : "";
      return {
        value: result,
        error: { name, message: `Panel state has no declared public field '${name}'${available}` },
      };
    }
    if (options.deepLinkOnly && !field.deepLink) continue;
    if (parentScopedObjectType(field.type) !== undefined) {
      deferred.push([name, value, field]);
      continue;
    }
    const normalized = normalizeExternalPanelValue(field.type, value);
    if (!normalized.ok) {
      if (!options.atomic) continue;
      return reject(name, field.type);
    }
    result[name] = normalized.value;
  }
  for (const [name, value, field] of deferred) {
    const siblingParentKey = resolveSiblingParentKey(manifest, field.type, { ...baseState, ...result });
    const normalized = normalizeExternalPanelValue(field.type, value, siblingParentKey);
    if (!normalized.ok) {
      if (!options.atomic) continue;
      return reject(name, field.type);
    }
    result[name] = normalized.value;
  }
  return { value: result };
}

/**
 * Normalizes an externally supplied public state patch against a manifest. The patch is atomic: one invalid field
 * rejects the whole patch, and parent-scoped shorthand resolves against the normalized patch over the current state.
 */
export function normalizeExternalPanelStatePatch(
  manifest: Pick<PanelManifest, "state">,
  patch: Readonly<Record<string, unknown>>,
  baseState: Readonly<Record<string, unknown>> = {},
  options: { readonly unavailableFields?: readonly string[] } = {},
): { ok: true; value: Record<string, PanelDeepLinkStateValue> } | { ok: false; name: string; message: string } {
  const normalized = normalizeExternalPanelStateValues(manifest, patch, baseState, {
    deepLinkOnly: false,
    atomic: true,
    unavailableFields: options.unavailableFields,
  });
  return normalized.error
    ? { ok: false, name: normalized.error.name, message: normalized.error.message }
    : { ok: true, value: normalized.value };
}

/** Resolve the sibling parent primary key for a parent-scoped field from normalized state or manifest defaults. */
export function resolveSiblingParentKey(
  manifest: Pick<PanelManifest, "state"> | undefined,
  type: DirectPanelPortType,
  resolvedState: Readonly<Record<string, unknown>>,
): string | undefined {
  const parentType = parentScopedObjectType(type);
  if (!parentType || !manifest) return undefined;
  const parentFieldName = uniqueDeepLinkParentStateKey(manifest, parentType);
  if (!parentFieldName) return undefined;
  const rawParent = Object.hasOwn(resolvedState, parentFieldName)
    ? resolvedState[parentFieldName]
    : manifest.state[parentFieldName]?.default;
  const parsed = panelObjectRefSchema.safeParse(rawParent);
  return parsed.success && parsed.data.className === parentType ? parsed.data.primaryKey : undefined;
}

/**
 * Normalizes URL state against a panel manifest:
 * keeps only `deepLink` fields, promotes single-type object string shorthands, and drops invalid values
 * so malformed query parameters fall back to defaults instead of poisoning or crashing the panel.
 */
export function normalizePanelDeepLinkState(
  manifest: Pick<PanelManifest, "state">,
  raw: Readonly<Record<string, unknown>>,
): Record<string, PanelDeepLinkStateValue> {
  return normalizeExternalPanelStateValues(manifest, raw, {}, { deepLinkOnly: true, atomic: false }).value;
}

/** A connection is valid when every value of its source type can go into the exposed target field. */
export function panelPortAccepts(target: DirectPanelPortType, source: DirectPanelPortType): boolean {
  if (target.kind === "json") return true;
  if (source.kind === "json") return false;
  if (target.kind === "object" || target.kind === "object-union") {
    if (source.kind === "object") return matchesObjectType(target, source.objectType);
    return source.kind === "object-union" && objectUnionTypes(source).every(type => matchesObjectType(target, type));
  }
  if (target.kind === "scalar") return source.kind === "scalar" && target.type === source.type;
  if (target.kind === "child-object")
    return source.kind === "child-object" && target.parentType === source.parentType && target.collection === source.collection;
  if (target.kind === "list") return source.kind === "list" && panelPortAccepts(target.items, source.items);
  if (target.kind === "grid-layout") {
    if (source.kind !== "grid-layout") return false;
    if (target.columns !== undefined && (source.columns === undefined || source.columns > target.columns)) return false;
    if (target.maxRowSpan !== undefined && (source.maxRowSpan === undefined || source.maxRowSpan > target.maxRowSpan)) return false;
    if (target.groupIds !== undefined) {
      if (source.groupIds === undefined || !source.groupIds.every(id => target.groupIds!.includes(id))) return false;
    }
    if (target.itemIds !== undefined) {
      if (source.itemIds === undefined || !source.itemIds.every(id => target.itemIds!.includes(id))) return false;
    }
    return true;
  }
  if (source.kind !== "placement") return false;
  const allowed = target.candidates;
  const offered = source.candidates;
  if ("rule" in allowed) return "rule" in offered && allowed.rule === offered.rule;
  if ("panelIds" in allowed) return "panelIds" in offered && offered.panelIds.every(id => allowed.panelIds.includes(id));
  return "projectionIds" in offered && offered.projectionIds.every(id => allowed.projectionIds.includes(id));
}

export const panelStateFieldSchema = z.object({
  type: directPanelPortTypeSchema,
  personal: z.boolean().default(false),
  deepLink: z.boolean().default(false),
  external: z.boolean().default(false),
  default: runtimeJsonValueSchema.optional(),
}).strict().superRefine((field, ctx) => {
  if (field.default !== undefined && !matchesDirectPanelValue(field.type, field.default)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "Invalid default value for the declared state type" });
  }
});
export type PanelStateField = z.infer<typeof panelStateFieldSchema>;
export const panelStateSchema = z.record(key, panelStateFieldSchema);
export type PanelState = z.infer<typeof panelStateSchema>;
export const directPanelStateFieldSchema = panelStateFieldSchema;
export type DirectPanelStateField = PanelStateField;

/** Member keys placed in `panel.html`. */
export function panelTemplatePlacedMemberKeys(manifest: Pick<PanelManifest, "members">): string[] {
  return Object.keys(manifest.members);
}

/** Author-registered components used directly in the panel's template/slots without being projections. */
export const panelDeclaredComponentsSchema = z.record(key, domainComponentIdSchema);
export type PanelDeclaredComponents = z.infer<typeof panelDeclaredComponentsSchema>;

export const panelManifestSchema = z.object({
  state: panelStateSchema,
  members: panelMembersPayloadSchema,
  components: panelDeclaredComponentsSchema.optional(),
}).strict().superRefine(({ state, members }, ctx) => {
  function issue(path: string[], message: string) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  }
  function requireName(scope: Record<string, unknown>, name: string, path: string[]) {
    if (!Object.hasOwn(scope, name)) issue(path, `Undeclared reference '${name}'`);
  }
  for (const [member, declaration] of Object.entries(members)) {
    const path = ["members", member];
    if ("fromState" in declaration.target) {
      const { fromState, candidates } = declaration.target;
      const sourcePath = [...path, "target", "fromState"];
      if (!Object.hasOwn(state, fromState)) requireName(state, fromState, sourcePath);
      else {
        const type = state[fromState].type;
        const objectDetail = "rule" in candidates && candidates.rule === "objectDetail";
        const valid = objectDetail
          ? type.kind === "object" || type.kind === "object-union"
          : type.kind === "object" && (
            "panelIds" in candidates ? type.objectType === PRODUCT_PANEL
              : "projectionIds" in candidates ? type.objectType === PRODUCT_PROJECTION
                : type.objectType === PRODUCT_PANEL || type.objectType === PRODUCT_PROJECTION
          );
        if (!valid) issue(sourcePath, "The state type does not match this placement's candidates");
      }
    }
    if ("fromPlatform" in declaration.target && Object.keys(declaration.inputs ?? {}).length > 0) {
      issue([...path, "inputs"], "The application entry supplies the inputs for this member");
    }
    for (const [name, input] of Object.entries(declaration.inputs ?? {})) {
      if ("state" in input) {
        const inputPath = [...path, "inputs", name];
        requireName(state, input.state, [...inputPath, "state"]);
        if ("field" in input && Object.hasOwn(state, input.state) && !panelStateInputType(input, state[input.state].type))
          issue([...inputPath, "field"], `State '${input.state}' must be an object, object-union, or child-object to expose '${input.field}'`);
      }
      if ("output" in input) {
        const outputPath = [...path, "inputs", name, "output", "member"];
        requireName(members, input.output.member, outputPath);
        if (input.output.member === member) issue(outputPath, "A member cannot read its own output as an input");
      }
    }
    for (const [name, output] of Object.entries(declaration.outputs ?? {}))
      requireName(state, output.state, [...path, "outputs", name, "state"]);
    for (const [operation, { draft, parameters, bindingId }] of Object.entries(declaration.readOperationInputs ?? {})) {
      if (draft) requireName(members, draft.slot, [...path, "readOperationInputs", operation, "draft", "slot"]);
      const refs = "fields" in parameters
        ? Object.entries(parameters.fields).map(([name, ref]) => ({ path: ["parameters", "fields", name], ref }))
        : [{ path: ["parameters"], ref: parameters }];
      if (bindingId) refs.push({ path: ["bindingId"], ref: bindingId });
      for (const { path: parameter, ref } of refs) {
        const target = [...path, "readOperationInputs", operation, ...parameter];
        if ("state" in ref) requireName(state, ref.state, [...target, "state"]);
        else requireName(members, ref.formField.slot, [...target, "formField", "slot"]);
      }
    }
    for (const [operation, draft] of Object.entries(declaration.operationDrafts ?? {})) {
      requireName(members, draft.slot, [...path, "operationDrafts", operation, "slot"]);
    }
  }
});
export type PanelManifest = z.infer<typeof panelManifestSchema>;

export const directPanelManifestSchema = panelManifestSchema;
export type DirectPanelManifest = PanelManifest;

export function definePanel(manifest: z.input<typeof panelManifestSchema>): PanelManifest {
  return panelManifestSchema.parse(manifest);
}
