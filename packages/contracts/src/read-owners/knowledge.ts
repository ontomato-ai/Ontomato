import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import { APPROVE_KNOWLEDGE, BUSINESS_KNOWLEDGE, DEFINITION, DELETE_KNOWLEDGE } from "../platform-object-identifiers";
import {
  countRead, definitionFormParams, describeType, type OwnerObjectDeclaration,
} from "../platform-read-declarations";

export const businessKnowledgeAndDefinitionTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [BUSINESS_KNOWLEDGE]: {
    ...describeType("businessKnowledge", "capability"),
    reads: {
      count: countRead,
      query: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", status: "knowledgeStatus", cursor: "cursor", size: "size" },
        result: sdkResults.panelRecordQuery,
      },
      counts: {
        source: "type", parameterMode: "fixed", params: { by: "knowledgeCountField", search: "keyword" },
        requiredParams: ["by"], result: sdkResults.panelGroupCounts,
      },
      record: { source: "object", parameterMode: "fixed", params: { search: "keyword" }, result: sdkResults.panelRecord },
      form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
      createForm: { source: "type", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
    },
    operations: [`${BUSINESS_KNOWLEDGE}.save`, APPROVE_KNOWLEDGE, DELETE_KNOWLEDGE],
  },
  [DEFINITION]: describeType("definition", "capability"),
};
