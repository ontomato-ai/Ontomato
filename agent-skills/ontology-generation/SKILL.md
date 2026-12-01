---
name: ontology-generation
description: Generate or explain ontology Actions and describe or quality-check query programs using ontology-owned validation.
---

# Ontology generation

Use the task-specific definition and its business rules. Use standard `read`, `write`, `edit` and `bash` tools for workspace files. Use the ontology-query skill to explore schema, relationships and distinct values. Follow its DSL section when writing a read query. Java paths are never workspace paths.

Run `node <this-skill>/scripts/generation.mjs <command> [arguments]`. The script uses the session credential and `ONTOMATO_GENERATION_URL` to resolve the active Java gate. Metadata queries use the separate ontology callback. Java opens and closes the gate. When the user only asks to refresh the structured explanation, run `explain`; do not edit the action.

| Command | Use |
| --- | --- |
| `source [filePath]` | List the source files and their line counts. Supply a path from the list to read that file for explanation. |
| `explain` | Refresh the structured explanation of the current conversation's newest draft, when the user asks for it. |
| `test outputs/main.py [supporting files...] --parameters @parameters.json` | Test the exact files and parameter definitions. For a read test, also pass `--column-labels @labels.json`. A single parameterless DSL JSON file is accepted for a read test. |
| `prepare data.json` | Validate Action sandbox fixture `{objDatas,relDatas,vectorDatas}`; object groups contain className and rows, relationships contain relationName/sourceObjId/targetObjId. |
| `reset` | Clear the Action sandbox and import the prepared fixture. Repeat before independent Action tests. |
| `query dsl.json` | Query the Action sandbox to verify side effects. |
| `helpers` | Return the exact Python helper signatures and parameter rules for the current gate, generated from the single `python/query_runtime.py` source. |

Follow [Function files](references/function-package.md). Write `main.py` with
`# ontomato-python:2` and list every file the function uses. Run `helpers`
before writing an Action to get the runtime signatures. Use `query_runtime.query(dsl)`
with one nonempty DSL dictionary for data reads. Only `update` and `delete`
take a `where` argument. The host supplies authorization and performs the
business test. Use its test result to correct source and confirm execution.

## Delivery

Write one JSON object to `outputs/result.json`. For an Action, `filePaths`
lists the exact tested files under `outputs/`, including `outputs/main.py`.
`parameters` is the same array of definitions used in the test, or `[]` when
there are no parameters. Retest after changing execution inputs.

| Kind | Result fields |
| --- | --- |
| action | `filePaths`, `parameters` (array), `classNames` (nonempty array), `name`, `logic`, optional `target` ({className, keyParameter}) and optional `submissionCriteria` (`operator`, `conditions`, `unrepresentable`) |
| explain | `segs`, `operations`, `negativeEffect` and read-function `outputColumns`, following the explanation schema in the task definition; read source first |
| describe | `meaning` (the complete program logic), `summary` |
| quality | `conclusion`, numeric `score`, `fittedQuestion`; preserve the scoring rules in the definition |

Quality checking runs as an ontology definition on this runtime. Java owns its asynchronous records, score thresholds and cancellation. Do not publish an asset or fabricate a check receipt yourself. Finish with a brief description after writing the result.
