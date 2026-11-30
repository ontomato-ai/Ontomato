import { runtimeFileMetadataSchema } from "./agent-runtime-artifacts";
import { z } from "zod";
import {
  runtimeEnvironmentSchema,
  runtimeSkillVersionSchema,
} from "./agent-runtime-skills";
import {
  runtimeIdSchema,
  runtimeRelativePathSchema,
} from "./agent-runtime-values";

/** Virtual address space budget for code that starts Node: V8 reserves a large CodeRange at startup. */
export const codeExecutionVirtualAddressSpaceBytes = 16 * 1024 ** 3;

export const codeLimitsSchema = z
  .object({
    wallTimeMs: z.number().int().positive().default(120000),
    cpuSeconds: z.number().int().positive().default(120),
    memoryBytes: z
      .number()
      .int()
      .positive()
      .default(1024 * 1024 * 1024),
    processCount: z.number().int().positive().default(32),
    fileBytes: z
      .number()
      .int()
      .positive()
      .default(32 * 1024 * 1024),
    outputBytes: z
      .number()
      .int()
      .positive()
      .default(16 * 1024 * 1024),
  })
  .strict();
export const codeFileSchema = z
  .object({
    path: runtimeRelativePathSchema,
    content: z.string(),
    encoding: z.enum(["utf8", "base64"]).optional(),
  })
  .strict();
export const codeExecutionRequestSchema = z
  .object({
    language: z.literal("python"),
    locale: z.string().default("en"),
    files: z.array(codeFileSchema).min(1),
    entry: runtimeRelativePathSchema,
    arguments: z.array(z.string()),
    outputPaths: z.array(runtimeRelativePathSchema),
    environment: runtimeEnvironmentSchema,
    libraries: z.array(runtimeSkillVersionSchema.extend({ path: runtimeRelativePathSchema })),
    limits: codeLimitsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    const paths = new Set(value.files.map((f) => f.path));
    if (paths.size !== value.files.length || !paths.has(value.entry))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Unique files including the entry are required",
      });
    const entryFile = value.files.find((f) => f.path === value.entry);
    if (entryFile?.encoding === "base64")
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "The entry file must use utf8 text encoding",
      });
  });
export const codeExecutionSchema = z
  .object({
    id: runtimeIdSchema,

    status: z.enum(["running", "stopped"]),
    entry: runtimeRelativePathSchema,
    sourceSha256: z.string(),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    outputs: z.array(runtimeFileMetadataSchema.extend({ name: z.string() })),
    errorMessage: z.string().nullable(),
  })
  .strict();
export type CodeLimits = z.infer<typeof codeLimitsSchema>;
export type CodeExecutionRequest = z.infer<typeof codeExecutionRequestSchema>;
export type CodeExecution = z.infer<typeof codeExecutionSchema>;
