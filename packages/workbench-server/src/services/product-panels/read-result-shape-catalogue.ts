import { sdkGenericPanelReadResultShapes } from "@ontomato/contracts/panel-operations";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";
import { actionReadResultShapes } from "../action/read-result-shapes";
import { dashboardReadResultShapes } from "../dashboard/read-result-shapes";
import { ontologyGraphReadResultShapes } from "../platform-ontology/read-result-shapes";
import { schedulingReadResultShapes } from "../scheduling/read-result-shapes";
import { productReadResultShapes } from "./read-result-shapes";

/** Deployment composition of the shape declarations contributed by the SDK generic layer and domain owners. */
export const contributedPanelReadResultShapes: readonly PanelReadResultShape[] = [
  ...Object.values(sdkGenericPanelReadResultShapes),
  ...actionReadResultShapes,
  ...dashboardReadResultShapes,
  ...ontologyGraphReadResultShapes,
  ...schedulingReadResultShapes,
  ...productReadResultShapes,
];
const byId = new Map(contributedPanelReadResultShapes.map(shape => [shape.id, shape]));

export function panelReadResultShapeById(id: string): PanelReadResultShape | undefined {
  return byId.get(id);
}
