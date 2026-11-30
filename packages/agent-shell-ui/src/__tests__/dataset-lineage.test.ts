import { createApp, h, nextTick, ref } from "vue";
import { expect, it } from "vitest";
import TableRenderer from "../renderers/TableRenderer.vue";
import { shellContextKey, type ShellContext } from "../context";

const labels = {
  datasetLineage: "Lineage", showLineage: "Show graph", hideLineage: "Hide graph",
  lineageFields: "Fields", lineageOperations: "Calculations", lineageOutputs: "Result columns",
  truncatedRows: (limit: number) => `First ${limit} rows only`,
  filterColumn: (column: string) => `Filter ${column}`, filterSearch: "Search", filterAll: "All", filterEmpty: "(Empty)",
};

// Readers see a single header row under the table with the lineage graph open by default and query summaries tucked
// at the bottom of the graph; collapsing hides the graph and its query/filter details together.
it("keeps a single lineage header under the table and collapses the graph with its query summary", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const dataset = {
    schema: "workbench.dataset.v2",
    columns: [{ key: "value", label: "Value" }, { key: "recorded", label: "Recorded" }],
    rows: [
      { value: 1, recorded: "2024-12-30T00:00:00+08:00" },
      { value: 2, recorded: "2024-12-30T14:35:12+08:00" },
    ],
    truncation: { truncated: true, rowLimit: 500, truncationHint: "for the model" },
    sourceAnalysis: {
      schema: "ontomato.query-subgraph.v1",
      queries: [{ id: "q", label: "Staff by college" }],
      nodes: [],
      edges: [],
      filters: [{ id: "f", queryId: "q", targetIds: ["x"], label: "Status = active", expression: "status = 'active'" }],
    },
  };
  const app = createApp({ render: () => h(TableRenderer, {
    artifact: { id: "dataset", path: "outputs/example.dataset.json" } as never,
    title: "Example", presentation: "inline",
    read: async () => new Blob([JSON.stringify(dataset)]),
  }) });
  app.provide(shellContextKey, { labels: ref(labels) } as unknown as ShellContext);
  app.mount(root);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();
    expect(root.querySelector("table")).not.toBeNull();
    expect(root.querySelector('input[type="checkbox"]')).toBeNull();
    expect(root.querySelector(".table-preview-pager")).toBeNull();
    expect(root.querySelector('[title="2024-12-30T00:00:00+08:00"]')?.textContent).toBe("2024-12-30");
    expect(root.querySelector('[title="2024-12-30T14:35:12+08:00"]')?.textContent).toBe("2024-12-30 14:35:12");
    const notes = [...root.querySelectorAll(".partial")];
    expect(notes.map(note => note.textContent?.trim())).toEqual(["First 500 rows only"]);
    expect(notes[0].compareDocumentPosition(root.querySelector("table")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const bar = root.querySelector(".lineage-bar")!;
    expect(bar.textContent).toContain("Lineage");
    expect(bar.querySelector(".lineage-queries")).toBeNull();
    expect(bar.textContent).not.toContain("Staff by college");
    const graph = root.querySelector(".lineage-graph")!;
    expect(graph.querySelector(".lineage-queries")?.textContent).toContain("Staff by college");
    expect(graph.querySelector(".lineage-filter")?.textContent).toBe("Status = active");
    expect(graph.querySelectorAll(".lineage-filter")).toHaveLength(1);
    expect(graph.querySelector(".unattached-filters")).toBeNull();
    root.querySelector<HTMLButtonElement>(".lineage-toggle")!.click();
    await nextTick();
    expect(root.querySelector(".lineage-graph")).toBeNull();
    expect(root.querySelector(".lineage-queries")).toBeNull();
    expect(root.querySelector(".lineage-bar")?.textContent).toContain("Show graph");
    root.querySelector<HTMLButtonElement>(".lineage-toggle")!.click();
    await nextTick();
    expect(root.querySelector(".lineage-graph .lineage-queries")?.textContent).toContain("Staff by college");
    expect(root.querySelector("table")).not.toBeNull();
  } finally {
    app.unmount();
    root.remove();
  }
});
