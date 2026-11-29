import {
  applicationCatalogueEntriesSchema, applicationEntryMenuSchema, productPanelUsedBySchema,
  productProjectionUsedBySchema,
} from "../product-catalogue-values";
import { panelMembersPayloadSchema } from "../panel-member-values";
import { productObjectAccessSchema } from "../object-policy-access";
import { productComponentDefinitionSchema } from "../apps-sdk";
import { sdkGenericPanelReadResultShapes as sdkResults } from "../panel-operations";
import {
  AGENT_SESSION, APPLICATION, APPLICATION_CREATE_DRAFT, APPLICATION_DELETE_DRAFT, APPLICATION_PANEL_USE,
  APPLICATION_PUBLISH_BUILDER_SOURCE, APPLICATION_RESTORE_SOURCE_COMMIT,
  APPLICATION_ROLLBACK_BUILDER_RELEASE, APPLICATION_SYNC_BUILDER_SOURCE, APPLICATION_UPDATE_BUILDER_META,
  ONTOLOGY_TYPE, PRODUCT_PANEL, PRODUCT_PROJECTION, RENEW_TRIGGER_CREDENTIAL, RESET_HOME_PANEL,
  SDK_COMPONENT, SET_HOME_PANEL,
} from "../platform-object-identifiers";
import {
  catalogueRecord, countRead, definitionFormParams, describeType, modelReads, referenceReads,
  type OwnerObjectDeclaration,
} from "../platform-read-declarations";

const catalogueQuery = {
  source: "type", parameterMode: "fixed",
  params: { search: "keyword", scope: "productScope", sort: "productSort", cursor: "cursor", size: "size" },
} as const;

const productCatalogueFormReads = { form: modelReads.form, createForm: modelReads.createForm };

const productCatalogueOperations = (type: string, collection: string) => [
  `${type}.save`, `${collection}.copy`, `${collection}.delete`, `${collection}.grant`, `${collection}.revoke`, `${collection}.share`,
];

const applicationCatalogueMenuShape = {
  id: "platform:ApplicationCatalogue/Menu", schema: applicationEntryMenuSchema, replaces: ["panelApplicationMenu"],
  meaning: "The application catalogue owner's visible menu: localized names, groups and admitted entries in menu order.",
} as const;

const applicationCatalogueEntriesShape = {
  id: "platform:ApplicationCatalogue/Entries", schema: applicationCatalogueEntriesSchema, replaces: ["applicationEntries"],
  meaning: "The application catalogue owner's entry table: entry routing, menu groups, panel uses, frame panel and theme facts for one application.",
} as const;

const productProjectionUsedByShape = {
  id: "platform:ProductProjection/UsedBy", schema: productProjectionUsedBySchema, replaces: ["productProjectionUsedBy"],
  meaning: "The product projection owner's usage facts: visible panels using it and the count of hidden users.",
} as const;

const productPanelUsedByShape = {
  id: "platform:ProductPanel/UsedBy", schema: productPanelUsedBySchema, replaces: ["productPanelUsedBy"],
  meaning: "The product panel owner's usage facts: visible panel users, hidden count, application entries and object types that reference the panel.",
} as const;

const productPanelMembersShape = {
  id: "platform:ProductPanel/Members", schema: panelMembersPayloadSchema, replaces: ["productPanelMembers"],
  meaning: "The product panel owner's member manifest indexed by member name, preserving member positions and placement facts.",
} as const;

const productAuthorizationObjectAccessShape = {
  id: "platform:ProductAuthorization/ObjectAccess", schema: productObjectAccessSchema, replaces: ["productObjectAccess"],
  meaning: "The product authorization owner's access facts for one product object: shared state and each policy's USE or EDIT grant.",
} as const;

const sDKComponentDefinitionShape = {
  id: "platform:SDKComponent/Definition", schema: productComponentDefinitionSchema, replaces: ["sdkComponentDefinition"],
  meaning: "The SDK component owner's complete component definition: declared data ports, inputs, outputs, config and authoring metadata.",
} as const;

export const productCatalogueTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [SDK_COMPONENT]: {
    ...describeType("sdkComponent", "product"),
    reads: {
      count: countRead,
      catalogue: { source: "type", parameterMode: "fixed", params: { search: "keyword" }, result: sdkResults.panelRecordList },
      definition: { source: "object", parameterMode: "fixed", params: {}, result: sDKComponentDefinitionShape },
      record: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
      dataRows: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      configRows: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      inputRows: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      outputRows: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      operationRows: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
    },
  },
  [PRODUCT_PROJECTION]: {
    ...describeType("productProjection", "product"),
    reads: {
      ...productCatalogueFormReads,
      query: {
        ...catalogueQuery,
        params: {
          ...catalogueQuery.params,
          componentId: "productProjectionComponent",
          objectType: "productProjectionObjectType",
        },
        result: sdkResults.panelRecordQuery,
      },
      componentOptions: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: SDK_COMPONENT },
      objectTypeOptions: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList, rowType: ONTOLOGY_TYPE },
      record: {
        ...catalogueRecord,
        result: sdkResults.panelRecord,
        outputs: {
          canEdit: { kind: "scalar", type: "boolean" },
          canGrant: { kind: "scalar", type: "boolean" },
          canDelete: { kind: "scalar", type: "boolean" },
          canCopy: { kind: "scalar", type: "boolean" },
          isBuiltin: { kind: "scalar", type: "boolean" },
          isChart: { kind: "scalar", type: "boolean" },
          domainShared: { kind: "scalar", type: "boolean" },
          revision: { kind: "scalar", type: "number" },
          usedByCount: { kind: "scalar", type: "number" },
          hiddenUsedByCount: { kind: "scalar", type: "number" },
        },
      },
      usedBy: { ...catalogueRecord, result: productProjectionUsedByShape },
      usedByRows: { ...catalogueRecord, result: sdkResults.panelRecordList, rowType: PRODUCT_PANEL },
      referenceGraph: { ...catalogueRecord, result: sdkResults.panelRecord },
      grants: { ...catalogueRecord, result: productAuthorizationObjectAccessShape },
      grantRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      dataRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      configRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      inputRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      outputRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      operationRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
    },
    operations: productCatalogueOperations(PRODUCT_PROJECTION, "productProjections"),
  },
  [PRODUCT_PANEL]: {
    ...describeType("productPanel", "product"),
    reads: {
      options: { ...referenceReads.options, params: { keyword: "keyword", page: "page" } },
      ...productCatalogueFormReads,
      query: { ...catalogueQuery, params: { ...catalogueQuery.params, template: "productTemplate" }, result: sdkResults.panelRecordQuery },
      unavailable: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList },
      record: {
        ...catalogueRecord,
        result: sdkResults.panelRecord,
        outputs: {
          canEdit: { kind: "scalar", type: "boolean" },
          canGrant: { kind: "scalar", type: "boolean" },
          canDelete: { kind: "scalar", type: "boolean" },
          isBuiltin: { kind: "scalar", type: "boolean" },
          isTemplate: { kind: "scalar", type: "boolean" },
          domainShared: { kind: "scalar", type: "boolean" },
          revision: { kind: "scalar", type: "number" },
          hiddenUsedByCount: { kind: "scalar", type: "number" },
          unavailable: { kind: "scalar", type: "boolean" },
          unavailableReason: { kind: "scalar", type: "string" },
        },
      },
      usedBy: { ...catalogueRecord, result: productPanelUsedByShape },
      usedByRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      referenceGraph: { ...catalogueRecord, result: sdkResults.panelRecord },
      grants: { ...catalogueRecord, result: productAuthorizationObjectAccessShape },
      grantRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      members: { ...catalogueRecord, result: productPanelMembersShape },
      memberRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      sourceFiles: { ...catalogueRecord, result: sdkResults.panelRecordList },
      sourceFile: {
        source: "object", parameterMode: "fixed", params: { path: "skillFilePath" },
        requiredParams: ["path"], result: sdkResults.panelRecord,
      },
      homePanel: {
        source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord,
        outputs: {
          isCustomHome: { kind: "scalar", type: "boolean" },
          panelId: { kind: "scalar", type: "string" },
          unavailable: { kind: "scalar", type: "boolean" },
        },
      },
    },
    operations: [...productCatalogueOperations(PRODUCT_PANEL, "productPanels"), SET_HOME_PANEL, RESET_HOME_PANEL],
  },
  [APPLICATION]: {
    ...describeType("application", "product"),
    reads: {
      count: countRead,
      query: {
        source: "type", parameterMode: "fixed",
        params: { search: "keyword", scope: "applicationScope", sort: "applicationSort", cursor: "cursor", size: "size" },
        result: sdkResults.panelRecordQuery,
      },
      available: {
        source: "type", parameterMode: "fixed",
        params: { category: "applicationGalleryCategory", search: "keyword", favoritesOnly: "favoritesOnly" },
        result: sdkResults.panelRecordQuery,
        outputs: {
          openPath: { kind: "scalar", type: "string" },
        },
      },
      record: {
        ...catalogueRecord,
        result: sdkResults.panelRecord,
        outputs: {
          canMaintain: { kind: "scalar", type: "boolean" },
          canEditEntries: { kind: "scalar", type: "boolean" },
          openPath: { kind: "scalar", type: "string" },
        },
      },
      entries: { ...catalogueRecord, result: applicationCatalogueEntriesShape },
      entryRows: { ...catalogueRecord, result: sdkResults.panelRecordList },
      usedPanels: { ...catalogueRecord, result: sdkResults.panelRecordList, rowType: PRODUCT_PANEL },
      referenceGraph: { ...catalogueRecord, result: sdkResults.panelRecord },
      form: {
        ...modelReads.form,
        params: { ...definitionFormParams, section: "applicationFormSection", entryId: "applicationEntryId" },
        requiredParams: ["section"],
      },
      createForm: modelReads.createForm,
      builderProjects: {
        source: "type",
        parameterMode: "fixed",
        params: { search: "keyword" },
        result: sdkResults.panelRecordList,
      },
      builderProject: {
        source: "object",
        parameterMode: "fixed",
        params: {},
        result: sdkResults.panelRecord,
        outputs: {
          appId: { kind: "scalar", type: "string" },
          name: { kind: "scalar", type: "string" },
          icon: { kind: "scalar", type: "string" },
          published: { kind: "scalar", type: "boolean" },
          workspaceId: { kind: "scalar", type: "string" },
          busy: { kind: "scalar", type: "boolean" },
          materialized: { kind: "scalar", type: "boolean" },
          sourceKind: { kind: "scalar", type: "string" },
          headCommit: { kind: "scalar", type: "string" },
          shortHeadCommit: { kind: "scalar", type: "string" },
          openPath: { kind: "scalar", type: "string" },
          managePath: { kind: "scalar", type: "string" },
          hasDrift: { kind: "scalar", type: "boolean" },
          driftCount: { kind: "scalar", type: "number" },
          hasConflicts: { kind: "scalar", type: "boolean" },
          conflictCount: { kind: "scalar", type: "number" },
          canEditEntries: { kind: "scalar", type: "boolean" },
          currentReleaseId: { kind: "scalar", type: "string" },
          activeRunId: { kind: "scalar", type: "string" },
          driftItemsJson: { kind: "scalar", type: "string" },
          conflictFilesJson: { kind: "scalar", type: "string" },
          previewEntriesJson: { kind: "scalar", type: "string" },
        },
      },
      builderSessions: {
        source: "object",
        parameterMode: "fixed",
        params: { cursor: "cursor", size: "size", limit: "limit" },
        result: sdkResults.panelRecordQuery,
        rowType: AGENT_SESSION,
        rereadOnObjectTypes: true,
      },
      sourceFiles: {
        source: "object",
        parameterMode: "fixed",
        params: { commit: "workspaceCommit" },
        result: sdkResults.panelRecordList,
      },
      sourceFile: {
        source: "object",
        parameterMode: "fixed",
        params: { path: "workspacePath", commit: "workspaceCommit" },
        requiredParams: ["path"],
        result: sdkResults.panelRecord,
      },
      sourceCommits: {
        source: "object",
        parameterMode: "fixed",
        params: { cursor: "cursor", size: "size", offset: "offset", limit: "limit" },
        result: sdkResults.panelRecordQuery,
      },
      sourceDiff: {
        source: "object",
        parameterMode: "fixed",
        params: { target: "workspaceDiffTarget" },
        result: sdkResults.panelRecord,
      },
      sourceReleases: {
        source: "object",
        parameterMode: "fixed",
        params: {},
        result: sdkResults.panelRecordList,
      },
      builderCreateForm: {
        source: "type",
        parameterMode: "fixed",
        params: definitionFormParams,
        result: sdkResults.panelFormDescription,
      },
      builderMetaForm: {
        source: "object",
        parameterMode: "fixed",
        params: definitionFormParams,
        result: sdkResults.panelFormDescription,
      },
      builderPublishForm: {
        source: "object",
        parameterMode: "fixed",
        params: { ...definitionFormParams, defaultCommit: "workspaceCommit" },
        result: sdkResults.panelFormDescription,
      },
    },
    operations: [
      `${APPLICATION}.save`, "applications.delete", "applications.addEntry", "applications.updateEntry",
      "applications.deleteEntry",
      APPLICATION_CREATE_DRAFT, APPLICATION_UPDATE_BUILDER_META, APPLICATION_DELETE_DRAFT,
      APPLICATION_RESTORE_SOURCE_COMMIT, APPLICATION_SYNC_BUILDER_SOURCE,
      APPLICATION_PUBLISH_BUILDER_SOURCE, APPLICATION_ROLLBACK_BUILDER_RELEASE,
      RENEW_TRIGGER_CREDENTIAL,
    ],
  },
  [APPLICATION_PANEL_USE]: {
    ...describeType("applicationPanelUse"),
    reads: { visible: { source: "type", parameterMode: "fixed", params: {}, result: applicationCatalogueMenuShape } },
  },
};
