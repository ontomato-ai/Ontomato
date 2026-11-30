import {
  panelGraphConnectionsSchema, panelGraphOverviewSchema, platformOntologyCountsResponseSchema,
  platformOntologyNeighborsResponseSchema, platformOntologyStartResponseSchema,
} from "../platform-ontology-data";
import { panelRelationNeighborsSchema } from "../panel-read-values";
import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  ATTRIBUTE, CLEAR_OBJECT_DETAIL_PANEL, DELETE_ATTRIBUTE, DELETE_OBJECT_TYPE, DELETE_RELATIONSHIP,
  OBJECT_TYPE, ONTOLOGY_RELATION_KIND, ONTOLOGY_TYPE, RELATIONSHIP, SAVE_OBJECT_DETAIL_PANEL,
  SET_PRIMARY_KEY,
} from "../platform-object-identifiers";
import {
  countRead, definitionFormParams, describeType, metadataList, modelReads, referenceReads,
  type OwnerObjectDeclaration, type OwnerReadDeclaration,
} from "../platform-read-declarations";

const ontologyTypeDetailList = {
  source: "type", parameterMode: "fixed", params: { type: "ontologyType" },
  requiredParams: ["type"], result: sdkResults.panelRecordList,
} as const satisfies OwnerReadDeclaration;
/** Every expanded edge that starts at or ends on the type, one row per edge rather than per relation kind. */

const ontologyTypeRelationList = {
  ...ontologyTypeDetailList, rowType: ONTOLOGY_RELATION_KIND,
} as const satisfies OwnerReadDeclaration;

const ontologyInstanceDetailPath = { kind: "scalar", type: "string" } as const;
/** Where the owner's own modeling editor opens the selected class or relation. */

const modelingPathOutput = { kind: "scalar", type: "string" } as const;
/** A catalogue searched and paged like the business knowledge list, for definitions with no further filter. */

const customerQueryParams = { search: "keyword", page: "page", size: "size", filters: "recordFilters", sort: "recordSort" } as const;

const customerQuery = { source: "type", parameterMode: "fixed", params: customerQueryParams, result: sdkResults.panelRecordQuery } as const;

const modelListByClass = { source: "type", parameterMode: "fixed", params: { className: "className" }, result: sdkResults.panelRecordList } as const;

const ontologyGraphCountsShape = {
  id: "platform:OntologyGraph/Counts", schema: platformOntologyCountsResponseSchema, replaces: ["panelGraphCounts"],
  meaning: "counts has one item per type with its layer and status; a missing count is unavailable, not zero. reason explains unavailable counts.",
} as const;

const ontologyGraphStartShape = {
  id: "platform:OntologyGraph/Start", schema: platformOntologyStartResponseSchema, replaces: ["panelGraphStart"],
  meaning: "node is the permitted start object with className, primaryKey, layer and label. A null node means the reader has no start object.",
} as const;

const ontologyGraphNeighborsShape = {
  id: "platform:OntologyGraph/Neighbors", schema: platformOntologyNeighborsResponseSchema, replaces: ["panelGraphNeighbors"],
  meaning: "The graph owner's neighbor page around one node: ordered edges, node facts, continuation position and per-relation truncation.",
} as const;

const ontologyGraphOverviewShape = {
  id: "platform:OntologyGraph/Overview", schema: panelGraphOverviewSchema, replaces: ["panelGraphOverview"],
  meaning: "A READY overview carries the graph version and sampleToken for its sampled nodes. nodeCount is the total instance count; nodes.length is the sample size. A missing or null edgeCount does not indicate zero edges.",
} as const;

const ontologyGraphConnectionsShape = {
  id: "platform:OntologyGraph/Connections", schema: panelGraphConnectionsSchema, replaces: ["panelGraphConnections"],
  meaning: "Edges and truncation for the sampled nodes, with per-relation state when provided.",
} as const;

const relationshipNeighborsShape = {
  id: "platform:Relationship/Neighbors", schema: panelRelationNeighborsSchema, replaces: ["panelRelationNeighbors"],
  meaning: "The relationship read owner's neighbor page: graph neighbors plus per-relationship availability and truncation facts.",
} as const;

export const ontologyModelTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [OBJECT_TYPE]: {
    ...describeType("objectType", "fact"),
    reads: {
      ...modelReads, ...metadataList, ...referenceReads, count: countRead,
      browsable: metadataList.list,
      instances: {
        ...customerQuery, params: { className: "className", ...customerQueryParams }, requiredParams: ["className"],
        outputs: { detailPath: ontologyInstanceDetailPath },
      },
      instanceRecord: {
        source: "type", parameterMode: "fixed", params: { object: "graphNode" },
        requiredParams: ["object"], result: sdkResults.panelRecord,
        outputs: { typeLabel: { kind: "scalar", type: "string" }, detailPath: ontologyInstanceDetailPath },
      },
      instanceNeighbors: {
        source: "type", parameterMode: "fixed",
        params: { node: "graphNode", relationKinds: "relationKinds", targetClass: "className", direction: "neighborDirection",
          limit: "neighborsLimit", offset: "nonNegativeInt" },
        requiredParams: ["node"], result: ontologyGraphNeighborsShape,
      },
      instanceGraphOverview: { source: "type", parameterMode: "fixed", params: {}, result: ontologyGraphOverviewShape },
      instanceGraphConnections: {
        source: "type", parameterMode: "fixed", params: { version: "keyword", sampleToken: "keyword" },
        meaning: "Read instanceGraphOverview first through the same projection selection. From its READY value, copy version to runtimeParams.version and sampleToken, when present, to runtimeParams.sampleToken on the read request. version is required. Without a token the owner uses its cached sample for that version and reader scope; for an expired or changed sample, read the overview again.",
        requiredParams: ["version"], result: ontologyGraphConnectionsShape,
      },
      instanceGraphStatistics: { source: "type", parameterMode: "fixed", params: {}, result: ontologyGraphCountsShape },
      instanceGraphClasses: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      instanceGraphSearch: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", className: "className", version: "keyword" }, result: sdkResults.panelRecordQuery,
      },
      detailPanel: {
        ...modelReads.record,
        outputs: {
          configured: { kind: "scalar", type: "boolean" },
          panelId: { kind: "scalar", type: "string" },
          panelStatus: { kind: "scalar", type: "string" },
          canConfigure: { kind: "scalar", type: "boolean" },
        },
      },
      detailPanelForm: modelReads.form,
      inlineForm: modelReads.form,
      productGraph: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
      record: {
        ...modelReads.record,
        outputs: {
          modelingPath: modelingPathOutput,
          className: { kind: "scalar", type: "string" },
          primaryKeyStatus: { kind: "scalar", type: "string" },
          primaryKeyName: { kind: "scalar", type: "string" },
          primaryKeyShowName: { kind: "scalar", type: "string" },
          primaryKeyCount: { kind: "scalar", type: "number" },
          attributeCount: { kind: "scalar", type: "number" },
          businessKeyCount: { kind: "scalar", type: "number" },
          relationshipCount: { kind: "scalar", type: "number" },
        },
      },
    },
    operations: [`${OBJECT_TYPE}.save`, DELETE_OBJECT_TYPE, SAVE_OBJECT_DETAIL_PANEL, CLEAR_OBJECT_DETAIL_PANEL],
  },
  [ATTRIBUTE]: {
    ...describeType("attribute", "fact"),
    reads: {
      ...modelReads, list: modelListByClass, count: countRead,
      browsable: { ...modelListByClass, requiredParams: ["className"] },
      inlineForm: modelReads.form,
      record: {
        ...modelReads.record,
        outputs: {
          isPrimaryKey: { kind: "scalar", type: "boolean" },
          className: { kind: "scalar", type: "string" },
        },
      },
    },
    operations: [`${ATTRIBUTE}.save`, DELETE_ATTRIBUTE, SET_PRIMARY_KEY],
  },
  [RELATIONSHIP]: {
    ...describeType("relationship", "fact"),
    reads: {
      ...modelReads, list: modelListByClass, count: countRead,
      record: { ...modelReads.record, outputs: { modelingPath: modelingPathOutput } },
    },
    operations: [`${RELATIONSHIP}.save`, DELETE_RELATIONSHIP],
  },
};

export const ontologyCatalogueTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [ONTOLOGY_TYPE]: {
    ...describeType("ontologyType"),
    reads: {
      count: countRead,
      counts: { ...metadataList.list, result: ontologyGraphCountsShape },
      countRows: metadataList.list,
      start: { source: "type", parameterMode: "fixed", params: {}, result: ontologyGraphStartShape },
      neighbors: {
        source: "type", parameterMode: "fixed", params: {
          node: "graphNode", relationKinds: "relationKinds", layers: "layers", targetClass: "className",
          direction: "neighborDirection", limit: "neighborsLimit", offset: "nonNegativeInt",
        },
        requiredParams: ["node"], result: ontologyGraphNeighborsShape,
      },
      ...metadataList,
      graphNodes: metadataList.list,
      instanceGraphClasses: metadataList.list,
      instanceSearch: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", className: "className", page: "page" }, result: sdkResults.panelRecordQuery,
      },
      instances: {
        source: "type", parameterMode: "fixed",
        params: { className: "className", search: "keyword", page: "page", size: "size" },
        requiredParams: ["className"], result: sdkResults.panelRecordQuery,
        outputs: { detailPath: ontologyInstanceDetailPath },
      },
      instanceRecord: {
        source: "type", parameterMode: "fixed", params: { object: "graphNode" },
        requiredParams: ["object"], result: sdkResults.panelRecord,
        outputs: { typeLabel: { kind: "scalar", type: "string" }, detailPath: ontologyInstanceDetailPath },
      },
      record: {
        source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          directoryPath: { kind: "scalar", type: "string" },
          directoryName: { kind: "scalar", type: "string" },
        },
      },
      properties: ontologyTypeDetailList,
      typeRelations: ontologyTypeRelationList,
      reads: ontologyTypeDetailList,
      operations: ontologyTypeDetailList,
    },
  },
  [ONTOLOGY_RELATION_KIND]: {
    ...describeType("ontologyRelationKind"),
    reads: { ...metadataList, count: countRead, graphEdges: metadataList.list, record: modelReads.record },
  },
};

export const customerObjectReadContributions: Readonly<Record<string, OwnerReadDeclaration>> = {
  query: customerQuery,
  record: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
  form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
  createForm: { source: "type", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
};
export const customerRelationReadContributions: Readonly<Record<string, OwnerReadDeclaration>> = {
  neighbors: {
    source: "type", parameterMode: "fixed", params: { node: "graphNode", relationKinds: "relationKinds", limit: "neighborsLimit", offset: "nonNegativeInt" },
    requiredParams: ["node"], result: relationshipNeighborsShape,
  },
};
