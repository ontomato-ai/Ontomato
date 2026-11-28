import { z } from "zod";
import { applicationCatalogueEntriesSchema } from "@ontomato/contracts/application-catalogue";
import { productComponentDefinitionSchema } from "@ontomato/contracts/apps-sdk";
import { panelManifestSchema } from "@ontomato/contracts/panel-manifest";
import { agentObjectAccessSchema, productObjectAccessSchema } from "@ontomato/contracts/object-policy-access";
import {
  applicationEntryMenuSchema, productPanelUsedBySchema, productProjectionUsedBySchema,
} from "@ontomato/contracts/product-panels";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";

const productPanelMembersSchema = z.record(panelManifestSchema.innerType().shape.members).readonly();

export const productReadResultShapes: readonly PanelReadResultShape[] = [
  {
    id: "platform:ApplicationCatalogue/Menu", schema: applicationEntryMenuSchema, replaces: ["panelApplicationMenu"],
    meaning: "The application catalogue owner's visible menu: localized names, groups and admitted entries in menu order.",
  },
  {
    id: "platform:ApplicationCatalogue/Entries", schema: applicationCatalogueEntriesSchema, replaces: ["applicationEntries"],
    meaning: "The application catalogue owner's entry table: entry routing, menu groups, panel uses, frame panel and theme facts for one application.",
  },
  {
    id: "platform:ProductProjection/UsedBy", schema: productProjectionUsedBySchema, replaces: ["productProjectionUsedBy"],
    meaning: "The product projection owner's usage facts: visible panels using it and the count of hidden users.",
  },
  {
    id: "platform:ProductPanel/UsedBy", schema: productPanelUsedBySchema, replaces: ["productPanelUsedBy"],
    meaning: "The product panel owner's usage facts: visible panel users, hidden count, application entries and object types that reference the panel.",
  },
  {
    id: "platform:ProductPanel/Members", schema: productPanelMembersSchema, replaces: ["productPanelMembers"],
    meaning: "The product panel owner's member manifest indexed by member name, preserving member positions and placement facts.",
  },
  {
    id: "platform:ProductAuthorization/ObjectAccess", schema: productObjectAccessSchema, replaces: ["productObjectAccess"],
    meaning: "The product authorization owner's access facts for one product object: shared state and each policy's USE or EDIT grant.",
  },
  {
    id: "platform:AgentAuthorization/ObjectAccess", schema: agentObjectAccessSchema, replaces: ["agentObjectAccess"],
    meaning: "The agent authorization owner's access facts: whether the object is shared and each policy grant with its level.",
  },
  {
    id: "platform:SDKComponent/Definition", schema: productComponentDefinitionSchema, replaces: ["sdkComponentDefinition"],
    meaning: "The SDK component owner's complete component definition: declared data ports, inputs, outputs, config and authoring metadata.",
  },
];
