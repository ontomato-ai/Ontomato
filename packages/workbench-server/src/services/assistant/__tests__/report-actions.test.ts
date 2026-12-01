import { beforeEach, expect, it, vi } from "vitest";
import { HttpError } from "../../../utils/errors";
import { panelDownloadFileSchema } from "@ontomato/contracts/panel-download";

const mocks = vi.hoisted(() => ({
  artifact: vi.fn(), content: vi.fn(), resolve: vi.fn(), exportMarkdown: vi.fn(), pdf: vi.fn(),
  chart: vi.fn(), datasets: vi.fn(), plan: vi.fn(), validate: vi.fn(), create: vi.fn(),
}));
vi.mock("../service", () => ({ assistantService: {
  artifact: mocks.artifact, content: mocks.content, resolve: mocks.resolve,
} }));
vi.mock("../export", () => ({ exportMarkdown: mocks.exportMarkdown }));
vi.mock("../../analysis-agent/delivery/pdf-export", () => ({ exportMarkdownPdf: mocks.pdf }));
vi.mock("../../charts/import", () => ({ prepareChartImport: mocks.chart }));
vi.mock("../../dashboard/create-from-analysis", () => ({ resolveDashboardDatasets: mocks.datasets }));
vi.mock("../../dashboard/metric-client", () => ({ DashboardMetricClient: class {} }));
vi.mock("../../dashboard/reference-planning", () => ({ planReferenceDashboard: mocks.plan }));
vi.mock("../../dashboard/validation", () => ({ validatePersonalDashboardMetrics: mocks.validate }));
vi.mock("../../dashboard/store", () => ({ createDashboard: mocks.create }));

import { createDashboardFromReport, createDashboardFromResults, downloadAssistantReport } from "../report-actions";

const owner = { userId: "reader", domainId: "tenant" };
const report = { id: "report", path: "outputs/reports/sales/report.md", runId: "original-run" };
const markdown = (value: string) => mocks.content.mockResolvedValue(Buffer.from(value));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.artifact.mockResolvedValue(report);
  mocks.create.mockImplementation(async input => ({ ...input, id: "saved-board" }));
});

it("exports the opened report snapshot with its original run and reference rendering", async () => {
  markdown("# Sales\n");
  mocks.exportMarkdown.mockResolvedValue("# Sales with rendered evidence");
  mocks.pdf.mockResolvedValue(Buffer.from("%PDF-"));
  await expect(downloadAssistantReport("session", report.id, owner, "zh-CN")).resolves.toEqual({
    bytes: Buffer.from("%PDF-"), fileName: "report.pdf",
  });
  expect(mocks.exportMarkdown).toHaveBeenCalledWith("session", report.runId, "# Sales\n", owner, undefined, undefined, "zh-CN", expect.any(Object));
  expect(mocks.pdf).toHaveBeenCalledWith(expect.objectContaining({ markdown: "# Sales with rendered evidence", offline: true }));
});

it.each([
  [". .销售", "销售.pdf"],
  ["...", "report.pdf"],
  ["a".repeat(250) + "😀extra", "a".repeat(250) + ".pdf"],
])("returns a valid PDF attachment name for an unusual report basename", async (title, expected) => {
  mocks.artifact.mockResolvedValue({ ...report, path: `outputs/${title}.md` });
  markdown("# Sales");
  mocks.exportMarkdown.mockResolvedValue("# Sales");
  const bytes = new Uint8Array([37, 80, 68, 70]);
  mocks.pdf.mockResolvedValue(bytes);
  const file = await downloadAssistantReport("session", report.id, owner);
  expect(panelDownloadFileSchema.parse({ bytes: file.bytes, mime: "application/pdf", suggestedName: file.fileName }))
    .toMatchObject({ suggestedName: expected });
});

it("rejects preview dashboard writes before reading or saving a report", async () => {
  await expect(createDashboardFromReport("session", report.id, "Sales", owner, { executionKind: "preview" }))
    .rejects.toMatchObject({ status: 422, code: "PREVIEW_WRITE_FORBIDDEN" });
  expect(mocks.artifact).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
});

it("creates one board from the report's actual links and deduplicates repeated evidence", async () => {
  const dataset = "outputs/sales.dataset.json";
  const chart = "outputs/sales.chart.json";
  markdown(`# Sales\n\n![Sales chart](${chart})\n\n[Source](${dataset}) [Again](../../sales.dataset.json)\n\n` +
    "```md\n[Ignored](outputs/unrelated.dataset.json)\n```\n");
  mocks.resolve.mockImplementation(async (_session, _run, path) =>
    ({ artifact: { id: path === dataset ? "dataset" : "chart", path, runId: report.runId } }));
  mocks.chart.mockResolvedValue({
    file: { name: "sales.chart.json", content: { title: "Sales" } },
    metric: { name: "Sales" }, query: { kind: "metric", metricId: "sales" },
  });
  mocks.datasets.mockResolvedValue({ datasets: [{ datasetKey: "dataset" }] });
  mocks.plan.mockResolvedValue({ groups: [{ title: "Planned data cards", charts: [], metrics: [] }] });

  await expect(createDashboardFromReport("session", report.id, "My sales", owner, {}))
    .resolves.toEqual({ id: "saved-board", name: "My sales" });
  expect(mocks.resolve.mock.calls.map(call => call.slice(0, 3)).sort()).toEqual([
    ["session", report.runId, chart], ["session", report.runId, dataset],
  ]);
  expect(mocks.datasets).toHaveBeenCalledWith("session", ["dataset"], owner);
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
    ownerId: "reader", domainId: "tenant",
    groups: expect.arrayContaining([
      expect.objectContaining({ charts: [expect.objectContaining({ query: { kind: "metric", metricId: "sales" } })] }),
      expect.objectContaining({ title: "Planned data cards" }),
    ]),
  }));
});

it("does not save a blank or incomplete board when report evidence is unavailable", async () => {
  markdown("# Sales\n\nNo attached data.");
  await expect(createDashboardFromReport("session", report.id, "Sales", owner, {}))
    .rejects.toMatchObject({ code: "REPORT_NO_DASHBOARD_SOURCES" });
  markdown("[Evidence](outputs/sales.dataset.json)");
  mocks.resolve.mockResolvedValue({ artifact: null });
  await expect(createDashboardFromReport("session", report.id, "Sales", owner, {}))
    .rejects.toMatchObject({ status: 404 });
  expect(mocks.create).not.toHaveBeenCalled();
});

it("saves a dataset-only reply as a dashboard owned by the reader and verifies all cards first", async () => {
  const dataset = { id: "dataset", path: "outputs/result.dataset.json", runId: "run" };
  mocks.artifact.mockResolvedValue(dataset);
  mocks.datasets.mockResolvedValue({ datasets: [{ datasetKey: "dataset" }] });
  const groups = [{ id: "g", title: "Results", charts: [], metrics: [{ id: "card" }] }];
  mocks.plan.mockResolvedValue({ groups });
  await expect(createDashboardFromResults("session", [dataset.id, dataset.id], "Results", owner, {}))
    .resolves.toEqual({ id: "saved-board", name: "Results" });
  expect(mocks.datasets).toHaveBeenCalledWith("session", [dataset.id], owner);
  expect(mocks.create).toHaveBeenCalledWith({ ownerId: owner.userId, domainId: owner.domainId,
    source: { sessionId: "session", artifactId: dataset.id }, name: "Results", groups });
  mocks.create.mockClear();
  mocks.validate.mockRejectedValueOnce(new Error("metric denied"));
  await expect(createDashboardFromResults("session", [dataset.id], "Results", owner, {})).rejects.toThrow("metric denied");
  expect(mocks.create).not.toHaveBeenCalled();
});

it("accepts session-owned references produced by different delegated runs", async () => {
  mocks.datasets.mockResolvedValue({ datasets: [{ datasetKey: "a" }, { datasetKey: "b" }] });
  mocks.plan.mockResolvedValue({ groups: [{ id: "g", title: "Results", metrics: [], charts: [] }] });
  mocks.artifact.mockResolvedValueOnce({ id: "a", path: "outputs/a.dataset.json", runId: "one" })
    .mockResolvedValueOnce({ id: "b", path: "outputs/b.dataset.json", runId: "two" });
  await expect(createDashboardFromResults("session", ["a", "b"], "Results", owner, {}))
    .resolves.toEqual({ id: "saved-board", name: "Results" });
  expect(mocks.datasets).toHaveBeenCalledWith("session", ["a", "b"], owner);
});

it("uses the reply dataset when a preview chart has no data reference", async () => {
  const chart = { id: "preview", path: "outputs/preview.chart.json", runId: "run" };
  const dataset = { id: "data", path: "outputs/data.dataset.json", runId: "run" };
  mocks.artifact.mockResolvedValueOnce(chart).mockResolvedValueOnce(dataset);
  mocks.chart.mockRejectedValueOnce(new HttpError(422, "Missing chart source", "METRIC_REFERENCE_REQUIRED"));
  mocks.datasets.mockResolvedValue({ datasets: [{ datasetKey: dataset.id }] });
  const groups = [{ id: "g", title: "Results", metrics: [{ id: "card" }], charts: [] }];
  mocks.plan.mockResolvedValue({ groups });

  await expect(createDashboardFromResults("session", [chart.id, dataset.id], "Results", owner, {}))
    .resolves.toEqual({ id: "saved-board", name: "Results", skippedCharts: 1 });
  expect(mocks.datasets).toHaveBeenCalledWith("session", [dataset.id], owner);
  expect(mocks.validate).toHaveBeenCalledWith(groups, expect.anything());
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ groups }));
});

it("refuses a preview-only chart without saving a blank board", async () => {
  mocks.artifact.mockResolvedValue({ id: "preview", path: "outputs/preview.chart.json", runId: "run" });
  mocks.chart.mockRejectedValueOnce(new HttpError(422, "Missing chart source", "METRIC_REFERENCE_REQUIRED"));
  await expect(createDashboardFromResults("session", ["preview"], "Results", owner, {}))
    .rejects.toMatchObject({ status: 422, code: "METRIC_REFERENCE_REQUIRED" });
  expect(mocks.create).not.toHaveBeenCalled();
});
