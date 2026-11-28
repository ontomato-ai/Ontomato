import { chartProjectionTemplateSchema, dashboardMetricOutputSchema } from "@ontomato/contracts/dashboard";
import type { PanelReadResultShape } from "@ontomato/contracts/panel-read-results";

export const metricOutputReadResultShape: PanelReadResultShape = {
  id: "platform:MetricView/Output", schema: dashboardMetricOutputSchema, replaces: ["metricOutput"],
  meaning: "The metric owner's executable output: row objects in query order, optional truncation, chart-oriented series facts and execution diagnostics.",
  empty: value => typeof value === "object" && value !== null && Array.isArray((value as { rows?: unknown }).rows)
    && (value as { rows: unknown[] }).rows.length === 0 && !(value as { truncation?: unknown }).truncation,
};
export const chartTemplateReadResultShape: PanelReadResultShape = {
  id: "platform:DashboardCard/ChartTemplate", schema: chartProjectionTemplateSchema, replaces: ["chartTemplate"],
  meaning: "The dashboard card owner's chart template: chart kind, display choices, metric reference and editable input slots without executed rows.",
};
export const dashboardReadResultShapes: readonly PanelReadResultShape[] = [metricOutputReadResultShape, chartTemplateReadResultShape];
