import { PREVIEW_WRITE_FORBIDDEN, PREVIEW_WRITE_MESSAGE } from "@ontomato/contracts/execution-context";
import { isLivePresentationEligibleRun } from "../agent-host/presentation";
import { AGENT_EXECUTION_HEADER } from "@ontomato/contracts/agent-runtime-business-callbacks";
import type { z } from "zod";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentSessionRef } from "@ontomato/contracts/agent-channel";
import type { ApplicationPanelUse, ProductPanel, ProductProjection } from "@ontomato/contracts/product-panels";
import {
  PANEL_CONFIRMATION_EXPIRED, panelHumanOperationPreparationSchema, panelOperationOutcomeSchema, withoutPanelSecretDelivery,
  type inspectPanelOperationImpactRequestSchema,
  type CreatePanelHumanOperationIntentRequest,
  type PanelHumanOperationConfirmation, type PanelHumanOperationDispatchResponse, type PanelHumanOperationIntent,
  type PanelHumanOperationPreparation,
  type PanelAgentRunRef, type PanelOperationIntent, type PanelOperationRef, type ReadPanelOperationRequest,
  type PanelCandidateOperationRef, type PanelCandidateOperationSource, type RegisteredPanelOperationRef,
  type PanelUseRef, type BatchItemOperationOutcome, type PanelOperationOutcome, type StoredPanelOperationIntent,
} from "@ontomato/contracts/panel-agent";
import { hasPanelSecretInput, normalizePanelSecretPointer, panelSchemaSecretPaths, panelSecretPathsOverlap, panelSecretValuePresent, restorePanelSecrets, splitPanelSecrets } from "@ontomato/contracts/panel-secrets";
import { panelOperationImpactSchema } from "@ontomato/contracts/panel-operations";
import { panelFormDescriptionSchema, type PanelFormField } from "@ontomato/contracts/panel-projection";
import { EXECUTE_OBJECT_ACTION } from "@ontomato/contracts/platform-object-types";
import {
  AGENT_UPLOAD_UNSUPPORTED, panelFileInputSchema, panelUploadAccepted, panelUploadExtensions, panelUploadFileSchema,
  readPanelUploadInput, writePanelUploadInput, type PanelUploadDeclaration, type PanelUploadFile, type PanelUploadReceipt,
} from "@ontomato/contracts/panel-upload";
import type { PanelObjectIdentity, PanelOperationCall } from "@ontomato/contracts/panel-manifest";
import { RuntimeClient } from "../../infrastructure/agent-runtime/client";
import { HttpError } from "../../utils/errors";
import { tForLocale } from "../../i18n";
import { requireFormFieldNames } from "../../utils/form-field-names";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { runForOwner } from "../assistant/execution";
import { readAssistantSkillView, type AssistantSkillView } from "../assistant/skills";
import type { AssistantOwner } from "../assistant/store";
import { restoreAgentCaller, readAgentSessionActor } from "../agent-host/caller";
import { publishObjectChanged } from "../agent-host/presentation";
import { mergeObjectActionBoundParams } from "../action/object-actions";
import { readCurrentPanelRecord } from "./current";
import { declaredCandidateOperation, declaredDirectOperation, factsContext, type DeclaredDirectOperationOptions, type PlacedOperationTarget } from "./direct-operations";
import { refuseDirect } from "./operation-availability";
import { requireRegisteredPanelRoot } from "./member-path";
import { requirePanelUseEntry } from "./application-use";
import {
  panelResultProjection, type PanelBatchCalls, type PanelOperationInvocation, type SinglePanelOperationOutcome,
  type PanelWriteServerOperation, type PanelOperationHost, type PanelOperationTarget, type PanelRecordTarget, type PanelImpactInspector,
} from "./server-operations";
import { panelConfirmation } from "./confirmation";
import { operationHost } from "./operation-host";
import { panelOperationStore as store } from "./operation-store";
import { panelUploadStore as uploads } from "./upload-store";
import { panelSecretStore } from "./secret-store";

async function requireAgentPanelUse(owner: AssistantOwner, credentials: AssistantCredentials,
  ref: PanelUseRef & Pick<RegisteredPanelOperationRef, "root">) {
  if (ref.root === "frame")
    throw new HttpError(403, "The application frame is not a page operation target", "PANEL_FRAME_SKILL_REQUIRED");
  return requirePanelUseEntry(credentials, ref, owner);
}
async function requireActivePageRun(owner: AssistantOwner, agentRun: PanelAgentRunRef) {
  const run = await runForOwner(owner, agentRun.runId);
  if (!run.channel || run.status !== "running") throw new HttpError(409, "Execution is closed", "RUN_CLOSED");
  if (run.sessionId !== agentRun.sessionId) throw new HttpError(403, "Run session mismatch", "FORBIDDEN");
  const root = run.channel.userRecipient?.session;
  if (!root) throw new HttpError(409, "Execution has no authenticated human session", "USER_SESSION_UNAVAILABLE");
  return { run, channel: run.channel, root };
}

function asPreview(credentials: AssistantCredentials): AssistantCredentials {
  return { ...credentials, executionKind: "preview" };
}

function requireHumanSecretInput(locale: AssistantCredentials["locale"]): never {
  throw new HttpError(400, tForLocale(locale, "panels.secret.humanInput"), "PANEL_SECRET_HUMAN_INPUT_REQUIRED");
}

async function declaredOperation(
  owner: AssistantOwner, credentials: AssistantCredentials, panel: ProductPanel, rootPanelId: string, use: ApplicationPanelUse | undefined,
  ref: RegisteredPanelOperationRef, target: PanelOperationCall["target"] | undefined,
  options?: DeclaredDirectOperationOptions,
) {
  const operation = await declaredDirectOperation(owner, credentials, use, panel, ref.operationId, target, ref.memberPath, {
    ...options,
    ...(ref.root === "frame" && { isFrameRoot: true }),
  });
  return { ...operation, rootPanelId };
}

async function operationForUse(
  owner: AssistantOwner, credentials: AssistantCredentials, ref: RegisteredPanelOperationRef, target?: PanelOperationCall["target"],
  options?: DeclaredDirectOperationOptions,
) {
  if (ref.root === "frame") {
    const { applicationId, useId } = ref;
    const { panel, entry, framePanelId } = await requireRegisteredPanelRoot(owner, credentials,
      { kind: ref.root, applicationId, useId }, { admitEntry: true });
    return declaredOperation(owner, credentials, panel, panel.id, entry, ref, target, { framePanelId, ...options });
  }
  const { use, framePanelId } = await requirePanelUseEntry(credentials, ref, owner);
  const panel = await readCurrentPanelRecord(owner, credentials, use.panelId);
  return declaredOperation(owner, credentials, panel, use.panelId, use, ref, target, { framePanelId, ...options });
}

function invocationTarget(
  input: PanelOperationInvocation | CreatePanelHumanOperationIntentRequest,
) {
  return "call" in input ? input.call.target : undefined;
}

interface BoundParamTarget {
  readonly boundParams?: Readonly<Record<string, unknown>>;
  readonly handler: { readonly handlerRef: string };
  readonly descriptor: { readonly inputSchema: Record<string, unknown> };
}

function mergeBoundParams(
  supplied: Record<string, unknown>,
  resolved: BoundParamTarget,
  onMismatch: (key: string) => never,
): Record<string, unknown> {
  const { boundParams } = resolved;
  if (!boundParams || !Object.keys(boundParams).length) return supplied;
  if (resolved.handler.handlerRef === EXECUTE_OBJECT_ACTION) {
    return mergeObjectActionBoundParams(supplied, boundParams, resolved.descriptor.inputSchema, onMismatch);
  }
  const merged: Record<string, unknown> = { ...supplied };
  for (const [key, expected] of Object.entries(boundParams)) {
    if (Object.hasOwn(supplied, key) && supplied[key] !== undefined && !isDeepStrictEqual(supplied[key], expected)) {
      onMismatch(key);
    }
    merged[key] = expected;
  }
  return merged;
}

function mergeWriteInput(
  supplied: Record<string, unknown>,
  resolved: Pick<CurrentWriteOperation, "boundParams" | "bindingParams" | "handler" | "descriptor">,
  onMismatch: (key: string) => never,
): Record<string, unknown> {
  const merged = mergeBoundParams(supplied, resolved, onMismatch);
  if (resolved.handler.handlerRef !== EXECUTE_OBJECT_ACTION || !resolved.bindingParams) return merged;

  const values = merged.values as Record<string, unknown> | undefined;
  for (const [paramKey, spec] of Object.entries(resolved.bindingParams)) {
    if (!("formFields" in spec)) continue;
    const raw = values?.[paramKey];
    if (typeof raw !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HttpError(400, `Operation input '${paramKey}' must be valid JSON`, "ACTION_INPUT_INVALID");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, `Operation input '${paramKey}' must be a JSON object`, "ACTION_INPUT_INVALID");
    }
    for (const fieldKey of Object.keys(parsed)) {
      if (!Object.hasOwn(spec.formFields, fieldKey)) {
        throw new HttpError(400, `Operation input '${paramKey}' contains undeclared field '${fieldKey}'`, "ACTION_INPUT_INVALID");
      }
    }
  }
  return merged;
}

/** Shared server-side materialization for both human and agent write operations. */
function materializeWriteInvocation(
  input: CreatePanelHumanOperationIntentRequest | z.infer<typeof inspectPanelOperationImpactRequestSchema>,
  resolved: Pick<CurrentWriteOperation, "boundParams" | "bindingParams" | "handler" | "descriptor">,
): PanelOperationInvocation {
  const rejectParamMismatch = (key: string): never => {
    throw new HttpError(403, `Operation input '${key}' does not match the panel member binding`, "OPERATION_PARAM_MISMATCH");
  };
  if ("calls" in input) {
    const calls = input.calls.map(call => ({
      ...call,
      input: mergeWriteInput(call.input, resolved, rejectParamMismatch),
    }));
    return { calls } as PanelOperationInvocation;
  }
  return {
    call: {
      ...input.call,
      input: mergeWriteInput(input.call.input, resolved, rejectParamMismatch),
    },
  };
}

function writeOperation<Current extends { effect: "read" | "write" }>(current: Current): Extract<Current, { effect: "write" }> {
  if (current.effect !== "write") throw new HttpError(422, "This operation must use the read route", "OPERATION_WRITE_REQUIRED");
  return current as Extract<Current, { effect: "write" }>;
}

export async function readPanelOperationDescriptor(owner: AssistantOwner, credentials: AssistantCredentials, ref: PanelOperationRef) {
  const current = "source" in ref
    ? await declaredCandidateOperation({ owner, credentials }, ref)
    : await operationForUse(owner, credentials, ref, undefined, { mode: "describe" });
  return current.descriptor;
}

export async function readPanelOperation(owner: AssistantOwner, credentials: AssistantCredentials, request: ReadPanelOperationRequest) {
  let current: Awaited<ReturnType<typeof operationForUse>>;
  if (request.agentRun) {
    await requireActivePageRun(owner, request.agentRun);
    const { use, framePanelId } = await requireAgentPanelUse(owner, credentials, request);
    const panel = await readCurrentPanelRecord(owner, credentials, use.panelId);
    current = await declaredOperation(owner, credentials, panel, use.panelId, use, request, request.call.target, { mode: "read", framePanelId });
  } else {
    current = await operationForUse(owner, credentials, request, request.call.target, { mode: "read" });
  }
  if (current.effect !== "read") throw new HttpError(422, "This operation requires a write intent", "OPERATION_READ_REQUIRED");
  const { handler, fixedTarget } = current;
  if (request.agentRun) {
    const { draft: _draft, ...nonDraftInput } = request.call.input;
    const input = current.descriptor.target.source === "draft" ? nonDraftInput : request.call.input;
    if (hasPanelSecretInput(input, current.descriptor)) requireHumanSecretInput(credentials.locale);
  }
  const target = handler.targetSchema.parse(request.call.target);
  if (fixedTarget !== undefined && !isDeepStrictEqual(target, fixedTarget))
    throw new HttpError(400, "Operation target does not match this panel member", "TARGET_ID_MISMATCH");
  const mergedInput = mergeBoundParams(request.call.input, current, key => {
    throw new HttpError(403, `Operation input '${key}' does not match the panel member binding`, "OPERATION_PARAM_MISMATCH");
  });
  const call = { target, input: handler.inputSchema.parse(mergedInput) };
  return handler.execute(operationHost({ owner, credentials }), call);
}

type CurrentWriteOperation = Extract<Awaited<ReturnType<typeof declaredOperation | typeof declaredCandidateOperation>>, { effect: "write" }>;
type CandidateIntent = Extract<PanelHumanOperationIntent, { candidate: unknown }>;

function intentChanged(): never {
  throw new HttpError(409, "Operation definition changed; create a new intent", "INTENT_CHANGED");
}

function requireFrozenDefinition(
  intent: Pick<PanelOperationIntent, "panelId" | "projectionId" | "binding" | "operation">,
  current: CurrentWriteOperation,
) {
  if (current.rootPanelId !== intent.panelId || current.projection.id !== intent.projectionId ||
    !isDeepStrictEqual(current.projection.binding, intent.binding) || !isDeepStrictEqual(current.operation, intent.operation))
    intentChanged();
}

function requireFrozenInput(invocation: PanelOperationInvocation, current: CurrentWriteOperation) {
  if ("calls" in invocation) {
    for (const call of invocation.calls) mergeWriteInput(call.input, current, intentChanged);
  } else {
    mergeWriteInput(invocation.call.input, current, intentChanged);
  }
}

function candidateIntentLocation(
  { source, workspaceId, bindingDigest, rootPanelId }: Extract<Awaited<ReturnType<typeof declaredCandidateOperation>>, { effect: "write" }>,
  { operationId, memberPath }: PanelCandidateOperationRef,
) {
  return { panelId: rootPanelId, candidate: { ref: { source, operationId, memberPath }, workspaceId, bindingDigest: bindingDigest! } };
}

async function revalidateCandidateOperation(
  owner: AssistantOwner, credentials: AssistantCredentials, intent: CandidateIntent, ref: PanelCandidateOperationRef,
) {
  const frozen = intent.candidate.ref.source;
  const requested = ref.source;
  if (frozen.kind === "candidate"
    ? !isDeepStrictEqual(frozen, requested)
    : requested.kind !== "app-candidate" || frozen.app.id !== requested.app.id || frozen.app.ref !== requested.app.ref ||
      (requested.app.entryId !== undefined && frozen.app.entryId !== requested.app.entryId))
    throw new HttpError(404, "Operation intent not found for this panel candidate", "NOT_FOUND");
  const current = writeOperation(await declaredCandidateOperation({ owner, credentials }, ref, invocationTarget(intent)));
  if (!isDeepStrictEqual(candidateIntentLocation(current, ref).candidate, intent.candidate)) intentChanged();
  requireFrozenDefinition(intent, current);
  return current;
}

async function resolveOperationForPreparation(
  owner: AssistantOwner, credentials: AssistantCredentials, input: CreatePanelHumanOperationIntentRequest,
) {
  const target = invocationTarget(input);
  if ("source" in input) {
    const current = writeOperation(await declaredCandidateOperation({ owner, credentials }, input, target));
    return { current, location: candidateIntentLocation(current, input) };
  }
  let resolved;
  if (input.agentRun) {
    const { use, framePanelId } = await requireAgentPanelUse(owner, credentials, input);
    const panel = await readCurrentPanelRecord(owner, credentials, use.panelId);
    resolved = await declaredOperation(owner, credentials, panel, use.panelId, use, input, target, { mode: "prepare", framePanelId });
  } else {
    resolved = await operationForUse(owner, credentials, input, target, { mode: "prepare" });
  }
  const current = writeOperation(resolved);
  return {
    current,
    location: {
      panelId: current.rootPanelId,
      use: { applicationId: input.applicationId, useId: input.useId },
      ...(input.root && { root: input.root }),
    },
  };
}

function validateCall(handler: PanelWriteServerOperation, call: PanelOperationCall, fixedTarget?: PanelOperationTarget | null) {
  const target = handler.targetSchema.parse(call.target);
  if (fixedTarget !== undefined && !isDeepStrictEqual(target, fixedTarget))
    throw new HttpError(400, "Operation target does not match this panel member", "TARGET_ID_MISMATCH");
  if (handler.kind === "form.save") requireFormFieldNames(call.input.values, "values");
  handler.inputSchema.parse(call.input);
  if (handler.kind === "form.save") {
    if (!target) throw new HttpError(400, "A form save requires a target", "INVALID_REQUEST");
    handler.draftInput(call.input, target);
  }
  return target;
}
async function presentOutcome(
  intent: { operation: { handlerRef?: string }; outcome: PanelOperationOutcome | null }, owner: AssistantOwner, credentials: AssistantCredentials,
  view?: AssistantSkillView,
) {
  const { outcome } = intent;
  if (outcome?.kind !== "success" || intent.operation.handlerRef === undefined) return outcome;
  const project = panelResultProjection(intent.operation.handlerRef);
  if (!project) return outcome;
  const current = view ?? await readAssistantSkillView(owner.domainId, credentials);
  return { ...outcome, data: project(outcome.data, current) };
}
async function replay(record: StoredPanelOperationIntent, owner: AssistantOwner, credentials: AssistantCredentials): Promise<PanelHumanOperationDispatchResponse> {
  if (record.kind === "confirmation-expired") return {
    kind: "not-dispatched", intentId: record.intentId, code: PANEL_CONFIRMATION_EXPIRED,
    message: "This confirmation expired. Start a new operation.",
  };
  if (record.kind === "current" && record.intent.invalidated) {
    return {
      kind: "not-dispatched",
      intentId: record.intent.intentId,
      code: record.intent.invalidated.code,
      message: record.intent.invalidated.message,
    };
  }
  return { kind: "dispatched", intentId: record.intent.intentId, outcome: await presentOutcome(record.intent, owner, credentials) };
}
function invocationOf(input: PanelOperationInvocation): PanelOperationInvocation {
  return "calls" in input ? { calls: input.calls } : { call: input.call };
}

function mapInvocation(
  invocation: PanelOperationInvocation,
  mapInput: (input: Record<string, unknown>, index: number) => Record<string, unknown>,
): PanelOperationInvocation {
  if ("call" in invocation) return { call: { ...invocation.call, input: mapInput(invocation.call.input, 0) } };
  const [first, ...rest] = invocation.calls;
  return { calls: [
    { ...first, input: mapInput(first.input, 0) },
    ...rest.map((call, index) => ({ ...call, input: mapInput(call.input, index + 1) })),
  ] };
}

function redactInvocation(
  invocation: PanelOperationInvocation,
  { handler, descriptor, acceptsDraftSecretFields }: Pick<CurrentWriteOperation, "handler" | "descriptor" | "acceptsDraftSecretFields">,
  fields: readonly string[] = [],
) {
  if (fields.length && !acceptsDraftSecretFields) {
    throw new HttpError(400, "Only a form draft can declare additional secret input fields", "INVALID_REQUEST");
  }
  const declared = [...new Set([...(handler.secretFields ?? []), ...fields].map(normalizePanelSecretPointer))]
    .map(path => handler.kind === "form.save" ? `/values${path}` : path);
  const secrets: ReadonlyMap<string, unknown>[] = [];
  const redacted = mapInvocation(invocation, (input, index) => {
    const paths = [...declared, ...panelSchemaSecretPaths(descriptor.inputSchema, input)];
    const split = splitPanelSecrets(input, paths);
    secrets[index] = split.secrets;
    return split.redacted;
  });
  return { redacted, secrets, paths: [...new Set(secrets.flatMap(values => [...values.keys()]))] };
}

async function persistIntent(
  owner: AssistantOwner, intent: PanelHumanOperationIntent, secrets: ReturnType<typeof redactInvocation>,
) {
  await store.insert(owner, intent);
  if (secrets.paths.length) panelSecretStore.stage(owner, intent.intentId, secrets.secrets);
}

function confirmationInvocation(checked: CheckedInvocation, redacted: PanelOperationInvocation): CheckedInvocation {
  return "call" in checked
    ? { ...checked, call: (redacted as { call: PanelOperationCall }).call }
    : { ...checked, calls: (redacted as { calls: PanelBatchCalls }).calls };
}

type CheckedInvocation =
  | { call: PanelOperationCall; target: ReturnType<typeof validateCall> }
  | { calls: PanelBatchCalls; owner: Extract<PanelWriteServerOperation, { batch: true }> };

function validateInvocation(handler: PanelWriteServerOperation, input: PanelOperationInvocation, fixedTarget?: PlacedOperationTarget): CheckedInvocation {
  if ("calls" in input) {
    if (!handler.batch) throw new HttpError(422, "This operation does not support a batch", "OPERATION_BATCH_UNSUPPORTED");
    if (fixedTarget?.kind === "list") {
      const { objects } = fixedTarget;
      if (objects && objects.length !== input.calls.length)
        throw new HttpError(400, "Operation targets do not match this panel member", "TARGET_ID_MISMATCH");
      input.calls.forEach((call, index) => validateCall(handler, call, objects?.[index]));
    } else {
      for (const call of input.calls) validateCall(handler, call, fixedTarget);
    }
    return { calls: input.calls, owner: handler };
  }
  if (fixedTarget?.kind === "list")
    throw new HttpError(422, "This panel member targets a list and requires a batch", "OPERATION_BATCH_REQUIRED");
  return { call: input.call, target: validateCall(handler, input.call, fixedTarget) };
}

function concreteCalls(invocation: CheckedInvocation): readonly PanelOperationCall[] {
  return "calls" in invocation ? invocation.calls : [invocation.call];
}

async function ownerImpact(inspector: PanelImpactInspector, host: PanelOperationHost, calls: readonly PanelOperationCall[]) {
  const impact = await inspector.inspect(host, calls);
  return impact && panelOperationImpactSchema.parse(impact);
}

/**
 * Hands the owner the files the reader staged for this operation in place of each declared file input pointer.
 * Optional file inputs that were omitted or null stay unchanged.
 */
async function withStagedFiles(
  owner: AssistantOwner,
  ref: PanelOperationRef,
  declaredUploads: readonly PanelUploadDeclaration[] | undefined,
  invocation: CheckedInvocation,
  locale?: string,
): Promise<{ invocation: CheckedInvocation; uploads: { id: string; file: PanelUploadFile }[] }> {
  if (!declaredUploads?.length || !("call" in invocation)) return { invocation, uploads: [] };
  if ("source" in ref)
    throw new HttpError(422, "Candidate operations cannot stage an upload", "OPERATION_UPLOAD_UNSUPPORTED");
  let nextInput = invocation.call.input;
  const stagedUploads: { id: string; file: PanelUploadFile }[] = [];
  for (const declared of declaredUploads) {
    const raw = readPanelUploadInput(nextInput, declared.input);
    if (raw === undefined || raw === null) continue;
    const { uploadId } = panelFileInputSchema.parse(raw);
    const { bytes, ...file } = await uploads.read(owner, ref, uploadId, locale, declared.input);
    nextInput = writePanelUploadInput(nextInput, declared.input, { ...file, bytes });
    stagedUploads.push({ id: uploadId, file });
  }
  const call = { ...invocation.call, input: nextInput };
  return { invocation: { ...invocation, call }, uploads: stagedUploads };
}

/**
 * Keeps a file the reader picked for an operation that declares upload inputs, after checking it against that input
 * slot's declaration. A newer file for the same operation and input slot replaces the reader's earlier one.
 */
export async function stagePanelUpload(
  owner: AssistantOwner,
  credentials: AssistantCredentials,
  ref: RegisteredPanelOperationRef,
  picked: { name: string; bytes: Buffer } | undefined,
  options?: { input?: string; target?: PanelOperationCall["target"] },
): Promise<PanelUploadReceipt> {
  if (credentials.executionKind === "preview")
    throw new HttpError(422, PREVIEW_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN);
  const current = writeOperation(await operationForUse(owner, credentials, ref, options?.target));
  const declaredUploads = current.descriptor.uploads;
  if (!declaredUploads?.length)
    throw new HttpError(422, "This operation does not take a file", "OPERATION_UPLOAD_UNSUPPORTED");
  let declared: PanelUploadDeclaration | undefined;
  if (options?.input !== undefined) {
    declared = declaredUploads.find(item => item.input === options.input);
    if (!declared)
      throw new HttpError(400, `Upload input '${options.input}' is not declared by this operation`, "OPERATION_UPLOAD_UNSUPPORTED");
  } else if (declaredUploads.length === 1) {
    declared = declaredUploads[0];
  } else {
    throw new HttpError(400, "Specify the upload input pointer when an operation declares multiple file inputs", "INVALID_REQUEST");
  }
  const { locale } = credentials;
  if (!picked) throw new HttpError(400, tForLocale(locale, "panels.upload.fileRequired"), "UPLOAD_FILE_REQUIRED");
  const accepted = panelUploadAccepted(declared, picked.name);
  if (!accepted) {
    const extensions = panelUploadExtensions(declared);
    throw new HttpError(400, tForLocale(locale, "panels.upload.typeUnsupported", { extensions: extensions.join(", ") }),
      "UPLOAD_TYPE_UNSUPPORTED", { extensions });
  }
  if (picked.bytes.length > declared.maxBytes)
    throw new HttpError(413, tForLocale(locale, "panels.upload.tooLarge", { megabytes: declared.maxBytes / 1024 / 1024 }),
      "UPLOAD_TOO_LARGE", { maxBytes: declared.maxBytes });
  const file = panelUploadFileSchema.safeParse({ name: picked.name, size: picked.bytes.length, mime: accepted.mime });
  if (!file.success) throw new HttpError(400, tForLocale(locale, "panels.upload.fileInvalid"), "UPLOAD_FILE_INVALID");
  return uploads.stage(owner, ref, { ...file.data, bytes: picked.bytes }, declared.input);
}

function refuseAgentUpload(declaredUploads: readonly PanelUploadDeclaration[] | undefined, locale?: string) {
  if (declaredUploads?.length)
    throw new HttpError(422, tForLocale(locale, "panels.upload.agentUnsupported"), AGENT_UPLOAD_UNSUPPORTED);
}

export async function inspectPanelOperationImpact(owner: AssistantOwner, credentials: AssistantCredentials,
  input: z.infer<typeof inspectPanelOperationImpactRequestSchema>,
) {
  const current = writeOperation(await operationForUse(owner, credentials, input, invocationTarget(input), { mode: "prepare" }));
  const concrete = materializeWriteInvocation(input, current);
  const { handler, fixedTarget } = current;
  const staged = handler.inspectImpact &&
    await withStagedFiles(owner, input, current.descriptor.uploads, confirmationInvocation(
      validateInvocation(handler, concrete, fixedTarget), redactInvocation(concrete, current).redacted,
    ), credentials.locale);
  const impact = staged && await ownerImpact(handler.inspectImpact!, operationHost({ owner, credentials }), concreteCalls(staged.invocation));
  if (!impact) throw new HttpError(422, "The owner has no impact description for this operation", "OPERATION_IMPACT_UNAVAILABLE");
  return impact;
}

function humanPreparation(intent: PanelHumanOperationIntent): PanelHumanOperationPreparation {
  return panelHumanOperationPreparationSchema.parse({
    intentId: intent.intentId,
    operationId: intent.operation.id,
    label: intent.operation.label,
    confirmation: intent.confirmation,
    ...(intent.redactedSecretFields?.length && { hasSecretInput: true }),
    ...(intent.source.kind === "agent-page"
      ? {
          autoMode: intent.source.autoMode,
          ...(intent.source.questionId ? { questionId: intent.source.questionId } : {}),
        }
      : {}),
  });
}

export async function projectPanelOperationIntent(
  owner: AssistantOwner, id: string, scope: PanelUseRef | PanelCandidateOperationSource | undefined, credentials: AssistantCredentials,
) {
  const record = await store.get(owner, id);
  if (record.kind === "current" && "candidate" in record.intent) {
    const { intent } = record;
    if (scope && !("kind" in scope))
      throw new HttpError(404, "Operation intent not found for this panel use", "NOT_FOUND");
    const ref = intent.candidate.ref;
    await revalidateCandidateOperation(owner, credentials, intent, scope ? { ...ref, source: scope } : ref);
  } else if (scope) {
    if (record.kind !== "current" || !("use" in record.intent) || !isDeepStrictEqual(record.intent.use, scope))
      throw new HttpError(404, "Operation intent not found for this panel use", "NOT_FOUND");
  }
  if (scope && record.kind === "current") {
    if (record.intent.dispatched) throw new HttpError(409, "This operation was already dispatched", "INTENT_ALREADY_DISPATCHED");
    return humanPreparation(record.intent);
  }
  if (record.kind === "confirmation-expired") return record;
  return { ...record.intent, outcome: await presentOutcome(record.intent, owner, credentials) };
}

async function humanConfirmation(
  handler: PanelWriteServerOperation, host: PanelOperationHost, invocation: CheckedInvocation, stagedUploads?: readonly PanelUploadFile[],
): Promise<PanelHumanOperationConfirmation> {
  if ("call" in invocation) {
    // A call whose owner finds nothing to confirm goes ahead; an inspected upload also names the files it hands over.
    const details = handler.inspectImpact && await ownerImpact(handler.inspectImpact, host, [invocation.call]);
    const confirmationUploads = stagedUploads?.length
      ? [stagedUploads[0]!, ...stagedUploads.slice(1)] as [PanelUploadFile, ...PanelUploadFile[]]
      : undefined;
    return details ? { kind: "impact", impact: details, ...(confirmationUploads && { uploads: confirmationUploads }) } : { kind: "none" };
  }
  const { executable } = await partitionBatch(host, invocation);
  const skippedCount = invocation.calls.length - executable.length;
  const [objects, details] = await Promise.all([
    Promise.all(executable.map(async ({ target, input }) => ({
      target: { objectType: target.objectType, primaryKey: target.primaryKey },
      label: await invocation.owner.targetLabel(host, target, input),
    }))),
    executable.length > 0 && handler.inspectImpact && ownerImpact(handler.inspectImpact, host, executable),
  ]);
  return {
    kind: "batch",
    targets: { objects, total: executable.length },
    ...(details && { impact: details }),
    ...(skippedCount > 0 && {
      skippedSummary: tForLocale(host.locale, "panels.confirmation.skipped", {
        count: new Intl.NumberFormat(host.locale).format(skippedCount),
      }),
    }),
  };
}

export async function prepareHumanPanelOperation(owner: AssistantOwner, credentials: AssistantCredentials,
  input: CreatePanelHumanOperationIntentRequest, callerUserName?: string,
): Promise<PanelHumanOperationPreparation> {
  if (input.agentRun) {
    const existing = await store.findByAgentToolCall(owner, input.agentRun.runId, input.agentRun.toolCallId);
    if (existing?.kind === "current") {
      if ("candidate" in existing.intent) {
        if (!("source" in input) || existing.intent.source.kind !== "agent-page" ||
          existing.intent.source.sessionId !== input.agentRun.sessionId) intentChanged();
        const current = await revalidateCandidateOperation(owner, credentials, existing.intent, input);
        materializeWriteInvocation(input, current);
      } else if ("source" in input) {
        intentChanged();
      }
      return humanPreparation(existing.intent);
    }
    const { run, channel, root } = await requireActivePageRun(owner, input.agentRun);
    const runPreview = channel.authority.executionKind === "preview";
    if (runPreview && !isLivePresentationEligibleRun({ host: "workbench", owner, runId: run.id, sessionId: run.sessionId, channel }))
      throw new HttpError(422, PREVIEW_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN);
    // The operation is the preview's when either the run it is for or the trusted request preparing it is one: whoever
    // confirms it later, the write it executes reaches its entry as the preview.
    const { current, location } = await resolveOperationForPreparation(owner, credentials, input);
    const preview = "candidate" in location || runPreview || credentials.executionKind === "preview";
    refuseAgentUpload(current.descriptor.uploads, credentials.locale);
    const concrete = materializeWriteInvocation(input, current);
    const secrets = redactInvocation(concrete, current, input.secretFields);
    if (!(current.isFormSave && "call" in concrete) &&
        secrets.secrets.some(values => [...values.values()].some(panelSecretValuePresent))) {
      requireHumanSecretInput(credentials.locale);
    }
    const prepared = confirmationInvocation(validateInvocation(current.handler, concrete, current.fixedTarget), secrets.redacted);
    const host = operationHost({ owner, credentials: "candidate" in location ? asPreview(credentials) : credentials });
    const confirmation = await humanConfirmation(current.handler, host, prepared);
    const settings = await store.settings(owner, root);
    const autoMode = !preview && !settings.confirmBeforeExecute;
    const questionId = autoMode ? null : randomUUID();
    let questionPrompt: Awaited<ReturnType<typeof panelConfirmation>> | null = null;
    if (!autoMode) {
      const impact = confirmation.kind === "impact"
        ? confirmation.impact
        : confirmation.kind === "batch"
          ? confirmation.impact
          : undefined;
      const targets = confirmation.kind === "batch" && (!impact || confirmation.skippedSummary)
        ? confirmation.targets
        : impact;
      const target = targets
        ? namedTargets(targets.objects.map((object) => object.label), targets.total, credentials.locale)
        : await confirmationTarget(current.handler, host, prepared, current.operation.label);
      const impactSummary = [
        impact?.summary ?? await confirmationInputSummary(owner, credentials, current, prepared),
        confirmation.kind === "batch" ? confirmation.skippedSummary : undefined,
      ].filter(Boolean).join("\n");
      questionPrompt = await panelConfirmation(credentials, {
        operation: current.operation.label,
        target,
        impactSummary,
        executionUserId: null,
        initiatorName: callerUserName ?? owner.userId,
      });
    }
    const intent: PanelHumanOperationIntent = {
      intentId: randomUUID(),
      source: {
        kind: "agent-page",
        sessionId: input.agentRun.sessionId,
        runId: input.agentRun.runId,
        toolCallId: input.agentRun.toolCallId,
        rootSession: root,
        autoMode,
        questionId,
        ...(preview && { executionKind: "preview" as const }),
      },
      initiator: owner,
      ...location,
      projectionId: current.projection.id,
      binding: current.projection.binding,
      operation: current.operation,
      ...secrets.redacted,
      ...(secrets.paths.length && { redactedSecretFields: secrets.paths }),
      confirmation,
      dispatched: false,
      outcome: null,
    };
    // Persist the intent BEFORE publishing the conversation question so answering immediately can never race ahead of intent registration.
    await persistIntent(owner, intent, secrets);
    if (questionPrompt && questionId) {
      try {
        await new RuntimeClient(owner.domainId, undefined, owner.userId).request("/v1/channel/user-questions", "POST", {
          source: { session: { providerId: channel.agent.providerId, sessionId: run.sessionId }, runId: input.agentRun.runId },
          ...questionPrompt,
        }, questionId);
      } catch (error) {
        await store.cancelIntent(owner, intent.intentId, {
          code: "CONFIRMATION_PUBLISH_FAILED",
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
    return humanPreparation(intent);
  }
  const { current, location } = await resolveOperationForPreparation(owner, credentials, input);
  const preview = "candidate" in location || credentials.executionKind === "preview";
  const concrete = materializeWriteInvocation(input, current);
  const secrets = redactInvocation(concrete, current, input.secretFields);
  const prepared = confirmationInvocation(validateInvocation(current.handler, concrete, current.fixedTarget), secrets.redacted);
  const staged = await withStagedFiles(owner, input, current.descriptor.uploads, prepared, credentials.locale);
  const confirmationCredentials = "candidate" in location ? asPreview(credentials) : credentials;
  const confirmation = await humanConfirmation(
    current.handler,
    operationHost({ owner, credentials: confirmationCredentials }),
    staged.invocation,
    staged.uploads.map(item => item.file),
  );
  const intent: PanelHumanOperationIntent = {
    intentId: randomUUID(),
    source: { kind: "human", ...(preview && { executionKind: "preview" as const }) },
    initiator: owner,
    ...location,
    projectionId: current.projection.id,
    binding: current.projection.binding,
    operation: current.operation,
    ...secrets.redacted,
    ...(secrets.paths.length && { redactedSecretFields: secrets.paths }),
    confirmation,
    dispatched: false,
    outcome: null,
  };
  await persistIntent(owner, intent, secrets);
  return humanPreparation(intent);
}

const pendingLocalConfirmations = new Map<string, {
  readonly domainId: string;
  readonly userId: string;
  readonly intentId: string;
  readonly createdAt: number;
}>();
const MAX_PENDING_LOCAL_CONFIRMATIONS = 1000;

export function registerPendingLocalConfirmation(owner: AssistantOwner, questionId: string, intentId: string): void {
  pendingLocalConfirmations.set(questionId, {
    domainId: owner.domainId,
    userId: owner.userId,
    intentId,
    createdAt: Date.now(),
  });
  while (pendingLocalConfirmations.size > MAX_PENDING_LOCAL_CONFIRMATIONS) {
    const oldest = pendingLocalConfirmations.keys().next().value;
    if (oldest === undefined) break;
    pendingLocalConfirmations.delete(oldest);
  }
}

export function claimPendingLocalConfirmation(
  owner: AssistantOwner,
  questionId: string,
): { readonly ok: true; readonly intentId: string } | { readonly ok: false; readonly message: string } {
  const entry = pendingLocalConfirmations.get(questionId);
  if (!entry || entry.domainId !== owner.domainId || entry.userId !== owner.userId) {
    return {
      ok: false,
      message: "The local confirmation question was already consumed, cancelled, or expired.",
    };
  }
  pendingLocalConfirmations.delete(questionId);
  return { ok: true, intentId: entry.intentId };
}

export async function cancelHumanPanelOperation(owner: AssistantOwner, id: string, reason: { code: string; message: string }) {
  const cancelled = await store.cancelIntent(owner, id, reason);
  return { intentId: id, cancelled };
}

export async function cancelPendingAgentPageQuestion(owner: AssistantOwner, questionId: string, reason: { code: string; message: string }) {
  const cancelled = await store.cancelPendingAgentPageQuestion(owner, questionId, reason);
  if (cancelled) return { stale: true as const, intentId: cancelled.intentId };
  const local = pendingLocalConfirmations.get(questionId);
  if (local && local.domainId === owner.domainId && local.userId === owner.userId) {
    pendingLocalConfirmations.delete(questionId);
    return { stale: true as const, intentId: local.intentId };
  }
  return { stale: false as const };
}

export async function dispatchHumanPanelOperation(
  owner: AssistantOwner, credentials: AssistantCredentials, id: string, source?: PanelCandidateOperationSource,
): Promise<PanelHumanOperationDispatchResponse> {
  const record = await store.get(owner, id);
  if (record.kind !== "current")
    throw new HttpError(403, "This intent was not prepared for human dispatch", "FORBIDDEN");
  const { intent } = record;
  const ref = "candidate" in intent
    ? intent.candidate.ref
    : { ...intent.use, root: intent.root, operationId: intent.operation.id, memberPath: intent.operation.memberPath };
  let candidateOperation: Awaited<ReturnType<typeof revalidateCandidateOperation>> | undefined;
  if ("candidate" in intent) {
    if (!source) throw new HttpError(404, "Operation intent not found for this panel candidate", "NOT_FOUND");
    candidateOperation = await revalidateCandidateOperation(owner, credentials, intent, { ...intent.candidate.ref, source });
  } else if (source) {
    throw new HttpError(404, "Operation intent not found for this panel candidate", "NOT_FOUND");
  }
  if (intent.dispatched || intent.invalidated) return replay(record, owner, credentials);
  const claimedIntent: PanelHumanOperationIntent =
    intent.source.kind === "agent-page" && !intent.source.autoMode
      ? { ...intent, source: { ...intent.source, confirmedBy: owner.userId } }
      : intent;
  const current = "source" in ref
    ? candidateOperation!
    : writeOperation(await operationForUse(owner, credentials, ref, invocationTarget(intent), { mode: "dispatch" }));
  let invocation = invocationOf(intent);
  if (intent.redactedSecretFields?.length) {
    const secrets = panelSecretStore.take(owner, id);
    if (!secrets) return {
      kind: "not-dispatched", intentId: id, code: "PANEL_SECRET_EXPIRED",
      message: tForLocale(credentials.locale, "panels.secret.expired"),
    };
    invocation = mapInvocation(invocation, (input, index) => restorePanelSecrets(input, secrets[index]!));
  }
  if (!candidateOperation) requireFrozenDefinition(intent, current);
  requireFrozenInput(invocation, current);
  const prepared = validateInvocation(current.handler, invocation, current.fixedTarget);
  // An expired or missing file refuses before the intent is claimed, so nothing is spent.
  const staged = await withStagedFiles(owner, ref, current.descriptor.uploads, prepared, credentials.locale);
  const view = current.handler.projectResult && await readAssistantSkillView(owner.domainId, credentials);
  // An intent a preview prepared (a preview run, or a person in a preview) stays the preview's: the person confirming it
  // does not lift the preview's refusal at the entry it reaches.
  const executor = "candidate" in intent || intent.source.executionKind === "preview" ? asPreview(credentials) : credentials;
  const host = operationHost({ owner, credentials: executor }, view);
  const result = await claimAndExecutePanel(owner, host, claimedIntent, current.handler, staged.invocation);
  const outcome = result?.persistedOutcome;
  if (outcome?.kind === "success" && intent.panelId !== null &&
    intent.source.kind === "agent-page" && intent.source.rootSession && "call" in staged.invocation) {
    const { target: preparedTarget } = staged.invocation;
    const target = preparedTarget?.kind === "object"
      ? { objectType: preparedTarget.objectType, primaryKey: preparedTarget.primaryKey }
      : null;
    publishObjectChanged(intent.initiator, {
      type: "object-changed",
      session: intent.source.rootSession,
      target,
      operation: {
        operationId: intent.operation.id,
        panelId: intent.panelId,
        target,
        ...(outcome.message !== undefined && { message: outcome.message }),
        ...(outcome.created && { created: outcome.created }),
        ...(outcome.secretGenerated && { secretGenerated: true }),
      },
      ...(outcome.affected && { affected: outcome.affected }),
    });
  }
  // A refused call keeps its files for the reader's retry, such as confirming an overwrite.
  if (result?.outcome.kind === "success" && staged.uploads.length) {
    for (const item of staged.uploads) await uploads.remove(owner, item.id);
  }
  const canReceiveSecrets = credentials.token && credentials.headers?.[AGENT_EXECUTION_HEADER] === undefined;
  return result
    ? { kind: "dispatched", intentId: id, outcome: await presentOutcome({ operation: intent.operation, outcome: canReceiveSecrets ? result.outcome : result.persistedOutcome }, owner, credentials, view) }
    : replay(await store.get(owner, id), owner, credentials);
}

function namedTargets(labels: string[], total: number, locale?: string) {
  if (total === 0) return tForLocale(locale, "panels.confirmation.noExecutableTargets");
  const names = new Intl.ListFormat(locale).format(labels);
  return `${names} (${new Intl.NumberFormat(locale).format(total)})`.trim();
}

function batchOutcome(value: unknown, calls: readonly PanelBatchCalls[number][]): PanelOperationOutcome {
  const outcome = panelOperationOutcomeSchema.parse(value);
  // A definitive atomic receipt applies to the whole batch.
  if (outcome.kind !== "batch") return outcome;
  const { items } = outcome;
  if (items.length !== calls.length || items.some(({ target }, index) => {
    const { objectType, primaryKey } = calls[index]!.target;
    return target.objectType !== objectType || target.primaryKey !== primaryKey;
  })) throw new Error("The batch owner returned results for different targets");

  const successes = items.flatMap(({ outcome }) => outcome.kind === "success" && outcome.affected ? [outcome.affected] : []);
  if (!successes.length) return { kind: "batch", items };
  const once = (targets: PanelObjectIdentity[]) => [...new Map(targets.map(target =>
    [JSON.stringify([target.objectType, target.primaryKey]), target] as const)).values()];
  const objects = once(successes.flatMap(({ objects }) => objects));
  const removed = once(successes.flatMap(({ removed }) => removed ?? []));
  const objectTypes = new Set(successes.flatMap(affected => affected.objectTypes));
  return { kind: "batch", items, affected: { objects, objectTypes: [...objectTypes], ...(removed.length && { removed }) } };
}

async function partitionBatch(
  host: PanelOperationHost, { owner, calls }: Extract<CheckedInvocation, { calls: PanelBatchCalls }>,
) {
  const reasons = owner.availability
    ? await refuseDirect(owner.availability, factsContext(host.initiator), calls.map(({ target, input }) => ({ target, params: input })))
    : [];
  const executable = calls.filter((_, index) => !reasons[index]);
  return { executable, reasons };
}

async function executeAvailableBatch(
  host: PanelOperationHost, invocation: Extract<CheckedInvocation, { calls: PanelBatchCalls }>, id: string,
): Promise<PanelOperationOutcome> {
  const { owner, calls } = invocation;
  const { executable, reasons } = await partitionBatch(host, invocation);
  const executed = executable.length > 0
    ? batchOutcome(await owner.executeBatch(host, executable, id), executable)
    : null;
  if (executable.length === calls.length) return executed!;

  let executedIndex = 0;
  const item = ({ target }: PanelBatchCalls[number], index: number) => {
    const unavailable = reasons[index];
    const outcome: BatchItemOperationOutcome = unavailable
      ? { kind: "skipped", reason: unavailable.reason }
      : executed!.kind === "batch" ? executed!.items[executedIndex++]!.outcome : executed!;
    return { target: { objectType: target.objectType, primaryKey: target.primaryKey }, outcome };
  };
  const [first, ...rest] = calls;
  const affected = executed?.kind === "batch" || executed?.kind === "success" ? executed.affected : undefined;
  return { kind: "batch", items: [item(first, 0), ...rest.map((call, index) => item(call, index + 1))], ...(affected && { affected }) };
}

type ConfirmationLabels =
  | { kind: "schema"; labels: ReadonlyMap<string, string> }
  | { kind: "form"; fields: PanelFormField[] };

interface ConfirmationOperation {
  handler: PanelWriteServerOperation;
  descriptor: { inputSchema: Record<string, unknown> };
  projectionDefinition: ProductProjection;
}

function schemaValueLabels(inputSchema: Record<string, unknown>): ReadonlyMap<string, string> {
  const values = (inputSchema.properties as Record<string, Record<string, unknown>>).values;
  const properties = values.properties as Record<string, Record<string, unknown>>;
  return new Map(Object.entries(properties).map(([key, schema]) => [key, String(schema.title ?? key)]));
}

function nestedFieldLabel(fields: readonly PanelFormField[], pointer: string, base = ""): string | undefined {
  for (const field of fields) {
    const path = `${base}${field.path}`;
    if (pointer === path) return field.label;
    if (!pointer.startsWith(`${path}/`)) continue;
    if (field.control.kind === "object") {
      for (const children of [field.control.fields, ...Object.values(field.control.variants ?? {})]) {
        const label = nestedFieldLabel(children, pointer, path);
        if (label !== undefined) return label;
      }
    } else if (field.control.kind === "object-array") {
      const rest = pointer.slice(path.length + 1);
      const slash = rest.indexOf("/");
      if (slash > 0 && /^\d+$/u.test(rest.slice(0, slash))) {
        const label = nestedFieldLabel(field.control.itemFields, rest.slice(slash));
        if (label !== undefined) return label;
      }
    }
  }
  return undefined;
}

async function confirmationLabels(
  owner: AssistantOwner, credentials: AssistantCredentials, current: ConfirmationOperation, invocation: CheckedInvocation,
): Promise<ConfirmationLabels | undefined> {
  if (!("call" in invocation)) return undefined;
  if (current.handler.kind === "action" && current.handler.handlerRef === EXECUTE_OBJECT_ACTION)
    return { kind: "schema", labels: schemaValueLabels(current.descriptor.inputSchema) };
  if (current.handler.kind !== "form.save" || current.handler.binding.kind !== "PlatformObjectType") return undefined;
  const target = invocation.target;
  const method = target?.kind === "object" ? "form" : "createForm";
  const { readPanelOwnerData } = await import("./registered-read-plan");
  const answer = await readPanelOwnerData(owner, credentials, {
    kind: "platform",
    typeId: current.handler.binding.id,
    method,
    ...(target?.kind === "object" ? { primaryKey: target.primaryKey } : {}),
  }, {}, current.projectionDefinition);
  return { kind: "form", fields: panelFormDescriptionSchema.parse(answer).fields };
}

async function confirmationInputSummary(
  owner: AssistantOwner, credentials: AssistantCredentials, current: ConfirmationOperation, invocation: CheckedInvocation,
): Promise<string | undefined> {
  if (!("call" in invocation)) return undefined;
  const isFormSave = current.handler.kind === "form.save";
  const isObjectAction = current.handler.kind === "action" && current.handler.handlerRef === EXECUTE_OBJECT_ACTION;
  if (!isFormSave && !isObjectAction) return undefined;
  const { values, submittedFields } = invocation.call.input;
  const submitted = isFormSave && Array.isArray(submittedFields)
    ? (submittedFields as string[])
    : Object.keys((values ?? {}) as Record<string, unknown>).map(key => `/${key}`);
  if (!submitted.length) return undefined;
  const labels = await confirmationLabels(owner, credentials, current, invocation);
  const label = (pointer: string) => {
    if (labels?.kind === "schema") return labels.labels.get(pointer.replace(/^\//u, "")) ?? pointer.replace(/^\//u, "");
    if (labels?.kind === "form") return nestedFieldLabel(labels.fields, pointer) ?? pointer.replace(/^\//u, "");
    return pointer.replace(/^\//u, "");
  };
  return submitted.map(label).join(", ");
}

async function confirmationTarget(handler: PanelWriteServerOperation,
  host: PanelOperationHost, invocation: CheckedInvocation, operationLabel: string,
) {
  if (handler.kind === "form.save") {
    if ("call" in invocation && invocation.target?.kind === "object") {
      return `${invocation.target.objectType} (${invocation.target.primaryKey})`;
    }
    return operationLabel;
  }
  // An action without a target is named by the operation itself.
  return handler.targetLabel && "call" in invocation
    ? handler.targetLabel(host, invocation.target as PanelRecordTarget, invocation.call.input)
    : operationLabel;
}

/** Form owners may acknowledge fields already saved before a refusal. Keep the acknowledgement without its value. */
function redactSavedFormFields(outcome: SinglePanelOperationOutcome, paths: readonly string[]): SinglePanelOperationOutcome {
  if ((outcome.kind !== "refusal" && outcome.kind !== "failure") || !outcome.savedFields) return outcome;
  const savedFields = Object.fromEntries(Object.entries(outcome.savedFields).map(([field, value]) => {
    const pointer = normalizePanelSecretPointer(field);
    const secretPaths = paths.map(path => path.slice("/values".length))
      .filter(path => panelSecretPathsOverlap(path, pointer));
    if (!secretPaths.length) return [field, value];
    return [field, splitPanelSecrets({ value }, secretPaths.map(path =>
      path.startsWith(`${pointer}/`) ? `/value${path.slice(pointer.length)}` : "/value",
    )).redacted.value ?? null];
  }));
  return { ...outcome, savedFields };
}

async function claimAndExecutePanel(owner: AssistantOwner, host: PanelOperationHost, intent: PanelOperationIntent,
  handler: PanelWriteServerOperation, prepared: CheckedInvocation,
) {
  // The name the owner's completion sentence gives, read while the target is still there; a target that cannot be read
  // fails here, before anything is claimed or written.
  const done = handler.kind === "action" && handler.done && "call" in prepared
    ? handler.done(host, await handler.targetLabel(host, prepared.target as PanelRecordTarget, "call" in intent ? intent.call.input : undefined))
    : undefined;
  if (!await store.claim(owner, intent)) return;
  const id = intent.intentId;
  let outcome: PanelOperationOutcome;
  try {
    if ("calls" in prepared) {
      outcome = await executeAvailableBatch(host, prepared, id);
    } else {
      outcome = await executeOwner(handler, host, prepared.target, prepared.call.input, id);
      if (handler.kind === "form.save" && intent.redactedSecretFields?.length) {
        outcome = redactSavedFormFields(outcome, intent.redactedSecretFields.filter(path => path.startsWith("/values/")));
      }
      if (done !== undefined && outcome.kind === "success" && !outcome.secret && outcome.message === undefined) outcome = { ...outcome, message: done };
    }
  } catch (error) {
    // An uncertain owner call never releases the irreversible claim.
    outcome = { kind: "unknown", message: intent.redactedSecretFields?.length
      ? tForLocale(host.locale, "panels.secret.outcomeUnknown")
      : error instanceof Error ? error.message : String(error) };
  }
  const persistedOutcome = withoutPanelSecretDelivery(outcome, tForLocale(host.locale, "panels.secret.generated"));
  await store.outcome(owner, id, persistedOutcome);
  const written = persistedOutcome.kind === "batch"
    ? persistedOutcome.items.flatMap(item => writtenObjects(item.outcome, [item.target]))
    : writtenObjects(persistedOutcome, "calls" in prepared
      ? prepared.calls.map(call => call.target)
      : prepared.target?.kind === "object" ? [prepared.target] : []);
  if (written.length) {
    await store.invalidatePendingObjectWrites(owner, id, written, {
      code: "FORM_CONFIRMATION_STALE",
      message: "This record was already saved in another action or tab.",
    });
  }
  return { outcome, persistedOutcome };
}

function writtenObjects(outcome: BatchItemOperationOutcome, targets: readonly PanelObjectIdentity[]): PanelObjectIdentity[] {
  if (outcome.kind === "unknown" || outcome.kind === "skipped") return [];
  const writtenTargets = outcome.kind === "success" || Object.keys(outcome.savedFields ?? {}).length > 0 ? targets : [];
  return [...writtenTargets, ...(outcome.affected?.objects ?? []), ...(outcome.affected?.removed ?? [])];
}
/** The checked target was parsed by this handler's own target schema, so it is the one its `execute` takes. */
function executeOwner(handler: PanelWriteServerOperation, host: PanelOperationHost, target: PanelOperationTarget | null,
  input: Record<string, unknown>, intentId: string,
): Promise<SinglePanelOperationOutcome> {
  const execute = handler.execute as (host: PanelOperationHost, target: PanelOperationTarget | null, input: Record<string, unknown>, intentId: string) => Promise<SinglePanelOperationOutcome>;
  return execute.call(handler, host, target, input, intentId);
}
/** Exact human owner, independent of readable/admin access and of any old run's liveness. */
export async function ownPanelSettings(owner: AssistantOwner, root: AgentSessionRef) {
  const actor = await readAgentSessionActor(root, owner.domainId);
  if (!isDeepStrictEqual((await restoreAgentCaller(actor,owner.domainId,true)).owner,owner)) throw new HttpError(403,"Only the session owner may change confirmation","FORBIDDEN");
}
