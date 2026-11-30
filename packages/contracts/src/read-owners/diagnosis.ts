import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  AUTOTEST_CASE_ARTIFACT, AUTOTEST_CASE_SET, AUTOTEST_RUN, BUILD_TURN_EVIDENCE, CREATE_AUTOTEST_CASE_SET,
  DELETE_AUTOTEST_CASE_SET, DELETE_AUTOTEST_RUN, DELETE_TURN_EVIDENCE, DOWNLOAD_AUTOTEST_CASE_ARTIFACT,
  DOWNLOAD_AUTOTEST_RUN, DOWNLOAD_TURN_EVIDENCE, DSL_QUERY, EXECUTE_DSL_QUERY, EXPORT_FEEDBACK,
  FEEDBACK_RECORD, IMPORT_AUTOTEST_CASE_SET, KEEP_AUTOTEST_RUN, KEEP_TURN_EVIDENCE, OPS_KNOWLEDGE,
  SERVICE_LOG, START_AUTOTEST_RUN, STOP_AUTOTEST_RUN,
  REFRESH_TURN_EVIDENCE, TURN_EVIDENCE, UNKEEP_AUTOTEST_RUN, UNKEEP_TURN_EVIDENCE,
} from "../platform-object-identifiers";
import { parsedLogRecordSchema } from "../observe";
import { definitionFormParams, describeType, type OwnerObjectDeclaration } from "../platform-read-declarations";

export const feedbackRecordTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [FEEDBACK_RECORD]: {
    ...describeType("feedbackRecord"),
    reads: {
      query: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", sourceType: "feedbackSourceType", rating: "feedbackRating", page: "page", size: "size" },
        result: sdkResults.panelRecordQuery,
      },
      // Counts by one filter apply the search and the other filter, so each choice shows what selecting it would list.
      counts: {
        source: "type", parameterMode: "fixed",
        params: { by: "feedbackCountField", search: "keyword", sourceType: "feedbackSourceType", rating: "feedbackRating" },
        requiredParams: ["by"], result: sdkResults.panelGroupCounts,
      },
      record: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
    },
    operations: [EXPORT_FEEDBACK],
  },
};


const serviceLogRecordShape = {
  id: "platform:Diagnosis/LogRecord",
  schema: parsedLogRecordSchema,
  meaning: "One admitted service log record with its source service, optional time, level, identifiers, message and error detail.",
} as const;

export const diagnosisTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [OPS_KNOWLEDGE]: {
    ...describeType("opsKnowledge"),
    reads: {
      files: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      record: {
        source: "type", parameterMode: "fixed", params: { path: "opsFilePath" }, requiredParams: ["path"], result: sdkResults.panelRecord,
      },
    },
  },
  [TURN_EVIDENCE]: {
    ...describeType("turnEvidence"),
    childCollections: ["files", "evidenceRuns", "evidenceGaps"],
    reads: {
      list: { source: "type", parameterMode: "fixed", params: { search: "keyword" }, result: sdkResults.panelRecordList },
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          status: { kind: "scalar", type: "string" },
          kept: { kind: "scalar", type: "boolean" },
          hasEvidence: { kind: "scalar", type: "boolean" },
        },
      },
      evidenceRuns: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      evidenceGaps: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      files: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      file: {
        source: "object", parameterMode: "fixed", params: { path: "opsFilePath" }, requiredParams: ["path"], result: sdkResults.panelRecord,
      },
    },
    operations: [
      BUILD_TURN_EVIDENCE,
      REFRESH_TURN_EVIDENCE,
      KEEP_TURN_EVIDENCE,
      UNKEEP_TURN_EVIDENCE,
      DELETE_TURN_EVIDENCE,
      DOWNLOAD_TURN_EVIDENCE,
    ],
  },
  [AUTOTEST_CASE_SET]: {
    ...describeType("autotestCaseSet"),
    reads: {
      list: { source: "type", parameterMode: "fixed", params: { search: "keyword" }, result: sdkResults.panelRecordList },
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          caseCount: { kind: "scalar", type: "number" },
        },
      },
      form: {
        source: "object", parameterMode: "fixed",
        params: { ...definitionFormParams, editMode: "autotestCaseEditMode" },
        result: sdkResults.panelFormDescription,
      },
    },
    operations: [
      CREATE_AUTOTEST_CASE_SET,
      IMPORT_AUTOTEST_CASE_SET,
      `${AUTOTEST_CASE_SET}.save`,
      DELETE_AUTOTEST_CASE_SET,
    ],
  },
  [AUTOTEST_RUN]: {
    ...describeType("autotestRun"),
    childCollections: ["results"],
    reads: {
      list: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      createForm: {
        source: "type", parameterMode: "fixed",
        params: definitionFormParams,
        result: sdkResults.panelFormDescription,
      },
      active: {
        source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          runId: { kind: "scalar", type: "string" },
          active: { kind: "scalar", type: "boolean" },
        },
      },
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          status: { kind: "scalar", type: "string" },
          active: { kind: "scalar", type: "boolean" },
          kept: { kind: "scalar", type: "boolean" },
        },
      },
      progress: {
        source: "object", parameterMode: "fixed", delivery: "value", params: {}, result: sdkResults.panelRecord,
        outputs: {
          status: { kind: "scalar", type: "string" },
          statusLabel: { kind: "scalar", type: "string" },
          active: { kind: "scalar", type: "boolean" },
          running: { kind: "scalar", type: "boolean" },
          progressPercent: { kind: "scalar", type: "number" },
          nextRunId: { kind: "scalar", type: "string" },
        },
      },
      events: {
        source: "object", parameterMode: "fixed", delivery: "append", params: {}, result: sdkResults.panelLogEntry,
      },
      results: {
        source: "object", parameterMode: "fixed",
        params: { verdict: "autotestVerdict" },
        result: sdkResults.panelRecordList,
        rowType: AUTOTEST_CASE_ARTIFACT,
      },
    },
    operations: [
      START_AUTOTEST_RUN,
      STOP_AUTOTEST_RUN,
      KEEP_AUTOTEST_RUN,
      UNKEEP_AUTOTEST_RUN,
      DOWNLOAD_AUTOTEST_RUN,
      DELETE_AUTOTEST_RUN,
    ],
  },
  [AUTOTEST_CASE_ARTIFACT]: {
    ...describeType("autotestCaseArtifact"),
    childCollections: ["files", "evidenceRuns", "evidenceGaps"],
    reads: {
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          runId: { kind: "scalar", type: "string" },
          caseId: { kind: "scalar", type: "string" },
          hasEvidence: { kind: "scalar", type: "boolean" },
        },
      },
      evidenceRuns: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      evidenceGaps: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      files: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      file: {
        source: "object", parameterMode: "fixed", params: { path: "opsFilePath" }, requiredParams: ["path"], result: sdkResults.panelRecord,
      },
    },
    operations: [DOWNLOAD_AUTOTEST_CASE_ARTIFACT],
  },
  [SERVICE_LOG]: {
    ...describeType("serviceLog"),
    reads: {
      workbenchLines: {
        source: "type", parameterMode: "fixed", delivery: "append",
        params: { source: "logSource", level: "logLevel", keyword: "keyword" },
        requiredParams: ["source"], result: serviceLogRecordShape,
      },
      backendLines: {
        source: "type", parameterMode: "fixed", delivery: "append",
        params: { source: "logSource", level: "logLevel", keyword: "keyword" },
        requiredParams: ["source"], result: serviceLogRecordShape,
      },
    },
  },
  [DSL_QUERY]: {
    ...describeType("dslQuery"),
    reads: {
      form: { source: "type", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
    },
    operations: [EXECUTE_DSL_QUERY],
  },
};
