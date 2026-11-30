import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { PanelOperationCall } from "@ontomato/contracts/panel-manifest";
import type { PanelOwnerOperationDescriptor } from "@ontomato/contracts/panel-operations";
import {
  panelUploadAccepted,
  panelUploadExtensions,
  panelUploadSize,
  readPanelUploadInput,
  writePanelUploadInput,
  type PanelUploadDeclaration,
  type PanelUploadReceipt,
} from "@ontomato/contracts/panel-upload";

export type UploadTranslator = (key: string, params?: Record<string, unknown>) => string;

export interface PanelUploadOptions {
  readonly input?: string;
  readonly target?: PanelOperationCall["target"];
}

export interface PanelUploadStager {
  uploadFile(operationId: string, file: File, options?: PanelUploadOptions): Promise<PanelUploadReceipt>;
}

/** True when `value` is a browser `File` object (safe across DOM and Node test runtimes). */
export function isBrowserFile(value: unknown): value is File {
  return typeof File !== "undefined" && value instanceof File;
}

/** True when `value` is already a staged upload input reference (`{ kind: "upload", uploadId }`). */
export function isPanelFileInput(value: unknown): value is { readonly kind: "upload"; readonly uploadId: string } {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && (value as { kind?: unknown }).kind === "upload"
    && typeof (value as { uploadId?: unknown }).uploadId === "string";
}

/** Validates one picked `File` against the owner's upload declaration before staging. */
export function validatePickedFile(
  upload: PanelUploadDeclaration,
  file: File,
  locale: string | undefined,
  t: UploadTranslator,
): string | null {
  if (!panelUploadAccepted(upload, file.name)) {
    return t("platform.uploadInvalidType", { accept: panelUploadExtensions(upload).join(",") });
  }
  if (file.size > upload.maxBytes) {
    return t("platform.uploadTooLarge", { size: panelUploadSize(upload.maxBytes, locale) });
  }
  return null;
}

/**
 * Shared internal upload step used by `usePanelOperation`, `OperationButton`/`OperationInputDialog`, and
 * `FileUploadControl`. Validates every browser `File` present at a declared upload JSON Pointer, stages it via
 * `POST /api/panel-operations/uploads` with its pointer and target, and replaces the slot with `{ kind: "upload", uploadId }`.
 */
export async function stageOperationUploads(options: {
  readonly stager: PanelUploadStager;
  readonly operationId: string;
  readonly descriptor: Pick<PanelOwnerOperationDescriptor, "uploads">;
  readonly input: Readonly<Record<string, unknown>>;
  readonly target: PanelOperationCall["target"];
  readonly locale?: string;
  readonly t: UploadTranslator;
}): Promise<{ readonly input: Record<string, RuntimeJsonValue>; readonly receipts: readonly PanelUploadReceipt[] }> {
  const uploads = options.descriptor.uploads;
  if (!uploads?.length) {
    return { input: options.input as Record<string, RuntimeJsonValue>, receipts: [] };
  }
  let nextInput: Record<string, unknown> = { ...options.input };
  const receipts: PanelUploadReceipt[] = [];
  for (const declared of uploads) {
    const raw = readPanelUploadInput(nextInput, declared.input);
    if (!isBrowserFile(raw)) continue;
    const problem = validatePickedFile(declared, raw, options.locale, options.t);
    if (problem) throw new Error(problem);
    const receipt = await options.stager.uploadFile(options.operationId, raw, {
      input: declared.input,
      target: options.target,
    });
    nextInput = writePanelUploadInput(nextInput, declared.input, { kind: "upload", uploadId: receipt.uploadId });
    receipts.push(receipt);
  }
  return { input: nextInput as Record<string, RuntimeJsonValue>, receipts };
}
