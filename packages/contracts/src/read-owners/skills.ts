import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import { DELETE_SKILL, EXPORT_SKILL, IMPORT_SKILL, SKILL } from "../platform-object-identifiers";
import { countRead, describeType, referenceReads, type OwnerObjectDeclaration } from "../platform-read-declarations";

export const skillTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [SKILL]: {
    ...describeType("skill", "capability"),
    childCollections: ["files"],
    reads: {
      count: { ...countRead },
      // `options` and `resolve` pick skills for an agent; `query` is the library catalogue, read-only provider packages included.
      options: {
        ...referenceReads.options, params: { agentTarget: "agentSkillTarget" }, requiredParams: ["agentTarget"],
      },
      resolve: {
        ...referenceReads.resolve, params: { agentTarget: "agentSkillTarget", values: "optionValues" },
        requiredParams: ["agentTarget", "values"],
      },
      query: { source: "type", parameterMode: "fixed", params: { search: "keyword", cursor: "cursor", size: "size" },
        result: sdkResults.panelRecordQuery },
      record: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
      files: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      file: {
        source: "object", parameterMode: "fixed", params: { path: "skillFilePath" }, requiredParams: ["path"],
        result: sdkResults.panelRecord,
      },
    },
    operations: [IMPORT_SKILL, DELETE_SKILL, EXPORT_SKILL],
  },
};
