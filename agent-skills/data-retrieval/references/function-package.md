# Python files for a dataset

Use a single DSL JSON file when it can produce the whole result. For a
calculation that needs Python, put `main.py` and all supporting files under
`work/` and list each source file in your delivery command. The script sends
paths relative to `work/`. In Python, resolve file paths from the function's
working directory.

```python
# ontomato-python:2
import json
from pathlib import Path
from query_runtime import query

dsl = json.loads(Path("queries/employees.json").read_text(encoding="utf-8"))
rows = query(dsl)
print(json.dumps({"answer": rows}, ensure_ascii=False))
```

Import `parameters` from `query_runtime` if you pass business input values with
`--params`. Each call to `query` takes a nonempty DSL dictionary and returns
the rows of one table. Use DSL for filtering and aggregation wherever the DSL
can express the calculation. Print one JSON object with `answer` containing
the final rows. Use stable output keys and label them in `delivery.json`.

Execute the bundle with `dataset.mjs deliver`. The service supplies the runtime
helper and executes under the user's authorization. It derives the column source
graph and masks the final output before delivering the dataset. Keep nulls,
zeroes and the meaning of any partial result.
