import { SERVICE_LOG } from "@ontomato/contracts/platform-object-types";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import type { LogLevel, ParsedLogRecord } from "@ontomato/contracts/observe";
import { subscribeLiveLogs } from "../../platform/diagnosis/observe/live-logs";
import { assertManagement } from "../../identity/management";
import { workbenchProduct } from "../../product/installed";
import { HttpError } from "../../utils/errors";
import type { RegisteredContinuousReadSink, RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { localReadRegistration } from "../product-panels/registered-data-read";

function requireWorkbenchSource(params: Record<string, unknown>) {
  if (params.source !== "workbench")
    throw new HttpError(422, "The workbench service log read requires the workbench source", "PANEL_READ_INPUT_INVALID");
}

function filterFromParams(params: Record<string, unknown>) {
  return {
    ...(params.level !== undefined ? { level: [params.level as LogLevel] } : {}),
    ...(params.keyword !== undefined ? { keyword: String(params.keyword) } : {}),
  };
}

async function openLiveLogRead(
  context: Parameters<NonNullable<RegisteredDataReadRegistration["continuous"]>["open"]>[0],
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  requireWorkbenchSource(context.params);
  const source = workbenchProduct().logSource;
  const filter = filterFromParams(context.params);
  return subscribeLiveLogs(
    `panel-${context.owner.userId ?? "reader"}-${Date.now()}`,
    { ...filter, source: [source], ...(position !== undefined ? { sinceSeq: Number(position) } : {}) },
    (seq, record: ParsedLogRecord) => {
      // The source only reports a retention gap when resuming from a position.
      const gap = seq === -1;
      sink.append([record], gap ? position! : seq, gap);
    },
  );
}

export const liveLogDataReadRegistrations: RegisteredDataReadRegistration[] = [
  {
    ...localReadRegistration(SERVICE_LOG, "workbenchLines", {
      read: () => {
        throw new Error("Service log lines are delivered only as an append read");
      },
    }),
    continuous: {
      delivery: "append",
      admit: context => {
        requireWorkbenchSource(context.params);
        return assertManagement(workbenchManagement.opsLogsRead, context.owner, context.credentials);
      },
      open: openLiveLogRead,
    },
  },
];
