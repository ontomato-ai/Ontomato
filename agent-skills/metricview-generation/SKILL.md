---
name: metricview-generation
description: Generate one reusable MetricView query logic package from a natural-language requirement, using ontology-owned validation and business tests.
---

# MetricView generation

Read the task's business rules and [Function files](references/function-package.md).
Use ontology-query for permitted schema, relationships and values. Follow its
DSL section and use DSL for every calculation it supports.

Write final files under `outputs/`. For a parameterless DSL query, submit one
DSL JSON file. When you need reusable inputs or additional calculation, write
`outputs/main.py` with `# ontomato-python:2` and include its supporting files.
Load DSL JSON, fill in business inputs from `query_runtime.parameters` and call
`query_runtime.query(dsl)`. Use the returned rows to produce one `answer` array.
Java supplies the query helper and runs the business test under the caller's authority.

```sh
node <this-skill>/scripts/generation.mjs test outputs/query.json --column-labels @labels.json
node <this-skill>/scripts/generation.mjs test outputs/main.py outputs/queries/sales.json --parameters @parameters.json --column-labels @labels.json
```

`parameters.json` is an array of typed definitions with test values.
`labels.json` maps each final output key to a label in the reader's language.
Write one JSON object to `outputs/result.json` with `filePaths` (every tested
file with its `outputs/` prefix, for example `["outputs/query.json"]` or
`["outputs/main.py", "outputs/queries/sales.json"]`), `parameters`,
`columnLabels`, `name` and `logic`. Use an empty parameter array for a
parameterless query. Retest the exact files and values after execution changes.
Java owns source analysis, publication, binding consistency and permissions.

## Dataset settlement

Only when the host explicitly identifies a dataset-settlement task, first search
published metrics with ontology-query. Compare the complete requested logic,
including grain, scope, filters, time semantics, denominators and null handling.
Matching preview numbers do not establish equivalence. Read a matching metric's
current revision and parameter definitions. If equivalent, write
`{kind:"reuse",metricId:"...",revision:"...",parameters:{...}}` to outputs/result.json.
Do not create a package for this outcome. Preserve declared subject references.

Otherwise generate and business-test the final package as above, and write
`kind: "create"` alongside the same `filePaths` (using `outputs/...` paths, e.g.
`["outputs/main.py", "outputs/queries/sales.json"]`), `parameters`, `columnLabels`,
`name` and `logic` fields.
Include the requested grouping, aggregation, pivot and chart statistics in this
package; a card only selects output fields and renders them. Its display sorting,
row count, formatting and style do not belong in the calculation unless they
change the requested business value. Do not call another metric from a Function,
and do not substitute row counts for zero, missing or nonnumeric results.
Ordinary natural-language creation still uses the original tested-package result,
without a reuse outcome. Java alone saves, adopts, publishes and adds bindings.

Use the session credential and `ONTOMATO_GENERATION_URL` for generation calls.
The script resolves the active Java gate through that callback. Java opens and
closes the gate and keeps its grant outside the session.
