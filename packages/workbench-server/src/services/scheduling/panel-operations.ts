import { TRIGGER } from "@ontomato/contracts/platform-object-types";
import { panelRecordSchema } from "@ontomato/contracts/panel-projection";
import { createScheduledTaskServerOperations } from "@ontomato/platform-schedules/panel-server-operations";
import { tForLocale } from "../../i18n";
import { readViaJava } from "../product-panels/java-panel-reads";
import { readyPayload } from "../product-panels/registered-data-read";
import type { PanelOperationHost } from "../product-panels/server-operations";

export const scheduledTaskServerOperations = createScheduledTaskServerOperations(
  tForLocale,
  async ({ executor: { owner, credentials } }: PanelOperationHost) => {
    const { results } = await readViaJava(owner, [{
      source: { kind: "direct" },
      call: { type: TRIGGER, name: "status", parameters: {} },
    }], credentials);
    return panelRecordSchema.parse(readyPayload(results[0]!).payload).label;
  },
);
