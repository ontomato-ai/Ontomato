import { platformTaskRunPageSchema, platformTaskRunSchema } from "../platform-schedules";
import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  CREATE_TRIGGER, DELETE_TRIGGER, RUN_NOW, SET_TRIGGER_ENABLED, SET_TRIGGER_STATUS, TRIGGER,
} from "../platform-object-identifiers";
import {
  countRead, definitionFormParams, describeType, type OwnerObjectDeclaration,
} from "../platform-read-declarations";

const triggerRowOutputs = {
  definitionStatus: { kind: "scalar", type: "string" },
  targetKind: { kind: "scalar", type: "string" },
  revision: { kind: "scalar", type: "number" },
  enabled: { kind: "scalar", type: "boolean" },
  paused: { kind: "scalar", type: "boolean" },
  pauseCode: { kind: "scalar", type: "string" },
  latestResultPath: { kind: "scalar", type: "string" },
  hasEarlierResult: { kind: "scalar", type: "boolean" },
  lastRunStatus: { kind: "scalar", type: "string" },
  isRunning: { kind: "scalar", type: "boolean" },
  needsIntervention: { kind: "scalar", type: "boolean" },
  attentionGroup: { kind: "scalar", type: "string" },
  latestRunId: { kind: "scalar", type: "string" },
  openPath: { kind: "scalar", type: "string" },
} as const;

/** Type-level metadata shared by projection bindings and ontology catalogues. */

const triggerTaskRunPageShape = {
  id: "platform:Trigger/TaskRunPage", schema: platformTaskRunPageSchema, replaces: ["scheduledTaskRunPage"],
  meaning: "One page of scheduled-task runs in owner order, with the cursor position needed to continue the same history.",
} as const;

const triggerTaskRunShape = {
  id: "platform:Trigger/TaskRun", schema: platformTaskRunSchema, replaces: ["scheduledTaskRun"],
  meaning: "One scheduled-task run with its owner timestamps, status, output facts and failure detail.",
} as const;

export const triggerTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [TRIGGER]: {
    ...describeType("trigger", "capability"),
    reads: {
      count: countRead,
      list: {
        source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList,
        outputs: triggerRowOutputs,
      },
      catalogue: {
        source: "type", parameterMode: "fixed", params: { scope: "keyword", search: "keyword", status: "keyword", workspace: "keyword", workspaceAgent: "keyword", selectedTask: "triggerRef" }, result: sdkResults.panelRecordList,
        outputs: triggerRowOutputs,
      },
      counts: { source: "type", parameterMode: "fixed", params: { by: "keyword" }, result: sdkResults.panelGroupCounts },
      status: {
        source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          hasCredentialPaused: { kind: "scalar", type: "boolean" },
          credentialStatus: { kind: "scalar", type: "string" },
        },
      },
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: triggerRowOutputs,
      },
      form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
      createForm: { source: "type", parameterMode: "fixed", params: { ...definitionFormParams, defaultAppId: "keyword", defaultAgentId: "keyword" }, result: sdkResults.panelFormDescription },
      memberOptions: { source: "type", parameterMode: "fixed", params: { keyword: "keyword", page: "page" }, result: sdkResults.panelOptionList },
      memberResolve: { source: "type", parameterMode: "fixed", params: { values: "optionValues" }, requiredParams: ["values"], result: sdkResults.panelOptionList },
      runs: { source: "object", parameterMode: "fixed", params: { cursor: "cursor" }, result: triggerTaskRunPageShape },
      run: {
        source: "object", parameterMode: "fixed", params: { runId: "scheduledRunId" },
        requiredParams: ["runId"], result: triggerTaskRunShape,
      },
      runRecords: { source: "object", parameterMode: "fixed", params: { cursor: "cursor" }, result: sdkResults.panelRecordQuery },
      runRecord: {
        source: "object", parameterMode: "fixed", params: { runId: "scheduledRunId" }, result: sdkResults.panelRecord,
        outputs: {
          status: { kind: "scalar", type: "string" },
          resultPath: { kind: "scalar", type: "string" },
          isRunning: { kind: "scalar", type: "boolean" },
        },
      },
    },
    operations: [`${TRIGGER}.save`, CREATE_TRIGGER, SET_TRIGGER_ENABLED, SET_TRIGGER_STATUS, DELETE_TRIGGER, RUN_NOW],
  },
};
