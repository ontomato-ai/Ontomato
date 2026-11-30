import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { actionFormSchema } from "@ontomato/contracts/action-forms";
import { DATA_QUERY_GATEWAY } from "@ontomato/contracts/panel-client-requests";
import type { PanelObjectIdentity } from "@ontomato/contracts/panel-manifest";
import {
  describePanelOperationFromDeclaration, type PanelOperationDeclaration,
} from "@ontomato/contracts/panel-operations";
import {
  panelFileInputSchema, panelUploadInputTokens, panelUploadPointer, type PanelUploadDeclaration,
} from "@ontomato/contracts/panel-upload";
import { HttpError } from "../../utils/errors";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";
import { readCustomerRecord } from "../ontology-model/customer-reads";
import {
  affected, ownerEnvelopeSchema, ownerPost, ownerWriteFailure, type DataQueryOperationHost as Host,
} from "../product-panels/data-query-operations";
import type {
  PanelOperationHost, PanelWriteServerOperation, SinglePanelOperationOutcome,
} from "../product-panels/server-operations";
import type { PanelUploadedFile } from "../product-panels/upload-store";

/*
 * A published business Action executed on one customer object. Every Action shares the `actions.execute` handler; the
 * Action and the object it acts on are resolved from the data engine and bound into the operation built for them. The
 * data engine's `/action/form` is the authority on whether this Action may run for this caller (it exists in the
 * caller's domain, is published and executable, and is granted); `/action/queryById` only supplies its name, target,
 * code hash and parameters. The Action's parameters are its own: an author's catalogue and a reader's description both
 * declare them from the stored definition through `objectActionDeclaration`, and whether a value is valid is answered by
 * the owner when the values are submitted, never checked here.
 */

export const ACTIONS_EXECUTE = "actions.execute";
/** The logical input that carries the object an Action runs on, in its declaration and in a projection's params. */
export const OBJECT_ACTION_TARGET = "target";

export interface ObjectActionSelection {
  actionId: string;
  object?: PanelObjectIdentity;
}

export interface ResolvedTargetedObjectAction {
  actionId: string;
  codeHash: string;
  name: string;
  /** The Action parameter that carries the target object's primary key. */
  keyParameter: string;
  object: PanelObjectIdentity;
  affects: string[];
  declaration: PanelOperationDeclaration;
}

export interface ResolvedUntargetedObjectAction {
  actionId: string;
  codeHash: string;
  name: string;
  keyParameter: null;
  object: null;
  affects: string[];
  declaration: PanelOperationDeclaration;
}

export type ResolvedObjectAction = ResolvedTargetedObjectAction | ResolvedUntargetedObjectAction;

type OwnerEnvelope = z.infer<typeof ownerEnvelopeSchema>;

/** The stored fields an object Action is declared and resolved from; the rest of the stored Action is not read. */
export const storedObjectActionSchema = z.object({
  id: z.string().min(1),
  // The name is what a person and an agent call the operation by: a blank one names nothing.
  name: z.string().regex(/\S/, "The action has no name"),
  codeHash: z.string().min(1),
  target: z.object({ className: z.string().min(1), keyParameter: z.string().min(1) }).passthrough().nullable(),
  maxFileBytes: z.number().int().positive().optional(),
  definition: z.object({
    affects: z.array(z.string().min(1)).optional(),
  }).passthrough().nullish(),
  function: z.object({
    parameters: z.array(z.object({
      name: z.string().min(1), type: z.string().min(1), description: z.string().nullish(),
    }).passthrough()),
  }).passthrough(),
}).passthrough();
type StoredObjectAction = z.infer<typeof storedObjectActionSchema>;

/** Parameter types the owner's form takes as typed text rather than as JSON. */
const TEXT_PARAMETER_TYPES = new Set(["TYPE_STRING", "TYPE_TIME"]);
const FILE_PARAMETER_TYPE = "TYPE_FILE";
const panelFileInputJsonSchema = cachedZodToRuntimeJsonSchema(
  panelFileInputSchema,
  { effectStrategy: "input" },
);
const executedSchema = z.object({
  result: z.string().nullable(),
  affects: z.array(z.string()),
}).passthrough();

export const objectActionResultSchema = z.object({
  result: z.string().nullable(),
  affects: z.array(z.string()),
}).strict();
const objectActionResultJsonSchema = cachedZodToRuntimeJsonSchema(
  objectActionResultSchema,
  { effectStrategy: "input" },
);

/**
 * Serializes a server-bound parameter value (literal, pinned input, or row key) into the string form
 * expected by `/action/form`:
 * - JSON-typed parameters (`contentMediaType: "application/json"`) JSON-encode every value, including `null` (`"null"`).
 * - Text parameters (`TYPE_STRING`, `TYPE_TIME`) encode `null`/`undefined` as `""`, objects as JSON, and scalars via `String`.
 */
export function serializeObjectActionParamValue(raw: unknown, isJson: boolean): string {
  if (raw === null || raw === undefined) return isJson ? "null" : "";
  if (isJson || typeof raw === "object") return JSON.stringify(raw);
  return String(raw);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function actionParamIsJson(inputSchema: Record<string, unknown>, paramKey: string): boolean {
  const properties = isPlainRecord(inputSchema.properties) ? inputSchema.properties : undefined;
  const valuesSchema = properties && isPlainRecord(properties.values) ? properties.values : undefined;
  const valueProps = valuesSchema && isPlainRecord(valuesSchema.properties) ? valuesSchema.properties : undefined;
  const paramSchema = valueProps && isPlainRecord(valueProps[paramKey]) ? valueProps[paramKey] : undefined;
  return paramSchema?.contentMediaType === "application/json";
}

function serializedActionParamMatches(
  supplied: unknown,
  expectedRaw: unknown,
  expectedSerialized: string,
  isJson: boolean,
): boolean {
  if (supplied === expectedSerialized) return true;
  if (!isJson || typeof supplied !== "string") return false;
  try {
    return isDeepStrictEqual(JSON.parse(supplied), expectedRaw);
  } catch {
    return false;
  }
}

/**
 * Merges server-pinned `boundParams` into a customer Action's `{ values: Record<string, string> }` envelope,
 * never writing bound keys to the top level of `input` (which `objectActionInputSchema.strict()` forbids).
 */
export function mergeObjectActionBoundParams(
  supplied: Record<string, unknown>,
  boundParams: Readonly<Record<string, unknown>>,
  inputSchema: Record<string, unknown>,
  onMismatch: (key: string) => never,
): Record<string, unknown> {
  if (supplied.values !== undefined && !isPlainRecord(supplied.values)) {
    return supplied;
  }
  const suppliedValues: Record<string, unknown> = isPlainRecord(supplied.values) ? supplied.values : {};
  const mergedValues: Record<string, unknown> = { ...suppliedValues };
  for (const [key, expectedRaw] of Object.entries(boundParams)) {
    const isJson = actionParamIsJson(inputSchema, key);
    const expectedSerialized = serializeObjectActionParamValue(expectedRaw, isJson);
    if (
      Object.hasOwn(suppliedValues, key)
      && suppliedValues[key] !== undefined
      && !serializedActionParamMatches(suppliedValues[key], expectedRaw, expectedSerialized, isJson)
    ) {
      onMismatch(key);
    }
    mergedValues[key] = expectedSerialized;
  }
  return { ...supplied, values: mergedValues };
}

/** An owner code that denies the caller is a forbidden read; one that finds nothing is a missing one; the rest conflict. */
function readStatus(code: string): number {
  if (code === "ACTION_NOT_GRANTED") return 403;
  if (code === "ACTION_NOT_FOUND") return 404;
  return 409;
}

/** A negative owner answer to a read, in the owner's words and with the owner's code when it gave one. */
export function readRefusal(envelope: OwnerEnvelope, failureCode: string, fallbackMessage: string): HttpError {
  const outcome = ownerWriteFailure(envelope, failureCode, fallbackMessage);
  return new HttpError(outcome.kind === "failure" ? 500 : readStatus(outcome.code), outcome.message, outcome.code);
}

/** The opening form, or with values the owner's field errors or typed parameters, for the bound object (or none). */
async function actionForm(
  host: Host,
  resolved: Pick<ResolvedObjectAction, "actionId" | "keyParameter" | "object">,
  values?: Record<string, string>,
) {
  const parameters = resolved.object !== null && resolved.keyParameter !== null
    ? { [resolved.keyParameter]: resolved.object.primaryKey }
    : {};
  const readOnlyParameters = resolved.object !== null && resolved.keyParameter !== null
    ? [resolved.keyParameter]
    : [];
  return ownerPost(host, "/action/form", {
    id: resolved.actionId,
    parameters,
    readOnlyParameters,
    ...(values && { values }),
  }, ownerEnvelopeSchema);
}

export async function resolveObjectAction(host: Host, selection: ObjectActionSelection): Promise<ResolvedObjectAction> {
  const stored = await ownerPost(host, "/action/queryById", { id: selection.actionId, purpose: "execute" }, ownerEnvelopeSchema);
  if (!stored.success) throw readRefusal(stored, "ACTION_READ_FAILED", "The owner could not read the action");
  if (stored.data == null) throw new HttpError(404, "The action does not exist", "ACTION_NOT_FOUND");
  const action = storedObjectActionSchema.parse(stored.data);
  const { target } = action;
  const affects = [...new Set(action.definition?.affects ?? [])];
  if (target === null) {
    if (selection.object !== undefined)
      throw new HttpError(409, "This action does not act on an object", "ACTION_NOT_OBJECT_ACTION");
    const located = { actionId: selection.actionId, keyParameter: null, object: null } as const;
    const opened = await actionForm(host, located);
    if (!opened.success) throw readRefusal(opened, "ACTION_FORM_FAILED", "The owner could not open the action form");
    const form = actionFormSchema.parse(opened.data);
    return {
      ...located, codeHash: action.codeHash, name: action.name, affects,
      declaration: objectActionDeclaration(action, new Map(form.fields.map(field => [field.key, field.label]))),
    };
  }
  if (selection.object === undefined)
    throw new HttpError(409, "This action requires a target object", "ACTION_TARGET_REQUIRED");
  if (target.className !== selection.object.objectType)
    throw new HttpError(409, "This action acts on another object type", "ACTION_TARGET_MISMATCH");
  const located = { actionId: selection.actionId, keyParameter: target.keyParameter, object: selection.object };
  // The owner's form admits this caller to run this Action now; its fields are the declaration's, so only the answer counts.
  const opened = await actionForm(host, located);
  if (!opened.success) throw readRefusal(opened, "ACTION_FORM_FAILED", "The owner could not open the action form");
  const form = actionFormSchema.parse(opened.data);
  return {
    ...located, codeHash: action.codeHash, name: action.name, affects,
    declaration: objectActionDeclaration(action, new Map(form.fields.map(field => [field.key, field.label]))),
  };
}

/**
 * The static operation a customer Action declares, from its stored definition alone: one text value per parameter
 * (excluding the bound key parameter when targeted, or keeping every parameter when `target` is null), JSON text for a
 * non-text type, none required (the owner's form marks none). Nothing in it depends on an object, a caller's grants or
 * the code; the owner judges the values when they are submitted.
 */
export function objectActionDeclaration(
  action: Pick<StoredObjectAction, "id" | "function" | "target" | "maxFileBytes">,
  fieldLabels: ReadonlyMap<string, string> = new Map(),
): PanelOperationDeclaration {
  const parameters = action.target === null
    ? action.function.parameters
    : action.function.parameters.filter(parameter => parameter.name !== action.target!.keyParameter);
  const fileParameters = parameters.filter(parameter => parameter.type === FILE_PARAMETER_TYPE);
  let uploads: [PanelUploadDeclaration, ...PanelUploadDeclaration[]] | undefined;
  if (fileParameters.length > 0) {
    if (action.maxFileBytes === undefined) {
      throw new HttpError(502, "The action owner did not declare maxFileBytes for file parameters", "OWNER_RESPONSE_INVALID");
    }
    const maxBytes = action.maxFileBytes;
    const list = fileParameters.map(parameter => ({
      input: panelUploadPointer(["values", parameter.name]),
      maxBytes,
    }));
    uploads = [list[0]!, ...list.slice(1)];
  }
  return {
    id: action.id,
    kind: "action",
    effect: "write",
    target: action.target === null ? { source: "none" } : { source: "input", input: OBJECT_ACTION_TARGET },
    batch: false,
    ...(uploads && { uploads }),
    inputSchema: {
      type: "object",
      properties: {
        values: {
          type: "object",
          properties: Object.fromEntries(parameters.map(parameter => [parameter.name, parameter.type === FILE_PARAMETER_TYPE
            ? {
                anyOf: [panelFileInputJsonSchema, { type: "null" }],
                title: fieldLabels.get(parameter.name) ?? parameter.name,
                ...(parameter.description ? { description: parameter.description } : {}),
              }
            : {
                type: "string",
                title: fieldLabels.get(parameter.name) ?? parameter.name,
                ...(parameter.description ? { description: parameter.description } : {}),
                ...(TEXT_PARAMETER_TYPES.has(parameter.type) ? {} : { contentMediaType: "application/json" }),
              }])),
          additionalProperties: false,
        },
      },
      required: ["values"],
      additionalProperties: false,
    },
  };
}

export function describeObjectAction(resolved: Pick<ResolvedObjectAction, "declaration" | "name">) {
  return describePanelOperationFromDeclaration(resolved.declaration, {
    handlerRef: ACTIONS_EXECUTE,
    label: resolved.name,
    resultSchema: objectActionResultJsonSchema,
  });
}

function isUploadedFile(value: unknown): value is PanelUploadedFile {
  return isPlainRecord(value)
    && typeof value.name === "string"
    && typeof value.mime === "string"
    && typeof value.size === "number"
    && Buffer.isBuffer(value.bytes);
}

async function execute(
  host: Host,
  resolved: ResolvedObjectAction,
  values: Record<string, unknown>,
): Promise<SinglePanelOperationOutcome> {
  const fileParams = new Set(
    (resolved.declaration.uploads ?? []).map(upload => panelUploadInputTokens(upload.input)[1]!),
  );
  const formValues: Record<string, string> = {};
  const stagedFiles: Array<{ name: string; file: PanelUploadedFile }> = [];
  for (const [key, value] of Object.entries(values)) {
    if (fileParams.has(key)) {
      if (isUploadedFile(value)) {
        formValues[key] = JSON.stringify({ name: value.name, size: value.size, mime: value.mime });
        stagedFiles.push({ name: key, file: value });
      } else {
        formValues[key] = "";
      }
    } else if (typeof value === "string") {
      formValues[key] = value;
    }
  }
  const checked = await actionForm(host, resolved, formValues);
  if (!checked.success) return ownerWriteFailure(checked, "ACTION_EXECUTE_FAILED", "The owner could not check the values");
  const form = actionFormSchema.parse(checked.data);
  if (form.errors.length)
    return { kind: "refusal", code: "ACTION_INPUT_INVALID", message: form.errors[0].message, errors: form.errors };
  if (form.parameters === null)
    return { kind: "failure", code: "ACTION_EXECUTE_FAILED", message: "The owner returned no parameters for valid values" };
  const body = new FormData();
  body.set("id", resolved.actionId);
  body.set("param", JSON.stringify(form.parameters));
  if (stagedFiles.length > 0) {
    const fileMap: Record<string, number> = {};
    stagedFiles.forEach(({ name, file }, index) => {
      fileMap[name] = index;
      body.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.name);
    });
    body.set("fileMap", JSON.stringify(fileMap));
  }
  const response = await host.request(`${DATA_QUERY_GATEWAY}/action/execute`, { method: "POST", body });
  // 403 and 422 (a preview's Action never runs) carry the owner's own refusal envelope, shown as it answered.
  if (!response.ok && response.status !== 403 && response.status !== 422)
    throw new HttpError(response.status, "Owner request failed: /action/execute", "OWNER_UNAVAILABLE");
  const envelope = ownerEnvelopeSchema.parse(await response.json());
  if (!envelope.success) return ownerWriteFailure(envelope, "ACTION_EXECUTE_FAILED", "The owner could not execute the action");
  const executed = executedSchema.parse(envelope.data);
  if (resolved.object === null) {
    return {
      kind: "success",
      data: { result: executed.result, affects: executed.affects },
      affected: { objects: [], objectTypes: [...new Set(executed.affects)] },
    };
  }
  const { objectType, primaryKey } = resolved.object;
  return {
    kind: "success",
    data: { result: executed.result, affects: executed.affects },
    affected: affected(objectType, primaryKey, [...new Set([objectType, ...executed.affects])]),
  };
}

type TargetedObjectActionOperation = Extract<PanelWriteServerOperation, { kind: "action"; batch: false; targetInput: string }>;
type UntargetedObjectActionOperation = Extract<PanelWriteServerOperation, { kind: "action"; batch: false; targetInput?: undefined }>;
type ObjectActionOperationFor<T extends ResolvedObjectAction> =
  T extends ResolvedTargetedObjectAction
    ? TargetedObjectActionOperation
    : T extends ResolvedUntargetedObjectAction
      ? UntargetedObjectActionOperation
      : TargetedObjectActionOperation | UntargetedObjectActionOperation;

export function objectActionOperation<T extends ResolvedObjectAction>(resolved: T): ObjectActionOperationFor<T> {
  const values = resolved.declaration.inputSchema.properties as { values: { properties: Record<string, unknown> } };
  const fileParams = new Set(
    (resolved.declaration.uploads ?? []).map(upload => panelUploadInputTokens(upload.input)[1]!),
  );
  const valueShape = Object.fromEntries(
    Object.keys(values.values.properties).map(name => [
      name,
      fileParams.has(name) ? z.union([panelFileInputSchema, z.null()]).optional() : z.string().optional(),
    ]),
  );
  const inputSchema = z.object({ values: z.object(valueShape).strict() }).strict();
  const uploads = resolved.declaration.uploads;
  if (resolved.object === null) {
    const operation = {
      handlerRef: ACTIONS_EXECUTE,
      binding: { kind: "Action", id: resolved.actionId },
      kind: "action",
      effect: "write",
      batch: false,
      ...(uploads && { uploads }),
      targetSchema: z.null(),
      inputSchema,
      resultSchema: objectActionResultSchema,
      execute: (host: PanelOperationHost, _target: null, input: Record<string, unknown>) =>
        execute(host, resolved, (input as { values: Record<string, unknown> }).values),
    } satisfies UntargetedObjectActionOperation;
    return operation as unknown as ObjectActionOperationFor<T>;
  }
  const { objectType, primaryKey } = resolved.object;
  const operation = {
    handlerRef: ACTIONS_EXECUTE,
    binding: { kind: "Action", id: resolved.actionId },
    kind: "action",
    effect: "write",
    batch: false,
    ...(uploads && { uploads }),
    targetType: objectType,
    targetInput: OBJECT_ACTION_TARGET,
    targetSchema: z.object({
      kind: z.literal("object"), objectType: z.literal(objectType), primaryKey: z.literal(primaryKey),
    }).strict(),
    inputSchema,
    resultSchema: objectActionResultSchema,
    // The object's name as the confirming person reads it; the customer ontology owner answers a refusal or a missing one.
    async targetLabel(host: PanelOperationHost) {
      const result = await readCustomerRecord(host.initiator.owner, host.initiator.credentials, objectType, primaryKey);
      if (!result.ok) throw result.error;
      return result.record.label;
    },
    execute: (host: PanelOperationHost, _target: { kind: "object"; objectType: string; primaryKey: string }, input: Record<string, unknown>) =>
      execute(host, resolved, (input as { values: Record<string, unknown> }).values),
  } satisfies TargetedObjectActionOperation;
  return operation as unknown as ObjectActionOperationFor<T>;
}
