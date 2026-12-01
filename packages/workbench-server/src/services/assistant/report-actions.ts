import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { parseProductMarkdown, type ImageNode, type LinkNode } from "@ontomato/markdown";
import type { DashboardGroup } from "@ontomato/contracts/dashboard";
import { PANEL_DOWNLOAD_BASENAME_MAX_LENGTH } from "@ontomato/contracts/panel-download";
import { PREVIEW_WRITE_FORBIDDEN, PREVIEW_WRITE_MESSAGE } from "@ontomato/contracts/execution-context";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { nodesOfType } from "../analysis-agent/delivery/markdown-nodes";
import { exportMarkdownPdf } from "../analysis-agent/delivery/pdf-export";
import { prepareChartImport } from "../charts/import";
import { resolveDashboardDatasets } from "../dashboard/create-from-analysis";
import { DashboardMetricClient } from "../dashboard/metric-client";
import { planReferenceDashboard } from "../dashboard/reference-planning";
import { createDashboard } from "../dashboard/store";
import { validatePersonalDashboardMetrics } from "../dashboard/validation";
import { exportMarkdown } from "./export";
import { exportAssistantReportChartTheme } from "../chart-theme";
import { assistantService } from "./service";
import type { AssistantOwner } from "./store";

async function readReport(sessionId: string, artifactId: string, owner: AssistantOwner) {
  const artifact = await assistantService.artifact(sessionId, artifactId, owner);
  if (!artifact.path.startsWith("outputs/") || !/\.md$/i.test(artifact.path))
    throw new HttpError(404, "Report not found");
  const markdown = (await assistantService.content(sessionId, artifactId, owner)).toString("utf8");
  if (!markdown.trim()) throw new HttpError(422, "The report is empty", "EMPTY_REPORT");
  return { artifact, markdown, title: posix.basename(artifact.path).replace(/\.md$/i, "") };
}

export async function downloadAssistantReport(sessionId: string, artifactId: string, owner: AssistantOwner, locale?: string) {
  const report = await readReport(sessionId, artifactId, owner);
  const markdown = await exportMarkdown(sessionId, report.artifact.runId, report.markdown, owner, undefined, undefined, locale, exportAssistantReportChartTheme());
  const bytes = await exportMarkdownPdf({ title: report.title, markdown, locale, offline: true, renderInlineCharts: true });
  const extension = ".pdf";
  const basename = report.title.replace(/[/\\\p{Cc}\p{Cs}]/gu, "_").replace(/^[.\s]+/u, "").trimEnd()
    .slice(0, PANEL_DOWNLOAD_BASENAME_MAX_LENGTH - extension.length).replace(/\p{Cs}/gu, "");
  return { bytes, fileName: `${basename || "report"}${extension}` };
}

export async function createDashboardFromReport(
  sessionId: string,
  artifactId: string,
  name: string,
  owner: AssistantOwner,
  credentials: AssistantCredentials,
) {
  if (credentials.executionKind === "preview")
    throw new HttpError(422, PREVIEW_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN);
  return createDashboardFromResults(sessionId, [artifactId], name, owner, credentials);
}

export async function createDashboardFromResults(
  sessionId: string, artifactIds: string[], name: string, owner: AssistantOwner, credentials: AssistantCredentials,
) {
  if (credentials.executionKind === "preview")
    throw new HttpError(422, PREVIEW_WRITE_MESSAGE, PREVIEW_WRITE_FORBIDDEN);
  const sources = new Map<string, Awaited<ReturnType<typeof assistantService.artifact>>>();
  for (const id of new Set(artifactIds)) {
    const artifact = await assistantService.artifact(sessionId, id, owner);
    if (!artifact.path.startsWith("outputs/") || !/\.(?:md|dataset\.json|chart\.json)$/i.test(artifact.path))
      throw new HttpError(422, "Choose a result report, dataset or chart", "INVALID_DASHBOARD_SOURCE");
    if (!/\.md$/i.test(artifact.path)) {
      sources.set(artifact.id, artifact);
      continue;
    }
    const { markdown } = await readReport(sessionId, id, owner);
    const nodes = parseProductMarkdown(markdown);
    const paths = new Set([
      ...nodesOfType<LinkNode>(nodes, "link").map(node => node.href),
      ...nodesOfType<ImageNode>(nodes, "image").map(node => node.src),
    ].map(path => {
      if (path.startsWith("outputs/")) return posix.normalize(path);
      if (path.startsWith("./") || path.startsWith("../")) return posix.join(posix.dirname(artifact.path), path);
      return "";
    }).filter(path => /^outputs\/.*\.(?:chart|dataset)\.json$/.test(path)));
    for (const path of paths) {
      const { artifact: source } = await assistantService.resolve(sessionId, artifact.runId, path, owner);
      if (!source) throw new HttpError(404, `Report source unavailable: ${path}`);
      sources.set(source.id, source);
    }
  }
  if (!sources.size) throw new HttpError(422, "The result does not reference charts or datasets", "REPORT_NO_DASHBOARD_SOURCES");

  const groups: DashboardGroup[] = [];
  const datasetIds: string[] = [];
  let skippedCharts = 0;
  for (const source of sources.values()) {
    if (source.path.endsWith(".dataset.json")) {
      datasetIds.push(source.id);
      continue;
    }
    let chart: Awaited<ReturnType<typeof prepareChartImport>>;
    try {
      chart = await prepareChartImport(owner, credentials, {
        sessionId, runId: source.runId, artifactId: source.id,
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "METRIC_REFERENCE_REQUIRED") throw error;
      skippedCharts++;
      continue;
    }
    groups.push({
      id: randomUUID(),
      title: chart.metric.name,
      metrics: [],
      tables: [],
      charts: [{
        id: randomUUID(),
        name: chart.file.name.replace(/\.chart\.json$/, ""),
        query: chart.query,
        chartFile: chart.file,
        layout: { colSpan: 12, rowSpan: 1 },
        source: chart.source,
      }],
    });
  }
  if (skippedCharts && !groups.length && !datasetIds.length) {
    throw new HttpError(422, "No chart has a reusable data source", "METRIC_REFERENCE_REQUIRED");
  }
  const client = new DashboardMetricClient(owner.domainId, credentials);
  if (datasetIds.length) {
    const { datasets } = await resolveDashboardDatasets(sessionId, datasetIds, owner);
    groups.push(...(await planReferenceDashboard(datasets, client)).groups);
  }
  await validatePersonalDashboardMetrics(groups, client);
  const board = await createDashboard({ ownerId: owner.userId, domainId: owner.domainId, source: { sessionId, artifactId: artifactIds[0] }, name, groups });
  return { id: board.id, name: board.name, ...(skippedCharts && { skippedCharts }) };
}
