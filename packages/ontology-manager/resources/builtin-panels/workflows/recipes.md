# Workflows (`/ontology/assets/workflows`)

This panel presents domain workflows (`platform:Workflow`) as read-only graphs. It supports searching the catalog, inspecting canonical v2 nodes and transitions, and auditing effective capability grants. The maintenance UI has no create, edit, lifecycle, or delete action. Automated test scenarios are intentionally not exposed as product content.

## Rules from the owner (`platform:Workflow`)

1. **Workflows are read-only in the UI.** Open an existing workflow via `viewing` to inspect its canonical graph (`graph`), read-only form, case object mapping (`runContract`), and legacy step projection (`steps`). Graph nodes open node details and directed edges open transition details; no write action is exposed.
2. **The graph owner read** is `platform:Workflow.graph`. It returns the frozen canonical `startNode`, `nodes`, and `transitions`; the panel never reconstructs graph edges from `stepsSummary`.
3. **Effective capability grants (`inspectingGrants`)** show four read-only audit lists:
   - `grantCaseScopedSteps`: steps authorized per run for the current assignee (no role-level grant written on activation).
   - `grantInForce`: role capability grants currently in force for the active revision.
   - `grantSuperseded`: historical grant rows left by earlier revisions (no longer granted).
   - `grantDirect`: direct grants on actions referenced by the selected workflow’s steps (unaffected by workflow deactivation).

## Common assistant tasks

### Search workflows

Use `present` with `{ search: "<keyword>" }` to filter the catalog by workflow name, description, step summary, status, or provenance. Clear the search with `{ search: "" }`.

### Inspect an existing workflow definition (read-only)

Use `present` with `{ viewing: { className: "platform:Workflow", primaryKey: "<workflowId>" } }` to open the read-only graph and definition dialog. Select a graph node to open `selectedGraphNode`, or select a directed edge to inspect its outcome, priority, default flag, guard and raw transition. Close the node with `{ selectedGraphNode: null }`, close the edge with `{ selectedGraphEdge: null }`, or close the graph with `{ viewing: null }`.

### Inspect effective capability grants

Use `present` with `{ inspectingGrants: { className: "platform:Workflow", primaryKey: "<workflowId>" } }` to open the effective grants modal and inspect `grantCaseScopedSteps`, `grantInForce`, `grantSuperseded`, and `grantDirect`. Close it with `{ inspectingGrants: null }`.
