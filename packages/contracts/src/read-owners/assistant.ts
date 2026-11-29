import { agentSessionHistoryShape, agentSessionReplyItemShape, agentSessionRunArtifactsShape, agentSessionTaskProcessItemShape } from "../agent-session-read-values";
import { agentSessionTaskSnapshotShape } from "../agent-session-task-snapshot";
import { agentObjectAccessSchema } from "../object-policy-access";
import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  AGENT_DEFINITION, AGENT_SESSION, ANSWER_AGENT_SESSION, CANCEL_AGENT_SESSION, CREATE_AGENT_SESSION, DELETE_AGENT, DELETE_AGENT_SESSION,
  CREATE_REPORT_DASHBOARD, DIAGNOSE_AGENT_SESSION_TURN, DOWNLOAD_REPORT_PDF, RENAME_AGENT_SESSION, SEND_AGENT_SESSION, STAGE_SESSION_FILE,
} from "../platform-object-identifiers";
import {
  catalogueRecord, countRead, definitionFormParams, describeType, type OwnerObjectDeclaration,
} from "../platform-read-declarations";

const agentSessionOutputs = {
  openPath: { kind: "scalar", type: "string" },
  favorited: { kind: "scalar", type: "boolean" },
} as const;

const agentAuthorizationObjectAccessShape = {
  id: "platform:AgentAuthorization/ObjectAccess", schema: agentObjectAccessSchema, replaces: ["agentObjectAccess"],
  meaning: "The agent authorization owner's access facts: whether the object is shared and each policy grant with its level.",
} as const;

export const agentDefinitionTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [AGENT_DEFINITION]: {
    ...describeType("agentDefinition", "product"),
    reads: {
      count: countRead,
      list: {
        source: "type", parameterMode: "fixed",
        params: { applicationId: "keyword" }, result: sdkResults.panelRecordList,
        outputs: { applicationId: { kind: "scalar", type: "string" } },
      },
      available: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", favoritesOnly: "favoritesOnly" },
        result: sdkResults.panelRecordList,
        outputs: {
          openPath: { kind: "scalar", type: "string" },
          applicationId: { kind: "scalar", type: "string" },
        },
      },
      conversationCandidates: {
        source: "type", parameterMode: "fixed", params: {},
        meaning: "Enabled agents the reader can use for conversation at this application entrance.",
        result: sdkResults.panelRecordList,
        outputs: {
          applicationId: { kind: "scalar", type: "string" },
          kind: { kind: "scalar", type: "string" },
        },
      },
      record: {
        ...catalogueRecord, result: sdkResults.panelRecord,
        outputs: {
          category: { kind: "scalar", type: "string" },
          canEdit: { kind: "scalar", type: "boolean" },
          canGrant: { kind: "scalar", type: "boolean" },
          domainShared: { kind: "scalar", type: "boolean" },
          applicationId: { kind: "scalar", type: "string" },
        },
      },
      grants: { ...catalogueRecord, result: agentAuthorizationObjectAccessShape },
      grantRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
      createForm: { source: "type", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
    },
    operations: [`${AGENT_DEFINITION}.save`, DELETE_AGENT, CREATE_AGENT_SESSION, "agents.grant", "agents.revoke", "agents.share"],
  },
};

export const agentSessionTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [AGENT_SESSION]: {
    ...describeType("agentSession"),
    reads: {
      tasks: {
        source: "type",
        parameterMode: "fixed",
        params: {
          search: "keyword", limit: "size", cursor: "cursor", agentId: "agentId",
          agentIds: "agentIds", agentKinds: "agentKinds", applicationId: "keyword", excludeAgentKinds: "agentKinds",
          origins: "sessionOrigins", workspaceId: "sessionWorkspace",
        },
        result: sdkResults.panelRecordQuery,
        rowType: AGENT_SESSION,
        outputs: agentSessionOutputs,
      },
      taskSnapshot: {
        source: "object",
        parameterMode: "fixed",
        params: {},
        delivery: "value",
        result: agentSessionTaskSnapshotShape,
      },
      runArtifacts: {
        source: "object",
        parameterMode: "fixed",
        params: { runId: "runId" },
        requiredParams: ["runId"],
        result: agentSessionRunArtifactsShape,
        meaning: "All artifacts produced by the selected session's run up to this read, ordered by sequence and ID.",
      },
      taskProcess: {
        source: "object",
        parameterMode: "fixed",
        params: { taskId: "taskId" },
        requiredParams: ["taskId"],
        delivery: "append",
        result: agentSessionTaskProcessItemShape,
        meaning: "The authorized inline process of one delegated task in this parent session, from its child run snapshot and resumable position. Apply the terminal item, then queue release so the bridge can acknowledge it first. A reopened card reads the task again under the current authorization.",
      },
      list: {
        source: "type",
        parameterMode: "fixed",
        params: { search: "keyword", limit: "size", agentKind: "agentKind", agentId: "agentId" },
        result: sdkResults.panelRecordList,
        outputs: agentSessionOutputs,
      },
      record: {
        source: "object",
        parameterMode: "fixed",
        params: {},
        result: sdkResults.panelRecord,
        outputs: agentSessionOutputs,
      },
      history: {
        source: "object",
        parameterMode: "fixed",
        params: { before: "cursor" },
        result: agentSessionHistoryShape,
        meaning: "One authorized page of public session messages. Omit before for the tail page. A running tail includes the latest run snapshot and an opaque replyPosition for first observation.",
      },
      reply: {
        source: "object",
        parameterMode: "fixed",
        params: { position: "cursor" },
        requiredParams: ["position"],
        delivery: "append",
        result: agentSessionReplyItemShape,
        meaning: "Public generation and lifecycle items. Pass the history tail's replyPosition unchanged as the first position. The host resumes from each consumer's last position without renumbering.",
      },
    },
    operations: [
      RENAME_AGENT_SESSION, DELETE_AGENT_SESSION, SEND_AGENT_SESSION, CANCEL_AGENT_SESSION, ANSWER_AGENT_SESSION,
      DIAGNOSE_AGENT_SESSION_TURN, DOWNLOAD_REPORT_PDF, STAGE_SESSION_FILE, CREATE_REPORT_DASHBOARD,
    ],
  },
};
