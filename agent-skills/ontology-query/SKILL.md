---
name: ontology-query
description: Query ontology structure, DSL syntax, stored values, business knowledge and published metrics through Ontomato.
compatibility: Requires Node.js 18 or newer and an authorized Ontomato ontology service credential.
---

# Ontology query

Run commands from the workspace root as `node <this-skill>/scripts/ontomato.mjs <command>`, where `<this-skill>` is the directory this SKILL.md is in. `@file` arguments are relative to the workspace root.

## Configuration

Scripts read environment first and `application.yml` beside the skill directory as fallback. Use `ONTOMATO_ONTOLOGY_URL` (including any ontology gateway prefix), `ONTOMATO_TK` (sent as `tk`), and optionally `ONTOMATO_URL` as the deployment base. The YAML keys are `ontologyUrl`, `tk` and `envUrl`. `ONTOMATO_LANGUAGE` and `ONTOMATO_CORRELATION_ID` are sent when present. In a hosted execution the host supplies `ONTOMATO_EXECUTION_CALLBACK`; metric runs use `ONTOMATO_RETRIEVAL_CALLBACK_URL` when the host supplies it.

## Commands

| Command | API and output |
| --- | --- |
| `dataset-desc` | `POST /ontology/query/overview`; prints the ontology description |
| `classes` | `POST /ontology/query/overview`; prints class names and descriptions |
| `schema <class>...` | `POST /ontology/query/schema`; prints enabled fields and direct relationships |
| `relationships <class>...` | `POST /ontology/query/schema`; prints direct relationships |
| `distinct-values <class> <attribute> [--like text] [--limit n]` | `POST /ontology/query/distinct-values`; prints values and the completeness marker |
| `execute-dsl <json\|@file>` | `POST /ontology/query/execute-dsl`; prints the rows and execution metadata of one DSL object |
| `knowledge <question> [--limit n]` | `POST /ontology/query/knowledge/search`; prints matching business knowledge entries |
| `metrics <question> [--cursor id] [--limit n]` | `POST /ontology/query/metrics/search`; prints published metric matches, revisions and the next cursor |
| `execute-metric <id> --revision <revision> [@parameters.json] [--binding id]` | `POST /ontology/query/metrics/execute`; prints the executed metric result |
| `recall-metrics <question>` | `POST /ontology/query/metrics/recall`; prints the recall response, or fails after a 3 second timeout |
| `run-metric <id> --revision <revision> --question <question> [--binding id \| --params @file]` | Starts one retrieval metric run, waits for its output, writes `outputs/metrics/<key>.dataset.json` and prints `{path,title,rowCount,columns,truncation,receiptId}` |

`--binding` selects an owned parameter set. `--params` supplies a JSON object; it is mutually exclusive with `--binding`.

A command that succeeds prints its result on stdout and exits 0. A command that fails prints only the error message on stderr, nothing on stdout, and exits 1; the message is the service's own error, for example `limit must be between 1 and 100`. A script that parses a command's output checks the exit status first and parses stdout only after success. Keep stderr out of a file you parse (no `2>&1`): parsing an error message as JSON fails with `JSONDecodeError` and hides the real error. Parse JSON output with `node` or `python3`; `jq` is not installed.

## DSL

Send one JSON object with `problem` (the question) and `answer.steps` (the ordered
query steps). A one-step query still has a `steps` array. Use `schema` for the
actual class, field, type and relationship names. Use class names as declared,
without adding a leading slash.

### Graph and filters

- Each step has `graph` and `output`. Use `graph.patterns` for the patterns and
  `graph.pattern_logic` (`and` or `or`) to combine them.
- Each pattern has `objects`. An object has a unique integer `idx` within the
  pattern, a `variable` for field references, a `class`, and optional
  `conditions`.
- Put `relationship` in the pattern with its objects. Each edge has `from`
  and `to` pointing to the declared relationship's source and target object
  indices. Read `fromclass`/`fromField` and `toclass`/`toField` from the schema.
  The edge connects the `from` object's `fromField` to the `to` object's
  `toField`. For a self-relationship from `id` to `parent_id`, the parent is
  `from` and the child is `to`. Use `type` for declared relationship names
  (`["*"]` means all), `min_hops: 1`, and `max_hops: 1` for relational key
  columns. On sources that support traversal, `-1` means unlimited hops.
  The edges must connect all objects in a multi-object pattern. A single
  object can omit relationships. Query unrelated objects separately.
- An object's `conditions` can contain `properties`, `text`, `vector` and
  `timeseries`; these constraint types combine with AND. An omitted type adds
  no constraint.
- A property predicate has `field`, `operator` and `value`. Use the field's
  declared type. Operators are `=`, `!=`, `>`, `>=`, `<`, `<=`, `between`
  (two values), `like`, `not like`, `in` (an array), `is` and `is not`
  (with JSON `null`). For exclusion from a list, negate `in` with `not`.
  Compound predicates use `operator: "logic"` and an `and`, `or` or `not`
  array. Put exactly one predicate in `not`; to negate multiple conditions,
  put a single `and` or `or` predicate inside it. Text compares
  lexicographically (`'100' < '45'`). Convert numbers stored as text in a
  Python package before numeric comparisons or `avg`/`sum`. A null value
  matches none of `=`, `!=`, `like`, `not like` or `in`, even under `not`;
  add an `is` null predicate with `or` when null rows belong in the result.
- Full-text `text` takes `fields` (an array), `query`, `operator` (`match`,
  `phrase` or `fuzzy`) and `boost` (the weight).
- Vector `vector.properties` uses `operator: "logic"` and an `and` or `or`
  array. Each entry takes a vector `field`, a text `query` and optional
  `topK` (1–50, default 20). It finds the `topK` files of that field nearest
  to `query` across the whole class and keeps the objects that own them; an
  object that owns several of those files counts once, so fewer than `topK`
  objects can match. The search has no relevance threshold and returns no
  score: the nearest files come back even when none is about the query.
- Time-series `timeseries.properties` uses `operator: "logic"` and an
  `and` or `or` array. Each entry names a bucket `field` and gives a
  `time_range`, `conditions` and a nonempty `asserts` array. The range has
  `start` and `end` in `yyyy-MM-dd HH:mm:ss`; an empty end means now.
  Metric conditions combine with AND. Each has `metric`, `operator` and
  `value`. For metric `name` use `=` or `like` with a string or `in`
  with a string array. For metric `value` use `=`, `>`, `>=`, `<` or
  `<=` with a number. Each assertion has a `function` (`avg`, `sum`,
  `max` or `min`), `interval`, a numeric comparison `operator` and
  numeric `value`. Assertions combine with AND on the filtered time series.
  An interval is a positive integer followed by `m`, `h`, `d`, `w`, `M`
  or `y`.

### Output

- `output.fields` is a list. Project a field with `variable`, `field` and
  `as` (its output name). `to_user: true` returns the result.
- Only a step with a single object and no relationship can aggregate, group
  or deduplicate. A step with two or more objects cannot use `function`,
  `distinct` or `group_by` at all, not even for a single total count or a quick
  check: first join and project detail rows with `to_user: false` and
  `save_table`, then calculate from that table in the next step. Joined detail
  rows without any calculation can be returned in one step. Name the
  temporary table beginning with a letter, for example `temp01`. In the
  later step, use the exact `save_table` name as `class` and its projected
  `as` names as fields. The table lives for one execution of this DSL. Put
  object conditions on the step that saves it.
- Aggregate with `function`: `count`, `sum`, `avg`, `min` or `max`.
  `distinct: true` deduplicates output or the input of an aggregate.
  `group_by.fields` lists `variable` and `field` for each group key.
  Non-aggregated input fields in the projection, arithmetic or sorting
  must be group keys. `group_by.having` filters groups with `variable`,
  `field`, `function`, optional `distinct`, `operator` and `value`.
  Its comparisons are `=`, `!=`, `>`, `>=`, `<` and `<=`.
- For arithmetic on numeric fields, read a temporary table and use a
  projection with only `expr` and `as`. Expressions use field references,
  numbers, parentheses and `+`, `-`, `*`, `/`. Put aggregates in
  `function` fields. Arithmetic, grouping and sorting use the field's
  declared type.
- To return a vector field or a bucket, project it into a temporary table
  first. For vectors, the later projection may specify `query` and optional
  `topK` to return matching files: it finds files the same way as a vector
  condition, keeps only the rows whose object owns one of them, and lists
  each row's matching files nearest first. A vector projection without `query`
  returns all files; each returned file entry carries `path`, `text`, and
  optional `name` when an original filename was saved. Results with a query use similarity order unless sort
  is specified. A bucket projection may specify `time_range` and metric
  `conditions` as above; add `function` and `interval` to aggregate
  within the bucket. Output includes the timestamp, metric name, value and
  label together. Keep vector and bucket fields out of group keys, HAVING
  and sort keys.
- `sort.fields` lists `variable`, `field` and `order` (`asc` or `desc`).
  To sort by a calculated result, use its output alias and omit `variable`.
  `limit` takes `count` and `offset`. Put it only on the final step, where
  it can share the step with sorting and grouping. The default cap is 20,000 rows when `limit` is
  omitted. Page with explicit limits or aggregate to get a complete result.

Source adapters report unsupported constructs. Use the example as a whole
query shape and replace its placeholder classes, fields and relationship with
names from your schema.

### Complete example

```json
{
  "problem": "Summarize matching records by category and bounds",
  "answer": {
    "steps": [
      {
        "graph": {
          "patterns": [
            {
              "objects": [
                {
                  "idx": 0,
                  "variable": "record",
                  "class": "record",
                  "conditions": {
                    "properties": {
                      "operator": "logic",
                      "and": [
                        {"field": "status", "operator": "=", "value": "active"},
                        {"field": "reading", "operator": "between", "value": [20, 30]},
                        {"field": "length", "operator": ">", "value": 10},
                        {"field": "name", "operator": "in", "value": ["Example A", "Example B"]},
                        {"field": "label", "operator": "like", "value": "sample"},
                        {"field": "owner", "operator": "is not", "value": null},
                        {"field": "upper_bound", "operator": ">", "value": 0}
                      ]
                    },
                    "text": {"fields": ["description"], "query": "example terms", "operator": "match", "boost": 1.0},
                    "vector": {
                      "properties": {
                        "operator": "logic",
                        "and": [{"field": "feature_vector", "query": "example terms", "topK": 10}]
                      }
                    },
                    "timeseries": {
                      "properties": {
                        "operator": "logic",
                        "and": [
                          {
                            "field": "metrics",
                            "time_range": {"start": "2024-01-01 00:00:00", "end": "2024-01-31 23:59:59"},
                            "conditions": [
                              {"metric": "name", "operator": "=", "value": "example_metric"},
                              {"metric": "value", "operator": ">", "value": 80}
                            ],
                            "asserts": [
                              {"function": "avg", "interval": "1h", "operator": ">", "value": 80},
                              {"function": "max", "interval": "1m", "operator": "<", "value": 80}
                            ]
                          }
                        ]
                      }
                    }
                  }
                },
                {"idx": 1, "variable": "collection", "class": "collection"}
              ],
              "relationship": [{"from": 0, "to": 1, "type": ["record_collection"], "min_hops": 1, "max_hops": 1}]
            }
          ],
          "pattern_logic": "and"
        },
        "output": {
          "to_user": false,
          "save_table": "temp01",
          "fields": [
            {"variable": "record", "field": "id", "as": "record_id"},
            {"variable": "record", "field": "category", "as": "category"},
            {"variable": "record", "field": "lower_bound", "as": "lower_bound"},
            {"variable": "record", "field": "upper_bound", "as": "upper_bound"}
          ]
        }
      },
      {
        "graph": {"patterns": [{"objects": [{"class": "temp01", "variable": "temp01", "idx": 0}]}], "pattern_logic": "and"},
        "output": {
          "to_user": true,
          "fields": [
            {"variable": "temp01", "field": "category", "as": "category"},
            {"variable": "temp01", "field": "lower_bound", "as": "lower_bound"},
            {"variable": "temp01", "field": "upper_bound", "as": "upper_bound"},
            {
              "variable": "temp01",
              "field": "record_id",
              "function": "count",
              "distinct": true,
              "as": "record_count"
            },
            {"expr": "(temp01.lower_bound / temp01.upper_bound) * 100", "as": "bound_percent"}
          ],
          "sort": {
            "fields": [
              {"field": "record_count", "order": "desc"},
              {"variable": "temp01", "field": "category", "order": "asc"},
              {"variable": "temp01", "field": "lower_bound", "order": "asc"},
              {"variable": "temp01", "field": "upper_bound", "order": "asc"}
            ]
          },
          "limit": {"count": 100, "offset": 0},
          "group_by": {
            "fields": [
              {"variable": "temp01", "field": "category"},
              {"variable": "temp01", "field": "lower_bound"},
              {"variable": "temp01", "field": "upper_bound"}
            ],
            "having": [
              {
                "variable": "temp01",
                "field": "record_id",
                "function": "count",
                "distinct": true,
                "operator": ">",
                "value": 5
              }
            ]
          }
        }
      }
    ]
  }
}
```

### Result

Run `execute-dsl @query.json`. The Java endpoint takes one DSL object and gets
the identity and domain from credentials. Read rows at `data[0].answer`. Each
row is keyed by its output `as` names. A Python Function calls
`query_runtime.query(dsl)` with the DSL dictionary to get the same row array. Preserve nulls and source
limits. A capped response can include `truncated: true`, `rowLimit` and
`truncationHint` in `data[0]`. An empty partial result does not establish that
no matching objects exist.
