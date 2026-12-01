import { z } from "zod";
import { defaultAgentSchema } from "./default-agent";
import { runtimeSkillRefSchema } from "./agent-runtime-skills";
import { panelThemeOverridesSchema } from "./panel-member-values";
import { applicationMetadataSchema } from "./application-metadata";
import { runtimeJsonValueSchema } from "./agent-runtime-values";
import { objectDetailUsedByResponseSchema } from "./object-detail";
import { productCurrentIdParamsSchema } from "./product-record-id";

export const id = productCurrentIdParamsSchema.shape.id;

export const path = z.string().regex(/^\/(?!\/)/);

/** The Java-owned canonical site route, before any instance state or draft query is added. */
export const applicationPanelUsePathSchema = path.pipe(z.string().refine((value) => {
  if (/[?#\\\s\p{Cc}]|%(?:2f|5c|(?![0-9a-f]{2}))/iu.test(value)) return false;
  return new URL(value, "https://panel.invalid").pathname === value &&
    (value === "/" || value.slice(1).split("/").every(Boolean));
}, "Expected a canonical site path without query or fragment"));

export const productNameSchema = z.string().trim().min(1).max(200);

export const productVisibilitySchema = z.enum(["private", "domain", "platform"]);

export type ProductVisibility = z.infer<typeof productVisibilitySchema>;

export const editableDefinitionFields = {
  name: productNameSchema,
  description: z.string().max(2000),
  /** Initial sharing on creation; subsequent Grant changes use the existing governance API. */
  visibility: productVisibilitySchema.exclude(["platform"]),
};

/** Values wired into a content panel's public fields by its application entry. */
export const applicationPanelInputsSchema = z.record(id, z.union([
  z.object({ frameState: id }).strict(),
  z.object({ literal: runtimeJsonValueSchema }).strict(),
]));

export type ApplicationPanelInputs = z.infer<typeof applicationPanelInputsSchema>;

/** Whether an application panel entry renders the platform's bottom page composer. Defaults to `"bottom"`. */
export const applicationPanelPageComposerSchema = z.enum(["bottom", "none"]);

export type ApplicationPanelPageComposer = z.infer<typeof applicationPanelPageComposerSchema>;

/** Owned by Java ApplicationCatalog; shared panels contain none of these entry facts. */
export const applicationPanelUseSchema = z.object({
  id,
  pageKey: id,
  panelId: id,
  path: applicationPanelUsePathSchema,
  defaultAgent: defaultAgentSchema.optional(),
  names: applicationMetadataSchema.shape.names,
  /** Included in the application menu unless explicitly set to false. */
  inMenu: z.boolean().optional(),
  /** Optional page heading text, independent of whether the entry is in the menu. */
  descriptions: z.record(z.string().refine(text => text.trim().length > 0, "Expected a nonblank description"))
    .refine(text => Object.keys(text).length > 0, "At least one localized description is required").optional(),
  /** Optional curated icon key rendered beside this entry in the application menu. */
  icon: z.string().refine(text => text.trim().length > 0, "Expected a nonblank icon").optional(),
  inputs: applicationPanelInputsSchema.optional(),
  groupKey: applicationMetadataSchema.shape.groups.element.shape.key.optional(),
  /** Suppresses the host's bottom floating PageComposer when set to `"none"` (e.g. page renders an inline composer). */
  pageComposer: applicationPanelPageComposerSchema.optional(),
}).strict();

export type ApplicationPanelUse = z.infer<typeof applicationPanelUseSchema>;

/**
 * A built-in native page entry inside a platform application's entry table (read-only / built-in declarations only).
 * Domain applications cannot declare native entries; explicit `kind: "native"` prevents an omitted `panelId` from
 * silently bypassing panel validation, and forbids panel-only fields (`panelId`, `inputs`, `defaultAgent`).
 */
export const builtinNativeEntrySchema = z.object({
  id,
  pageKey: id,
  kind: z.literal("native"),
  path: applicationPanelUsePathSchema,
  names: applicationPanelUseSchema.shape.names,
  inMenu: applicationPanelUseSchema.shape.inMenu,
  descriptions: applicationPanelUseSchema.shape.descriptions,
  icon: applicationPanelUseSchema.shape.icon,
  groupKey: applicationPanelUseSchema.shape.groupKey,
}).strict();

export type BuiltinNativeEntry = z.infer<typeof builtinNativeEntrySchema>;

export const frameConversationEntrySchema = builtinNativeEntrySchema.extend({
  kind: z.literal("frame-conversation"),
  /** The application conversation's one registered default agent. */
  defaultAgent: defaultAgentSchema,
});

export type FrameConversationEntry = z.infer<typeof frameConversationEntrySchema>;

export const panelApplicationEntryUseSchema =
  z.unknown().transform((value, ctx): ApplicationPanelUse | FrameConversationEntry => {
    const entry = value && typeof value === "object" ? value as { id?: unknown; kind?: unknown } : undefined;
    const target = entry?.kind === "frame-conversation"
      ? frameConversationEntrySchema
      : applicationPanelUseSchema;
    const parsed = target.safeParse(value);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) {
      ctx.addIssue(issue.path[0] === "names" && typeof entry?.id === "string"
        ? { ...issue, message: `Panel entry ${entry.id} names: ${issue.message}` }
        : issue);
    }
    return z.NEVER;
  });

/** Entry table item exposed by the catalog and frame menu. */
export const applicationMenuEntrySchema = z.union([applicationPanelUseSchema, frameConversationEntrySchema, builtinNativeEntrySchema]);

export type ApplicationMenuEntry = z.infer<typeof applicationMenuEntrySchema>;

export const applicationEntryMenuSchema = z.object({
  singleEntry: z.boolean(),
  names: applicationMetadataSchema.shape.names.optional(),
  groups: applicationMetadataSchema.shape.groups,
  panelUses: z.array(applicationMenuEntrySchema),
}).strict();

export type ApplicationEntryMenu = z.infer<typeof applicationEntryMenuSchema>;

export const applicationDeliverySchema = z.object({
  panels: z.array(id),
  projections: z.array(id),
  packages: z.array(id),
  agents: z.array(id),
  skills: z.array(runtimeSkillRefSchema),
}).strict();

export type ApplicationDelivery = z.infer<typeof applicationDeliverySchema>;

export const applicationEntrySettings = {
  framePanelId: id.optional(),
  theme: panelThemeOverridesSchema.optional(),
  delivery: applicationDeliverySchema.optional(),
};

/** Visible references include names. Hidden panels contribute only to the count. */
export const productProjectionUsedBySchema = z.object({
  panels: z.array(z.object({ id, name: editableDefinitionFields.name }).strict()),
  hiddenCount: z.number().int().nonnegative(),
}).strict();

export const productPanelUsedBySchema = productProjectionUsedBySchema.extend({
  applicationEntries: z.array(z.object({
    applicationId: id,
    applicationName: z.string(),
    entryId: applicationPanelUseSchema.shape.id,
    path: applicationPanelUsePathSchema,
  }).strict()),
  classNames: objectDetailUsedByResponseSchema.shape.classNames,
}).strict();

export type ProductProjectionUsedBy = z.infer<typeof productProjectionUsedBySchema>;

export type ProductPanelUsedBy = z.infer<typeof productPanelUsedBySchema>;

/** Current Java-owned entry and use relations; Java owns their access checks. */
export const applicationPanelUsesResponseSchema = z.object({
  applicationId: id,
  entry: z.object({ path, renderer: id, home: path.optional(), entryKey: id.optional() }).strict(),
  panelUses: z.array(applicationMenuEntrySchema),
}).strict();

export type ApplicationPanelUsesResponse = z.infer<typeof applicationPanelUsesResponseSchema>;

/** A maintenance read is the full declaration and uses, independent of the viewer's visible menu. */
export const applicationPanelUsesManagementSchema = applicationPanelUsesResponseSchema.extend({
  panelUses: z.array(panelApplicationEntryUseSchema),
  declaration: applicationMetadataSchema,
  allowStandalone: z.boolean().optional(),
  ...applicationEntrySettings,
});

export type ApplicationPanelUsesManagement = z.infer<typeof applicationPanelUsesManagementSchema>;

const panelUseEntry = applicationPanelUsesResponseSchema.shape.entry.shape;
const applicationCatalogueEntrySchema = z.object({
  path: panelUseEntry.path,
  renderer: panelUseEntry.renderer.optional(),
  home: panelUseEntry.home,
  entryKey: panelUseEntry.entryKey,
}).strict();

export const applicationCatalogueEntriesSchema = applicationPanelUsesResponseSchema.extend({
  entry: applicationCatalogueEntrySchema,
  groups: applicationMetadataSchema.shape.groups.optional(),
}).merge(applicationPanelUsesManagementSchema.pick({ framePanelId: true, theme: true }).partial());
