import { type AssistantOwner } from "./store";
import { assistantService } from "./service";
import { renderChartHtmlToDataUrl, renderChartOptionToPngDataUrl } from "../analysis-agent/delivery/chart-renderer";
import { exportChartOption } from "../analysis-agent/delivery/chart-export";
import { HttpError } from "../../utils/errors";
import { chartBrandColors } from "@ontomato/contracts/chart-presentation";
import { exportAssistantReportChartTheme } from "../chart-theme";
import { datasetPayloadSchema } from "@ontomato/contracts/data-retrieval";

// Export immutable result cells without requiring a historical recipe to be executable today.
const exportDatasetSchema = datasetPayloadSchema.innerType().pick({ title: true, columns: true, rows: true, truncation: true }).strip();

function datasetTable(columns: { key: string; label?: string | null }[], rows: Record<string, unknown>[]) {
  if (!columns.length) return "";
  const cell = (value: unknown) => (typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? ""))
    .replace(/&/g, "&amp;").replace(/[\\|`*_~<>\[\]]/g, character => `&#${character.charCodeAt(0)};`).replace(/[\r\n]+/g, " ");
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    line(columns.map(column => cell(column.label || column.key))),
    line(columns.map(() => "---")),
    ...rows.map(row => line(columns.map(column => cell(row[column.key])))),
  ].join("\n");
}
/** Resolve file references from the owning run before passing content to existing export renderers. */
export async function exportMarkdown(
  sessionId: string,
  runId: string,
  markdown: string,
  owner: AssistantOwner,
  signal?: AbortSignal,
  ancestors: ReadonlySet<string> = new Set(),
  locale?: string,
  chartTheme?: Record<string, unknown>,
) {
  const theme = chartTheme ?? exportAssistantReportChartTheme();
  const references = [
    ...markdown.matchAll(/(!?)\[([^\]]*)\]\((outputs\/[^\s)]+)\)/g),
  ];
  for (const match of references) {
    signal?.throwIfAborted();
    if (ancestors.has(match[3]))
      throw new HttpError(400, `Circular artifact reference: ${match[3]}`);
    const a = (
      await assistantService.resolve(sessionId, runId, match[3], owner)
    ).artifact;
    if (!a) throw new HttpError(404, `Artifact unavailable: ${match[3]}`);
    const bytes = await assistantService.content(sessionId, a.id, owner);
    let rendered: string;
    if (a.path.endsWith(".chart.json")) {
      const file: unknown = JSON.parse(bytes.toString());
      if (file && typeof file === "object" && !Array.isArray(file) && "ontomato" in file) {
        const built = exportChartOption(file, { theme, height: 500, width: 1000, locale });
        rendered = built.ok
          ? `![${match[2]}](${await renderChartOptionToPngDataUrl(built.option, theme)})`
          : `> ${match[2] || "Chart"} unavailable: ${built.reason}`;
      } else {
        // A stored plain ECharts option is drawn as it was saved.
        const option = JSON.stringify(chartBrandColors(file as Record<string, any>, theme)).replaceAll("<", "\\u003c");
        const html = `<div id="chart" style="width:1000px;height:500px"></div><script>echarts.init(document.getElementById('chart')).setOption(${option});</script>`;
        rendered = `![${match[2]}](${await renderChartHtmlToDataUrl(html, 30000, { offline: true, signal })})`;
      }
    } else if (a.path.endsWith(".png"))
      rendered = `![${match[2]}](data:image/png;base64,${bytes.toString("base64")})`;
    else if (a.path.endsWith(".dataset.json")) {
      await assistantService.datasetSource(sessionId, a.id, owner);
      const payload = exportDatasetSchema.parse(JSON.parse(bytes.toString()));
      rendered = [payload.title, payload.truncation?.truncationHint, datasetTable(payload.columns, payload.rows)]
        .filter(Boolean).join("\n\n");
    } else if (a.path.endsWith(".md"))
      rendered = await exportMarkdown(
        sessionId,
        runId,
        bytes.toString(),
        owner,
        signal,
        new Set([...ancestors, match[3]]),
        locale,
        theme,
      );
    else rendered = `${match[2]} (${a.path})`;
    markdown = markdown.replace(match[0], rendered);
  }
  return markdown;
}
