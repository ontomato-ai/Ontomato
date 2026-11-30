import {
  CHECK_EXTERNAL_MCP_SERVICE, CREATE_EXTERNAL_MCP_SERVICE, DELETE_EXTERNAL_MCP_SERVICE,
  EXTERNAL_MCP_SERVICE, PUBLISHED_MCP_SERVICE,
} from "../platform-object-identifiers";
import {
  describeType, metadataList, modelReads, objectListRead, referenceReads, type OwnerObjectDeclaration,
} from "../platform-read-declarations";

export const mcpTypes: Readonly<Record<string, OwnerObjectDeclaration>> = {
  [PUBLISHED_MCP_SERVICE]: {
    ...describeType("publishedMcpService"),
    reads: { ...metadataList, record: modelReads.record, tools: objectListRead },
  },
  [EXTERNAL_MCP_SERVICE]: {
    ...describeType("externalMcpService"),
    reads: {
      ...referenceReads,
      ...metadataList,
      ...modelReads,
      tools: objectListRead,
    },
    operations: [CREATE_EXTERNAL_MCP_SERVICE, `${EXTERNAL_MCP_SERVICE}.save`, CHECK_EXTERNAL_MCP_SERVICE, DELETE_EXTERNAL_MCP_SERVICE],
  },
};
