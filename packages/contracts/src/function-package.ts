import { z } from "zod";
import { runtimeJsonObjectSchema, runtimeJsonValueSchema } from "./agent-runtime-values";

export const FUNCTION_ENTRY_PATH = "main.py";
export const FUNCTION_PURE_DSL_QUERY_PATH = "query.json";
export const FUNCTION_RESERVED_PATHS = new Set([
  "query_runtime.py",
  "parameters.json",
  "identity.json",
  "query-status.json",
]);
export const FUNCTION_RESERVED_PREFIXES = ["_uploads"] as const;

export function isReservedFunctionFilePath(filePath: string): boolean {
  if (FUNCTION_RESERVED_PATHS.has(filePath)) return true;
  return FUNCTION_RESERVED_PREFIXES.some(
    (prefix) => filePath === prefix || filePath.startsWith(`${prefix}/`),
  );
}

/** Single canonical main.py generated for parameterless single-DSL functions. */
export const STANDARD_PURE_DSL_MAIN_PY =
  "# ontomato-python:2\n" +
  "import json\n" +
  "from pathlib import Path\n" +
  "from query_runtime import query\n\n" +
  'print(json.dumps({"answer": query(json.loads(Path("query.json").read_text(encoding="utf-8")))}, ensure_ascii=False))\n';

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const functionFilePathSchema = z.string().min(1).refine(
  (filePath) =>
    filePath.trim().length > 0 &&
    !filePath.startsWith("/") &&
    !filePath.includes("\\") &&
    !filePath.includes(":") &&
    !hasControlChar(filePath) &&
    !filePath.split("/").some((part) => !part || part === "." || part === "..") &&
    !isReservedFunctionFilePath(filePath),
  "Expected a valid package-relative file path (non-reserved)",
);

export const functionFileSchema = z.object({
  path: functionFilePathSchema,
  content: z.string(),
}).strict();
export type FunctionFile = z.infer<typeof functionFileSchema>;

export const functionFilesSchema = z.array(functionFileSchema).min(1).max(64).superRefine((files, ctx) => {
  const seen = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const filePath = files[i]!.path;
    if (seen.has(filePath)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [i, "path"],
        message: `Duplicate file path: ${filePath}`,
      });
    }
    seen.add(filePath);
  }
});
export type FunctionFiles = z.infer<typeof functionFilesSchema>;

export const functionParameterSchema = z.object({
  name: z.string().min(1),
  type: z.enum([
    "TYPE_STRING", "TYPE_NUMBER", "TYPE_TIME",
    "TYPE_STRING_ARRAY", "TYPE_NUMBER_ARRAY", "TYPE_TIME_ARRAY",
    "TYPE_ONTOOBJ", "TYPE_DATASET", "TYPE_FILE",
  ]),
  value: runtimeJsonValueSchema,
  description: z.string().nullable().optional(),
  sample: runtimeJsonValueSchema.optional(),
  classNames: z.array(z.string()).nullable().optional(),
}).strict();
export type FunctionParameter = z.infer<typeof functionParameterSchema>;

export const functionOutputColumnSourceSchema = z.object({
  className: z.string().min(1),
  attrName: z.string().min(1),
  use: z.enum(["detail", "group", "aggregate"]),
}).strict();
export type FunctionOutputColumnSource = z.infer<typeof functionOutputColumnSourceSchema>;

export const functionOutputColumnSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1).optional(),
  sources: z.array(functionOutputColumnSourceSchema),
  transform: z.string().min(1),
}).strict();
export type FunctionOutputColumn = z.infer<typeof functionOutputColumnSchema>;

export const functionPackageRecipeSchema = z.object({
  kind: z.literal("files"),
  files: functionFilesSchema,
  parameters: runtimeJsonObjectSchema,
  columnLabels: z.record(z.string().min(1)),
  filesSha256: z.string().optional(),
  executionInputSha256: z.string().optional(),
}).strict();
export type FunctionPackageRecipe = z.infer<typeof functionPackageRecipeSchema>;

export const functionReExplainRequestSchema = z.object({
  ids: z.array(z.string().min(1)).optional(),
  missingOnly: z.boolean().optional(),
}).strict();
export type FunctionReExplainRequest = z.infer<typeof functionReExplainRequestSchema>;

export const functionReExplainFailureSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable().optional(),
  operation: z.string().nullable().optional(),
  message: z.string(),
}).strict();
export type FunctionReExplainFailure = z.infer<typeof functionReExplainFailureSchema>;

export const functionReExplainJobSchema = z.object({
  jobId: z.string().min(1),
  domainId: z.string().min(1),
  status: z.enum(["running", "completed", "failed", "interrupted"]),
  missingOnly: z.boolean(),
  total: z.number().int().nonnegative(),
  processed: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1).nullable(),
  failures: z.array(functionReExplainFailureSchema),
}).strict();
export type FunctionReExplainJob = z.infer<typeof functionReExplainJobSchema>;
