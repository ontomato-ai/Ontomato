import { z } from "zod";
import { runtimeIdSchema } from "./agent-runtime-values";
import { panelDownloadBasenameSchema } from "./panel-download";

/** The platform's hard limit for one staged file; an owner declares its own lower limit. */
export const PANEL_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Node path, under `/api`, where a person stages a file for an operation that declares an upload. */
export const PANEL_UPLOADS_PATH = "/panel-operations/uploads";
/** A staged file is kept this long for the operation it was staged for, including an owner's retry after a refusal. */
export const PANEL_UPLOAD_TTL_MINUTES = 15;
/** An agent cannot yet hand an operation a file; the person uploads it on the page. */
export const AGENT_UPLOAD_UNSUPPORTED = "AGENT_UPLOAD_UNSUPPORTED";

/** JSON Pointer to a file input inside the operation input (e.g. `/file`, `/values/doc`). */
export const panelUploadInputPointerSchema = z
  .string()
  .regex(/^(?:\/(?:[^~/]|~[01])*)+$/u, "Expected a JSON Pointer to an upload input");
export type PanelUploadInputPointer = z.infer<typeof panelUploadInputPointerSchema>;

/** Builds an RFC 6901 JSON Pointer from unescaped path segments. */
export function panelUploadPointer(segments: readonly string[]): string {
  return segments.map(segment => `/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

/** Splits an RFC 6901 JSON Pointer into unescaped path segments. */
export function panelUploadInputTokens(pointer: string): string[] {
  return pointer.slice(1).split("/").map(segment => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Reads the value at a JSON Pointer inside an operation input object. */
export function readPanelUploadInput(input: Record<string, unknown>, pointer: string): unknown {
  let current: unknown = input;
  for (const token of panelUploadInputTokens(pointer)) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    if (!Object.hasOwn(current, token)) return undefined;
    current = (current as Record<string, unknown>)[token];
  }
  return current;
}

/** Immutably writes `value` at a JSON Pointer inside an operation input object, creating intermediate objects as needed. */
export function writePanelUploadInput(
  input: Record<string, unknown>,
  pointer: string,
  value: unknown,
): Record<string, unknown> {
  const tokens = panelUploadInputTokens(pointer);
  const assign = (node: unknown, index: number): unknown => {
    if (index === tokens.length) return value;
    const key = tokens[index]!;
    const base = node !== null && typeof node === "object" && !Array.isArray(node)
      ? (node as Record<string, unknown>)
      : {};
    const nextChild = assign(Object.hasOwn(base, key) ? base[key] : undefined, index + 1);
    if (nextChild === undefined) {
      if (!Object.hasOwn(base, key)) return base;
      const copy = { ...base };
      delete copy[key];
      return copy;
    }
    return { ...base, [key]: nextChild };
  };
  return assign(input, 0) as Record<string, unknown>;
}

/** One accepted file kind: the name must end in `extension`, and the staged file is recorded as `mime`. */
export const panelUploadAcceptSchema = z.object({
  mime: z.string().min(1).max(200),
  extension: z.string().regex(/^\.[a-z0-9]+$/u),
}).strict();

/** The owner's declaration that the operation input at `input` (JSON Pointer) is a file, which kinds it takes and how large it may be. */
export const panelUploadDeclarationSchema = z.object({
  input: panelUploadInputPointerSchema,
  /** Omit or pass `"any"` to accept any file, or require a match against a nonempty list of extensions. */
  accept: z.union([z.literal("any"), z.array(panelUploadAcceptSchema).nonempty()]).optional(),
  maxBytes: z.number().int().positive().max(PANEL_UPLOAD_MAX_BYTES),
}).strict();
export type PanelUploadDeclaration = z.infer<typeof panelUploadDeclarationSchema>;

/** Nonempty list of upload declarations on one write operation, with unique JSON Pointer paths. */
export const panelUploadDeclarationsSchema = z.array(panelUploadDeclarationSchema).nonempty().superRefine((uploads, ctx) => {
  const seen = new Set<string>();
  for (let index = 0; index < uploads.length; index++) {
    const pointer = uploads[index]!.input;
    if (seen.has(pointer)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index, "input"],
        message: `Duplicate upload input pointer: ${pointer}`,
      });
    }
    seen.add(pointer);
  }
});

/**
 * The value of a declared file input in a write call. Only a file the person staged exists today; a later branch may
 * point at a file an agent's run produced, confirmed and executed once the same way.
 */
export const panelFileInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("upload"), uploadId: runtimeIdSchema }).strict(),
]);
export type PanelFileInput = z.infer<typeof panelFileInputSchema>;

/** What the person staged, as named in the confirmation. */
export const panelUploadFileSchema = z.object({
  name: panelDownloadBasenameSchema,
  size: z.number().int().positive().max(PANEL_UPLOAD_MAX_BYTES),
  mime: z.string().min(1).max(200),
}).strict();
export type PanelUploadFile = z.infer<typeof panelUploadFileSchema>;

/** Response of `POST /api/panel-operations/uploads`. */
export const panelUploadReceiptSchema = panelUploadFileSchema.extend({ uploadId: runtimeIdSchema }).strict();
export type PanelUploadReceipt = z.infer<typeof panelUploadReceiptSchema>;

type PanelUploadAcceptDeclaration = {
  readonly input: string;
  readonly accept?: "any" | readonly z.infer<typeof panelUploadAcceptSchema>[];
};

/** The extensions used for picker filters and validation messages. An omitted or wildcard accept has no filters. */
export function panelUploadExtensions({ accept }: PanelUploadAcceptDeclaration): string[] {
  return !accept || accept === "any" ? [] : accept.map(kind => kind.extension);
}

/** The declared MIME of the first matching extension, or the generic MIME when any file is accepted. */
export function panelUploadAccepted(declaration: PanelUploadAcceptDeclaration, name: string) {
  if (!declaration.accept || declaration.accept === "any") return { mime: "application/octet-stream" };
  const lower = name.toLowerCase();
  return declaration.accept.find(kind => lower.endsWith(kind.extension));
}

/** A file size as a person reads it, in the reader's locale (`12 kB`, `1.5 MB`). */
export function panelUploadSize(bytes: number, locale?: string) {
  const [value, unit] = bytes >= 1024 * 1024 ? [bytes / 1024 / 1024, "megabyte"] : [Math.max(bytes / 1024, 0.1), "kilobyte"];
  return new Intl.NumberFormat(locale, { style: "unit", unit, maximumFractionDigits: 1 }).format(value);
}
