import { platformTaskRunPageSchema, platformTaskRunSchema } from "@ontomato/contracts/platform-schedules";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";

export const schedulingReadResultShapes: readonly PanelReadResultShape[] = [
  {
    id: "platform:Trigger/TaskRunPage", schema: platformTaskRunPageSchema, replaces: ["scheduledTaskRunPage"],
    meaning: "One page of scheduled-task runs in owner order, with the cursor position needed to continue the same history.",
  },
  {
    id: "platform:Trigger/TaskRun", schema: platformTaskRunSchema, replaces: ["scheduledTaskRun"],
    meaning: "One scheduled-task run with its owner timestamps, status, output facts and failure detail.",
  },
];
