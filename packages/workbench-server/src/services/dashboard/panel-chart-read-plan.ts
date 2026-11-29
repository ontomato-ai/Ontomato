import { runtimeJsonObjectSchema } from "@ontomato/contracts/agent-runtime-values";
import { dashboardCardMetricParameters, dashboardMetricOutputSchema, metricResultParameters, type DashboardMetricReference } from "@ontomato/contracts/dashboard";
import { DASHBOARD_CARD, METRIC_VIEW } from "@ontomato/contracts/platform-object-types";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import type { ProductOwner } from "../product-governance/service-authentication";
import { requireChartReadRegistration } from "../product-panels/chart-sources";
import type { prepareProjectionDataRead } from "../product-panels/data-reads";
import type { JavaPanelRead } from "../product-panels/java-panel-reads";
import { ownerReadRegistration, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { withReadDirective } from "../product-panels/read-directive";
import { createDashboardCardReadSource } from "./chart-sources";
import { requireMatchingOutput } from "./metric-data";
import { prepareDashboardCardMetadataRead } from "./panel-reads";

interface MetricReadPlan {
  call: NonNullable<JavaPanelRead["call"]>;
  present(payload: unknown): unknown;
}

function metricCall({ metricId, parameters }: Pick<DashboardMetricReference, "metricId" | "parameters">): NonNullable<JavaPanelRead["call"]> {
  return { type: METRIC_VIEW, name: "result", parameters: { primaryKey: metricId, parameters } };
}


/** The metric owner's public output carries source types; the read envelope carries the same fact for rereads. */
function presentedMetricOutput(payload: unknown) {
  const output = dashboardMetricOutputSchema.parse(payload);
  return withReadDirective(output, output.sourceObjectTypes !== undefined ? { sourceObjectTypes: output.sourceObjectTypes } : {});
}

/** These single-item reads share the metric owner's explicit caller-scoped registrations. */
export async function preparePanelMetricQuery(
  viewer: ProductOwner,
  projection: ProductProjection,
  { selection, params }: Pick<Awaited<ReturnType<typeof prepareProjectionDataRead>>, "selection" | "params">,
  locale?: string,
): Promise<MetricReadPlan | undefined> {
  const { typeId, method, primaryKey } = selection;
  if (typeId === METRIC_VIEW && method === "result") {
    return {
      call: metricCall({ metricId: primaryKey!, parameters: metricResultParameters(runtimeJsonObjectSchema.parse(params)) }),
      present: presentedMetricOutput,
    };
  }
  if (typeId === DASHBOARD_CARD && (method === "form" || method === "metricSource"))
    return prepareDashboardCardMetadataRead(viewer, primaryKey!, method, params, locale);
  if (typeId !== DASHBOARD_CARD || method !== "result") return;
  const key = primaryKey!;
  const source = createDashboardCardReadSource(viewer);
  const registration = "metricId" in projection && projection.metricId !== undefined
    ? requireChartReadRegistration(projection, key)
    : undefined;
  const parameters = runtimeJsonObjectSchema.parse(params);
  const card = await (registration ? source.registeredCard(key, registration) : source.ownedCard(key));
  return {
    call: metricCall({ metricId: card.query.metricId, parameters: dashboardCardMetricParameters(card.query.parameters, parameters) }),
    present(payload) {
      const presented = presentedMetricOutput(payload);
      if (!registration) requireMatchingOutput(card, presented.value);
      return presented;
    },
  };
}

/** The located placement selects the owner read. Java will decide USE before executing its call. */
export async function preparePanelMetricRead(
  viewer: ProductOwner,
  projection: ProductProjection,
  prepared: Pick<Awaited<ReturnType<typeof prepareProjectionDataRead>>, "selection" | "params">,
  locale?: string,
): Promise<{ call?: JavaPanelRead["call"]; present(payload: unknown): unknown } | undefined> {
  const { typeId, method, primaryKey } = prepared.selection;
  if (typeId !== DASHBOARD_CARD || method !== "chartTemplate")
    return preparePanelMetricQuery(viewer, projection, prepared, locale);
  const key = primaryKey!;
  const source = createDashboardCardReadSource(viewer);
  const template = "metricId" in projection && projection.metricId !== undefined
    ? await source.chartTemplate(key, requireChartReadRegistration(projection, key))
    : await source.ownedChartTemplate(key);
  return { present: () => template };
}

export const dashboardMetricDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ownerReadRegistration(METRIC_VIEW, "result", ({ owner, projection, selection, params, credentials }) =>
    preparePanelMetricRead(owner, projection, { selection, params }, credentials.locale),
    { messageOnlyCodes: ["ONTOLOGY_QUERY_FAILED", "METRIC_VIEW_NOT_FOUND", "METRIC_VIEW_NOT_EXECUTABLE"] }),
  ...(["form", "metricSource", "result", "chartTemplate"] as const).map(method =>
    ownerReadRegistration(DASHBOARD_CARD, method, ({ owner, projection, selection, params, credentials }) =>
      preparePanelMetricRead(owner, projection, { selection, params }, credentials.locale))),
];
