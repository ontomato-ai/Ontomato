import { z } from "zod";
import { applicationMetadataSchema } from "./application-metadata";
import { panelFormRequestSchema } from "./panel-read-values";
import { applicationFormSectionSchema } from "./product-catalog-query";
import { productCurrentIdParamsSchema } from "./product-record-id";
import { applicationCatalogueEntriesSchema, applicationPanelUsesManagementSchema } from "./product-catalogue-values";
import { registerApplicationPanelUsesRequestSchema } from "./product-panels";

export { applicationCatalogueEntriesSchema } from "./product-catalogue-values";

const summary = applicationMetadataSchema.pick({ names: true, descriptions: true, icon: true }).extend({
  id: productCurrentIdParamsSchema.shape.id,
  source: z.enum(["builtin", "domain"]),
  canMaintain: z.boolean(),
  canEditEntries: z.boolean(),
  entryCount: z.number().int().nonnegative(),
  allowStandalone: z.boolean(),
  updatedAt: z.string().optional(),
  ownerName: z.string().optional(),
});

export const applicationCatalogueQueryResultSchema = z.object({
  rows: z.array(summary),
  total: z.number().int().nonnegative().optional(),
  nextCursor: z.string().optional(),
}).strict();

export const applicationCatalogueRecordSchema = summary
  .merge(applicationCatalogueEntriesSchema.pick({ entry: true, panelUses: true }))
  .merge(applicationPanelUsesManagementSchema.pick({
    framePanelId: true, theme: true, delivery: true,
  }).partial())
  .extend(applicationMetadataSchema.shape)
  .strict();

export const applicationCatalogueFormRequestSchema = panelFormRequestSchema.extend({
  section: applicationFormSectionSchema,
  entryId: z.string().min(1).optional(),
});
export type ApplicationCatalogueFormRequest = z.infer<typeof applicationCatalogueFormRequestSchema>;

export const applicationIdentityUpdateSchema = applicationMetadataSchema.pick({ names: true, descriptions: true, icon: true }).extend({
  allowStandalone: z.boolean().optional(),
});
export const applicationCatalogueCreateSchema = registerApplicationPanelUsesRequestSchema.required({
  declaration: true, initialOpenEntryIds: true,
});
export const applicationEntriesUpdateSchema = registerApplicationPanelUsesRequestSchema.omit({
  declaration: true, initialOpenEntryIds: true, allowStandalone: true,
});

const sourcePath = z.string().regex(/^\/(?!\/)/);
const sourceEntryBase = registerApplicationPanelUsesRequestSchema.shape.entry.extend({
  path: sourcePath,
});
const sourceEntry = sourceEntryBase.passthrough().superRefine((entry, ctx) => {
  for (const key of Object.keys(entry)) {
    if (key === "path" || key === "renderer") continue;
    if (key === "home") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["home"],
        message: "entry.home is derived by the platform from admitted entries and must not be written in application.json",
      });
    } else {
      ctx.addIssue({ code: z.ZodIssueCode.unrecognized_keys, keys: [key] });
    }
  }
}) as unknown as typeof sourceEntryBase;

export const applicationSourceManifestSchema = registerApplicationPanelUsesRequestSchema.extend({
  declaration: applicationMetadataSchema,
  entry: sourceEntry,
});
export type ApplicationSourceManifest = z.infer<typeof applicationSourceManifestSchema>;
