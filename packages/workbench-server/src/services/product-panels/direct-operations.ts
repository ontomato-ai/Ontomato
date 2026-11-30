import { z } from "zod";
import { ACTION } from "@ontomato/contracts/platform-object-types";
import { panelWriteOperationSnapshotSchema, type PanelCandidateOperationRef } from "@ontomato/contracts/panel-agent";
import { PREVIEW_WRITE_FORBIDDEN, PREVIEW_WRITE_MESSAGE } from "@ontomato/contracts/execution-context";
import {
  matchesObjectType, panelObjectRefSchema, panelOperationId, panelOperationUnavailableSchema,
  panelPortAccepts, panelStateInputType, type PanelMember, type PanelMemberPath,
} from "@ontomato/contracts/panel-manifest";
import type { PanelOwnerOperationDescriptor } from "@ontomato/contracts/panel-operations";
import {
  declaredCustomerFormSaveName, formatOperationTargetTypes, operationAcceptsTargetType,
  projectionOperationTargetMatches,
} from "@ontomato/contracts/panel-projection";
import type { ApplicationPanelUse, ProductPanel, ProductProjection } from "@ontomato/contracts/product-panels";
import { tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import {
  describeObjectAction, objectActionDeclaration, objectActionOperation, resolveObjectAction,
  storedObjectActionSchema, type ObjectActionSelection,
} from "../action/object-actions";
import type { ProductOwner } from "../product-governance/service-authentication";
import { sha256Canonical } from "../app-builder/source-codec";
import { requireDirectPanelMember } from "./current";
import { resolvePinnedInputs } from "./input-wiring";
import type { JavaPanelReadResult } from "./java-panel-reads";
import { resolvePanelMemberPath, type ResolvedPanelPathStep } from "./member-path";
import {
  bindingRefusal, placedObject, planAvailability, readDirect, resolvePinnedBoundParams, rowParamBinding,
  rowTargetBinding, type AvailabilityCall,
} from "./operation-availability";
import { allowsOperationDraft, boundProjectionOperations, isCreateFormRead, type BoundProjectionOperation } from "./operation-bindings";
import { operationHost } from "./operation-host";
import type { RegisteredDataReadItem } from "./registered-data-read";
import {
  describeServerOperation, type PanelOperationActor, type PanelOperationFactsContext, type PanelOperationTarget,
  type PanelRecordTarget, type PanelServerOperation, type PanelWriteServerOperation,
} from "./server-operations";

export type PlacedOperationTarget = PanelOperationTarget | { kind: "list"; objects?: PanelRecordTarget[] } | null;
type Selection = (port?: string) => PanelOperationTarget | null | undefined;
interface Placement {
  panel: Pick<ProductPanel, "manifest"> & { id?: string };
  projection: ProductProjection;
  member: PanelMember;
  slot: string;
  nested?: { memberPath: PanelMemberPath; publisherPanelId?: string };
}

export interface DeclaredDirectOperationOptions {
  mode?: "describe" | "prepare" | "dispatch" | "read";
  framePanelId?: string;
  isFrameRoot?: boolean;
}

function unavailable(id: string): never {
  throw new HttpError(422, `The panel member does not declare operation '${id}'`, "OPERATION_UNAVAILABLE");
}

function requirePinnedObject(fixed: PlacedOperationTarget | undefined, supplied: PanelOperationTarget | null | undefined) {
  if (fixed?.kind === "object" && supplied?.kind === "object" &&
    (fixed.objectType !== supplied.objectType || fixed.primaryKey !== supplied.primaryKey))
    throw new HttpError(400, "Operation target does not match this panel member", "TARGET_ID_MISMATCH");
}

function resolveTarget(
  placement: Placement,
  bound: BoundProjectionOperation,
  selection: Selection,
  pinnedInputs: ReadonlyMap<string, unknown>,
  locale?: string,
) {
  const { panel, projection, member, slot } = placement;
  const { binding, owner } = bound;
  const { operation, target } = binding;
  const problem = { operation: operation.id, member: slot };
  if (owner && !projectionOperationTargetMatches(projection, binding, owner.declaration, owner.targetType))
    throw new HttpError(422, `Operation '${bound.name}' has an incompatible target on member '${slot}'`, "PANEL_OPERATION_TARGET_MISMATCH");
  if (target && "literal" in target) {
    const fixed = placedObject(target.literal);
    requirePinnedObject(fixed, selection());
    return { descriptor: { source: "literal" as const, literal: target.literal }, fixed, selected: fixed };
  }
  if (!target) return { descriptor: { source: "none" as const }, fixed: undefined, selected: null };

  if ("row" in target || "rowField" in target) {
    const supplied = selection();
    if (owner && supplied?.kind === "object"
      && !operationAcceptsTargetType(supplied.objectType, owner.targetType, owner.declaration.targetTypes)) {
      throw new HttpError(400, "Operation target does not match this panel member", "TARGET_ID_MISMATCH");
    }
    return { descriptor: { source: "row" as const }, fixed: undefined, selected: supplied };
  }

  const { input } = target;
  const wire = member.inputs?.[input];
  const port = projection.inputs[input];
  if (!wire) {
    throw new HttpError(
      422,
      tForLocale(locale, "panels.operation.targetInputUnbound", { ...problem, input }),
      "PANEL_OPERATION_TARGET_UNBOUND",
    );
  }
  const offered = "state" in wire ? panelStateInputType(wire, panel.manifest.state[wire.state].type) : undefined;
  if ((port?.kind !== "object" && port?.kind !== "object-union" && port?.kind !== "list") ||
    ("state" in wire && (offered === undefined || !panelPortAccepts(port, offered)))) {
    const expectedType = owner ? formatOperationTargetTypes(owner.targetType, owner.declaration.targetTypes) : undefined;
    const message = expectedType
      ? tForLocale(locale, "panels.operation.targetInputMismatch", { ...problem, input, objectType: expectedType })
      : `Operation '${bound.name}' has an incompatible object input '${input}' on member '${slot}'`;
    throw new HttpError(422, message, "PANEL_OPERATION_TARGET_MISMATCH");
  }
  const hasPinned = pinnedInputs.has(input);
  const pinnedValue = hasPinned ? pinnedInputs.get(input) : undefined;
  const fixed: PlacedOperationTarget | undefined = port.kind === "list"
    ? {
        kind: "list",
        objects: !hasPinned
          ? undefined
          : pinnedValue == null ? [] : panelObjectRefSchema.array().parse(pinnedValue).map(placedObject),
      }
    : !hasPinned
      ? undefined
      : pinnedValue == null ? null : placedObject(panelObjectRefSchema.parse(pinnedValue));
  const supplied = selection(input);
  requirePinnedObject(fixed, supplied);
  const selected = fixed === undefined ? supplied : fixed;
  if ((port.kind === "object" || port.kind === "object-union") && selected?.kind === "object") {
    const portMatches = (port.kind === "object" && port.objectType === "@any") || matchesObjectType(port, selected.objectType);
    const ownerMatches = !owner || operationAcceptsTargetType(selected.objectType, owner.targetType, owner.declaration.targetTypes);
    if (!portMatches || !ownerMatches)
      throw new HttpError(400, "Operation target does not match this panel member", "TARGET_ID_MISMATCH");
  }
  return { descriptor: { source: "input" as const, input }, fixed, selected };
}

async function admitBoundOperation(
  actor: PanelOperationActor,
  placement: Placement,
  bound: BoundProjectionOperation,
  selection: Selection,
  pinnedInputs: ReadonlyMap<string, unknown> = new Map(),
) {
  const { projection } = placement;
  const { binding } = bound;
  if (binding.operation.kind === "Action") {
    const admitted = admitActionBinding(placement, bound, selection, pinnedInputs, actor.credentials.locale);
    if (!admitted) return undefined;
    const { target, selected, action } = admitted;
    const resolved = await resolveObjectAction(operationHost(actor), action);
    const handler: PanelWriteServerOperation = objectActionOperation(resolved);
    if (selected) {
      return {
        effect: "write" as const,
        handler,
        describe: () => ({ ...describeObjectAction(resolved), target }),
        action: { actionId: resolved.actionId, codeHash: resolved.codeHash, object: resolved.object! },
        fixedTarget: selected,
        selected,
      };
    }
    const createFormTypes = Object.values(projection.data).flatMap(datum =>
      isCreateFormRead(datum.source, datum.read) && "type" in datum.source ? [datum.source.type.id] : []);
    const affects = [...new Set([...resolved.affects, ...createFormTypes])];
    return {
      effect: "write" as const,
      handler,
      describe: () => ({ ...describeObjectAction(resolved), target }),
      action: {
        actionId: resolved.actionId,
        codeHash: resolved.codeHash,
        ...(affects.length > 0 && { affects }),
      },
      fixedTarget: null,
      selected: null,
    };
  }
  const admitted = admitPlatformOperation(placement, bound, selection, pinnedInputs, actor.credentials.locale);
  if (admitted) return {
    ...admitted,
    describe: (
      inputSchema?: PanelOwnerOperationDescriptor["inputSchema"],
      uploads?: PanelOwnerOperationDescriptor["uploads"],
    ) => describeServerOperation(admitted.handler, actor.credentials.locale, placement.slot, admitted.descriptor, inputSchema, uploads),
  };
}

function admitActionBinding(
  placement: Placement, bound: BoundProjectionOperation, selection: Selection,
  pinnedInputs: ReadonlyMap<string, unknown>, locale?: string,
) {
  const { descriptor, selected } = resolveTarget(placement, bound, selection, pinnedInputs, locale);
  if (selected?.kind === "object") {
    const { objectType, primaryKey } = selected;
    return { target: descriptor, selected, action: { actionId: bound.binding.operation.id, object: { objectType, primaryKey } } };
  }
  if (!bound.binding.target) return { target: descriptor, selected: null, action: { actionId: bound.binding.operation.id } };
}

function skipDescriptionAdmission(error: unknown) {
  return error instanceof HttpError && error.code !== "PANEL_OPERATION_DRAFT_UNBOUND";
}

function admitPlatformOperation(
  placement: Placement,
  bound: BoundProjectionOperation,
  selection: Selection,
  pinnedInputs: ReadonlyMap<string, unknown>,
  locale?: string,
) {
  const { slot, projection } = placement;
  const { binding, owner } = bound;
  const { descriptor, fixed, selected } = resolveTarget(placement, bound, selection, pinnedInputs, locale);
  if (!owner) throw new HttpError(422, `Operation '${binding.operation.id}' has no server owner client`, "OPERATION_UNAVAILABLE");
  const { handler } = owner;
  if (handler.effect === "read") {
    if (handler.target.source === "draft") {
      const draftSlot = placement.member.readOperationInputs?.[bound.name]?.draft?.slot;
      if (!draftSlot || !Object.hasOwn(placement.panel.manifest.members, draftSlot)) {
        throw new HttpError(422, `Member '${slot}', operation '${bound.name}' must declare a form member in readOperationInputs.${bound.name}.draft.slot`, "PANEL_OPERATION_DRAFT_UNBOUND");
      }
      return {
        effect: "read" as const, handler, fixedTarget: undefined, selected: undefined,
        descriptor: { source: "draft" as const, slot: draftSlot },
      };
    }
    if (handler.target.source === "input" && descriptor.source !== "row" && selected?.kind !== "object") return undefined;
    return {
      effect: "read" as const, handler, fixedTarget: fixed, selected,
      descriptor,
    };
  }
  const writeDraftSlot = placement.member.operationDrafts?.[bound.name]?.slot;
  if (writeDraftSlot && !Object.hasOwn(placement.panel.manifest.members, writeDraftSlot)) {
    throw new HttpError(422, `Member '${slot}', operation '${bound.name}' references undeclared form member '${writeDraftSlot}'`, "PANEL_OPERATION_DRAFT_UNBOUND");
  }
  const draft = handler.kind === "form.save" && selected?.kind !== "object";
  if (draft && !allowsOperationDraft(projection, handler) && !(handler.create === true && writeDraftSlot)) return undefined;
  return {
    effect: "write" as const,
    handler,
    descriptor: draft ? { source: "draft" as const, slot: writeDraftSlot ?? slot } : descriptor,
    selected,
    fixedTarget: draft ? { kind: "draft" as const } : fixed,
  };
}

const actionDescriptionFields = storedObjectActionSchema.pick({ id: true, name: true, target: true, maxFileBytes: true, function: true });
const actionDescriptionResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), payload: storedObjectActionSchema }),
  z.object({ status: z.literal("forbidden"), code: z.string().nullish(), error: z.string(), payload: actionDescriptionFields.optional() }),
  z.object({ status: z.literal("error"), code: z.string().nullish(), error: z.string() }),
]);

/** The one caller-scoped owner read that describes a group of object actions in execution order. */
export function actionDefinitionsRead(descriptions: readonly ActionDescription[]): RegisteredDataReadItem {
  return { call: { type: ACTION, name: "executionDefinitions", parameters: { actions: descriptions.map(({ action: { actionId, object } }) => ({
    primaryKey: actionId,
    ...(object && { object: { className: object.objectType, primaryKey: object.primaryKey } }),
  })) } } };
}

/** Present the positional owner answers of `actionDefinitionsRead`; out-of-scope actions stay visible but disabled. */
export function presentActionDefinitions(payload: unknown, descriptions: readonly ActionDescription[]) {
  const entries = new Map<string, PanelOwnerOperationDescriptor>();
  const definitions = z.array(actionDescriptionResult).length(descriptions.length).parse(payload);
  for (const [index, definition] of definitions.entries()) {
    if (definition.status === "error") continue;
    const stored = definition.payload;
    if (!stored || (definition.status === "forbidden" && definition.code !== "ACTION_TARGET_OUT_OF_SCOPE")) continue;
    const { name, target, action } = descriptions[index];
    if (stored.id !== action.actionId || (action.object ? stored.target?.className !== action.object.objectType : stored.target !== null))
      throw new HttpError(502, "The execution definition does not match the admitted action and target", "PANEL_READ_OWNER_RESPONSE_INVALID");
    entries.set(name, {
      ...describeObjectAction({ name: stored.name, declaration: objectActionDeclaration(stored) }),
      target,
      ...(definition.status === "forbidden" && { unavailable: panelOperationUnavailableSchema.parse({ reason: definition.error }) }),
    });
  }
  return entries;
}

export function factsContext({ owner, credentials }: PanelOperationActor): PanelOperationFactsContext {
  return { owner, credentials, locale: credentials.locale };
}

function inputFormReads(
  form: PanelServerOperation["inputForm"],
  target: PlacedOperationTarget | null | undefined,
): readonly RegisteredDataReadItem[] {
  if (!form) return [];
  if (form.reads.length) return form.reads;
  if (form.readsForTarget && target?.kind === "object") return form.readsForTarget(target);
  return [];
}

/** An operation's description with the facts it needs: its availability for the calls and its input form. */
export async function planDescription(
  context: PanelOperationFactsContext, handler: PanelServerOperation, calls: readonly AvailabilityCall[] | undefined,
  describe: (inputSchema?: PanelOwnerOperationDescriptor["inputSchema"]) =>
    PanelOwnerOperationDescriptor | Promise<PanelOwnerOperationDescriptor>,
) {
  const availability = handler.availability && calls
    ? await planAvailability(handler.availability, context, { from: "targets", targets: calls.map(({ target }) => target) })
    : undefined;
  const form = handler.inputForm;
  const selectedTarget = calls?.length === 1 ? calls[0]!.target : undefined;
  const formReads = inputFormReads(form, selectedTarget);
  const count = availability?.reads.length ?? 0;
  return {
    reads: [...availability?.reads ?? [], ...formReads] as readonly RegisteredDataReadItem[],
    async present(results: readonly JavaPanelReadResult[]): Promise<PanelOwnerOperationDescriptor> {
      const formResults = results.slice(count);
      const hasFormFacts = Boolean(form && formReads.length > 0);
      const descriptor = await describe(hasFormFacts ? form!.schema(formResults, context.locale) : undefined);
      const formUploads = hasFormFacts ? form!.uploads?.(formResults) : undefined;
      const withUploads = formUploads?.length ? { ...descriptor, uploads: formUploads } : descriptor;
      const refusal = availability && bindingRefusal(await availability.refuse(results.slice(0, count), calls!));
      return refusal ? { ...withUploads, unavailable: panelOperationUnavailableSchema.parse(refusal) } : withUploads;
    },
  };
}

function literalOperationInputs(placement: Placement) {
  return new Map(Object.entries(placement.member.inputs ?? {}).flatMap(([name, wire]) =>
    "literal" in wire ? [[name, wire.literal] as const] : []));
}

function operationReadSelection(inputs: Record<string, unknown>): Selection {
  return input => {
    const value = input === undefined ? undefined : inputs[input];
    if (value == null || Array.isArray(value)) return undefined;
    return placedObject(panelObjectRefSchema.parse(value));
  };
}

type OperationAdmission = Pick<NonNullable<Awaited<ReturnType<typeof admitBoundOperation>>>, "effect" | "handler" | "selected">;

/**
 * The targets a binding asks availability for in a description: the fixed or selected record (none for a targetless
 * operation), or each record of a list input. A binding that takes its target or parameters from a row is decided
 * per row instead.
 */
function availabilityCalls(
  bound: BoundProjectionOperation,
  { effect, handler, selected }: OperationAdmission,
  inputs: Record<string, unknown>,
  pinnedInputs: ReadonlyMap<string, unknown>,
): AvailabilityCall[] | undefined {
  const { binding } = bound;
  if ((!handler.availability && !handler.inputForm?.readsForTarget) || rowTargetBinding(binding) || rowParamBinding(binding)) return;
  const known = new Map([...Object.entries(inputs), ...pinnedInputs]);
  if (selected?.kind === "object" || (selected === null && binding.target === undefined))
    return [{ target: selected, params: resolvePinnedBoundParams(binding, known, selected) }];
  const { target } = binding;
  if (effect === "read" || !target || !("input" in target)) return;
  const list = pinnedInputs.has(target.input) ? pinnedInputs.get(target.input) : inputs[target.input];
  if (!Array.isArray(list) || !list.length) return;
  return list.map(item => {
    const object = placedObject(panelObjectRefSchema.parse(item));
    return { target: object, params: resolvePinnedBoundParams(binding, known, object) };
  });
}

type ActionDescription = {
  kind: "action";
  name: string;
  target: PanelOwnerOperationDescriptor["target"];
  action: ObjectActionSelection;
};

type OperationDescription = ActionDescription | {
  kind: "platform";
  name: string;
  target: PanelOwnerOperationDescriptor["target"];
  handler: PanelServerOperation;
  calls: AvailabilityCall[] | undefined;
};

function prepareActionDescription(
  placement: Placement, bound: BoundProjectionOperation, selection: Selection,
  pinnedInputs: ReadonlyMap<string, unknown>, locale?: string,
): ActionDescription[] {
  try {
    const action = admitActionBinding(placement, bound, selection, pinnedInputs, locale);
    return action ? [{ kind: "action", name: bound.name, target: action.target, action: action.action }] : [];
  } catch (error) {
    if (!skipDescriptionAdmission(error)) throw error;
    return [];
  }
}

/** Expose the same binding and availability requirements to the registered read planner. */
export function prepareOperationDescriptions(placement: Placement, inputs: Record<string, unknown>, locale?: string) {
  const pinnedInputs = literalOperationInputs(placement);
  const selection = operationReadSelection(inputs);
  return boundProjectionOperations(placement.projection).flatMap<OperationDescription>(bound => {
    if (bound.binding.operation.kind === "Action")
      return prepareActionDescription(placement, bound, selection, pinnedInputs, locale);
    let admitted;
    try {
      admitted = admitPlatformOperation(placement, bound, selection, pinnedInputs, locale);
    } catch (error) {
      if (!skipDescriptionAdmission(error)) throw error;
      return [];
    }
    return admitted ? [{
      kind: "platform", name: bound.name,
      handler: admitted.handler,
      target: admitted.descriptor,
      calls: availabilityCalls(bound, admitted, inputs, pinnedInputs),
    }] : [];
  });
}

export async function declaredDirectOperation(
  owner: ProductOwner,
  credentials: AssistantCredentials,
  use: ApplicationPanelUse | undefined,
  panel: ProductPanel,
  id: string,
  target?: PanelOperationTarget | null,
  memberPath?: PanelMemberPath,
  options: DeclaredDirectOperationOptions = {},
) {
  const separator = id.lastIndexOf(".");
  if (separator < 1) return unavailable(id);
  const name = id.slice(separator + 1);
  const slot = memberPath?.at(-1)?.member ?? id.slice(0, separator);
  if (id !== panelOperationId(memberPath?.map(segment => segment.member) ?? slot, name)) return unavailable(id);
  let placement: Placement;
  let trail: readonly ResolvedPanelPathStep[] = [];
  if (memberPath) {
    const resolved = await resolvePanelMemberPath(owner, credentials, panel, memberPath, use);
    if (resolved.kind !== "projection") return unavailable(id);
    placement = { ...resolved, slot, nested: { memberPath, publisherPanelId: resolved.panel.id } };
    trail = resolved.trail;
  } else {
    placement = { ...await requireDirectPanelMember(owner, credentials, panel, slot), panel, slot };
  }
  return resolvePlacedOperation({ owner, credentials }, placement, { id, name, target, use, trail, isFrameRoot: options.isFrameRoot });
}

async function resolveCandidatePlacement(
  { owner, credentials }: PanelOperationActor, { source, memberPath }: PanelCandidateOperationRef,
) {
  if (source.kind === "candidate") {
    const { resolvePanelCandidateMember } = await import("../workspaces/panel-candidate");
    const placement = await resolvePanelCandidateMember(owner, credentials, source.workspace, memberPath);
    return { placement, source, workspaceId: source.workspace.id, rootPanelId: null };
  }
  const { resolveApplicationPreviewMember } = await import("../app-builder/preview-service");
  const placement = await resolveApplicationPreviewMember(owner, credentials, source.app.id, source.app, memberPath, { exactSource: true });
  const { id, ref, entryId, workspaceId, rootPanelId } = placement.appPreview;
  return { placement, source: { kind: "app-candidate" as const, app: { id, ref, entryId } }, workspaceId, rootPanelId };
}

export async function declaredCandidateOperation(
  actor: PanelOperationActor, ref: PanelCandidateOperationRef, target?: PanelOperationTarget | null,
) {
  const { placement, source, workspaceId, rootPanelId } = await resolveCandidatePlacement(actor, ref);
  const { memberPath, operationId: name } = ref;
  const { trail, panel, member, projection } = placement;
  const current = await resolvePlacedOperation(actor, {
    panel, member, projection, slot: memberPath.at(-1)!.member,
    nested: { memberPath, ...("id" in panel && { publisherPanelId: panel.id }) },
  }, { id: panelOperationId(memberPath.map(segment => segment.member), name), name, target, trail, candidate: true });
  return { ...current, rootPanelId, source, workspaceId };
}

async function resolvePlacedOperation(
  { owner, credentials }: PanelOperationActor, placement: Placement,
  { id, name, target, use, trail, isFrameRoot, candidate }: {
    id: string;
    name: string;
    target?: PanelOperationTarget | null;
    use?: ApplicationPanelUse;
    trail: readonly ResolvedPanelPathStep[];
    isFrameRoot?: boolean;
    candidate?: true;
  },
) {
  const bound = boundProjectionOperations(placement.projection).find(entry => entry.name === name);
  if (!bound) return unavailable(id);
  if (candidate && (bound.owner?.handler.effect !== "write" || bound.owner.handler.candidatePreview !== true))
    throw new HttpError(422, PREVIEW_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN);

  const pinnedInputs = resolvePinnedInputs(use, trail, placement.member, isFrameRoot === true);
  const boundParams = resolvePinnedBoundParams(bound.binding, pinnedInputs, target);
  const admitted = await admitBoundOperation({ owner, credentials }, placement, bound, () => target, pinnedInputs);
  if (!admitted) throw new HttpError(400, `Select an eligible target for operation '${id}'`, "PANEL_SELECTION_REQUIRED");
  const { describe, action, ...current } = admitted;
  const form = current.handler.inputForm;
  const formReads = inputFormReads(form, target ?? current.selected);
  const formResults = formReads.length
    ? (await readDirect(factsContext({ owner, credentials }), [{ reads: formReads }]))[0]!
    : undefined;
  const descriptor = await describe(
    form && formResults ? form.schema(formResults, credentials.locale) : undefined,
    form && formResults ? form.uploads?.(formResults) : undefined,
  );
  if (current.effect === "read") return { ...current, descriptor, boundParams };
  const operation = panelWriteOperationSnapshotSchema.parse({
    ...descriptor, ...placement.nested, id, slot: placement.slot, ...(action && { action }),
  });
  const creating = descriptor.target.source === "none";
  const formDatum = creating ? "createForm" : "form";
  const isCustomerFormSave = current.handler.kind === "action"
    && placement.projection.data[formDatum]?.read === formDatum
    && declaredCustomerFormSaveName(placement.projection.operations, creating) === name;
  return {
    ...current,
    descriptor,
    operation,
    isFormSave: current.handler.kind === "form.save" || isCustomerFormSave,
    acceptsDraftSecretFields: current.handler.kind === "form.save" ||
      placement.member.operationDrafts?.[name] !== undefined ||
      Object.values(placement.projection.data).some(datum => datum.read === "form" || datum.read === "createForm"),
    boundParams,
    ...(candidate && { bindingDigest: sha256Canonical({
      path: trail.map(({ childPanel, member }) => ({ id: childPanel.id, target: member.target, inputs: member.inputs })),
      member: { target: placement.member.target, inputs: placement.member.inputs },
      binding: bound.binding,
      boundParams,
      boundParamNames: Object.keys(boundParams).sort(),
      fixedTarget: current.fixedTarget,
    }) }),
    ...(bound.binding.params ? { bindingParams: bound.binding.params } : {}),
    use,
    projection: { id: placement.projection.id, binding: current.handler.binding },
    projectionDefinition: placement.projection,
  };
}
