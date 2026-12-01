import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../i18n", () => ({ t: (key: string) => key, tApp: (key: string) => key }));
vi.mock("../../../infrastructure/postgres-transaction", () => ({ transaction: (fn: (client: unknown) => unknown) => fn({}) }));
vi.mock("../../charts/import", () => ({ prepareChartImport: vi.fn() }));

const mocks = vi.hoisted(() => ({
  getDashboard: vi.fn(),
  saveDashboard: vi.fn(),
  resolveDashboardDatasets: vi.fn(),
  settleDatasetTableCard: vi.fn(),
  describe: vi.fn(),
}));

vi.mock("../create-from-analysis", () => ({
  resolveDashboardDatasets: mocks.resolveDashboardDatasets,
  settleDatasetTableCard: mocks.settleDatasetTableCard,
}));

vi.mock("../metric-client", () => ({
  DashboardMetricClient: class {
    describe = mocks.describe;
  },
}));

vi.mock("../store", () => ({
  createDashboard: vi.fn(),
  deleteDashboard: vi.fn(),
  getDashboard: mocks.getDashboard,
  saveDashboard: mocks.saveDashboard,
}));

import {
  addDashboardDataset,
  deleteDashboardCard,
  renameDashboardCard,
  renameDashboardChart,
  renameDashboardMetric,
  replaceDashboardLayout,
} from "../mutations";

const baseDashboard = () => ({
  id: "d1",
  ownerId: "owner-1",
  name: "Sales",
  createdAt: 0,
  updatedAt: 0,
  groups: [
    {
      id: "g1",
      title: "Overview",
      charts: [
        {
          id: "c1",
          name: "Revenue",
          query: { kind: "metric" as const, metricId: "m1", parameters: {} },
          chartFile: { name: "a.chart.json", content: { dataset: [], series: [], ontomato: {} } },
        },
      ],
      metrics: [
        {
          id: "n1",
          name: "Total",
          query: { kind: "metric" as const, metricId: "m2", parameters: {} },
          valueField: "total",
        },
      ],
      tables: [
        {
          id: "t1",
          name: "Staff list",
          query: { kind: "metric" as const, metricId: "m3", parameters: {} },
          layout: { colSpan: 12, rowSpan: 1 },
        },
      ],
    },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getDashboard.mockImplementation(async () => baseDashboard());
  mocks.saveDashboard.mockResolvedValue(undefined);
  mocks.describe.mockResolvedValue({ status: "PENDING_REVIEW", parameterDefs: [] });
});

describe("dashboard card rename mutations", () => {
  it("throws 404 NOT_FOUND and does not save when renaming a missing chart card", async () => {
    await expect(
      renameDashboardChart("owner-1", "domain-1", {
        id: "d1",
        chartId: "c-deleted",
        resultSetName: "Renamed",
      }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND", message: "Card not found" });
    expect(mocks.saveDashboard).not.toHaveBeenCalled();
  });

  it("throws 404 NOT_FOUND and does not save when renaming a missing metric card", async () => {
    await expect(
      renameDashboardMetric("owner-1", "domain-1", {
        id: "d1",
        metricId: "n-deleted",
        metricName: "Renamed",
      }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND", message: "Card not found" });
    expect(mocks.saveDashboard).not.toHaveBeenCalled();
  });

  it("renames existing chart, metric, and table cards and saves", async () => {
    await renameDashboardChart("owner-1", "domain-1", {
      id: "d1",
      chartId: "c1",
      resultSetName: "Revenue v2",
    });
    expect(mocks.saveDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.saveDashboard.mock.calls[0]?.[2].groups[0].charts[0].name).toBe("Revenue v2");

    await renameDashboardMetric("owner-1", "domain-1", {
      id: "d1",
      metricId: "n1",
      metricName: "Total v2",
    });
    expect(mocks.saveDashboard).toHaveBeenCalledTimes(2);
    expect(mocks.saveDashboard.mock.calls[1]?.[2].groups[0].metrics[0].name).toBe("Total v2");

    await renameDashboardCard("owner-1", "domain-1", { dashboardId: "d1", cardId: "t1", name: "Staff list v2" });
    expect(mocks.saveDashboard).toHaveBeenCalledTimes(3);
    expect(mocks.saveDashboard.mock.calls[2]?.[2].groups[0].tables[0].name).toBe("Staff list v2");
  });
});

describe("dashboard table card mutations", () => {
  it("adds exactly one table card into an existing group", async () => {
    mocks.resolveDashboardDatasets.mockResolvedValue({
      datasets: [{
        datasetKey: "ds-1",
        title: "College counts",
        subQuestion: "Count by college",
        receiptId: "00000000-0000-4000-8000-000000000001",
        data: [{ college: "CS", count: 10 }],
        columns: [{ key: "college", label: "College", type: null }, { key: "count", label: "Count", type: null }],
        recipe: { kind: "files", files: [{ path: "main.py", content: "print(1)" }] },
      }],
    });
    mocks.settleDatasetTableCard.mockResolvedValue({
      card: {
        id: "t2",
        name: "College counts",
        query: { kind: "metric", metricId: "m4", parameters: {} },
        layout: { colSpan: 12, rowSpan: 1 },
      },
      metricName: "College counts",
      settlementPath: "verified_source_reuse",
    });

    const result = await addDashboardDataset(
      "owner-1",
      "domain-1",
      { dashboardId: "d1", groupId: "g1", sessionId: "s1", datasetArtifactId: "ds-1" },
      { token: "tok" },
    );
    expect(result).toEqual({
      id: "d1",
      name: "Sales",
      groupId: "g1",
      cardIds: ["t2"],
      settlementPath: "verified_source_reuse",
    });
    expect(mocks.saveDashboard).toHaveBeenCalledTimes(1);
    expect(mocks.saveDashboard.mock.calls[0]?.[2].groups[0].tables.map((t: { id: string }) => t.id)).toEqual(["t1", "t2"]);
    expect(mocks.saveDashboard.mock.calls[0]?.[2].groups[0].charts).toHaveLength(1);
    expect(mocks.saveDashboard.mock.calls[0]?.[2].groups[0].metrics).toHaveLength(1);
  });

  it("updates table layout and deletes a table card cleanly", async () => {
    await replaceDashboardLayout("owner-1", "domain-1", {
      id: "d1",
      groups: [{
        id: "g1",
        title: "Overview",
        charts: [{ id: "c1" }],
        metrics: [{ id: "n1" }],
        tables: [{ id: "t1", layout: { colSpan: 24, rowSpan: 2 } }],
      }],
    }, {});
    expect(mocks.saveDashboard.mock.calls[0]?.[2].groups[0].tables[0].layout).toEqual({ colSpan: 24, rowSpan: 2 });

    await deleteDashboardCard("owner-1", "domain-1", { dashboardId: "d1", cardId: "t1" });
    expect(mocks.saveDashboard.mock.calls[1]?.[2].groups[0].tables).toEqual([]);
  });
});
