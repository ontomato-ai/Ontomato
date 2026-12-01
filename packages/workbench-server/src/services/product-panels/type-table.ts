import type { PanelMember } from "@ontomato/contracts/panel-manifest";
import { formatOperationTargetTypes, projectionOperationTargetMatches } from "@ontomato/contracts/panel-projection";
import { customerOntologyReads, customerRelationReads, platformObjectTypes, platformReadResultShapes } from "@ontomato/contracts/platform-object-types";
import { platformTypeTableResponseSchema, type PlatformTypeTableOperation } from "@ontomato/contracts/platform-type-table";
import { retiredProductReadResultGuidance, type ProductProjectionInput } from "@ontomato/contracts/product-panels";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { createActionReadAdapter } from "../action/panel-reads";
import { createOntologyModelReadAdapter } from "../ontology-model/model-reads";
import { HttpError } from "../../utils/errors";
import { cachedZodToJsonSchema } from "../../utils/zod-json-schema";
import type { ProductOwner } from "../product-governance/service-authentication";
import { registeredPanelOperation } from "./server-operations";
import { allowsOperationDraft, boundProjectionOperations } from "./operation-bindings";

async function customerTypeCatalogue(owner: ProductOwner, viewer: AssistantCredentials):
  Promise<{ names: string[] } | { unavailable: { reason: string } }> {
  try {
    return { names: await createOntologyModelReadAdapter(owner, viewer).objectTypeNames() };
  } catch (error) {
    if (!(error instanceof HttpError && (error.status === 401 || error.status === 403))) throw error;
    return { unavailable: { reason: error.message || `The customer type catalogue returned HTTP ${error.status}` } };
  }
}

export function platformTypeEntries() {
  return new Map(Object.entries(platformObjectTypes).map(([id, { operations, ...entry }]) => [
    id, {
      ...entry,
      operations: operations?.flatMap(operationId => {
        const operation = registeredPanelOperation(operationId);
        return operation ? [operation.declaration] : [];
      }),
    },
  ]));
}

export async function readPanelTypeTable(owner: ProductOwner, viewer: AssistantCredentials) {
  const objectTypes = platformTypeEntries();
  const [catalogue, { actions, unavailableActions }] = await Promise.all([
    customerTypeCatalogue(owner, viewer),
    createActionReadAdapter(owner, viewer).objectActions(),
  ]);
  if ("names" in catalogue) {
    for (const primaryKey of catalogue.names) {
      if (!objectTypes.has(primaryKey)) objectTypes.set(primaryKey, { reads: customerOntologyReads, operations: undefined });
    }
  }
  const untargetedOperations: PlatformTypeTableOperation[] = [];
  for (const { className, declaration, affects } of actions) {
    if (className === null) {
      untargetedOperations.push({
        ...declaration,
        ...(affects && affects.length > 0 && { affects }),
      });
      continue;
    }
    const entry = objectTypes.get(className);
    if (entry) (entry.operations ??= []).push(declaration);
    else objectTypes.set(className, { reads: undefined, operations: [declaration] });
  }
  const resultShapes = new Map<string, import("@ontomato/contracts/panel-read-results").PanelReadResultShape>();
  for (const read of Object.values(customerRelationReads)) {
    const shape = platformReadResultShapes.get(read.result);
    if (shape) resultShapes.set(shape.id, shape);
  }
  for (const [typeId, entry] of objectTypes) {
    for (const [method, read] of Object.entries(entry.reads ?? {})) {
      if (resultShapes.has(read.result)) continue;
      const shape = platformReadResultShapes.get(read.result);
      if (!shape) throw new HttpError(500, `Read result '${read.result}' for ${typeId}.${method} has no owner-declared shape`, "PANEL_READ_RESULT_UNDECLARED");
      resultShapes.set(read.result, shape);
    }
  }
  const resultSchemas = Object.fromEntries([...resultShapes].map(([id, shape]) => [id, {
    ...cachedZodToJsonSchema(shape.schema, { effectStrategy: "input" }),
    description: shape.meaning,
    ...(shape.replaces?.length && { "x-ontomato-replaces": [...shape.replaces] }),
  }]));
  return platformTypeTableResponseSchema.parse({
    objectTypes: Object.fromEntries(objectTypes),
    ...(untargetedOperations.length > 0 && { operations: untargetedOperations }),
    resultSchemas,
    retiredResultGuidance: retiredProductReadResultGuidance,
    ...(unavailableActions.length > 0 && { unavailableActions }),
    ...("unavailable" in catalogue && { customerTypesUnavailable: catalogue.unavailable }),
  });
}

function operationTargetCheck(loadActions?: () => ReturnType<ReturnType<typeof createActionReadAdapter>["objectActions"]>) {
  let objectActions: ReturnType<ReturnType<typeof createActionReadAdapter>["objectActions"]> | undefined;
  return async (projection: Pick<ProductProjectionInput, "inputs" | "operations" | "data">, wiring?: Pick<PanelMember, "inputs" | "readOperationInputs" | "operationDrafts">) => {
    for (const { name, binding, owner: platform } of boundProjectionOperations(projection)) {
      const ref = binding.operation;
      if (ref.kind === "Action" && !loadActions) return `operation '${name}' requires a domain action`;
      const catalog = ref.kind === "Action"
        ? await (objectActions ??= loadActions!()) : undefined;
      const operation = catalog ? catalog.actions.find(action => action.declaration.id === ref.id) : platform;
      if (!operation) {
        const unavailable = catalog?.unavailableActions.find(action => action.id === ref.id);
        return `operation '${name}' refers to unavailable owner operation '${ref.id}'${unavailable ? `: ${unavailable.reason}` : ""}`;
      }
      const type = "className" in operation ? (operation.className ?? undefined) : operation.targetType;
      const { target } = binding;
      if (!projectionOperationTargetMatches(projection, binding, operation.declaration, type)) {
        const expectedType = formatOperationTargetTypes(type, operation.declaration.targetTypes);
        return expectedType
          ? `operation '${name}' takes a target of type '${expectedType}'`
          : `operation '${name}' takes no target`;
      }
      const allowsCreateDraftSlot = platform?.handler.kind === "form.save"
        && platform.handler.create === true
        && (wiring ? Boolean(wiring.operationDrafts?.[name]?.slot) : Object.keys(projection.data).length === 0);
      if (!target && platform?.handler.kind === "form.save" && !allowsOperationDraft(projection, platform.handler) && !allowsCreateDraftSlot)
        return `operation '${name}' needs an edit target or the owner's create form`;
      if (wiring && target && "input" in target && !Object.hasOwn(wiring.inputs ?? {}, target.input))
        return `operation '${name}' expects input '${target.input}', but it is not connected`;
      if (wiring) {
        for (const [param, source] of Object.entries(binding.params ?? {})) {
          if ("input" in source && !Object.hasOwn(wiring.inputs ?? {}, source.input)) {
            return `operation '${name}' param '${param}' expects input '${source.input}', but it is not connected`;
          }
        }
      }
      if (wiring && platform?.handler.effect === "read" && platform.handler.target.source === "draft" &&
        !wiring.readOperationInputs?.[name]?.draft)
        return `operation '${name}' must declare a form member in readOperationInputs.${name}.draft.slot`;
    }
  };
}

export function panelOperationTargetCheck(owner: ProductOwner, viewer: AssistantCredentials) {
  return operationTargetCheck(() => createActionReadAdapter(owner, viewer).objectActions());
}

export function builtinPanelOperationTargetCheck() {
  return operationTargetCheck();
}
