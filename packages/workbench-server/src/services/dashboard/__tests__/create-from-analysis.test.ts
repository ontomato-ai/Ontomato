import { beforeEach, expect, it, vi } from "vitest";
import { HttpError } from "../../../utils/errors";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  dataset: vi.fn(),
  settleDirect: vi.fn(),
  create: vi.fn(),
  describe: vi.fn(),
}));
vi.mock("../../assistant/store", () => ({ assistantStore: { session: mocks.session } }));
vi.mock("../../assistant/service", () => ({ assistantService: { dataset: mocks.dataset } }));
vi.mock("../store", () => ({ createDashboard: mocks.create }));
vi.mock("../metric-client", () => ({
  DashboardMetricClient: class {
    describe = mocks.describe;
    settleDirect = mocks.settleDirect;
  },
}));
import { createDashboardFromDataset } from "../create-from-analysis";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.dataset.mockResolvedValue({
    payload: {
      title: "Staff count by college",
      question: "Count staff by college",
      execution: { receiptId: "00000000-0000-4000-8000-000000000001", executedAt: "2026-12-01T00:00:00Z" },
      recipe: { kind: "metric", metricId: "candidate", revision: "r", parameters: { year: 2026 } },
      rows: [{ college: "CS", count: 12 }],
      columns: [{ key: "college", label: "College", type: null }, { key: "count", label: "Count", type: null }],
    },
  });
  mocks.settleDirect.mockResolvedValue({
    metricId: "candidate",
    revision: "r",
    name: "Staff count",
    parameters: { year: 2026 },
    settlementPath: "metric_reuse",
  });
  mocks.describe.mockResolvedValue({ status: "PENDING_REVIEW", parameterDefs: [{ name: "year" }] });
  mocks.create.mockImplementation(async input => ({ ...input, id: "board" }));
});

const source = { sessionId: "session", datasetArtifactId: "dataset" };

it("creates a personal dashboard with a single table card directly from the dataset", async () => {
  const created = await createDashboardFromDataset("alice", "domain", source, { token: "alice" });
  expect(created).toMatchObject({
    id: "board",
    name: "Staff count by college",
    settlementPath: "metric_reuse",
  });
  expect(created.cardIds).toHaveLength(1);
  expect(mocks.settleDirect).toHaveBeenCalledWith({
    title: "Staff count by college",
    question: "Count staff by college",
    recipe: { kind: "metric", metricId: "candidate", revision: "r", parameters: { year: 2026 } },
    receiptId: "00000000-0000-4000-8000-000000000001",
  });
  const stored = mocks.create.mock.calls[0][0];
  expect(stored).toMatchObject({
    ownerId: "alice",
    domainId: "domain",
    name: "Staff count by college",
    source: { sessionId: "session", artifactId: "dataset" },
  });
  expect(stored.groups).toHaveLength(1);
  expect(stored.groups[0].charts).toEqual([]);
  expect(stored.groups[0].metrics).toEqual([]);
  expect(stored.groups[0].tables).toHaveLength(1);
  expect(stored.groups[0].tables[0]).toMatchObject({
    id: created.cardIds[0],
    name: "Staff count by college",
    query: { kind: "metric", metricId: "candidate", parameters: { year: 2026 } },
    layout: { colSpan: 24, rowSpan: 1 },
  });
});

it("applies custom dashboard name and keeps full-width table layout for multi-column datasets", async () => {
  mocks.dataset.mockResolvedValue({
    payload: {
      title: "Wide table",
      question: "Wide question",
      execution: { receiptId: "00000000-0000-4000-8000-000000000002", executedAt: "2026-12-01T00:00:00Z" },
      recipe: { kind: "files", files: [{ path: "main.py", content: "print(1)" }] },
      rows: [{ a: 1, b: 2, c: 3, d: 4, e: 5 }],
      columns: ["a", "b", "c", "d", "e"].map(key => ({ key, label: key, type: null })),
    },
  });
  mocks.settleDirect.mockResolvedValue({
    metricId: "m-wide",
    revision: "r1",
    name: "Wide metric",
    parameters: {},
    settlementPath: "verified_source_reuse",
  });
  mocks.describe.mockResolvedValue({ status: "PENDING_REVIEW", parameterDefs: [] });
  await createDashboardFromDataset("alice", "domain", { ...source, name: "Custom board" }, { token: "alice" });
  const stored = mocks.create.mock.calls[0][0];
  expect(stored.name).toBe("Custom board");
  expect(stored.groups[0].tables[0]).toMatchObject({
    name: "Custom board",
    layout: { colSpan: 24, rowSpan: 1 },
  });
});

it.each(["unavailable", "parameter"])("never stores a dashboard when %s admission fails", async reason => {
  if (reason === "unavailable") mocks.describe.mockRejectedValue(new HttpError(404, "Not executable", "METRIC_UNAVAILABLE"));
  else mocks.describe.mockResolvedValue({ status: "PENDING_REVIEW", parameterDefs: [] });
  await expect(createDashboardFromDataset("alice", "domain", source, { token: "alice" })).rejects.toMatchObject({
    code: reason === "unavailable" ? "METRIC_UNAVAILABLE" : "INVALID_PRODUCT_PARAMETER",
  });
  expect(mocks.create).not.toHaveBeenCalled();
});

it.each([
  ["dsl", { kind: "dsl", dsl: {} }],
  ["empty files", { kind: "files", files: [] }],
  ["blank python", { kind: "python", code: "   " }],
  ["incomplete metric", { kind: "metric", metricId: "", revision: "r", parameters: {} }],
])("fails fast before calling direct settlement when a dataset recipe is %s", async (_label, recipe) => {
  mocks.dataset.mockResolvedValue({ payload: { question: "Count", recipe, rows: [{ count: 1 }], columns: [{ key: "count" }] } });
  await expect(createDashboardFromDataset("alice", "domain", source, { token: "alice" })).rejects.toMatchObject({
    status: 400, code: "UNSUPPORTED_DATASET_RECIPE",
  });
  expect(mocks.settleDirect).not.toHaveBeenCalled();
  expect(mocks.create).not.toHaveBeenCalled();
});
