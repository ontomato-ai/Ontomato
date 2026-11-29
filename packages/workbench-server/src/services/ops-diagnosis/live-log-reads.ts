import { SERVICE_LOG } from "@ontomato/contracts/platform-object-types";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import type { LogLevel, ParsedLogRecord } from "@ontomato/contracts/observe";
import type { ServiceLogSourceRole } from "@ontomato/contracts/panel-projection";
import { subscribeLiveLogs } from "../../platform/diagnosis/observe/live-logs";
import { assertManagement } from "../../identity/management";
import { workbenchProduct } from "../../product/installed";
import type { RegisteredContinuousReadSink, RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { continuousErrorResponse, localReadRegistration } from "../product-panels/registered-data-read";

function filterFromParams(params: Record<string, unknown>) {
  return {
    ...(params.level !== undefined ? { level: [params.level as LogLevel] } : {}),
    ...(params.keyword !== undefined ? { keyword: String(params.keyword) } : {}),
    ...(params.position !== undefined ? { sinceSeq: Number(params.position) } : {}),
  };
}

async function openLiveLogRead(
  context: Parameters<NonNullable<RegisteredDataReadRegistration["continuous"]>["open"]>[0],
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
) {
  const role = context.params.source as ServiceLogSourceRole;
  const source = role === "workbench" ? workbenchProduct().logSource : role;
  const filter = filterFromParams(context.params);
  const resumePosition = position ?? filter.sinceSeq;
  return subscribeLiveLogs(
    `panel-${context.owner.userId ?? "reader"}-${Date.now()}`,
    { ...filter, source: [source], ...(resumePosition !== undefined ? { sinceSeq: Number(resumePosition) } : {}) },
    (seq, record: ParsedLogRecord) => {
      // The source only reports a retention gap when resuming from a position.
      const gap = seq === -1;
      sink.append([record], gap ? resumePosition! : seq, gap);
    },
    error => sink.end(continuousErrorResponse(error)),
    { token: context.credentials.token },
  );
}

export const liveLogDataReadRegistrations: RegisteredDataReadRegistration[] = [
  {
    ...localReadRegistration(SERVICE_LOG, "lines", {
      read: () => {
        throw new Error("Service log lines are delivered only as an append read");
      },
    }),
    continuous: {
      delivery: "append",
      admit: context => assertManagement(workbenchManagement.opsLogsRead, context.owner, context.credentials),
      open: openLiveLogRead,
    },
  },
];
