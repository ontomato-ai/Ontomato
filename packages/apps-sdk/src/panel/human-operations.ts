import {
  panelHumanOperationPreparationSchema, panelOperationDescriptorResponseSchema, readPanelOperationResponseSchema,
  type PanelAgentRunRef, type PanelHumanOperationPreparation, type PanelOperationConfirmationResult, type PanelLocalConfirmationRequest, type PanelUseRef,
} from "@ontomato/contracts/panel-agent";
import type { PanelCandidateOperationSource } from "@ontomato/contracts/panel-host";
import { PREVIEW_WRITE_FORBIDDEN, PREVIEW_WRITE_MESSAGE } from "@ontomato/contracts/execution-context";
import type { PanelMemberPath, PanelOperationCall } from "@ontomato/contracts/panel-manifest";
import type { PanelReadOperationResult } from "@ontomato/contracts/panel-operations";
import type { PlatformRequests } from "./platform-objects";
import type { ReadOperationInput } from "./read-operation-input";
import type { PanelDownloadMime } from "@ontomato/contracts/panel-download";
import { PANEL_UPLOADS_PATH, panelUploadReceiptSchema, type PanelUploadReceipt } from "@ontomato/contracts/panel-upload";
import type { PanelUploadOptions } from "./operation-uploads";
import { attachmentName, savePanelFile } from "./save-file";

/*
 * A person's operation, run the way an agent's is (design 3): the platform's coordinator holds the owner's description
 * and runs the owner's registered operation under the reader's own credential. The frame asks for the description,
 * runs a read there directly, and for a write prepares one intent that freezes the exact calls; the host then confirms
 * it where the owner or a batch asks for that, dispatches it once and hands the frame the receipt. The frame never runs
 * an owner's write itself.
 */

export type PanelOperationDescriptor = ReturnType<typeof panelOperationDescriptorResponseSchema.parse>;
export type PanelSingleWriteCall = Omit<PanelOperationCall, "draft">;
export type PanelWriteInvocation = ({ call: PanelSingleWriteCall } | { calls: [WriteCall, ...WriteCall[]] })
  & { secretFields?: readonly string[] };
type WriteCall = { target: { kind: "object"; objectType: string; primaryKey: string }; input: Record<string, unknown> };

/** A read's call: the object or draft it acts on, if any, and its input — a trial run's, or a caller's own values. */
export interface PanelReadCall {
  target: PanelOperationCall["target"];
  input: ReadOperationInput | Readonly<Record<string, unknown>>;
}

export type { PanelLocalConfirmationRequest } from "@ontomato/contracts/panel-agent";

/** Response from creating a conversation confirmation question for a local UI action. */
export interface PanelLocalConfirmationResponse {
  readonly intentId: string;
  readonly questionId: string | null;
  readonly label: string;
  readonly autoMode?: boolean;
}

/** Result of atomically claiming a pending local confirmation question before executing the local UI action. */
export interface PanelLocalConfirmationClaimResponse {
  readonly ok: boolean;
  readonly intentId?: string;
  readonly message?: string;
}

export interface PanelHumanOperations {
  /** The owner's description of one operation of this panel: its effect, schemas, target, batch and confirmation. */
  describe(operationId: string, memberPath?: PanelMemberPath): Promise<PanelOperationDescriptor>;
  /** Runs a read-only operation and returns what it read; nothing is written and nothing reported changed. */
  read(operationId: string, call: PanelReadCall, memberPath?: PanelMemberPath, agentRun?: PanelAgentRunRef): Promise<PanelReadOperationResult>;
  /**
   * Stages a file the reader picked for an operation that declares uploads. The receipt's `uploadId`, as
   * `{ kind: "upload", uploadId }`, is the value of the declared file input in the call it is then prepared for.
   */
  upload(
    operationId: string,
    file: File,
    memberPath?: PanelMemberPath,
    options?: PanelUploadOptions,
  ): Promise<PanelUploadReceipt>;
  /** Freezes one write, of one call or a batch, for the host to confirm and dispatch. */
  prepare(
    operationId: string,
    invocation: PanelWriteInvocation,
    memberPath?: PanelMemberPath,
    agentRun?: PanelAgentRunRef,
  ): Promise<PanelHumanOperationPreparation>;
  /** Marks an unexecuted prepared intent as cancelled/stale so it can never be dispatched later. */
  cancel?(intentId: string, reason: { code: string; message: string }): Promise<void>;
  /** Posts a conversation confirmation question for a destructive local UI action (such as discarding unsaved form edits). */
  requestLocalConfirmation?(input: PanelLocalConfirmationRequest): Promise<PanelLocalConfirmationResponse>;
  /** Atomically claims a pending local confirmation question before running the local UI action. */
  claimLocalConfirmation?(questionId: string): Promise<PanelLocalConfirmationClaimResponse>;
  /** Cancels a pending local confirmation question when the form changes, closes, or the user declines. */
  cancelLocalConfirmation?(questionId: string, reason: { code: string; message: string }): Promise<void>;
}

/** Lifecycle hooks reported by the host while confirming and dispatching a prepared write. */
export interface ConfirmPanelOperationHooks {
  /** Called right after confirmation succeeds (or immediately when no confirmation is needed), before dispatch begins. */
  onConfirmed?: () => void;
  /** Skip the platform's modal confirmation dialog (used for full-auto or already-confirmed chat actions). */
  skipDialog?: boolean;
  /** Final verification invoked right before sending POST /dispatch so no async gap can slip past staleness checks. */
  beforeDispatch?: () => Promise<void> | void;
}

/** What the host does with a prepared write: confirms it where it must and dispatches it once, or the reader cancels. */
export type ConfirmPanelOperation = (
  preparation: PanelHumanOperationPreparation,
  hooks?: ConfirmPanelOperationHooks,
) => Promise<PanelOperationConfirmationResult>;

/** The coordinator's answer, or its refusal or failure with its own message. */
async function sent(response: Promise<Response>): Promise<Response> {
  try {
    return await response;
  } catch (error) {
    const payload = (error as { payload?: { error?: string | { message?: string }; message?: string } }).payload;
    const message = typeof payload?.error === "string" ? payload.error : payload?.error?.message ?? payload?.message;
    if (message) throw new Error(message, { cause: error });
    throw error;
  }
}

/** The coordinator's JSON answer. */
async function answer(response: Promise<Response>): Promise<unknown> {
  return (await sent(response)).json();
}

/**
 * The application use a panel runs as, and for the application's frame `root: "frame"`: the frame's operations are
 * looked up in the frame (B's frame contract), a content panel's in the content panel.
 */
export type PanelOperationUse = PanelUseRef & { root?: "frame" };

/** Bind writes to the host's registered use or the candidate it actually opened. */
export function panelHumanOperations(
  use: PanelOperationUse | null, requests: PlatformRequests, candidate?: PanelCandidateOperationSource | "host-frame",
): PanelHumanOperations {
  const registeredRef = (operationId: string, memberPath?: PanelMemberPath) => {
    if (!use) throw Object.assign(new Error(PREVIEW_WRITE_MESSAGE), { code: PREVIEW_WRITE_FORBIDDEN });
    return { ...use, operationId, ...(memberPath ? { memberPath } : {}) };
  };
  const operationRef = (operationId: string, memberPath?: PanelMemberPath) => {
    if (!candidate) return registeredRef(operationId, memberPath);
    // Fixed top-level publishers omit their path; their published ID is <member>.<local name>.
    const separator = operationId.lastIndexOf(".");
    if (!memberPath?.length && separator < 1) throw new Error("A candidate operation must name its member");
    const path = memberPath ?? [{ member: operationId.slice(0, separator) }];
    return { ...(candidate !== "host-frame" && { source: candidate }), memberPath: path, operationId: operationId.slice(separator + 1) };
  };
  const post = (path: string, body: unknown) =>
    answer(requests.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, ""));
  return {
    async describe(operationId, memberPath) {
      const ref = operationRef(operationId, memberPath);
      const query = new URLSearchParams("applicationId" in ref
        ? { applicationId: ref.applicationId, useId: ref.useId, operationId: ref.operationId, ...(ref.root && { root: ref.root }) }
        : { operationId: ref.operationId, ...(ref.source && { source: JSON.stringify(ref.source) }) });
      if (ref.memberPath) query.set("memberPath", JSON.stringify(ref.memberPath));
      return panelOperationDescriptorResponseSchema.parse(await answer(requests.request(`/panel-operations/descriptor?${query}`, {}, "")));
    },
    async read(operationId, { target, input }, memberPath, agentRun) {
      // A read acts on the chosen object or the draft, or on nothing, which the call then leaves out.
      const call = { ...(target ? { target } : {}), input };
      const response = await sent(requests.request("/panel-operations/read", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...registeredRef(operationId, memberPath), call, ...(agentRun && { agentRun }) }),
      }, ""));
      // An owner's file comes as its bytes, an attachment of one of the allowed types: the reader saves it.
      const disposition = response.headers.get("Content-Disposition");
      if (disposition && /^\s*attachment\b/i.test(disposition)) {
        const mime = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
        return savePanelFile({ bytes: await response.blob(), mime: mime as PanelDownloadMime, suggestedName: attachmentName(disposition) });
      }
      return readPanelOperationResponseSchema.parse(await response.json());
    },
    async upload(operationId, file, memberPath, options) {
      // The browser sets the multipart boundary; the operation, input pointer, and optional target travel beside the file.
      const form = new FormData();
      form.set("operation", JSON.stringify(registeredRef(operationId, memberPath)));
      if (options?.input !== undefined) form.set("input", options.input);
      if (options?.target !== undefined && options.target !== null) form.set("target", JSON.stringify(options.target));
      form.set("file", file, file.name);
      return panelUploadReceiptSchema.parse(await answer(requests.request(PANEL_UPLOADS_PATH, { method: "POST", body: form }, "")));
    },
    async prepare(operationId, invocation, memberPath, agentRun) {
      return panelHumanOperationPreparationSchema.parse(await post("/panel-operations/intents", {
        ...invocation,
        ...operationRef(operationId, memberPath),
        ...(agentRun ? { agentRun } : {}),
      }));
    },
    async cancel(intentId, reason) {
      await post(`/panel-operations/intents/${encodeURIComponent(intentId)}/cancel`, reason);
    },
    async requestLocalConfirmation(input) {
      return (await post("/panel-operations/local-confirmations", input)) as PanelLocalConfirmationResponse;
    },
    async claimLocalConfirmation(questionId) {
      return (await post(`/panel-operations/local-confirmations/${encodeURIComponent(questionId)}/claim`, {})) as PanelLocalConfirmationClaimResponse;
    },
    async cancelLocalConfirmation(questionId, reason) {
      await post(`/panel-operations/questions/${encodeURIComponent(questionId)}/cancel-if-pending`, reason);
    },
  };
}
