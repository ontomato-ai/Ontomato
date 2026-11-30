import { z } from "zod";
import { runtimeJsonObjectSchema, runtimeJsonValueSchema, runtimeKeySchema } from "./agent-runtime-values";
import { panelDownloadReceiptSchema } from "./panel-download";
import { panelUploadDeclarationsSchema } from "./panel-upload";
import {
  panelFormTargetSchema, panelObjectIdentitySchema, panelOperationCallSchema, panelOperationIdSchema,
  panelOperationUnavailableSchema,
} from "./panel-member-values";
import { panelObjectRefSchema } from "./panel-object-ref";
import {
  panelFieldToneSchema, panelFormDescriptionSchema, panelFormValuesSchema, panelGroupCountsSchema,
  panelLogEntrySchema, panelOperationTargetTypesSchema, panelOptionListSchema, panelRecordListSchema,
  panelRecordQuerySchema, panelRecordSchema, type PanelOperationTargetTypes,
} from "./panel-read-values";
import { panelReadResultReferenceSchema } from "./panel-read-results";
export { panelOperationTargetTypesSchema, type PanelOperationTargetTypes };

const inputTarget = z.object({ source: z.literal("input"), input: runtimeKeySchema }).strict();
const draftTarget = z.object({ source: z.literal("draft") }).strict();
const noTarget = z.object({ source: z.literal("none") }).strict();

/** A draft has no concrete member until a panel places its form. */
export const panelOperationDeclarationTargetSchema = z.discriminatedUnion("source", [inputTarget, draftTarget, noTarget]);

export const panelOwnerOperationTargetSchema = z.discriminatedUnion("source", [
  inputTarget,
  draftTarget.extend({ slot: runtimeKeySchema }),
  z.object({ source: z.literal("literal"), literal: panelObjectRefSchema }).strict(),
  z.object({ source: z.literal("row") }).strict(),
  noTarget,
]);

/** Static authoring metadata derived from the operation's owner registration. */
export const panelOperationDeclarationSchema = z.object({
  id: z.string().min(1).max(300),
  kind: z.enum(["form.save", "action"]),
  effect: z.enum(["read", "write"]),
  target: panelOperationDeclarationTargetSchema,
  /** Explicit allowed target object types when the operation acts across multiple real ontology types. */
  targetTypes: panelOperationTargetTypesSchema.optional(),
  inputSchema: runtimeJsonObjectSchema,
  batch: z.boolean(),
  /** Secret paths are relative to form values for a save, or to the operation input for an action. */
  secretFields: z.array(z.string().min(1)).readonly().optional(),
  /** Write actions whose declared JSON Pointer inputs accept files the person stages first (see `panel-upload`). */
  uploads: panelUploadDeclarationsSchema.optional(),
}).strict();
export type PanelOperationDeclaration = z.infer<typeof panelOperationDeclarationSchema>;

const panelReadOperationSectionBaseShape = {
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(200),
  emptyText: z.string().min(1).max(300).optional(),
};

export const panelReadOperationSectionDeclarationSchema = z.object({
  ...panelReadOperationSectionBaseShape,
  kind: z.enum(["records", "code", "json", "fields"]),
  language: z.string().min(1).max(60).optional(),
}).strict();
export type PanelReadOperationSectionDeclaration = z.infer<typeof panelReadOperationSectionDeclarationSchema>;

/** The trusted owner supplies the effect and schemas. Requests carry only the operation identity and input. */
export const panelOwnerOperationDescriptorSchema = panelOperationDeclarationSchema.omit({ id: true }).extend({
  handlerRef: panelOperationDeclarationSchema.shape.id,
  /** Display text supplied by the owner in the reader's locale. */
  label: z.string().min(1).max(200),
  target: panelOwnerOperationTargetSchema,
  unavailable: panelOperationUnavailableSchema.optional(),
  resultSchema: runtimeJsonObjectSchema,
  resultSections: z.array(panelReadOperationSectionDeclarationSchema).nonempty().optional(),
  /** The owner handler shared by human and agent confirmation. */
  inspectImpact: z.object({ handlerRef: z.string().min(1).max(300) }).strict().optional(),
});
export type PanelOwnerOperationDescriptor = z.infer<typeof panelOwnerOperationDescriptorSchema>;

/** Combine the same declaration shown to authors with facts of the admitted runtime operation. */
export function describePanelOperationFromDeclaration(
  { id, target, inputSchema: declaredInputSchema, uploads: declaredUploads, ...staticFields }: PanelOperationDeclaration,
  { handlerRef = id, slot, target: placedTarget, inputSchema = declaredInputSchema, uploads = declaredUploads, ...runtime }: Pick<PanelOwnerOperationDescriptor, "label" | "resultSchema" | "inspectImpact" | "unavailable"> & {
    resultSections?: readonly PanelReadOperationSectionDeclaration[];
    handlerRef?: string;
    slot?: string;
    target?: PanelOwnerOperationDescriptor["target"];
    inputSchema?: PanelOwnerOperationDescriptor["inputSchema"];
    uploads?: PanelOwnerOperationDescriptor["uploads"];
  },
): PanelOwnerOperationDescriptor {
  return panelOwnerOperationDescriptorSchema.parse({
    ...staticFields, ...runtime, handlerRef, inputSchema,
    ...(uploads !== undefined && { uploads }),
    target: placedTarget ?? (target.source === "draft" ? { ...target, slot } : target),
  });
}

export const panelReadOperationDescriptorSchema = panelOwnerOperationDescriptorSchema.extend({
  effect: z.literal("read"),
  batch: z.literal(false),
});

/** Cross-business result protocols contributed by the SDK generic layer. */
export const sdkGenericPanelReadResultShapes = {
  panelRecord: {
    id: "panelRecord", schema: panelRecordSchema,
    meaning: "One identified record with a label, owner-supplied fields and display metadata; omitted fields are absent, not null.",
  },
  panelRecordList: {
    id: "panelRecordList", schema: panelRecordListSchema,
    meaning: "A complete list of identified records in owner order.",
    empty: (value: unknown) => Array.isArray(value) && value.length === 0,
  },
  panelRecordQuery: {
    id: "panelRecordQuery", schema: panelRecordQuerySchema,
    meaning: "One page of identified records with owner-supplied labels, optional total, continuation cursor and truncation notices.",
  },
  panelGroupCounts: {
    id: "panelGroupCounts", schema: panelGroupCountsSchema,
    meaning: "Owner-ordered group keys, display labels and non-negative counts.",
  },
  panelFormDescription: {
    id: "panelFormDescription", schema: panelFormDescriptionSchema,
    meaning: "An owner-described editable form: fields, controls, current values, validation and save semantics.",
  },
  panelOperationDescriptor: {
    id: "panelOperationDescriptor", schema: panelOwnerOperationDescriptorSchema,
    meaning: "The owner-admitted description of one operation a panel may invoke, including input, target, result and unavailability.",
  },
  panelOptionList: {
    id: "panelOptionList", schema: panelOptionListSchema,
    meaning: "A page of owner-supplied selectable options with values, labels, unavailable reasons, optional total and diagnostics.",
  },
  panelLogEntry: {
    id: "panelLogEntry", schema: panelLogEntrySchema,
    meaning: "One append-delivered plain log line with optional millisecond timestamp, severity level and message text; terminal: true is the owner's read-level end-of-stream marker signaling the append read has finished, not an author styling flag.",
  },
} as const;
export type SdkGenericPanelReadResultId = keyof typeof sdkGenericPanelReadResultShapes;
export const sdkGenericPanelReadResultIds = Object.keys(sdkGenericPanelReadResultShapes) as readonly SdkGenericPanelReadResultId[];

export function isSdkGenericPanelReadResult(value: string): value is SdkGenericPanelReadResultId {
  return Object.hasOwn(sdkGenericPanelReadResultShapes, value);
}

export const panelReadResultSchemas = Object.fromEntries(Object.entries(sdkGenericPanelReadResultShapes).map(([id, shape]) => [id, shape.schema])) as {
  readonly [Id in keyof typeof sdkGenericPanelReadResultShapes]: typeof sdkGenericPanelReadResultShapes[Id]["schema"]
};

export const panelReadResultIdSchema = panelReadResultReferenceSchema.refine(
  ref => isSdkGenericPanelReadResult(ref) || ref.includes("/"),
  "Expected a generic SDK result or an owner-qualified result reference",
);

/** A read-only trial takes the current form values plus the execution parameter values. */
export const panelReadOperationInputSchema = z.object({
  draft: panelFormValuesSchema,
  parameters: runtimeJsonObjectSchema,
  bindingId: runtimeKeySchema.optional(),
}).strict();

/** A read passes the actual target and the input object declared by the operation's owner. */
export const panelReadOperationCallSchema = z.object({
  target: panelFormTargetSchema.optional(),
  input: runtimeJsonObjectSchema,
}).strict();

const panelReadOperationTruncationSchema = z.object({
  rowLimit: z.number().nullable(),
  hint: z.string().nullable(),
}).strict();

export const panelReadOperationRecordCellSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type PanelReadOperationRecordCell = z.infer<typeof panelReadOperationRecordCellSchema>;

export const panelReadOperationRecordColumnSchema = z.object({
  key: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
}).strict();
export type PanelReadOperationRecordColumn = z.infer<typeof panelReadOperationRecordColumnSchema>;

export const panelReadOperationFieldItemSchema = z.object({
  label: z.string().min(1).max(200),
  value: panelReadOperationRecordCellSchema,
}).strict();
export type PanelReadOperationFieldItem = z.infer<typeof panelReadOperationFieldItemSchema>;

/**
 * Conclusion banner shown above a finished operation's sections. Its tone speaks about the outcome the operation
 * reached (a test passed, a preflight found warnings), never about the operation failing: a refused, thrown, or timed
 * out operation stays an operation error so buttons, receipts, and agents keep reading it as one.
 */
export const panelReadOperationBannerSchema = z.object({
  tone: panelFieldToneSchema,
  title: z.string().min(1).max(300),
  detail: z.string().optional(),
}).strict();
export type PanelReadOperationBanner = z.infer<typeof panelReadOperationBannerSchema>;

/** One titled section of a multi-section read-only operation result. */
export const panelReadOperationSectionSchema = z.discriminatedUnion("kind", [
  z.object({
    ...panelReadOperationSectionBaseShape,
    kind: z.literal("records"),
    columns: z.array(panelReadOperationRecordColumnSchema),
    rows: z.array(z.record(z.string(), panelReadOperationRecordCellSchema)),
  }).strict(),
  z.object({
    ...panelReadOperationSectionBaseShape,
    kind: z.literal("fields"),
    items: z.array(panelReadOperationFieldItemSchema),
  }).strict(),
  z.object({
    ...panelReadOperationSectionBaseShape,
    kind: z.literal("code"),
    language: z.string().min(1).max(60),
    content: z.string(),
  }).strict(),
  z.object({
    ...panelReadOperationSectionBaseShape,
    kind: z.literal("json"),
    value: runtimeJsonValueSchema,
    truncation: panelReadOperationTruncationSchema.optional(),
  }).strict(),
]);
export type PanelReadOperationSection = z.infer<typeof panelReadOperationSectionSchema>;

export const panelReadOperationSectionsResultSchema = z.object({
  kind: z.literal("sections"),
  banner: panelReadOperationBannerSchema.optional(),
  sections: z.array(panelReadOperationSectionSchema).nonempty(),
  defaultSectionId: z.string().min(1).max(120).optional(),
  message: z.string().min(1).optional(),
}).strict().superRefine(({ defaultSectionId, sections }, ctx) => {
  if (defaultSectionId !== undefined && !sections.some(section => section.id === defaultSectionId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["defaultSectionId"],
      message: "Default section must match a section id",
    });
  }
});
export type PanelReadOperationSectionsResult = z.infer<typeof panelReadOperationSectionsResultSchema>;

/** The JSON success body of a read. File-producing reads send bytes with attachment headers. */
export const panelReadOperationJsonResultSchema = z.union([
  z.object({
    kind: z.literal("markdown"),
    markdown: z.string(),
    message: z.string().min(1).optional(),
  }).strict(),
  z.object({
    kind: z.literal("json"),
    value: runtimeJsonValueSchema,
    message: z.string().min(1).optional(),
    truncation: panelReadOperationTruncationSchema.optional(),
  }).strict(),
  panelReadOperationSectionsResultSchema,
]);
export const panelReadOperationResultSchema = z.union([panelReadOperationJsonResultSchema, panelDownloadReceiptSchema]);
export type PanelReadOperationResult = z.infer<typeof panelReadOperationResultSchema>;


/** One call or a nonempty set of concrete calls belonging to the same operation and execution identity. */
const panelBatchOperationCallSchema = panelOperationCallSchema.extend({
  target: panelObjectIdentitySchema.extend({ kind: z.literal("object") }),
});
export const panelSingleInvocationSchema = z.object({ call: panelOperationCallSchema }).strict();
export const panelBatchInvocationSchema = z.object({ calls: z.array(panelBatchOperationCallSchema).nonempty() }).strict();

export const panelOperationImpactSchema = z.object({
  summary: z.string(),
  /** Total affected records, including any whose names are omitted from the preview. */
  total: z.number().int().safe().nonnegative(),
  objects: z.array(z.object({
    target: panelObjectIdentitySchema,
    label: z.string(),
  }).strict()),
}).strict();
export type PanelOperationImpact = z.infer<typeof panelOperationImpactSchema>;

export const panelOperationAffectedSchema = z.object({
  objects: z.array(panelObjectIdentitySchema),
  objectTypes: z.array(runtimeKeySchema),
  /**
   * Of the objects, those the write removed (a delete): no longer there to read, so a panel lets go of any state that
   * holds one — a selection is cleared, a checked list drops it — instead of reading it again.
   */
  removed: z.array(panelObjectIdentitySchema).optional(),
}).strict();
export type PanelOperationAffected = z.infer<typeof panelOperationAffectedSchema>;

/** Identifies the panel member operation whose completion triggered an object-change notification. */
export const panelCompletedOperationSchema = z.object({
  operationId: panelOperationIdSchema,
  panelId: runtimeKeySchema,
  target: panelObjectIdentitySchema.nullable(),
  message: z.string().optional(),
  secretGenerated: z.boolean().optional(),
  created: panelObjectIdentitySchema.optional(),
}).strict();
export type PanelCompletedOperation = z.infer<typeof panelCompletedOperationSchema>;
