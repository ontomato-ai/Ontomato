import { z } from "zod";
import { sdkGenericPanelReadResultShapes } from "./panel-operations";
import type { PanelReadResultShape } from "./panel-read-results";
import {
  ACTION, ADD_MODEL_ENTRY, AGENT_DEFINITION, APPLICATION, APPLICATION_CREATE_DRAFT,
  APPLICATION_PUBLISH_BUILDER_SOURCE, APPLICATION_UPDATE_BUILDER_META, ATTRIBUTE,
  CREATE_EXTERNAL_MCP_SERVICE, CREATE_TRIGGER, DEFINITION, FUNCTION, METRIC_VIEW, OBJECT_TYPE, ORG_GRANT,
  ORG_POSITION, ORG_UNIT, PERMISSION_POLICY, PRODUCT_PANEL, PRODUCT_PROJECTION, RELATIONSHIP, ROLE,
  SAVE_DATA_ADAPTER_ROUTING, SAVE_OBJECT_DETAIL_PANEL, SDK_COMPONENT, SKILL, START_AUTOTEST_RUN, TRIGGER, USER, WORKFLOW,
} from "./platform-object-identifiers";
import {
  publicReadSignature, type OwnerObjectDeclaration, type OwnerReadDeclaration,
  type PlatformObjectTypeDeclaration, type PlatformReadDeclaration,
} from "./platform-read-declarations";
import { triggerTypes } from "./read-owners/scheduling";
import { mcpTypes } from "./read-owners/mcp";
import { auditAndSettingsTypes, dataAdapterConfigTypes, modelSettingsTypes } from "./read-owners/administration";
import {
  customerObjectReadContributions, customerRelationReadContributions, ontologyModelTypes,
  ontologyCatalogueTypes,
} from "./read-owners/ontology";
import { metricAndDashboardTypes } from "./read-owners/metrics";
import { actionAndWorkflowTypes } from "./read-owners/actions";
import { skillTypes } from "./read-owners/skills";
import { businessKnowledgeAndDefinitionTypes } from "./read-owners/knowledge";
import { governanceTypes } from "./read-owners/governance";
import { productCatalogueTypes } from "./read-owners/products";
import { agentDefinitionTypes, agentSessionTypes } from "./read-owners/assistant";
import { feedbackRecordTypes, diagnosisTypes } from "./read-owners/diagnosis";
import { workspaceTypes } from "./read-owners/workspace";
export * from "./platform-object-identifiers";
export type { PanelReadParameterId, PanelReadResultId, PanelReadOutputType, PlatformReadDeclaration, PlatformObjectTypeDeclaration } from "./platform-read-declarations";

type ReadContributions = Readonly<Record<string, OwnerReadDeclaration>>;

/** Wire declarations carry only the result reference. Validators and meanings stay with the owner's declaration. */
export function assembleReadOwners(
  types: Readonly<Record<string, OwnerObjectDeclaration>>,
  customerObjects: ReadContributions,
  customerRelations: ReadContributions,
) {
  const shapes = new Map<string, PanelReadResultShape>(Object.entries(sdkGenericPanelReadResultShapes));
  const operationOwners = new Map<string, string>();

  function describeReads(reads: ReadContributions): Readonly<Record<string, PlatformReadDeclaration>> {
    return Object.fromEntries(Object.entries(reads).map(([method, read]) => {
      const { result } = read;
      const previous = shapes.get(result.id);
      if (previous && previous !== result) throw new Error(`Two read owners define result '${result.id}'`);
      shapes.set(result.id, result);
      return [method, publicReadSignature(read)];
    }));
  }

  const objectTypes: Record<string, PlatformObjectTypeDeclaration> = {};
  for (const [id, { reads, ...type }] of Object.entries(types)) {
    objectTypes[id] = reads ? { ...type, reads: describeReads(reads) } : type;
    for (const operation of type.operations ?? []) operationOwners.set(operation, id);
  }
  /** The owner binding selected by a projection, including its local delivery policy. */
  function readOwnerDeclaration(kind: string, typeId: string, method: string): OwnerReadDeclaration | undefined {
    switch (kind) {
      case "PlatformObjectType": return types[typeId]?.reads?.[method];
      case "ObjectType": return customerObjects[method];
      case "Relationship": return customerRelations[method];
    }
  }
  return {
    readOwnerDeclaration,
    platformObjectTypes: objectTypes as Readonly<Record<string, PlatformObjectTypeDeclaration>>,
    customerOntologyReads: describeReads(customerObjects),
    customerRelationReads: describeReads(customerRelations),
    platformReadResultShapes: shapes as ReadonlyMap<string, PanelReadResultShape>,
    platformOperationOwners: operationOwners as ReadonlyMap<string, string>,
  };
}

const ownerTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  ...triggerTypes,
  ...mcpTypes,
  ...auditAndSettingsTypes,
  ...ontologyModelTypes,
  ...metricAndDashboardTypes,
  ...actionAndWorkflowTypes,
  ...skillTypes,
  ...businessKnowledgeAndDefinitionTypes,
  ...governanceTypes,
  ...productCatalogueTypes,
  ...agentDefinitionTypes,
  ...ontologyCatalogueTypes,
  ...feedbackRecordTypes,
  ...modelSettingsTypes,
  ...diagnosisTypes,
  ...dataAdapterConfigTypes,
  ...workspaceTypes,
  ...agentSessionTypes,
};

export const { readOwnerDeclaration, platformObjectTypes, customerOntologyReads, customerRelationReads, platformReadResultShapes, platformOperationOwners } =
  assembleReadOwners(ownerTypes, customerObjectReadContributions, customerRelationReadContributions);

/** Form save IDs other than the default `${typeId}.save`. */
const platformNamedFormSaves: ReadonlySet<string> = new Set([
  APPLICATION_CREATE_DRAFT,
  APPLICATION_UPDATE_BUILDER_META,
  APPLICATION_PUBLISH_BUILDER_SOURCE,
  CREATE_TRIGGER,
  ADD_MODEL_ENTRY,
  CREATE_EXTERNAL_MCP_SERVICE,
  SAVE_OBJECT_DETAIL_PANEL,
  SAVE_DATA_ADAPTER_ROUTING,
  START_AUTOTEST_RUN,
]);

/** Platform operation IDs whose server handler is a `form.save` rather than an action. */
export const platformFormSaveOperations: ReadonlySet<string> = new Set(
  Object.entries(platformObjectTypes).flatMap(([typeId, declaration]) =>
    (declaration.operations ?? []).filter(id => id === `${typeId}.save` || platformNamedFormSaves.has(id)),
  ),
);

/** Whether a `PlatformOperation` ID is a registered platform `form.save` operation. */
export function isPlatformFormSaveOperation(operationId: string): boolean {
  return platformFormSaveOperations.has(operationId);
}

/** These families apply to the class or relationship identified by the current domain catalogue. */
export function platformHasChildCollection(parentType: string, collection: string): boolean {
  return platformObjectTypes[parentType]?.childCollections?.includes(collection) ?? false;
}

const identifier = z.string().min(1);

/** The engineering purpose a relation kind is filtered by; the panel shows one section per group. */
export const platformRelationGroups = ["structure", "dependency", "assembly", "authorization", "organization"] as const;
export type PlatformRelationGroup = typeof platformRelationGroups[number];

export const platformRelationKindDeclarationSchema = z.object({
  id: identifier,
  from: identifier,
  to: z.union([identifier, z.array(identifier)]),
  labelKey: identifier,
  label: z.string().min(1).optional(),
  derived: z.boolean(),
  owner: identifier,
  group: z.enum(platformRelationGroups),
  /** Present as `false` when the type graph draws one sentence (`platformOntology.relationNotes.<id>`) instead of this kind's target edges. */
  typeEdges: z.literal(false).optional(),
}).strict();
export type PlatformRelationKindDeclaration = z.infer<typeof platformRelationKindDeclarationSchema>;

const relation = (
  id: string, from: string, to: PlatformRelationKindDeclaration["to"], owner: string,
  group: PlatformRelationGroup, derived = false, typeEdges?: false,
): PlatformRelationKindDeclaration => ({
  id, from, to, labelKey: `platformOntology.relations.${id}`, derived, owner, group, ...(typeEdges === false && { typeEdges }),
});

const layeredTypes = Object.keys(platformObjectTypes).filter(id => platformObjectTypes[id].layer);

/** The declared topology and the owner each instance lookup must ask. */
export const platformRelationKinds: readonly PlatformRelationKindDeclaration[] = [
  relation("object-type.has-attribute", OBJECT_TYPE, ATTRIBUTE, "java-ontology", "structure"),
  relation("relationship.from-object-type", RELATIONSHIP, OBJECT_TYPE, "java-ontology", "structure"),
  relation("relationship.to-object-type", RELATIONSHIP, OBJECT_TYPE, "java-ontology", "structure"),
  relation("metric-view.uses-function", METRIC_VIEW, FUNCTION, "java-metric", "dependency"),
  relation("action.uses-function", ACTION, FUNCTION, "java-action", "dependency"),
  relation("function.reads-object-type", FUNCTION, OBJECT_TYPE, "java-function", "dependency"),
  relation("action.targets-object-type", ACTION, OBJECT_TYPE, "java-action", "dependency"),
  relation("definition.based-on-object-type", DEFINITION, OBJECT_TYPE, "node-business-definitions", "dependency"),
  relation("workflow.step-references-action", WORKFLOW, ACTION, "java-workflow", "dependency"),
  relation("trigger.targets-workflow", TRIGGER, WORKFLOW, "java-trigger", "dependency"),
  relation("trigger.targets-action", TRIGGER, ACTION, "java-trigger", "dependency"),
  relation("user.holds-role", USER, ROLE, "java-identity", "organization"),
  relation("org-unit.has-child", ORG_UNIT, ORG_UNIT, "java-organization", "organization"),
  relation("org-unit.has-position", ORG_UNIT, ORG_POSITION, "java-organization", "organization"),
  relation("user.member-of-org-unit", USER, ORG_UNIT, "java-organization", "organization"),
  relation("user.holds-org-position", USER, ORG_POSITION, "java-organization", "organization"),
  relation("org-grant.applies-to-org-unit", ORG_GRANT, ORG_UNIT, "java-organization", "organization"),
  relation("org-grant.applies-to-org-position", ORG_GRANT, ORG_POSITION, "java-organization", "organization"),
  relation("org-grant.grants-role", ORG_GRANT, ROLE, "java-organization", "organization"),
  relation("role.uses-permission-policy", ROLE, PERMISSION_POLICY, "java-permission-policy", "authorization"),
  relation("permission-policy.governs-object-type", PERMISSION_POLICY, OBJECT_TYPE, "java-permission-policy", "authorization"),
  relation("permission-policy.can-enter-application", PERMISSION_POLICY, APPLICATION, "java-authorization", "authorization"),
  relation("permission-policy.can-execute-action", PERMISSION_POLICY, ACTION, "java-authorization", "authorization"),
  relation("permission-policy.can-use-object", PERMISSION_POLICY,
    [PRODUCT_PANEL, PRODUCT_PROJECTION, SDK_COMPONENT, AGENT_DEFINITION, METRIC_VIEW, FUNCTION, WORKFLOW, TRIGGER],
    "java-authorization", "authorization"),
  relation("role.owns-workflow-step", ROLE, WORKFLOW, "java-workflow", "authorization", true),
  relation("projection.uses-component", PRODUCT_PROJECTION, SDK_COMPONENT, "node-product-panels", "assembly"),
  relation("projection.binds-target", PRODUCT_PROJECTION, layeredTypes, "node-product-panels", "assembly", false, false),
  relation("panel.contains-projection", PRODUCT_PANEL, PRODUCT_PROJECTION, "node-product-panels", "assembly"),
  relation("panel.contains-panel", PRODUCT_PANEL, PRODUCT_PANEL, "node-product-panels", "assembly"),
  relation("application.uses-panel", APPLICATION, PRODUCT_PANEL, "java-application-catalog", "assembly"),
  relation("agent.uses-skill", AGENT_DEFINITION, SKILL, "node-assistant", "dependency"),
  relation("agent.executes-as-user", AGENT_DEFINITION, USER, "node-assistant", "dependency"),
];
