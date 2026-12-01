import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  dashboardChartInputs, metricReferenceChartSchema, metricReferenceMetricSchema,
  type DashboardGroup, type DashboardMetricReference, type DashboardMetricOutput,
} from "@ontomato/contracts/dashboard";
import { legacyChartToFile, validateStoredChartFile, chartFormatSchema, type ChartDisplay } from "@ontomato/contracts/chart-data";
import { runAuxiliary } from "../../platform/agent-runtime/runtime";
import { renderPrompt } from "../../core/prompts/loader";
import { buildModelDataView } from "../../utils/model-data-view";
import { HttpError } from "../../utils/errors";
import { cachedZodToJsonSchema } from "../../utils/zod-json-schema";
import { createLogger } from "../../logging/logger";
import { DashboardMetricClient } from "./metric-client";
import { chartFieldSchema, dashboardInputs, outputMappingIssues } from "./metric-data";
import type { DashboardDatasetInput } from "./types";

function cleanJsonBlock(text: string) {
  return text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
}

const planned = z.object({ datasetKey: z.string(), name: z.string().min(1), calculation: z.string().min(1).optional() });
const chartPlan = planned.extend({ chartType: z.string().refine(type => Object.hasOwn(dashboardChartInputs, type)) }).strict();
const metricPlan = planned.extend({ unit: z.string().optional() }).strict();

function cardCapabilities(dataset: DashboardDatasetInput) {
  const canCalculate = dataset.recipe.kind !== "metric";
  const singleRow = dataset.data.length <= 1;
  return {
    canCalculate,
    metric: canCalculate || singleRow,
    charts: Object.keys(dashboardChartInputs).filter(type => canCalculate || singleRow || !dashboardChartInputs[type].singleRow),
  };
}

function choice<T>(options: z.ZodType<T>[]): z.ZodType<T> {
  return options.length === 1 ? options[0] : z.union(options as [z.ZodType<T>, z.ZodType<T>, ...z.ZodType<T>[]]);
}

/** Validate the complete plan against each source before any metric or binding is written. */
function planningSchema(datasets: DashboardDatasetInput[]) {
  const charts: z.ZodType<z.infer<typeof chartPlan>>[] = [];
  const metrics: z.ZodType<z.infer<typeof metricPlan>>[] = [];
  for (const dataset of datasets) {
    const capabilities = cardCapabilities(dataset);
    const source = {
      datasetKey: z.literal(dataset.datasetKey),
      calculation: capabilities.canCalculate ? planned.shape.calculation : z.never().optional(),
    };
    charts.push(chartPlan.extend({ ...source, chartType: z.enum(capabilities.charts as [string, ...string[]]) }));
    if (capabilities.metric) metrics.push(metricPlan.extend(source));
  }
  return z.object({ name: z.string().min(1), groups: z.array(z.object({
    title: z.string().min(1), charts: z.array(choice(charts)),
    metrics: metrics.length ? z.array(choice(metrics))
      : z.array(metricPlan).max(0, "No dataset supports a numeric card; use a chart for multi-row metric results"),
  }).strict().refine(group => group.charts.length + group.metrics.length > 0, "A group must contain cards")).min(1) }).strict();
}
const refusalSchema = z.object({ error: z.string().min(1) }).strict();
const logger = createLogger("dashboard-planning");
const MAX_MODEL_FORMAT_ATTEMPTS = 2;

async function model<T>(key: string, input: unknown, schema: z.ZodType<T>, locale?: string): Promise<T> {
  const outputSchema = cachedZodToJsonSchema(z.union([schema, refusalSchema]), { $refStrategy: "none" });
  const systemPrompt = [
    renderPrompt(key, {}, locale),
    "Return one JSON object matching the output schema. Every required property must be present. "
      + "Use [] for a required array property with no entries; never omit it. "
      + "Property names are literal protocol identifiers: do not translate them or copy placeholder names from examples. "
      + "Do not add properties outside the schema.",
    `Output JSON Schema:\n${JSON.stringify(outputSchema)}`,
  ].join("\n\n");
  const serializedInput = JSON.stringify(input);
  let lastReason = "";
  for (let attempt = 1; attempt <= MAX_MODEL_FORMAT_ATTEMPTS; attempt++) {
    const message = attempt === 1
      ? serializedInput
      : `${serializedInput}\n\nPrevious output did not match the required JSON schema (${lastReason}). Return one valid JSON object matching the Output JSON Schema exactly.`;
    const response = await runAuxiliary({ systemPrompt, message });
    try {
      const value = JSON.parse(cleanJsonBlock(response));
      if (value && typeof value === "object" && "error" in value) {
        const refused = refusalSchema.parse(value);
        throw new HttpError(422, refused.error, "METRIC_REQUERY_REQUIRED");
      }
      return schema.parse(value);
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        const issues = error instanceof z.ZodError ? error.issues : undefined;
        const reason = issues
          ? issues.map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")
          : `JSON: ${error.message}`;
        lastReason = reason;
        // The shared logger retains message/error fields, not arbitrary metadata.
        logger.warn(`Dashboard planning rejected model output: ${JSON.stringify({ stage: key, attempt, issues, rawOutput: response })}`, { error });
        if (attempt < MAX_MODEL_FORMAT_ATTEMPTS) continue;
        throw new HttpError(502, `Dashboard planning returned an invalid definition: ${reason}`,
          "DASHBOARD_PLAN_INVALID", { stage: key, issues });
      }
      throw error;
    }
  }
  throw new HttpError(502, `Dashboard planning returned an invalid definition: ${lastReason}`, "DASHBOARD_PLAN_INVALID", { stage: key });
}

export async function mapMetricFields(
  chartType: string, name: string, output: DashboardMetricOutput, locale?: string,
  presentation: Pick<ChartDisplay, "sort" | "formats"> = {},
) {
  const inputs = dashboardInputs(chartType);
  const fieldPlanSchema = z.object({
    fields: chartFieldSchema(chartType), formats: z.record(chartFormatSchema).optional(),
  }).strict().superRefine((mapping, context) => {
    const combined = { ...presentation, formats: { ...presentation.formats, ...mapping.formats } };
    for (const issue of outputMappingIssues(chartType, mapping.fields, output, combined))
      context.addIssue({ code: z.ZodIssueCode.custom, path: issue.path, message: issue.message });
  });
  return model("dashboard.reference-fields.system", {
    chartType, name, inputs, columns: output.columns,
    dataView: buildModelDataView(output.rows, { truncation: output.truncation ?? undefined }),
  }, fieldPlanSchema, locale);
}

/** Planning chooses an intended result; only the metric service implements its calculation. */
export async function planReferenceDashboard(
  datasets: DashboardDatasetInput[], client: DashboardMetricClient, existingChartTypes: string[] = [],
) {
  const plan = await model("dashboard.reference-planner.system", {
    chartInputs: dashboardChartInputs, existingChartTypes,
    datasets: datasets.map(dataset => ({
      datasetKey: dataset.datasetKey, question: dataset.subQuestion, sourceKind: dataset.recipe.kind,
      cardCapabilities: cardCapabilities(dataset),
      columns: dataset.columns, rowCount: dataset.data.length,
      dataView: buildModelDataView(dataset.data, { truncation: dataset.truncated ? {
        truncated: true, rowLimit: dataset.rowLimit!, truncationHint: dataset.truncationHint!,
      } : undefined }),
    })),
  }, planningSchema(datasets), client.credentials.locale);
  const byKey = new Map(datasets.map(dataset => [dataset.datasetKey, dataset]));
  // Cards presenting the same requested calculation share one settlement in this operation.
  const settled = new Map<string, Promise<{ query: DashboardMetricReference; output: DashboardMetricOutput }>>();
  async function source(card: z.infer<typeof planned>, chartType: string) {
    const dataset = byKey.get(card.datasetKey)!;
    const inputs = dashboardInputs(chartType);
    const key = dataset.recipe.kind === "metric" ? dataset.datasetKey
      : JSON.stringify([dataset.datasetKey, card.calculation, inputs]);
    let task = settled.get(key);
    if (!task) {
      task = (async () => {
        const result = await client.settle({
          question: dataset.subQuestion, recipe: dataset.recipe,
          ...(card.calculation ? { calculation: card.calculation } : {}),
          outputShape: { cardKind: chartType === "metric" ? "metric" : "chart", chartType, ...inputs },
        });
        const query: DashboardMetricReference = { kind: "metric", metricId: result.metricId, parameters: result.parameters };
        return { query, output: await client.execute(query, result.revision) };
      })();
      settled.set(key, task);
    }
    return { dataset, ...await task };
  }
  const groups: DashboardGroup[] = [];
  for (const [groupIndex,group] of plan.groups.entries()) {
    const result: DashboardGroup = { id: randomUUID(), title: group.title, charts: [], metrics: [], tables: [] };
    for (const [chartIndex,chart] of group.charts.entries()) {
      const { dataset, query, output } = await source(chart, chart.chartType);
      const mapped = await mapMetricFields(chart.chartType, chart.name, output, client.credentials.locale);
      const converted = legacyChartToFile({type:chart.chartType,fields:mapped.fields,display:{formats:mapped.formats},seriesNames:Object.fromEntries(output.columns.map(column=>[column.key,column.label??column.key]))});
      const path = ["groups",groupIndex,"charts",chartIndex];
      if (!converted.ok) throw new HttpError(502, `Invalid chart plan at ${path.join(".")}: ${converted.code}`, "DASHBOARD_PLAN_INVALID", {issues:[{path,code:converted.code,fields:converted.fields,details:converted.details}]});
      const checked=validateStoredChartFile(converted.file,output.columns);
      if(!checked.ok)throw new HttpError(502,`Invalid chart plan at ${path.join(".")}`,"DASHBOARD_PLAN_INVALID",{issues:checked.issues.map(issue=>({...issue,path:[...path,...issue.path]}))});
      const entry = metricReferenceChartSchema.parse({
        id: randomUUID(), name: chart.name, query, chartFile:{name:"chart.chart.json",content:converted.file},
        source: { ...dataset.source, datasetKey: dataset.datasetKey, subQuestion: dataset.subQuestion },
        layout: { colSpan: 12, rowSpan: 1 },
      });
      result.charts.push(entry);
    }
    for (const metric of group.metrics) {
      const { dataset, query, output } = await source(metric, "metric");
      const mapped = await mapMetricFields("metric", metric.name, output, client.credentials.locale);
      const entry = metricReferenceMetricSchema.parse({
        id: randomUUID(), name: metric.name, unit: metric.unit, query,
        valueField: mapped.fields.value, formats: mapped.formats,
        source: { ...dataset.source, datasetKey: dataset.datasetKey, subQuestion: dataset.subQuestion },
        layout: { colSpan: 6, rowSpan: 1 },
      });
      result.metrics.push(entry);
    }
    groups.push(result);
  }
  return { name: plan.name, groups };
}

