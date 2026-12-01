# MetricView function

Generate one reusable, read-only query logic package for this complete business
question: {{USER_QUESTION}}

Read the metricview-generation skill and its Function files reference. Investigate
schema, declared relationships, exact values and relevant business knowledge
through ontology-query. Do not invent joins, filters, field types or data values.
Ask for a material missing business decision instead of choosing it silently.

Dataset: {{DATASET_DESC}}

Classes:
{{CLASS_DEF}}

Business knowledge:
{{BUSSINESS_KNOWLEDGE}}

DSL rules:
Use the DSL section of the ontology-query skill.

Use DSL for filtering, joins, aggregation, grouping, deduplication and sorting
where supported. A parameterless query can be delivered as one DSL JSON file.
When you need reusable inputs or additional calculation, write `outputs/main.py`
with `# ontomato-python:2` on the first line. Load the DSL JSON, fill any declared
business inputs from `query_runtime.parameters`, and call
`query_runtime.query(dsl)` to get rows. Print one JSON object with the result
rows in `answer`. Java runs the test under the user's authorization and
derives the column sources.

Keep one result grain, explicit denominator and null handling, and preserve
truncation. Time parameters use `yyyy-MM-dd HH:mm:ss`. Supply `columnLabels`
in {{LANG}} for every output key.

Test a parameterless DSL with
`generation.mjs test outputs/query.json --column-labels @labels.json`.
For Python, list `outputs/main.py` and each supporting source file, and pass
`--parameters @parameters.json --column-labels @labels.json`. Write
`filePaths` (workspace paths under `outputs/`, for example `["outputs/query.json"]`
or `["outputs/main.py", "outputs/queries/sales.json"]`), `parameters`,
`columnLabels`, `name` and `logic` to `outputs/result.json`. Use an empty
parameter array for a parameterless query. Deliver the same files and parameter
values you tested. End briefly in {{LANG}}.
