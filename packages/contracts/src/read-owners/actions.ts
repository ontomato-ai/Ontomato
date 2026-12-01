import { actionDefinitionSchema, actionExplanationSchema } from "../action-panel";
import { annotatedCodeSchema } from "../annotated-code";
import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  ACTION, ACTIVATE_WORKFLOW, CHECK_ACTION_SANDBOX_PERMISSION, DEACTIVATE_WORKFLOW, DELETE_ACTION,
  DELETE_WORKFLOW, SET_ACTION_STATUS, TRIAL_ACTION, WORKFLOW,
} from "../platform-object-identifiers";
import {
  countRead, definitionFormParams, describeType, metadataList, modelReads, objectListRead,
  type OwnerObjectDeclaration, type PanelReadOutputType,
} from "../platform-read-declarations";

const actionTrialOutputs = {
  actionStatus: { kind: "scalar", type: "string" },
  trialStatus: { kind: "scalar", type: "string" },
  trialStatusLabel: { kind: "scalar", type: "string" },
  lastTrialAt: { kind: "scalar", type: "string" },
  lastTrialError: { kind: "scalar", type: "string" },
  publishBlockedCode: { kind: "scalar", type: "string" },
  publishBlockedReason: { kind: "scalar", type: "string" },
} as const satisfies Readonly<Record<string, PanelReadOutputType>>;

const definitionQuery = {
  query: { source: "type", parameterMode: "fixed", params: { search: "keyword", cursor: "cursor", size: "size" }, result: sdkResults.panelRecordQuery },
} as const;

const actionDefinitionShape = {
  id: "platform:Action/Definition", schema: actionDefinitionSchema, replaces: ["actionDefinition"],
  meaning: "The data engine's stable definition of one Action: targets, reads, writes, parameters, effects and checks in the reader's language.",
} as const;

const actionExplanationShape = {
  id: "platform:Action/Explanation", schema: actionExplanationSchema, replaces: ["actionExplanation"],
  meaning: "The data engine's structured explanation of one Action's code, including recursive segments, business meanings and source positions.",
} as const;

export const actionAnnotatedCodeShape = {
  id: "platform:Action/AnnotatedCode", schema: annotatedCodeSchema, replaces: ["annotatedCode"],
  meaning: "Executable code annotated by the owner with one-based line ranges, localized labels, details, optional output column lineage and optional summary sections.",
} as const;

export const actionAndWorkflowTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [ACTION]: {
    ...describeType("action", "capability"),
    childCollections: ["parameters", "codeSegments"],
    reads: {
      ...metadataList, count: countRead,
      record: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord, outputs: actionTrialOutputs },
      trialSummary: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord, outputs: actionTrialOutputs },
      form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
      createForm: { source: "type", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
      definition: { source: "object", parameterMode: "fixed", params: {}, result: actionDefinitionShape },
      explanation: { source: "object", parameterMode: "fixed", params: {}, result: actionExplanationShape },
      derivedSummary: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
      derivedEffects: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      derivedParameters: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      derivedConditions: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      annotatedExplanation: { source: "object", parameterMode: "fixed", params: {}, result: actionAnnotatedCodeShape },
      sandboxCapability: {
        source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          sandboxStatus: { kind: "scalar", type: "string" },
          sandboxSupported: { kind: "scalar", type: "boolean" },
          sandboxCanCreateAndDrop: { kind: "scalar", type: "boolean" },
          sandboxReason: { kind: "scalar", type: "string" },
          sandboxProbeNote: { kind: "scalar", type: "string" },
        },
      },
    },
    operations: [`${ACTION}.save`, SET_ACTION_STATUS, TRIAL_ACTION, DELETE_ACTION, CHECK_ACTION_SANDBOX_PERMISSION],
  },
  [WORKFLOW]: {
    ...describeType("workflow", "capability"),
    reads: {
      ...metadataList, ...definitionQuery, count: countRead,
      record: modelReads.record,
      graph: modelReads.record,
      form: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelFormDescription },
      createForm: modelReads.createForm,
      grantCaseScopedSteps: objectListRead,
      grantInForce: objectListRead,
      grantSuperseded: objectListRead,
      grantDirect: objectListRead,
    },
    operations: [`${WORKFLOW}.save`, ACTIVATE_WORKFLOW, DEACTIVATE_WORKFLOW, DELETE_WORKFLOW],
  },
};
