import { z } from "zod";

/** JSON-only values cross the process boundary; undefined and non-finite numbers do not. */
export type RuntimeJsonValue =
  | null
  | boolean
  | number
  | string
  | RuntimeJsonValue[]
  | {
      [key: string]: RuntimeJsonValue;
    };
export const runtimeJsonValueSchema: z.ZodType<RuntimeJsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(runtimeJsonValueSchema),
    z.record(runtimeJsonValueSchema),
  ]),
);
export const runtimeJsonObjectSchema = z.record(runtimeJsonValueSchema);
export type RuntimeJsonObject = Record<string, RuntimeJsonValue>;
export const runtimeIdSchema = z.string().uuid();
export const runtimeKeySchema = z.string().min(1);
export const runtimeSequenceSchema = z.number().int().nonnegative().safe();

/** seq is run-local and monotonic, not contiguous. Never substitute a session messageSeq. */
export const runtimeCursorSchema = z
  .object({
    runId: runtimeIdSchema,
    seq: runtimeSequenceSchema,
    // Changes when volatile replay state is lost, including a runtime restart.
    streamId: runtimeIdSchema,
  })
  .strict();

export const agentQuestionOptionSchema = z.object({
  label: runtimeKeySchema,
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
}).strict();
export const agentQuestionOptionsSchema = z.array(agentQuestionOptionSchema).min(1)
  .refine(options => options.filter(option => option.isDefault).length === 1, "Exactly one option must be the default");

export const runtimeTimestampSchema = z.string().datetime({ offset: true });
export const runtimeHttpUrlSchema = z
  .string()
  .url()
  .regex(/^https?:\/\//)
  .pipe(
    z.string().refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash;
    }, "Credentials and fragments do not belong in a service URL"),
  );
export const runtimeRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.includes("\\") &&
      !path.includes("\0") &&
      !path.includes(":") &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    "Expected a relative path without empty, dot or parent segments",
  );

export const sessionOriginSchema = z.enum(["user", "scheduled", "delegated"]);

export const runtimeRunStatusSchema = z.enum(["running", "stopped"]);
export const runtimeStopReasonSchema = z.enum([
  "stop",
  "length",
  "toolUse",
  "error",
  "aborted",
]);
/**
 * How a tool call ended. `unknown` means the call was dispatched and no result came back (interrupted, engine
 * lost), so its external effect is not known; it is neither success nor failure and must not be retried
 * automatically. Records stored before this field existed carry no outcome and are read from `isError`.
 */
export const runtimeToolOutcomeSchema = z.enum(["success", "failure", "unknown"]);
export type RuntimeRunStatus = z.infer<typeof runtimeRunStatusSchema>;
export type RuntimeStopReason = z.infer<typeof runtimeStopReasonSchema>;
export type RuntimeToolOutcome = z.infer<typeof runtimeToolOutcomeSchema>;
