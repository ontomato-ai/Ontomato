import { runtimeJsonObjectSchema } from "@ontomato/contracts/agent-runtime-values";
import { dashboardMetricOutputSchema, metricResultParameters, type DashboardMetricReference } from "@ontomato/contracts/dashboard";
import { METRIC_VIEW } from "@ontomato/contracts/platform-object-types";
import type { JavaPanelRead } from "../product-panels/java-panel-reads";
import {
  ownerReadRegistration,
  type RegisteredDataReadContext,
  type RegisteredDataReadRegistration,
} from "../product-panels/registered-data-read";
import { withReadDirective } from "../product-panels/read-directive";

interface MetricReadPlan {
  call: NonNullable<JavaPanelRead["call"]>;
  present(payload: unknown): unknown;
}

export function metricCall({ metricId, parameters }: Pick<DashboardMetricReference, "metricId" | "parameters">): NonNullable<JavaPanelRead["call"]> {
  return { type: METRIC_VIEW, name: "result", parameters: { primaryKey: metricId, parameters } };
}

/** The metric owner's public output carries source types; the read envelope carries the same fact for rereads. */
export function presentedMetricOutput(payload: unknown) {
  const output = dashboardMetricOutputSchema.parse(payload);
  return withReadDirective(output, output.sourceObjectTypes !== undefined ? { sourceObjectTypes: output.sourceObjectTypes } : {});
}

/** The metric owner's single-item read shares its explicit caller-scoped registration. */
function preparePanelMetricQuery({ selection, params }: Pick<RegisteredDataReadContext, "selection" | "params">): MetricReadPlan | undefined {
  const { typeId, method, primaryKey } = selection;
  if (typeId !== METRIC_VIEW || method !== "result") return;
  return {
    call: metricCall({ metricId: primaryKey!, parameters: metricResultParameters(runtimeJsonObjectSchema.parse(params)) }),
    present: presentedMetricOutput,
  };
}

export const dashboardMetricDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ownerReadRegistration(METRIC_VIEW, "result", ({ selection, params }) =>
    preparePanelMetricQuery({ selection, params }),
    { messageOnlyCodes: ["ONTOLOGY_QUERY_FAILED", "METRIC_VIEW_NOT_FOUND", "METRIC_VIEW_NOT_EXECUTABLE"] }),
];
