import { chartProjectionTemplateSchema, dashboardMetricOutputSchema, type DashboardMetricOutput as MetricOutput } from "../dashboard";
import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  CREATE_DASHBOARD, CREATE_DASHBOARD_GROUP, DASHBOARD, DASHBOARD_CARD, DELETE_DASHBOARD,
  DELETE_DASHBOARD_CARD, DELETE_DASHBOARD_GROUP, DELETE_FUNCTION, DELETE_METRIC_VIEW, EXPLAIN_FUNCTION_DRAFT,
  FUNCTION, METRIC_VIEW, RE_EXPLAIN_FUNCTION, RENAME_DASHBOARD, RENAME_DASHBOARD_CARD, RENAME_DASHBOARD_GROUP,
  SAVE_DASHBOARD_LAYOUT, SET_METRIC_VIEW_STATUS, TEST_EXECUTE_METRIC_VIEW, TEST_METRIC_VIEW,
} from "../platform-object-identifiers";
import {
  countRead, definitionFormParams, describeType, modelReads, type OwnerObjectDeclaration, type OwnerReadDeclaration,
} from "../platform-read-declarations";
import { actionAnnotatedCodeShape } from "./actions";

const metricViewOutputShape = {
  id: "platform:MetricView/Output", schema: dashboardMetricOutputSchema, replaces: ["metricOutput"],
  meaning: "columns identifies and types each key in rows. truncation describes a partial answer. An omitted sourceObjectTypes list means any changed object type can affect this metric; an empty list means none.",
  empty: (value: MetricOutput) => value.rows.length === 0 && !value.truncation,
} as const;

const dashboardCardChartTemplateShape = {
  id: "platform:DashboardCard/ChartTemplate", schema: chartProjectionTemplateSchema, replaces: ["chartTemplate"],
  meaning: "The dashboard card owner's chart template: chart kind, display choices, metric reference and editable input slots without executed rows.",
} as const;

/** Both the metric and its dashboard card depend on the sources reported by the executed metric. */
const metricResultRead = {
  source: "object", parameterMode: "owner", parameter: "ontologyParameter", result: metricViewOutputShape,
  meaning: "Rows produced by evaluating this metric with the bound inputs and the reader’s data scope.",
  independent: true,
  rereadOnObjectTypes: true,
} as const satisfies OwnerReadDeclaration<typeof dashboardMetricOutputSchema>;

export const metricAndDashboardTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [METRIC_VIEW]: {
    ...describeType("metricView", "capability"),
    reads: {
      count: countRead,
      list: {
        source: "type", parameterMode: "fixed",
        params: {
          search: "keyword",
          status: "metricViewStatus",
          origin: "metricViewOrigin",
        },
        result: sdkResults.panelRecordQuery,
      },
      query: {
        source: "type", parameterMode: "fixed",
        params: {
          search: "keyword",
          status: "metricViewStatus",
          origin: "metricViewOrigin",
          cursor: "cursor",
          size: "size",
        },
        result: sdkResults.panelRecordQuery,
      },
      ...modelReads,
      annotatedExplanation: { source: "object", parameterMode: "fixed", params: {}, result: actionAnnotatedCodeShape },
      result: metricResultRead,
    },
    operations: [`${METRIC_VIEW}.save`, SET_METRIC_VIEW_STATUS, DELETE_METRIC_VIEW, TEST_METRIC_VIEW, TEST_EXECUTE_METRIC_VIEW],
  },
  [DASHBOARD]: {
    ...describeType("dashboard"),
    childCollections: ["cards"],
    reads: {
      list: {
        source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList,
        outputs: {
          openPath: { kind: "scalar", type: "string" },
          favorited: { kind: "scalar", type: "boolean" },
        },
      },
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          name: { kind: "scalar", type: "string" },
          groupCount: { kind: "scalar", type: "number" },
          cardCount: { kind: "scalar", type: "number" },
          openPath: { kind: "scalar", type: "string" },
          favorited: { kind: "scalar", type: "boolean" },
        },
      },
      cards: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: DASHBOARD_CARD,
        outputs: {
          name: { kind: "scalar", type: "string" },
          kind: { kind: "scalar", type: "string" },
          metricId: { kind: "scalar", type: "string" },
          openPath: { kind: "scalar", type: "string" },
          favorited: { kind: "scalar", type: "boolean" },
        },
      },
    },
    operations: [
      CREATE_DASHBOARD,
      RENAME_DASHBOARD,
      DELETE_DASHBOARD,
      SAVE_DASHBOARD_LAYOUT,
      CREATE_DASHBOARD_GROUP,
      RENAME_DASHBOARD_GROUP,
      DELETE_DASHBOARD_GROUP,
    ],
  },
  [DASHBOARD_CARD]: {
    ...describeType("dashboardCard"),
    parentKeyType: DASHBOARD,
    reads: {
      chartTemplate: { source: "object", parameterMode: "fixed", params: {}, result: dashboardCardChartTemplateShape },
      result: metricResultRead,
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          name: { kind: "scalar", type: "string" },
          kind: { kind: "scalar", type: "string" },
          metricId: { kind: "scalar", type: "string" },
        },
      },
      form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
      metricSource: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
    },
    operations: [
      RENAME_DASHBOARD_CARD,
      DELETE_DASHBOARD_CARD,
      `${DASHBOARD_CARD}.save`,
    ],
  },
  [FUNCTION]: {
    ...describeType("function", "capability"),
    reads: {
      count: countRead,
      list: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", operation: "functionOperation" },
        result: sdkResults.panelRecordQuery,
      },
      query: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", operation: "functionOperation", cursor: "cursor", size: "size" },
        result: sdkResults.panelRecordQuery,
      },
      ...modelReads,
      annotatedExplanation: { source: "object", parameterMode: "fixed", params: {}, result: actionAnnotatedCodeShape },
    },
    operations: [`${FUNCTION}.save`, DELETE_FUNCTION, RE_EXPLAIN_FUNCTION, EXPLAIN_FUNCTION_DRAFT],
  },
};
