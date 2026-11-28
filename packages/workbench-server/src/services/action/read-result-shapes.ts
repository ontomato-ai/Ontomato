import { actionDefinitionSchema, actionExplanationSchema } from "@ontomato/contracts/action-panel";
import { annotatedCodeSchema } from "@ontomato/contracts/annotated-code";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";

export const actionReadResultShapes: readonly PanelReadResultShape[] = [
  {
    id: "platform:Action/Definition", schema: actionDefinitionSchema, replaces: ["actionDefinition"],
    meaning: "The data engine's stable definition of one Action: targets, reads, writes, parameters, effects and checks in the reader's language.",
  },
  {
    id: "platform:Action/Explanation", schema: actionExplanationSchema, replaces: ["actionExplanation"],
    meaning: "The data engine's structured explanation of one Action's code, including recursive segments, business meanings and source positions.",
  },
  {
    id: "platform:Action/AnnotatedCode", schema: annotatedCodeSchema, replaces: ["annotatedCode"],
    meaning: "Executable code annotated by the Action owner with one-based line ranges, localized labels, details and optional summary sections.",
  },
];
