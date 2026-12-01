# Function files

Read and write Functions store `files` as a nonempty array of `{path, content}`
objects and declare their inputs in top-level `parameters`. Both use `main.py`
with `# ontomato-python:2` on the first line. Supporting Python and JSON files
are mounted in the same working directory. Paths use relative POSIX syntax.
Each path must be unique, with no empty, dot or parent segments, backslashes,
colons or control characters. The platform reserves `query_runtime.py`,
`parameters.json`, `identity.json` and `query-status.json` at the root, as well
as the `_uploads/` directory prefix used for runtime-staged Action file inputs.
The bundle can contain up to 64 files and 1 MiB of UTF-8 content in total.
Action write functions may declare `TYPE_FILE` parameters (disallowed on read
Functions and MetricViews); uploaded files are placed under
`_uploads/<paramName>/<sanitizedName>` for that execution only.

For a parameterless DSL query, submit a single `.json` file with one DSL object
and a nonempty `answer.steps` array. Java stores it as `query.json` and adds
its standard `main.py`. Java recognizes the pure DSL case by the exact
standard entrypoint, derives its explanation and column sources directly, and
can run the DSL without starting Python.

## Python queries

Store DSL in JSON files when the program uses it as a template. Python may
fill in declared business parameter values, then run the DSL through
`query_runtime.query(dsl)`. Pass one nonempty DSL dictionary per call and use
the returned row array. Read Functions return one table as `{"answer": rows}`.

```python
# ontomato-python:2
import json
from pathlib import Path
from query_runtime import query

dsl = json.loads(Path("queries/employees.json").read_text(encoding="utf-8"))
print(json.dumps({"answer": query(dsl)}, ensure_ascii=False))
```

Use `from query_runtime import query, parameters` when the function has inputs.
The helper calls `POST /ontology/query/execute-dsl` with `{"dsl": dsl}`. Java
supplies the caller's authority and evaluates query input and row permissions.
Java uses the accepted column source graph to mask the final output and checks
that the output column keys match. Query truncation is recorded through the
runtime so the caller can report a partial result.

## Testing, delivery and explanation

Authoring tests and draft explanations take `files`, optionally `parameters`
(or `parameterDefs`) and `columnLabels`. Draft explanations also accept
`operation`. For generation, place the source files under `outputs/`, test
the exact files and parameter values, then list them with their `outputs/` prefix
as `filePaths` in `outputs/result.json` (for example
`["outputs/main.py", "outputs/queries/employees.json"]`) alongside the top-level
`parameters`.

Java orders the files by path and computes a SHA-256 over the canonical file
array. Editing any file changes the hash. An accepted explanation identifies
the exact files through this hash and explanation version. Each code segment
names its file and line range. A read Function's accepted output lineage is
stored in `returnDef.sourceAnalysis`. A published Function requires an
explanation for the current files, either the deterministic pure DSL explanation
or one accepted by the Function owner.
