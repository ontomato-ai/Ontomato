# DSL reference entry

The ontology service generates the DSL rules and examples from the selected
classes and their actual attribute types. This package does not duplicate the
grammar. Run:

```bash
node ontomato.mjs schema /your-class
node ontomato.mjs dsl-reference /your-class
node ontomato.mjs execute-dsl @query.json
```

The runtime tool equivalents are `ontology_schema`, `ontology_dsl_reference` and
`ontology_execute_dsl`. Pass `classNames` for the first two. The execution tool
accepts either `dsl` or a workspace JSON `path`. Its Java endpoint receives one
DSL object, never a runtime path or user/domain override.

Read both `syntaxMarkdown` and `exampleMarkdown` in full. If needed, save the
response and print each decoded Markdown field separately. Do not truncate or
slice either field. The generated example illustrates one DSL object with
placeholder names. Submit the JSON object itself. Use the real class, field and
relationship names from `schema` and supported read operations. Re-fetch the
rules after changing class scope.

A response is `{"data": [{"answer": [rows]}], ...}` with optional partial-result
metadata: `data` is an array, and the rows of the query are `data[0].answer`, each
row keyed by its output `as` names. A script that reads a saved response takes
`data[0].answer` (inside a query package, `execute_dsl_file` already returns the
rows). When the engine cut the rows at a limit, `data[0]` also carries
`truncated: true`, `rowLimit` and `truncationHint`; without `truncated`, the rows
are everything the query returned, so raising a limit will not add more. Preserve
nulls, source limits and errors; a partial zero-row result is not proof of no
matching business objects. No request-body admin/user override
or legacy `/dsl/execute` route is supported.
