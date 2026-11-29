import { z } from "zod";
import { runtimeIdSchema } from "./agent-runtime-values";

export const SESSION_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const sessionFileDirectory = "session-files";
export const stagedSessionFileSchema = z.object({
  path: z.string().refine(value =>
    value.startsWith(`${sessionFileDirectory}/`) &&
    runtimeIdSchema.safeParse(value.slice(sessionFileDirectory.length + 1)).success,
  ),
}).strict();
