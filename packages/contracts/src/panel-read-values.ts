import { z } from "zod";
import { runtimeJsonObjectSchema, runtimeJsonValueSchema } from "./agent-runtime-values";
import {
  findPanelFormOption, formFieldErrorSchema, panelFormOptionSchema, panelFormOptionValueSchema,
} from "./form-fields";
import { directPanelPortTypeSchema, panelFormTargetSchema, panelObjectIdentitySchema } from "./panel-member-values";
import { panelObjectRefSchema } from "./panel-object-ref";
import { platformOntologyNeighborsResponseSchema, platformOntologyRelationStatusSchema } from "./platform-ontology-data";

/** Nested JSON in the owner's value shape. Field pointers address this object, including values filled by projections. */
export const panelFormValuesSchema = runtimeJsonObjectSchema;

export type PanelFormValues = z.infer<typeof panelFormValuesSchema>;

export const fieldPath = formFieldErrorSchema.shape.field;

const objectType = z.string().min(1);

export const readKey = z.string().min(1).max(200).refine(value => !["__proto__", "constructor", "prototype"].includes(value), "Reserved key");

export const directProjectionInputTypeSchema = directPanelPortTypeSchema;

export const panelLocalOperationNameSchema = readKey.refine(name => !name.includes("."), "Operation names cannot contain a dot");

export const positiveInteger = z.number().int().positive();

/** A half-open UTF-16 range in the displayed text supplied by the owner. */
export const panelTextHighlightRangeSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}).strict().refine(range => range.end > range.start, {
  path: ["end"], message: "A highlight must cover at least one character",
});

export type PanelTextHighlightRange = z.infer<typeof panelTextHighlightRangeSchema>;

/** How a field shown as a status tag reads at a glance. */
export const panelFieldToneSchema = z.enum(["default", "info", "success", "warning", "danger"]);

export type PanelFieldTone = z.infer<typeof panelFieldToneSchema>;

/** Scalar field values carried directly in a generic panel record. */
export const panelRecordFieldScalarSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
]);

export type PanelRecordFieldScalar = z.infer<typeof panelRecordFieldScalarSchema>;

/** Localized display text keyed by BCP 47 locale tag (for example `zh-CN`, `en`). */
export const panelRecordLocalizedFieldValueSchema = z.object({
  kind: z.literal("localized"),
  values: z.record(z.string().min(1), z.string()),
}).strict();

export type PanelRecordLocalizedFieldValue = z.infer<typeof panelRecordLocalizedFieldValueSchema>;

/** Clickable reference to another ontology object carried directly as a record field value. */
export const panelRecordReferenceFieldValueSchema = z.object({
  kind: z.literal("reference"),
  className: panelObjectRefSchema.shape.className,
  primaryKey: panelObjectRefSchema.shape.primaryKey,
  label: z.string(),
}).strict();

export type PanelRecordReferenceFieldValue = z.infer<typeof panelRecordReferenceFieldValueSchema>;

/** Clickable reference to a parent-scoped child object carried directly as a record field value or inline array item. */
export const panelRecordChildReferenceFieldValueSchema = z.object({
  kind: z.literal("child-reference"),
  parent: panelObjectIdentitySchema,
  collection: z.string().min(1).max(200),
  primaryKey: panelObjectRefSchema.shape.primaryKey,
  label: z.string(),
}).strict();

export type PanelRecordChildReferenceFieldValue = z.infer<typeof panelRecordChildReferenceFieldValueSchema>;

/** Structured JSON payload carried by a record field (for example nested tool lists or schemas). */
export const panelRecordJsonFieldValueSchema = z.object({
  kind: z.literal("json"),
  value: runtimeJsonValueSchema,
}).strict();

export type PanelRecordJsonFieldValue = z.infer<typeof panelRecordJsonFieldValueSchema>;

/** One owner-declared file entry in a record field. `name` is omitted when the owner has no original file name. */
export const panelRecordFileSchema = z.object({
  name: z.string().min(1).optional(),
  url: z.string().min(1),
  excerpt: z.string().optional(),
}).strict();

export type PanelRecordFile = z.infer<typeof panelRecordFileSchema>;

/** A list of owner-declared files carried directly as a record field value. */
export const panelRecordFilesFieldValueSchema = z.object({
  kind: z.literal("files"),
  files: z.array(panelRecordFileSchema).min(1),
}).strict();

export type PanelRecordFilesFieldValue = z.infer<typeof panelRecordFilesFieldValueSchema>;

/** Tagged display value carrying its own semantic tone (and optional platform icon), usable as a field value or array item. */
export const panelRecordTagFieldValueSchema = z.object({
  kind: z.literal("tag"),
  label: z.string(),
  tone: panelFieldToneSchema.optional(),
  icon: z.string().min(1).optional(),
}).strict();

export type PanelRecordTagFieldValue = z.infer<typeof panelRecordTagFieldValueSchema>;

/** Allowed element types inside an array-valued record field. */
export const panelRecordFieldArrayItemSchema = z.union([
  panelRecordFieldScalarSchema,
  panelRecordReferenceFieldValueSchema,
  panelRecordChildReferenceFieldValueSchema,
  panelRecordTagFieldValueSchema,
]);

export type PanelRecordFieldArrayItem = z.infer<typeof panelRecordFieldArrayItemSchema>;

/**
 * Strongly typed value of one field in `PanelRecord.fields`.
 * Empty values must omit the field key rather than storing `null` or `undefined`.
 */
export const panelRecordFieldValueSchema = z.union([
  panelRecordFieldScalarSchema,
  panelRecordLocalizedFieldValueSchema,
  panelRecordReferenceFieldValueSchema,
  panelRecordChildReferenceFieldValueSchema,
  panelRecordJsonFieldValueSchema,
  panelRecordFilesFieldValueSchema,
  panelRecordTagFieldValueSchema,
  z.array(panelRecordFieldArrayItemSchema),
]);

export type PanelRecordFieldValue = z.infer<typeof panelRecordFieldValueSchema>;

export const panelRecordSchema = z.object({
  primaryKey: panelObjectRefSchema.shape.primaryKey,
  /** Optional real object type when a query returns heterogeneous or dynamically selected records. */
  className: panelObjectRefSchema.shape.className.optional(),
  label: z.string(),
  subtitle: z.string().optional(),
  fields: z.record(panelRecordFieldValueSchema),
  /** Field names supplied by the owner in the reader's locale, keyed by the names in fields. */
  fieldLabels: z.record(z.string()).optional(),
  /** The tone of a field that shows as a status tag, by field name. */
  tones: z.record(panelFieldToneSchema).optional(),
  /** A field's values as separate tags, by field name. */
  tags: z.record(z.array(z.string())).optional(),
  /**
   * The display text an owner gives a field's value, by field name (`{"status": "Approved"}`), shaped like `tones`:
   * one value per field in a record. Presentation only — filtering, sorting, forms and the operations that read the
   * record all use the value in `fields`.
   */
  valueLabels: z.record(z.string().min(1)).optional(),
  /** Display field keys (including label and subtitle). Omit this property when nothing matched. */
  highlights: z.record(z.array(panelTextHighlightRangeSchema).min(1))
    .refine(fields => Object.keys(fields).length > 0, "Omit highlights when there are no matches").optional(),
  /**
   * Owner-declared scalar read-only outputs for this record (for example permission conclusions or navigation paths).
   * The runtime publishes only keys explicitly declared in the read's `outputs` contract.
   */
  outputs: z.record(panelRecordFieldScalarSchema.nullable()).optional(),
}).strict();

export type PanelRecord = z.infer<typeof panelRecordSchema>;

export const panelRecordListSchema = z.array(panelRecordSchema);

/** Plain-text notices localized by the read owner and displayed alongside the available results. */
const panelReadDiagnostics = z.array(z.string()).optional();

export const panelRecordQuerySchema = z.object({
  rows: panelRecordListSchema,
  /** Readable column labels for the collection, including when no rows match. */
  fieldLabels: z.record(z.string()).optional(),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().optional(),
  total: z.number().int().nonnegative().optional(),
  diagnostics: panelReadDiagnostics,
}).strict();

export type PanelRecordQuery = z.infer<typeof panelRecordQuerySchema>;

/** Group order and display labels come from the owner. */
export const panelGroupCountsSchema = z.array(z.object({
  key: z.string(),
  label: z.string(),
  count: z.number().int().nonnegative(),
}).strict());

export type PanelGroupCounts = z.infer<typeof panelGroupCountsSchema>;

export const panelRelationNeighborsSchema = platformOntologyNeighborsResponseSchema.extend({
  relations: z.array(platformOntologyRelationStatusSchema.extend({ truncated: z.boolean() })),
});

export type PanelRelationNeighbors = z.infer<typeof panelRelationNeighborsSchema>;

export const panelOptionSchema = z.object({
  primaryKey: panelObjectRefSchema.shape.primaryKey,
  value: runtimeJsonValueSchema,
  label: z.string(),
  description: z.string().optional(),
  unavailable: z.object({ reason: z.string().min(1) }).strict().optional(),
}).strict();

export type PanelOption = z.infer<typeof panelOptionSchema>;

export const panelOptionListSchema = z.object({
  options: z.array(panelOptionSchema),
  total: z.number().int().nonnegative().optional(),
  diagnostics: panelReadDiagnostics,
}).strict();

export type PanelOptionList = z.infer<typeof panelOptionListSchema>;

/** Severity level of one append-delivered log entry. */
export const panelLogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type PanelLogLevel = z.infer<typeof panelLogLevelSchema>;

/**
 * One append-delivered plain log line rendered by generic log terminals.
 * `timestamp` is a Unix epoch millisecond value formatted locally by the terminal.
 * `terminal: true` is the owner's read-level end-of-stream marker signaling that no further items will arrive on this
 * append read (not a per-line display or author styling attribute).
 */
export const panelLogEntrySchema = z.object({
  timestamp: z.number().int().nonnegative().optional(),
  level: panelLogLevelSchema.optional(),
  message: z.string(),
  terminal: z.literal(true).optional(),
}).strict();
export type PanelLogEntry = z.infer<typeof panelLogEntrySchema>;

const simpleControls = [
  z.object({
    kind: z.literal("text"), multiline: z.boolean().optional(),
    /** Presentation only changes how the string is drawn: a plain input (default) or a multiline Markdown editor that counts characters as the reader writes. */
    presentation: z.enum(["input", "markdown"]).optional(),
    secret: z.boolean().optional(),
    clearable: z.boolean().optional(),
    placeholder: z.string().nullish(), maxLength: z.number().int().positive().optional(),
    rows: positiveInteger.optional(),
    variables: z.array(z.object({
      label: z.string().min(1),
      emptyHint: z.string().min(1).optional(),
      items: z.array(z.object({
        label: z.string().min(1),
        value: z.string().min(1),
        badge: z.string().min(1).optional(),
      }).strict()),
    }).strict()).optional(),
    /** Collapse variable groups behind a toggle bar (collapsed by default). */
    variablesCollapsible: z.boolean().optional(),
    /** Variable picker layout: inline `chips` (default) or three-column `rows` (label | badge | code). */
    variablesPresentation: z.enum(["chips", "rows"]).optional(),
  }).strict(),
  /** Each locale edits a string keyed by locale code in the owner's JSON object. */
  z.object({
    kind: z.literal("localized-text"),
    primaryLocale: z.string().min(1),
    locales: z.array(z.object({ code: z.string().min(1), label: z.string().min(1) }).strict()),
    /** Languages that must have a text; omitted, none must. */
    requiredLocales: z.array(z.string().min(1)).optional(),
    multiline: z.boolean().optional(),
    maxLength: positiveInteger.optional(),
  }).strict(),
  z.object({
    kind: z.literal("select"),
    options: z.array(panelFormOptionSchema),
    multiple: z.boolean().optional(),
    /** The owner permits adding a value to the selection. */
    allowCreate: z.boolean().optional(),
    /** Enable local option filtering in dropdown presentation. */
    filterable: z.boolean().optional(),
    /** Allow clearing the current selection directly in dropdown presentation. */
    clearable: z.boolean().optional(),
    /** Collapse selected multiple-choice tags into a summary tag with tooltip. */
    collapseTags: z.boolean().optional(),
    placeholder: z.string().nullish(),
    /**
     * The kind defines the value and selection rules. Presentation only changes how choices are drawn. `cascade` is a
     * single choice drawn in two columns: the first lists each option group (an option's one `groupPath` entry) and
     * each ungrouped option, the second the options of the group pointed at.
     */
    presentation: z.enum(["dropdown", "radio", "checkbox", "checklist", "tree", "tag", "cascade"]).optional(),
    /** Named selections of declared options, for multiple selection only. */
    presets: z.array(z.object({
      label: z.string().min(1),
      values: z.array(panelFormOptionValueSchema),
    }).strict()).optional(),
  }).strict(),
  z.object({
    kind: z.literal("choice-matrix"),
    /** Shared tier choices for every row; same shape as select options. */
    options: z.array(panelFormOptionSchema),
    /** Presentation only changes how rows are drawn: `cards` (default) or compact `table` with segmented buttons. */
    presentation: z.enum(["cards", "table"]).optional(),
    /** Optional table header label for the row-name column when `presentation` is `"table"`. */
    rowHeader: z.string().min(1).optional(),
    /** Optional table header label for the choice column when `presentation` is `"table"`. */
    choiceHeader: z.string().min(1).optional(),
    rows: z.array(z.object({
      key: z.string().min(1),
      label: z.string().min(1),
      description: z.string().nullable().optional(),
      badge: z.string().min(1).optional(),
      /** Visually indent this row as a child of the preceding row (e.g. a metric under an attribute). */
      indent: z.boolean().optional(),
      disabled: z.boolean(),
      disabledReason: z.string().min(1).nullable(),
    }).strict().refine(
      (row) => row.disabled === (row.disabledReason !== null),
      "A disabled row must explain why it is unavailable",
    )),
  }).strict(),
  z.object({ kind: z.literal("switch") }).strict(),
  z.object({ kind: z.literal("avatar") }).strict(),
  /** The owner keeps the icon's string key, including keys written by older releases. */
  z.object({ kind: z.literal("application-icon") }).strict(),
  z.object({
    kind: z.literal("code"),
    /** JSON source edits the owner's JSON value, with a parse error on this field. */
    language: z.enum(["javascript", "json", "markdown", "html", "python", "text"]),
  }).strict(),
  /** A multi-file code bundle edited as `Array<{ path: string; content: string }>`. */
  z.object({ kind: z.literal("code-files") }).strict(),
  /** Each editable row is one string in the owner's JSON array. */
  z.object({ kind: z.literal("string-array") }).strict(),
  z.object({
    kind: z.literal("number"),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    step: z.number().finite().positive().optional(),
    precision: z.number().int().nonnegative().optional(),
    placeholder: z.string().nullish(),
    /** Presentation only changes how the numeric value is drawn (`input` default or `stepper`). */
    presentation: z.enum(["input", "stepper"]).optional(),
  }).strict(),
  /** A local time value in HH:mm, with null and presence determined by the owner's value schema. */
  z.object({ kind: z.literal("time") }).strict(),
  /** The time zone is a separate owner field. */
  z.object({ kind: z.literal("frequency") }).strict(),
  z.object({
    /** A separate projection supplies the choices as well as any associated metadata, such as graph edges. */
    kind: z.literal("reference"), objectType, multiple: z.boolean(),
    relatedObjectTypes: z.array(objectType).optional(),
  }).strict(),
  z.object({ kind: z.literal("hidden") }).strict(),
] as const;

const arrayControl = z.object({
  kind: z.literal("object-array"),
  defaultItem: runtimeJsonObjectSchema.optional(),
  /** An owner-provided stable identity, addressed relative to the row. */
  itemKeyPath: fieldPath.optional(),
  /** Presentation only changes how rows are drawn: bordered `cards` (default), single-row `inline` grid, or compact `table`. */
  presentation: z.enum(["cards", "inline", "table"]).optional(),
  /** Grid column count inside each item card (`1` to `4`). */
  columns: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  /** Display a 1-based sequence number badge on each card item. */
  numbered: z.boolean().optional(),
  /** Whether Move Up / Move Down controls are offered; defaults to `true` for cards and `false` for inline/table. */
  reorderable: z.boolean().optional(),
  /** When true, the row set is fixed by the owner (no Add, Remove, or Reorder controls). */
  fixedRows: z.boolean().optional(),
  /** Optional owner-localized label for the Add row button. */
  addLabel: z.string().min(1).optional(),
  /** Optional owner-localized empty-state message when no rows are present. */
  emptyText: z.string().min(1).optional(),
}).strict();

const variantKey = z.string().min(1).refine(
  value => !["__proto__", "constructor", "prototype"].includes(value),
  "Reserved key",
);

const objectControl = z.object({
  kind: z.literal("object"),
  /** Initial value when explicitly added. Removing an object writes null. */
  defaultObject: runtimeJsonObjectSchema.optional(),
  /** Relative JSON Pointer to a fixed-option scalar select or hidden discriminator in `fields` choosing the active variant. */
  variantBy: fieldPath.optional(),
  /** Grid column count for this object's child fields (`1` to `4`). */
  columns: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  /** Visual framing of the nested object group: `plain` (default) or shaded `panel`. */
  presentation: z.enum(["plain", "panel"]).optional(),
}).strict();

const formSubmitOn = z.enum(["manual", "blur", "change"]).optional();

const fieldShape = z.object({
  path: fieldPath,
  label: z.string().min(1),
  /** JSON Schema for this value, derived from the owner's save schema for form consumers. */
  valueSchema: runtimeJsonObjectSchema,
  required: z.boolean(),
  help: z.string().nullish(),
  /** Non-blocking owner warning shown on this field (for example deprecation or side-effect guidance). */
  warning: z.string().min(1).optional(),
  defaultValue: runtimeJsonValueSchema.optional(),
  readOnly: z.boolean(),
  readOnlyReason: z.string().min(1).optional(),
  refreshOnChange: z.boolean().optional(),
  submitOn: formSubmitOn,
  /** In a multi-column grid, span across all columns instead of occupying a single column cell. */
  fullWidth: z.boolean().optional(),
  advanced: z.literal(true).optional().describe(
    "Group this field with the advanced fields at the end of its form, object, or array row. The group starts collapsed and opens when it contains a field error.",
  ),
  section: z.string().min(1).optional().describe(
    "The key of the form section, among the form's sections, this top-level field is drawn in.",
  ),
}).strict();

export type PanelFormObjectControl = z.infer<typeof objectControl> & {
  fields: PanelFormField[];
  /** Additional child fields per option of `variantBy`; options with no extra fields may be omitted or empty. */
  variants?: Record<string, PanelFormField[]>;
};

export type PanelFormField = z.infer<typeof fieldShape> & {
  control:
    | z.infer<(typeof simpleControls)[number]>
    | (z.infer<typeof arrayControl> & { itemFields: PanelFormField[] })
    | PanelFormObjectControl;
};

export function fieldPathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

const childFields = z.array(z.lazy((): z.ZodType<PanelFormField> => panelFormFieldSchema));

const variantFieldsMap = z.record(variantKey, childFields);

const controlSchema = z.discriminatedUnion("kind", [
  ...simpleControls,
  // Row paths are relative. Edits, refreshes and errors address the current absolute paths.
  arrayControl.extend({ itemFields: childFields }).strict(),
  // Child paths are relative to the object. An untouched, omitted object stays absent.
  objectControl.extend({
    fields: childFields,
    variants: variantFieldsMap.optional(),
  }).strict(),
]);

export const panelFormFieldSchema = fieldShape.extend({ control: controlSchema }).superRefine(({ control }, ctx) => {
  if (control.kind === "choice-matrix") {
    if (new Set(control.rows.map(row => row.key)).size !== control.rows.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "rows"], message: "Row keys must be unique",
      });
    if (control.options.some(option => typeof option.value === "object")
      || new Set(control.options.map(option => option.value)).size !== control.options.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "options"], message: "Tier values must be unique strings or numbers",
      });
    return;
  }
  if (control.kind === "number") {
    if (control.min !== undefined && control.max !== undefined && control.min > control.max) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "min"],
        message: "Minimum value must be less than or equal to maximum value",
      });
    }
    return;
  }
  if (control.kind === "select") {
    const { multiple, presentation, presets, collapseTags } = control;
    if ((multiple && (presentation === "radio" || presentation === "tag" || presentation === "cascade"))
      || (!multiple && (presentation === "checkbox" || presentation === "checklist" || presentation === "tree")))
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "presentation"],
        message: "Radio, tag, and cascade require single selection and checkbox, checklist, or tree requires multiple selection",
      });
    if (presentation === "cascade") {
      if (control.allowCreate)
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ["control", "allowCreate"], message: "A cascade only accepts its declared options",
        });
      control.options.forEach((option, index) => {
        if ((option.groupPath?.length ?? 0) > 1)
          ctx.addIssue({
            code: z.ZodIssueCode.custom, path: ["control", "options", index, "groupPath"],
            message: "A cascade groups its options one level deep",
          });
      });
    }
    if (!multiple && collapseTags)
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "collapseTags"], message: "collapseTags requires multiple selection",
      });
    if (!multiple && presets)
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "presets"], message: "Presets require multiple selection",
      });
    presets?.forEach((preset, presetIndex) => preset.values.forEach((value, valueIndex) => {
      if (!findPanelFormOption(control.options, value))
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ["control", "presets", presetIndex, "values", valueIndex],
          message: "Preset values must name declared options",
        });
    }));
    if (!control.options.some(option => typeof option.value === "object")) return;
    if (control.allowCreate)
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "allowCreate"],
        message: "An object-valued select only accepts its declared options",
      });
    if (control.options.some(option => typeof option.value !== "object"))
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "options"],
        message: "All options of an object-valued select must be objects",
      });
    return;
  }
  if (control.kind !== "object") return;
  const { variantBy, variants } = control;
  // An object a reader fills must say which child fields it has; without any, a form draws a field with nothing in it,
  // which reads as no value rather than as a mistake. A whole JSON document the reader takes as source is a `code`
  // control instead, and rows of the same fields are an `object-array`.
  if (control.fields.length === 0)
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["control", "fields"],
      message: "An object control must declare the child fields a reader fills; use a code control for a whole JSON document",
    });
  if (variantBy === undefined && variants === undefined) return;
  if (variantBy === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["control", "variantBy"],
      message: "Object control with variants must define variantBy",
    });
    return;
  }
  if (variants === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["control", "variants"],
      message: "Object control with variantBy must define variants",
    });
    return;
  }

  const discriminators = control.fields.filter(field => field.path === variantBy);
  const discriminator = discriminators[0];
  if (discriminators.length !== 1 || !discriminator || (discriminator.control.kind !== "select" && discriminator.control.kind !== "hidden")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["control", "variantBy"],
      message: `variantBy '${variantBy}' must point to a unique select or hidden field in fields`,
    });
    return;
  }
  let optionKeys: Set<string> | null = null;
  if (discriminator.control.kind === "select") {
    const select = discriminator.control;
    if (select.multiple) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "variantBy"],
        message: `variantBy '${variantBy}' cannot point to a multi-select field`,
      });
      return;
    }
    if (select.allowCreate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "variantBy"],
        message: `variantBy '${variantBy}' cannot point to an allowCreate select field`,
      });
      return;
    }
    if (select.options.some(option => typeof option.value !== "string" && typeof option.value !== "number")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "variantBy"],
        message: `variantBy '${variantBy}' select options must be scalar values`,
      });
      return;
    }
    optionKeys = new Set<string>();
    for (const option of select.options) {
      const key = String(option.value);
      if (optionKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ["control", "variantBy"],
          message: `variantBy '${variantBy}' select options must have unique scalar values`,
        });
        return;
      }
      optionKeys.add(key);
    }
  }

  const commonPaths = control.fields.map(field => field.path);
  for (const [key, variantFields] of Object.entries(variants)) {
    if (optionKeys !== null && !optionKeys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["control", "variants", key],
        message: `Variant '${key}' does not match any option of '${variantBy}'`,
      });
    }
    const seen: string[] = [];
    for (let index = 0; index < variantFields.length; index++) {
      const childPath = variantFields[index]!.path;
      const commonConflict = commonPaths.find(common => fieldPathsOverlap(common, childPath));
      if (commonConflict !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ["control", "variants", key, index, "path"],
          message: `Variant '${key}' field '${childPath}' conflicts with common field '${commonConflict}'`,
        });
      }
      const duplicateConflict = seen.find(previous => fieldPathsOverlap(previous, childPath));
      if (duplicateConflict !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ["control", "variants", key, index, "path"],
          message: `Variant '${key}' field '${childPath}' conflicts with '${duplicateConflict}'`,
        });
      }
      seen.push(childPath);
    }
  }
});

/** The client's native owner request. The form's binding supplies the body mapping to that owner's existing schema. */
const formSaveRequestSchema = z.object({
  operation: z.string().min(1).optional(),
  method: z.enum(["POST", "PUT"]),
  path: z.string().startsWith("/"),
  /** Derived from the native request schema, including any owner-required wrapper or revision. */
  bodySchema: runtimeJsonObjectSchema,
}).strict();

/** Values and description returned together by the owner for the current target and caller. */
/** A part of an owner's form, drawn under its title and hint with the fields that name it, in the order given. */
export const panelFormSectionSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1),
  hint: z.string().min(1).optional(),
}).strict();

export type PanelFormSection = z.infer<typeof panelFormSectionSchema>;

/** Opaque revision token returned with a form read and echoed back unchanged on save. */
export const panelFormRevisionSchema = z.union([z.number().int().positive().safe(), z.string().min(1)]);

export type PanelFormRevision = z.infer<typeof panelFormRevisionSchema>;

export const panelFormDescriptionSchema = z.object({
  submitOn: formSubmitOn,
  fields: z.array(panelFormFieldSchema),
  /** The form's sections in order; a form without them is one list of fields. */
  sections: z.array(panelFormSectionSchema).optional(),
  values: panelFormValuesSchema,
  /** Owner validation is part of a successful form read, alongside the current values. */
  errors: z.array(formFieldErrorSchema),
  /** Present only when the owner's save requires the revision returned with these values. */
  revision: panelFormRevisionSchema.optional(),
  save: formSaveRequestSchema,
}).strict();

export type PanelFormDescription = z.infer<typeof panelFormDescriptionSchema>;

/** Omit values on open; supply values with a field pointer on refresh, or with null to check an incoming draft. */
export const panelFormRequestSchema = z.object({
  target: panelFormTargetSchema,
  values: panelFormValuesSchema.optional(),
  changedField: fieldPath.nullable(),
}).strict();

export type PanelFormRequest = z.infer<typeof panelFormRequestSchema>;

/** Target object types an operation accepts when it acts across multiple real ontology types (e.g. platform:Favorite). */
export const panelOperationTargetTypesSchema = z.object({
  platformTypes: z.array(z.string().min(1)).optional(),
  customerObjects: z.boolean().optional(),
}).strict().refine(
  value => (value.platformTypes?.length ?? 0) > 0 || value.customerObjects === true,
  "Target types must allow at least one platform type or customer objects",
);

export type PanelOperationTargetTypes = z.infer<typeof panelOperationTargetTypesSchema>;
