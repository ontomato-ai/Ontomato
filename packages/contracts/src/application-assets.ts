import { z } from "zod";
import { WORKSPACE_FILE_BYTES, WORKSPACE_TOTAL_BYTES } from "./workspaces";

/** URI scheme used in panel HTML and CSS literals to reference application-owned static assets. */
export const APPLICATION_ASSET_SCHEME = "app-asset:";
/** Canonical root directory inside an application source repository for static assets. */
export const APPLICATION_ASSET_ROOT = "assets";
/** Canonical literal prefix for panel references to application static assets. */
export const APPLICATION_ASSET_PREFIX = `${APPLICATION_ASSET_SCHEME}${APPLICATION_ASSET_ROOT}/`;
/** Node API mount path for authenticated application static asset reads. */
export const APPLICATION_ASSETS_API_PATH = "/api/application-assets";

/** Reuse workspace size limits directly so there is only one size authority. */
export const APPLICATION_ASSET_MAX_FILE_BYTES = WORKSPACE_FILE_BYTES;
export const APPLICATION_ASSET_MAX_TOTAL_BYTES = WORKSPACE_TOTAL_BYTES;

/** Allowed static asset extensions and their canonical MIME types (strictly narrowed v1 whitelist). */
export const APPLICATION_ASSET_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".webm": "video/webm",
} as const;

export type ApplicationAssetExtension = keyof typeof APPLICATION_ASSET_TYPES;
export type ApplicationAssetMime = (typeof APPLICATION_ASSET_TYPES)[ApplicationAssetExtension];

/** Recognized static HTML URL attribute names (plus inline `style` and `<style>`/`panel.css` `url(...)`). */
export const APPLICATION_ASSET_HTML_ATTRIBUTES = ["src", "poster", "srcset"] as const;

const ALLOWED_EXTENSIONS = Object.keys(APPLICATION_ASSET_TYPES) as ApplicationAssetExtension[];
const ALLOWED_TYPES_LABEL = "PNG, JPEG, WebP, GIF, WebM";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const applicationAssetMimeSchema = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "video/webm",
]);

export const applicationAssetDigestSchema = z.string().regex(/^[0-9a-f]{64}$/u, "Invalid asset digest");

export type AssetPathValidationResult =
  | { ok: true; path: string; extension: ApplicationAssetExtension; mime: ApplicationAssetMime }
  | { ok: false; code: "INVALID_ASSET_PATH" | "UNSUPPORTED_ASSET_TYPE"; message: string };

/** Returns true when a workspace source path belongs under the application's `assets/` root. */
export function isApplicationAssetSourcePath(filePath: string): boolean {
  return filePath.startsWith(`${APPLICATION_ASSET_ROOT}/`);
}

function assetExtensionOf(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Validates an `assets/<path>` relative path against traversal, reserved names, and the allowed extension list. */
export function validateApplicationAssetPath(rawPath: string): AssetPathValidationResult {
  if (!rawPath || hasControlChar(rawPath) || rawPath.includes("\\") || rawPath.includes("?") || rawPath.includes("#")) {
    return { ok: false, code: "INVALID_ASSET_PATH", message: `Invalid application asset path '${rawPath}'` };
  }
  if (!rawPath.startsWith(`${APPLICATION_ASSET_ROOT}/`)) {
    return {
      ok: false,
      code: "INVALID_ASSET_PATH",
      message: `Application asset path '${rawPath}' must stay under '${APPLICATION_ASSET_ROOT}/'`,
    };
  }
  const segments = rawPath.split("/");
  if (segments.length < 2) {
    return { ok: false, code: "INVALID_ASSET_PATH", message: `Invalid application asset path '${rawPath}'` };
  }
  for (let i = 1; i < segments.length; i++) {
    const part = segments[i]!;
    if (!part || part === "." || part === ".." || part.toLowerCase() === ".git") {
      return { ok: false, code: "INVALID_ASSET_PATH", message: `Invalid application asset path '${rawPath}'` };
    }
  }
  const extension = assetExtensionOf(rawPath);
  if (!Object.hasOwn(APPLICATION_ASSET_TYPES, extension)) {
    return {
      ok: false,
      code: "UNSUPPORTED_ASSET_TYPE",
      message: `Unsupported asset type '${extension || "(none)"}' for '${rawPath}'; allowed types: ${ALLOWED_TYPES_LABEL}`,
    };
  }
  const typedExtension = extension as ApplicationAssetExtension;
  return { ok: true, path: rawPath, extension: typedExtension, mime: APPLICATION_ASSET_TYPES[typedExtension] };
}

export const applicationAssetPathSchema = z.string().min(1).superRefine((value, ctx) => {
  const checked = validateApplicationAssetPath(value);
  if (!checked.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: checked.message });
  }
});

export const applicationAssetEntrySchema = z.object({
  digest: applicationAssetDigestSchema,
  mime: applicationAssetMimeSchema,
  size: z.number().int().positive().max(APPLICATION_ASSET_MAX_FILE_BYTES),
}).strict();
export type ApplicationAssetEntry = z.infer<typeof applicationAssetEntrySchema>;

export const applicationAssetManifestSchema = z.record(applicationAssetPathSchema, applicationAssetEntrySchema);
export type ApplicationAssetManifest = z.infer<typeof applicationAssetManifestSchema>;

export const applicationAssetManifestResponseSchema = z.object({
  applicationId: z.string().min(1),
  assets: applicationAssetManifestSchema,
}).strict();
export type ApplicationAssetManifestResponse = z.infer<typeof applicationAssetManifestResponseSchema>;

function matchesAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (offset < 0 || offset + ascii.length > bytes.byteLength) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

function readEbmlVint(bytes: Uint8Array, offset: number, maskLeadingBit: boolean): { value: number; length: number } | null {
  if (offset >= bytes.byteLength) return null;
  const first = bytes[offset]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length++;
    mask >>= 1;
  }
  if (length > 8 || offset + length > bytes.byteLength) return null;
  let value = maskLeadingBit ? first & (mask - 1) : first;
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[offset + i]!;
  }
  return { value, length };
}

function isWebmEbmlHeader(bytes: Uint8Array): boolean {
  // EBML header ID: 0x1A 0x45 0xDF 0xA3
  if (bytes.byteLength < 12) return false;
  if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) return false;
  const headerSize = readEbmlVint(bytes, 4, true);
  if (!headerSize || headerSize.value <= 0) return false;
  let cursor = 4 + headerSize.length;
  const end = Math.min(bytes.byteLength, cursor + headerSize.value, 4096);
  while (cursor < end) {
    const elementId = readEbmlVint(bytes, cursor, false);
    if (!elementId) return false;
    cursor += elementId.length;
    const elementSize = readEbmlVint(bytes, cursor, true);
    if (!elementSize) return false;
    cursor += elementSize.length;
    if (cursor + elementSize.value > end) return false;
    // DocType element ID: 0x42 0x82
    if (elementId.value === 0x4282) {
      let docTypeEnd = cursor + elementSize.value;
      while (docTypeEnd > cursor && bytes[docTypeEnd - 1] === 0) docTypeEnd--;
      return docTypeEnd - cursor === 4 && matchesAscii(bytes, cursor, "webm");
    }
    cursor += elementSize.value;
  }
  return false;
}

/** Detects one of the five allowed static asset formats solely from binary magic bytes. */
export function detectApplicationAssetMime(bytes: Uint8Array): ApplicationAssetMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  // WebM: EBML header with DocType "webm"
  if (isWebmEbmlHeader(bytes)) {
    return "video/webm";
  }
  return null;
}

export type AssetBytesValidationResult =
  | { ok: true; path: string; mime: ApplicationAssetMime; size: number }
  | {
      ok: false;
      code:
        | "INVALID_ASSET_PATH"
        | "UNSUPPORTED_ASSET_TYPE"
        | "EMPTY_ASSET_FILE"
        | "ASSET_FILE_TOO_LARGE"
        | "ASSET_CONTENT_MISMATCH";
      message: string;
    };

/** Validates asset path, extension whitelist, non-empty size, 8 MiB limit, optional MIME, and magic bytes. */
export function validateApplicationAssetBytes(
  filePath: string,
  bytes: Uint8Array,
  declaredMime?: string,
): AssetBytesValidationResult {
  const checkedPath = validateApplicationAssetPath(filePath);
  if (!checkedPath.ok) return checkedPath;
  if (bytes.byteLength === 0) {
    return { ok: false, code: "EMPTY_ASSET_FILE", message: `Asset '${filePath}' is empty` };
  }
  if (bytes.byteLength > APPLICATION_ASSET_MAX_FILE_BYTES) {
    return {
      ok: false,
      code: "ASSET_FILE_TOO_LARGE",
      message: `Asset '${filePath}' (${bytes.byteLength} bytes) exceeds the 8 MiB single-file limit`,
    };
  }
  if (declaredMime !== undefined && declaredMime !== checkedPath.mime) {
    return {
      ok: false,
      code: "ASSET_CONTENT_MISMATCH",
      message: `Asset '${filePath}' MIME '${declaredMime}' does not match extension '${checkedPath.extension}' (${checkedPath.mime})`,
    };
  }
  const detected = detectApplicationAssetMime(bytes);
  if (detected !== checkedPath.mime) {
    return {
      ok: false,
      code: "ASSET_CONTENT_MISMATCH",
      message: `Asset '${filePath}' binary header does not match ${checkedPath.mime} (detected: ${detected ?? "unknown"}; allowed types: ${ALLOWED_TYPES_LABEL})`,
    };
  }
  return { ok: true, path: checkedPath.path, mime: checkedPath.mime, size: bytes.byteLength };
}

export type SourceSizeValidationResult =
  | { ok: true; totalBytes: number }
  | { ok: false; code: "SOURCE_FILE_TOO_LARGE" | "SOURCE_TOTAL_TOO_LARGE"; message: string; path?: string };

/** Enforces workspace single-file (8 MiB) and total application source (20 MiB) byte limits. */
export function validateApplicationSourceTotalSize(
  files: readonly { path: string; size: number }[],
): SourceSizeValidationResult {
  let totalBytes = 0;
  for (const file of files) {
    if (file.size > APPLICATION_ASSET_MAX_FILE_BYTES) {
      return {
        ok: false,
        code: "SOURCE_FILE_TOO_LARGE",
        path: file.path,
        message: `File '${file.path}' (${file.size} bytes) exceeds the 8 MiB single-file limit`,
      };
    }
    totalBytes += file.size;
  }
  if (totalBytes > APPLICATION_ASSET_MAX_TOTAL_BYTES) {
    return {
      ok: false,
      code: "SOURCE_TOTAL_TOO_LARGE",
      message: `Application source total size (${totalBytes} bytes) exceeds the 20 MiB limit`,
    };
  }
  return { ok: true, totalBytes };
}

export type PanelAssetReferenceLocation =
  | "html-attr"
  | "html-srcset"
  | "html-inline-style"
  | "html-style-tag"
  | "css";

export type PanelAssetReference = {
  file: string;
  location: PanelAssetReferenceLocation;
  attrName?: string;
  start: number;
  end: number;
  line: number;
  column: number;
  raw: string;
} & (
  | { valid: true; assetPath: string; mime: ApplicationAssetMime }
  | { valid: false; code: "INVALID_ASSET_PATH" | "UNSUPPORTED_ASSET_TYPE"; reason: string }
);

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineColumnAt(lineStarts: readonly number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid]! <= offset) low = mid;
    else high = mid - 1;
  }
  return { line: low + 1, column: offset - lineStarts[low]! + 1 };
}

function isAssetSchemePrefix(value: string): boolean {
  return value.length >= APPLICATION_ASSET_SCHEME.length
    && value.slice(0, APPLICATION_ASSET_SCHEME.length).toLowerCase() === APPLICATION_ASSET_SCHEME;
}

function makeReference(
  file: string,
  lineStarts: readonly number[],
  location: PanelAssetReferenceLocation,
  start: number,
  end: number,
  raw: string,
  attrName?: string,
): PanelAssetReference {
  const { line, column } = lineColumnAt(lineStarts, start);
  const base = { file, location, ...(attrName !== undefined && { attrName }), start, end, line, column, raw };
  if (!raw.startsWith(APPLICATION_ASSET_SCHEME)) {
    return {
      ...base,
      valid: false,
      code: "INVALID_ASSET_PATH",
      reason: `Asset reference '${raw}' must use lowercase scheme '${APPLICATION_ASSET_SCHEME}'`,
    };
  }
  const checked = validateApplicationAssetPath(raw.slice(APPLICATION_ASSET_SCHEME.length));
  if (!checked.ok) {
    return { ...base, valid: false, code: checked.code, reason: checked.message };
  }
  return { ...base, valid: true, assetPath: checked.path, mime: checked.mime };
}

function isCssIdentChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

function scanCssBlock(
  css: string,
  baseOffset: number,
  file: string,
  lineStarts: readonly number[],
  location: "css" | "html-style-tag" | "html-inline-style",
  out: PanelAssetReference[],
  attrName?: string,
): void {
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i]!;
    // Skip CSS comments /* ... */
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    // Skip top-level CSS strings outside url(...)
    if (ch === "\"" || ch === "'") {
      const quote = ch;
      i++;
      while (i < len) {
        if (css[i] === "\\") {
          i += 2;
          continue;
        }
        if (css[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Match url(...) case-insensitively at identifier boundary
    if (
      (ch === "u" || ch === "U") &&
      (css[i + 1] === "r" || css[i + 1] === "R") &&
      (css[i + 2] === "l" || css[i + 2] === "L") &&
      css[i + 3] === "(" &&
      (i === 0 || !isCssIdentChar(css.charCodeAt(i - 1)))
    ) {
      let cursor = i + 4;
      while (cursor < len && /\s/u.test(css[cursor]!)) cursor++;
      if (cursor >= len) break;
      let rawStart: number;
      let rawEnd = cursor;
      if (css[cursor] === "\"" || css[cursor] === "'") {
        const quote = css[cursor]!;
        cursor++;
        rawStart = cursor;
        while (cursor < len) {
          if (css[cursor] === "\\") {
            cursor += 2;
            continue;
          }
          if (css[cursor] === quote) {
            rawEnd = cursor;
            cursor++;
            break;
          }
          cursor++;
        }
        while (cursor < len && /\s/u.test(css[cursor]!)) cursor++;
        if (css[cursor] === ")") cursor++;
      } else {
        rawStart = cursor;
        while (cursor < len && css[cursor] !== ")" && !/\s/u.test(css[cursor]!)) cursor++;
        rawEnd = cursor;
        while (cursor < len && css[cursor] !== ")") cursor++;
        if (css[cursor] === ")") cursor++;
      }
      const raw = css.slice(rawStart, rawEnd);
      if (isAssetSchemePrefix(raw)) {
        out.push(makeReference(file, lineStarts, location, baseOffset + rawStart, baseOffset + rawEnd, raw, attrName));
      }
      i = cursor;
      continue;
    }
    i++;
  }
}

/** Scans standalone CSS source (`panel.css`) for static `url(app-asset:...)` literals. */
export function scanPanelCssAssetReferences(css: string, file = "panel.css"): PanelAssetReference[] {
  const out: PanelAssetReference[] = [];
  scanCssBlock(css, 0, file, buildLineStarts(css), "css", out);
  return out;
}

function scanSrcsetValue(
  value: string,
  valueOffset: number,
  file: string,
  lineStarts: readonly number[],
  out: PanelAssetReference[],
): void {
  let cursor = 0;
  const len = value.length;
  while (cursor < len) {
    while (cursor < len && (value[cursor] === "," || /\s/u.test(value[cursor]!))) cursor++;
    if (cursor >= len) break;
    const urlStart = cursor;
    while (cursor < len && !/\s/u.test(value[cursor]!) && value[cursor] !== ",") cursor++;
    const urlEnd = cursor;
    const raw = value.slice(urlStart, urlEnd);
    if (isAssetSchemePrefix(raw)) {
      out.push(makeReference(file, lineStarts, "html-srcset", valueOffset + urlStart, valueOffset + urlEnd, raw, "srcset"));
    }
    while (cursor < len && value[cursor] !== ",") cursor++;
    if (cursor < len && value[cursor] === ",") cursor++;
  }
}

function isTagNameStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

function isAttrNameChar(ch: string): boolean {
  return !/\s/u.test(ch) && ch !== "=" && ch !== ">" && ch !== "/";
}

/**
 * Scans panel HTML (`panel.html`) for static `app-asset:assets/<path>` literals in recognized URL positions:
 * static `src`, `poster`, `srcset`, inline `style` `url(...)`, and `<style>` `url(...)`.
 * Ignores HTML comments, `<script>` blocks, and dynamic Vue bindings (`:src`, `v-bind:src`, `{{ ... }}`).
 */
export function scanPanelHtmlAssetReferences(html: string, file = "panel.html"): PanelAssetReference[] {
  const out: PanelAssetReference[] = [];
  const lineStarts = buildLineStarts(html);
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    // HTML comment <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    // Closing tag or declaration (</...>, <!DOCTYPE ...>)
    if (lt + 1 >= len || !isTagNameStart(html[lt + 1]!)) {
      i = lt + 1;
      continue;
    }
    let cursor = lt + 1;
    while (cursor < len && !/\s/u.test(html[cursor]!) && html[cursor] !== ">" && html[cursor] !== "/") cursor++;
    const tagName = html.slice(lt + 1, cursor).toLowerCase();

    // Parse tag attributes while respecting quoted strings (so '>' inside attributes does not close the tag)
    while (cursor < len) {
      while (cursor < len && /\s/u.test(html[cursor]!)) cursor++;
      if (cursor >= len) break;
      if (html[cursor] === ">") {
        cursor++;
        break;
      }
      if (html[cursor] === "/" && html[cursor + 1] === ">") {
        cursor += 2;
        break;
      }
      const attrStart = cursor;
      while (cursor < len && isAttrNameChar(html[cursor]!)) cursor++;
      const attrRawName = html.slice(attrStart, cursor);
      if (!attrRawName) {
        cursor++;
        continue;
      }
      while (cursor < len && /\s/u.test(html[cursor]!)) cursor++;
      let valueStart = -1;
      let valueEnd = -1;
      if (html[cursor] === "=") {
        cursor++;
        while (cursor < len && /\s/u.test(html[cursor]!)) cursor++;
        if (cursor < len && (html[cursor] === "\"" || html[cursor] === "'")) {
          const quote = html[cursor]!;
          cursor++;
          valueStart = cursor;
          const closing = html.indexOf(quote, cursor);
          if (closing < 0) {
            valueEnd = len;
            cursor = len;
          } else {
            valueEnd = closing;
            cursor = closing + 1;
          }
        } else {
          valueStart = cursor;
          while (cursor < len && !/\s/u.test(html[cursor]!) && html[cursor] !== ">") cursor++;
          valueEnd = cursor;
        }
      }
      if (valueStart >= 0 && valueEnd > valueStart) {
        const lowerAttr = attrRawName.toLowerCase();
        const attrValue = html.slice(valueStart, valueEnd);
        if (lowerAttr === "src" || lowerAttr === "poster") {
          const trimmedStart = valueStart + (attrValue.length - attrValue.trimStart().length);
          const trimmed = attrValue.trim();
          if (isAssetSchemePrefix(trimmed)) {
            out.push(makeReference(
              file, lineStarts, "html-attr", trimmedStart, trimmedStart + trimmed.length, trimmed, lowerAttr,
            ));
          }
        } else if (lowerAttr === "srcset") {
          scanSrcsetValue(attrValue, valueStart, file, lineStarts, out);
        } else if (lowerAttr === "style") {
          scanCssBlock(attrValue, valueStart, file, lineStarts, "html-inline-style", out, "style");
        }
      }
    }

    if (tagName === "script") {
      const closeMatch = /<\/script\s*>/iu.exec(html.slice(cursor));
      i = closeMatch ? cursor + closeMatch.index + closeMatch[0].length : len;
      continue;
    }
    if (tagName === "style") {
      const closeMatch = /<\/style\s*>/iu.exec(html.slice(cursor));
      const styleEnd = closeMatch ? cursor + closeMatch.index : len;
      scanCssBlock(html.slice(cursor, styleEnd), cursor, file, lineStarts, "html-style-tag", out);
      i = closeMatch ? styleEnd + closeMatch[0].length : len;
      continue;
    }
    i = cursor;
  }

  return out;
}

/** Scans both `panel.html` and optional `panel.css` using the single shared scanner. */
export function scanPanelContentAssetReferences(
  content: { html: string; style?: string },
  files: { html?: string; style?: string } = {},
): { htmlReferences: PanelAssetReference[]; styleReferences: PanelAssetReference[]; all: PanelAssetReference[] } {
  const htmlReferences = scanPanelHtmlAssetReferences(content.html, files.html ?? "panel.html");
  const styleReferences = content.style !== undefined
    ? scanPanelCssAssetReferences(content.style, files.style ?? "panel.css")
    : [];
  return { htmlReferences, styleReferences, all: [...htmlReferences, ...styleReferences] };
}

/** Rewrites scanned valid `app-asset:` spans in a single source string using the caller's resolved URLs. */
export function rewritePanelAssetReferences(
  source: string,
  references: readonly PanelAssetReference[],
  resolveUrl: (assetPath: string) => string,
): string {
  if (!references.length) return source;
  const sorted = [...references].sort((a, b) => a.start - b.start);
  let output = "";
  let cursor = 0;
  for (const ref of sorted) {
    if (!ref.valid) {
      throw new Error(`${ref.file}:${ref.line}:${ref.column}: ${ref.reason}`);
    }
    output += source.slice(cursor, ref.start);
    output += resolveUrl(ref.assetPath);
    cursor = ref.end;
  }
  output += source.slice(cursor);
  return output;
}

export { ALLOWED_EXTENSIONS as APPLICATION_ASSET_ALLOWED_EXTENSIONS };
