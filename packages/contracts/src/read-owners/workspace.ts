import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import { ADD_FAVORITE, FAVORITE, MOVE_FAVORITE, RECENT_VISIT, REMOVE_FAVORITE } from "../platform-object-identifiers";
import { describeType, type OwnerObjectDeclaration } from "../platform-read-declarations";

export const workspaceTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [FAVORITE]: {
    ...describeType("favorite"),
    reads: {
      list: {
        source: "type",
        parameterMode: "fixed",
        params: { targetGroup: "favoriteTargetGroup" },
        result: sdkResults.panelRecordList,
        outputs: {
          openPath: { kind: "scalar", type: "string" },
          favorited: { kind: "scalar", type: "boolean" },
          canMoveUp: { kind: "scalar", type: "boolean" },
          canMoveDown: { kind: "scalar", type: "boolean" },
          unavailable: { kind: "scalar", type: "boolean" },
        },
      },
      status: {
        source: "type",
        parameterMode: "fixed",
        params: { object: "graphNode", objectType: "keyword", primaryKey: "keyword" },
        result: sdkResults.panelRecord,
        outputs: {
          favorited: { kind: "scalar", type: "boolean" },
          className: { kind: "scalar", type: "string" },
          primaryKey: { kind: "scalar", type: "string" },
          title: { kind: "scalar", type: "string" },
        },
      },
      dashboardCardsStatus: {
        source: "type",
        parameterMode: "fixed",
        params: {},
        result: sdkResults.panelRecord,
        outputs: {
          missingCount: { kind: "scalar", type: "number" },
          metricCount: { kind: "scalar", type: "number" },
          chartCount: { kind: "scalar", type: "number" },
        },
      },
    },
    operations: [ADD_FAVORITE, REMOVE_FAVORITE, MOVE_FAVORITE],
  },
  [RECENT_VISIT]: {
    ...describeType("recentVisit"),
    reads: {
      list: {
        source: "type",
        parameterMode: "fixed",
        params: { limit: "size" },
        result: sdkResults.panelRecordList,
        outputs: {
          openPath: { kind: "scalar", type: "string" },
        },
      },
    },
  },
};
