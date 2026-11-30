import { pathToFileURL } from "node:url";
import { generationCommand } from "../shared/generation.mjs";

export async function metricViewCommand(args, env = process.env, request = fetch) {
  if (!["test", "source"].includes(args[0])) throw new Error("Commands: test, source");
  return generationCommand(args, env, request);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await metricViewCommand(process.argv.slice(2)), null, 2));
