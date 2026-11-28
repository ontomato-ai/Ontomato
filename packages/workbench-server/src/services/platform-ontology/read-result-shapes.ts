import {
  panelGraphConnectionsSchema, panelGraphOverviewSchema, platformOntologyCountsResponseSchema,
  platformOntologyNeighborsResponseSchema, platformOntologyStartResponseSchema,
} from "@ontomato/contracts/platform-ontology-data";
import { panelRelationNeighborsSchema } from "@ontomato/contracts/panel-projection";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";

export const ontologyGraphReadResultShapes: readonly PanelReadResultShape[] = [
  {
    id: "platform:OntologyGraph/Counts", schema: platformOntologyCountsResponseSchema, replaces: ["panelGraphCounts"],
    meaning: "The graph owner's counts by type or class, preserving layer, availability state and the difference between unauthorized/unknown and zero.",
  },
  {
    id: "platform:OntologyGraph/Start", schema: platformOntologyStartResponseSchema, replaces: ["panelGraphStart"],
    meaning: "The graph owner's start node for the current reader, or null when no start exists; node identity, layer and label keep their positions.",
  },
  {
    id: "platform:OntologyGraph/Neighbors", schema: platformOntologyNeighborsResponseSchema, replaces: ["panelGraphNeighbors"],
    meaning: "The graph owner's neighbor page around one node: ordered edges, node facts, continuation position and per-relation truncation.",
  },
  {
    id: "platform:OntologyGraph/Overview", schema: panelGraphOverviewSchema, replaces: ["panelGraphOverview"],
    meaning: "The graph owner's overview: grouped nodes, edges, sample facts and truncation that must be interpreted together.",
  },
  {
    id: "platform:OntologyGraph/Connections", schema: panelGraphConnectionsSchema, replaces: ["panelGraphConnections"],
    meaning: "The graph owner's sampled connections for one graph version and sample token, including edge and relation state.",
  },
  {
    id: "platform:Relationship/Neighbors", schema: panelRelationNeighborsSchema, replaces: ["panelRelationNeighbors"],
    meaning: "The relationship read owner's neighbor page: graph neighbors plus per-relationship availability and truncation facts.",
  },
];
