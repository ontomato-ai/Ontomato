import { z } from "zod";
import { runtimeIdSchema } from "./agent-runtime-values";

export const sessionFileDirectory = "session-files";
export const stagedSessionFileSchema = z.object({
  path: z.string().refine(value =>
    value.startsWith(`${sessionFileDirectory}/`) &&
    runtimeIdSchema.safeParse(value.slice(sessionFileDirectory.length + 1)).success,
  ),
}).strict();
