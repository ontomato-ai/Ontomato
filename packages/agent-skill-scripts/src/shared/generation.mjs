import { collectFunctionFiles, fileArguments, readJsonFile } from "./function-files.mjs";

export async function generationCommand(args, env = process.env, request = fetch) {
  const [command, ...values] = args;
  const base = env.ONTOMATO_GENERATION_URL?.replace(/\/$/, "");
  if (!base) throw new Error("Set ONTOMATO_GENERATION_URL");
  async function call(route, body) {
    const response = await request(base + route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ontomato-Callback-Credential": env.ONTOMATO_EXECUTION_CALLBACK,
      },
      redirect: "error",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok || result.error) throw new Error(typeof result.error === "string" ? result.error : result.error?.message ?? `HTTP ${response.status}`);
    return result;
  }
  let operation = command, body;
  switch (command) {
    case "explain":
      operation = "explainDraft";
      body = {};
      break;
    case "test": {
      const { files, options } = fileArguments(values, ["--parameters", "--column-labels"]);
      body = { files: await collectFunctionFiles(files, env.ONTOMATO_OUTPUT_DIR ?? "outputs") };
      if (options["--parameters"]) {
        body.parameters = await readJsonFile(options["--parameters"]);
        if (!Array.isArray(body.parameters)) throw new Error("Parameter definitions must be an array");
      }
      if (options["--column-labels"]) body.columnLabels = await readJsonFile(options["--column-labels"]);
      break;
    }
    case "prepare": body = await readJsonFile(values[0]); break;
    case "query": body = { dsl: await readJsonFile(values[0]) }; break;
    case "reset": body = {}; break;
    case "source":
      if (values.length > 1) throw new Error("Usage: source [filePath]");
      break;
    case "helpers": break;
    default: throw new Error("Commands: explain, helpers, source, test, prepare, reset, query");
  }
  const { runId } = await call("/runtime-context");
  const selection = command === "source" && values[0] ? "?file=" + encodeURIComponent(values[0]) : "";
  const result = await call(`/${runId}/${operation}${selection}`, body);
  if (command === "source") return values[0] ? result.source : result.files ?? result.source;
  return result;
}
