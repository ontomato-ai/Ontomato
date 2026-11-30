import { describe, expect, it } from "vitest";
import { functionFilesSchema } from "@ontomato/contracts/function-package";
import { datasetPayloadSchema, prepareDatasetSchema, storedDataset } from "@ontomato/contracts/data-retrieval";
import { projectDataset } from "../dataset-projection";

const files = [
  { path: "main.py", content: "# ontomato-python:2\nfrom helpers import total\nprint(total())" },
  { path: "helpers.py", content: `def total(): return '{"answer": [{"total": 0}]}'` },
];
const graph = {
  schema: "ontomato.query-subgraph.v1", queries: [], filters: [],
  nodes: [{ id: "one", kind: "operation", queryId: null, operation: "constant", expression: "1", label: "1" },
    { id: "out", kind: "output", key: "total", label: "Total" }],
  edges: [{ id: "value", kind: "dependency", source: "one", target: "out", role: "value", label: "" }],
};
const common = {
  title: "Total", question: "Total?", columns: [{ key: "total", label: "Total", type: null }],
  rows: [{ total: 0 }, { total: null }, { total: false }], truncation: null,
  assumptions: [], decisionIds: [], selfCheck: null,
  execution: { receiptId: "00000000-0000-4000-8000-000000000001", executedAt: "2026-11-04T00:00:00Z" },
};
const check = { scope: "Authorized employees", filters: "Threshold", grain: "One total", denominator: "", nullGroups: "" };
describe("function files at the dataset boundary", () => {
  it("rejects duplicate paths, traversal and reserved runtime files", () => {
    expect(functionFilesSchema.parse(files)).toEqual(files);
    expect(functionFilesSchema.safeParse([...files, files[0]]).success).toBe(false);
    for (const path of ["../outside.json", "nested/./query.json", "query_runtime.py", "work//query.json"])
      expect(functionFilesSchema.safeParse([{ path, content: "{}" }]).success).toBe(false);
  });
  it("reads immutable v1 snapshots but only accepts file submissions", () => {
    const legacy = { ...common, schema: "workbench.dataset.v1", recipe: { kind: "python", code: "old exact source", sha256: "old" },
      outKeyRefs: [{ key: "total", className: "/Employee", attrName: "salary", asGroupBy: false, statCal: true }] };
    const historical = datasetPayloadSchema.parse(legacy);
    expect(historical).toEqual(legacy);
    expect(projectDataset("old", historical, { retrievalId: "r", runtimeSessionId: "s", runtimeRunId: "u" }).sourceClasses)
      .toEqual(["/Employee"]);
    expect(prepareDatasetSchema.safeParse({ ...legacy, selfCheck: check }).success).toBe(false);
    expect(prepareDatasetSchema.parse({ recipe: { kind: "files", files, parameters: {}, columnLabels: { total: "Total" } },
      title: "Total", assumptions: [], selfCheck: check }).recipe.kind).toBe("files");
    expect(prepareDatasetSchema.safeParse({ recipe: { kind: "metric", metricId: "m", revision: "r", parameters: {} },
      title: "Total", assumptions: [], selfCheck: check }).success).toBe(false);
    expect(datasetPayloadSchema.safeParse({ ...legacy, schema: "workbench.dataset.v2" }).success).toBe(false);
  });
  it("drops the historical metric uses and comparisons when reading a stored file", () => {
    const stored = { ...common, schema: "workbench.dataset.v1",
      recipe: { kind: "python", code: "old exact source", sha256: "old" },
      outKeyRefs: [{ key: "total", className: "/Employee", attrName: "salary", asGroupBy: false, statCal: true }],
      metricUses: [{ id: "m", revision: "r", use: "direct", reason: "as is" }],
      selfCheck: { ...check, comparisons: [{ metricId: "m", comparable: true, explanation: "", executionRef: null }] } };
    expect(datasetPayloadSchema.safeParse(stored).success).toBe(false);
    const decoded = storedDataset(stored);
    expect("metricUses" in decoded).toBe(false);
    expect(decoded.selfCheck).toEqual(check);
  });
  it("keeps old metric text only at the v1 read boundary and rejects it in v2", () => {
    const historical = { ...common, schema: "workbench.dataset.v1", sourceAnalysis: graph,
      recipe: { kind: "metric", metricId: "old", revision: "old", parameters: { threshold: 35 }, executedCode: "archived source" } };
    const old = datasetPayloadSchema.parse(historical);
    expect(projectDataset("old", old, { retrievalId: "r", runtimeSessionId: "s", runtimeRunId: "u" }).abcProgram?.code).toBe("archived source");
    expect(datasetPayloadSchema.safeParse({ ...historical, schema: "workbench.dataset.v2" }).success).toBe(false);
  });
  it("accepts optional files and digest on v2 metric results", () => {
    const recipe = { kind: "metric", metricId: "metric", revision: "revision", parameters: { threshold: 35 }, sha256: "metric-digest" };
    const dataset = { ...common, schema: "workbench.dataset.v2", sourceAnalysis: graph };
    expect(datasetPayloadSchema.parse({ ...dataset, recipe }).recipe).toEqual(recipe);
    const payload = datasetPayloadSchema.parse({ ...dataset, recipe: { ...recipe, files } });
    const program = projectDataset("metric", payload, { retrievalId: "r", runtimeSessionId: "s", runtimeRunId: "u" }).abcProgram;
    expect(program?.files).toEqual(files);
    expect(program?.parameterValues).toEqual({ threshold: 35 });
  });
  it("exposes historical v2 source files only through the stored dataset reader", () => {
    const dataset = { ...common, schema: "workbench.dataset.v2", sourceAnalysis: graph };
    const historicalFiles = [{ path: "legacy.py", content: "print(1)" }];
    const oldDigests = { packageSha256: "original-package", executionInputSha256: "original-input" };
    const fileRecipe = {
      kind: "package", package: { files }, parameters: {}, columnLabels: { total: "Total" }, ...oldDigests,
    };
    const metricRecipe = {
      kind: "metric", metricId: "metric", revision: "revision", parameters: { threshold: 35 },
      legacySource: { files: historicalFiles }, ...oldDigests,
    };
    for (const [recipe, kind, expectedFiles] of [
      [fileRecipe, "files", files], [metricRecipe, "metric", historicalFiles],
    ] as const) {
      const historical = { ...dataset, recipe };
      expect(datasetPayloadSchema.safeParse(historical).success).toBe(false);
      const decoded = storedDataset(historical);
      expect(decoded.recipe).toMatchObject({ kind, files: expectedFiles, parameters: recipe.parameters });
      expect(decoded.recipe).not.toHaveProperty("filesSha256");
      expect(decoded.recipe).not.toHaveProperty("executionInputSha256");
      expect(recipe.executionInputSha256).toBe(oldDigests.executionInputSha256);
    }
  });
  it("keeps the whole executed file bundle and values through history projection", () => {
    const payload = datasetPayloadSchema.parse({ ...common, schema: "workbench.dataset.v2", sourceAnalysis: graph,
      recipe: { kind: "files", files, parameters: { threshold: 35 }, columnLabels: { total: "Total" },
        filesSha256: "files", executionInputSha256: "execution" } });
    const projected = projectDataset("dataset", payload, { retrievalId: "retrieval", runtimeSessionId: "session", runtimeRunId: "run" });
    expect(projected.data).toEqual(common.rows);
    expect(projected.dsl).toBeUndefined();
    const program = projected.abcProgram!;
    expect(program.files).toEqual(files);
    expect(program.code).toBeUndefined();
    expect(program.parameterValues).toEqual({ threshold: 35 });
    expect(program.sourceAnalysis).toEqual(graph);
    expect(program.parameters?.[0]?.value).toBe(35);
  });
});
