import { pathToFileURL } from "node:url";
import { generationCommand } from "../shared/generation.mjs";

export { generationCommand };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await generationCommand(process.argv.slice(2)), null, 2));
