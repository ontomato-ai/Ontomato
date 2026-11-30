import { z } from "zod";
import { HttpError } from "../../utils/errors";

/** Format the leading Zod validation issue into a field-level error message. */
export function registrationIssue(issue: z.ZodIssue, branch?: number): string {
  if (issue.code === z.ZodIssueCode.invalid_union) {
    const choices = issue.unionErrors;
    const closest = branch === undefined
      ? choices.reduce((best, choice) => choice.issues.length < best.issues.length ? choice : best)
      : choices[branch]!;
    return registrationIssue(closest.issues[0]!);
  }
  const field = (path: (string | number)[]) => path.length ? `field '${path.join(".")}'` : "request body";
  if (issue.code === z.ZodIssueCode.unrecognized_keys)
    return issue.keys.map(key => `${field([...issue.path, key])} is not allowed`).join(", ");
  if (issue.code === z.ZodIssueCode.invalid_type && issue.received === "undefined")
    return `${field(issue.path)} is required`;
  return `${field(issue.path)} – ${issue.message}`;
}

/** Parse a registration payload and raise an actionable 400 with field path and reason. */
export function parseRegistration<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown, record: string, branch?: number): T {
  const request = schema.safeParse(body);
  if (!request.success)
    throw new HttpError(400, `${record}, ${registrationIssue(request.error.issues[0]!, branch)}`, "INVALID_REQUEST");
  return request.data;
}
