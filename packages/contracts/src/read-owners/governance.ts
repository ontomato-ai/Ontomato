import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  ADD_ORG_UNIT_MEMBER, ADD_ROLE_MEMBERS, ADD_ROLE_POLICIES, ADD_USER_MEMBER, DELETE_ORG_GRANT,
  DELETE_ORG_POSITION, DELETE_ORG_UNIT, DELETE_PERMISSION_POLICY, DELETE_ROLE, GENERATE_USER_API_KEY,
  GRANT_MEMBER_ACCESS, GRANT_POLICY_ENTRIES, INSPECT_MEMBER_ACCESS, INSPECT_POLICY_ACCESS,
  ISSUE_USER_API_KEY_BATCH, LIST_PENDING_POLICY_GRANTS, LIST_PENDING_POLICY_GRANTS_SUMMARY, ORG_GRANT,
  ORG_MEMBERSHIP, ORG_POSITION, ORG_UNIT, PERMISSION_POLICY, PREVIEW_POLICY_ENTRY_GRANT,
  PREVIEW_POLICY_ENTRY_REVOKE, READ_MEMBER_ACCESS_CONTEXT, REGENERATE_USER_API_KEY, REMOVE_ORG_MEMBERSHIP,
  REMOVE_ROLE_MEMBERS, REMOVE_ROLE_POLICIES, REMOVE_USER, RESET_USER_PASSWORD, RESOLVE_PENDING_POLICY_GRANT,
  REVOKE_POLICY_ENTRIES, REVOKE_USER_API_KEY, ROLE, SET_ORG_MEMBERSHIP_LOCKED, USER, WORKFLOW,
} from "../platform-object-identifiers";
import {
  countRead, definitionFormParams, describeType, metadataList, modelReads, referenceReads,
  type OwnerObjectDeclaration, type OwnerReadDeclaration, type PanelReadOutputType,
} from "../platform-read-declarations";

const governancePageQuery = {
  query: { source: "type", parameterMode: "fixed", params: { search: "keyword", page: "page" }, result: sdkResults.panelRecordQuery },
} as const;

const effectiveAccessCountOutputs = {
  entryCount: { kind: "scalar", type: "number" },
  systemInterfaceCount: { kind: "scalar", type: "number" },
  productObjectCount: { kind: "scalar", type: "number" },
  capabilityObjectCount: { kind: "scalar", type: "number" },
  businessDataCount: { kind: "scalar", type: "number" },
  workflowStepCount: { kind: "scalar", type: "number" },
  totalCount: { kind: "scalar", type: "number" },
} as const satisfies Readonly<Record<string, PanelReadOutputType>>;

const effectiveAccessReads = {
  effectiveAccess: {
    source: "object", parameterMode: "fixed", params: { category: "keyword" }, result: sdkResults.panelRecordList,
  },
  effectiveAccessCounts: {
    source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
    outputs: effectiveAccessCountOutputs,
  },
} as const satisfies Readonly<Record<string, OwnerReadDeclaration>>;

export const governanceTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [USER]: {
    ...describeType("user", "governance"),
    reads: {
      count: countRead,
      ...referenceReads,
      options: { source: "type", parameterMode: "fixed", params: { keyword: "keyword", page: "page" }, result: sdkResults.panelOptionList },
      ...governancePageQuery,
      ...modelReads,
      effectivePermissions: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
      ...effectiveAccessReads,
      effectiveOrgShares: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      effectiveManagementOperations: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      effectiveSubjectDataPermissions: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      effectiveManagedDataPermissions: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      effectiveDataPermissions: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      lookupAccount: {
        source: "type", parameterMode: "fixed", params: { keyword: "keyword", page: "page" }, result: sdkResults.panelOptionList,
      },
    },
    operations: [
      `${USER}.save`, REMOVE_USER, RESET_USER_PASSWORD, ADD_USER_MEMBER,
      GENERATE_USER_API_KEY, REGENERATE_USER_API_KEY, REVOKE_USER_API_KEY, ISSUE_USER_API_KEY_BATCH,
      READ_MEMBER_ACCESS_CONTEXT, INSPECT_MEMBER_ACCESS, GRANT_MEMBER_ACCESS,
    ],
  },
  [ROLE]: {
    ...describeType("role", "governance"),
    reads: {
      count: countRead,
      ...referenceReads,
      options: { source: "type", parameterMode: "fixed", params: { keyword: "keyword", page: "page" }, result: sdkResults.panelOptionList },
      ...governancePageQuery,
      ...modelReads,
      ...effectiveAccessReads,
      // The role's current assignments and the candidates not yet assigned to it.
      members: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: USER },
      policies: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: PERMISSION_POLICY },
      memberCandidates: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: USER },
      policyCandidates: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: PERMISSION_POLICY },
      // What this role brings to whoever holds it: the permission policies it uses, and the workflow steps it owns.
      contributionPolicies: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: PERMISSION_POLICY },
      contributionWorkflowSteps: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: WORKFLOW },
    },
    operations: [`${ROLE}.save`, DELETE_ROLE, ADD_ROLE_MEMBERS, REMOVE_ROLE_MEMBERS, ADD_ROLE_POLICIES, REMOVE_ROLE_POLICIES],
  },
  [PERMISSION_POLICY]: {
    ...describeType("permissionPolicy", "governance"),
    reads: {
      count: countRead,
      ...referenceReads,
      ...governancePageQuery,
      ...modelReads,
      objectGrantCandidates: {
        source: "object", parameterMode: "fixed",
        params: { field: "objectGrantField", values: "panelFormValues", keyword: "keyword" },
        requiredParams: ["field"],
        result: sdkResults.panelOptionList,
      },
      dataClassCandidates: {
        source: "object", parameterMode: "fixed",
        params: { values: "panelFormValues", keyword: "keyword" },
        result: sdkResults.panelOptionList,
      },
    },
    operations: [
      `${PERMISSION_POLICY}.save`, DELETE_PERMISSION_POLICY,
      PREVIEW_POLICY_ENTRY_GRANT, GRANT_POLICY_ENTRIES, REVOKE_POLICY_ENTRIES, PREVIEW_POLICY_ENTRY_REVOKE,
      LIST_PENDING_POLICY_GRANTS, LIST_PENDING_POLICY_GRANTS_SUMMARY, RESOLVE_PENDING_POLICY_GRANT,
      INSPECT_POLICY_ACCESS,
    ],
  },
  [ORG_UNIT]: {
    ...describeType("orgUnit", "fact"),
    reads: {
      count: countRead,
      ...metadataList,
      ...referenceReads,
      record: modelReads.record,
      form: modelReads.form,
      createForm: {
        source: "type", parameterMode: "fixed", params: { ...definitionFormParams, parentId: "keyword" }, result: sdkResults.panelFormDescription,
      },
      members: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: ORG_MEMBERSHIP },
      memberCandidates: { source: "object", parameterMode: "fixed", params: { keyword: "keyword" }, result: sdkResults.panelOptionList },
      positions: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: ORG_POSITION },
      grants: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: ORG_GRANT },
      inheritedGrants: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: ORG_GRANT },
    },
    operations: [`${ORG_UNIT}.save`, DELETE_ORG_UNIT, ADD_ORG_UNIT_MEMBER],
  },
  [ORG_MEMBERSHIP]: {
    ...describeType("orgMembership"),
    reads: { record: modelReads.record },
    operations: [SET_ORG_MEMBERSHIP_LOCKED, REMOVE_ORG_MEMBERSHIP],
  },
  [ORG_POSITION]: {
    ...describeType("orgPosition", "fact"),
    reads: {
      record: modelReads.record,
      form: modelReads.form,
      createForm: {
        source: "type", parameterMode: "fixed", params: { ...definitionFormParams, orgId: "keyword" },
        requiredParams: ["orgId"], result: sdkResults.panelFormDescription,
      },
    },
    operations: [`${ORG_POSITION}.save`, DELETE_ORG_POSITION],
  },
  [ORG_GRANT]: {
    ...describeType("orgGrant", "governance"),
    reads: { record: modelReads.record, form: modelReads.form },
    operations: [`${ORG_GRANT}.save`, DELETE_ORG_GRANT],
  },
};
