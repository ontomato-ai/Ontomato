import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { parseJsonText } from "./json-input.mjs";

export async function readJsonFile(filename) {
  const name = filename.replace(/^@/, "");
  return parseJsonText(await readFile(name, "utf8"), name);
}

export function fileArguments(args, allowedOptions) {
  const firstOption = args.findIndex(arg => arg.startsWith("--"));
  const files = firstOption < 0 ? args : args.slice(0, firstOption);
  const options = {};
  for (let i = files.length; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1];
    if (!allowedOptions.includes(name) || !value || value.startsWith("--") || options[name])
      throw new Error("Invalid or duplicate option: " + name);
    options[name] = value;
  }
  return { files, options };
}

/** Read only the listed files and preserve their paths relative to the function directory. */
export async function collectFunctionFiles(filenames, directory) {
  if (!filenames.length) throw new Error("List the files to submit under " + directory + "/");
  const root = path.resolve(directory);
  const files = filenames.map(filename => path.relative(root, path.resolve(filename.replace(/^@/, ""))));
  if (new Set(files).size !== files.length) throw new Error("Duplicate function file paths");
  files.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  return Promise.all(files.map(async name => {
    if (!name || name === ".." || name.startsWith(".." + path.sep) || path.isAbsolute(name))
      throw new Error("Function files must be under " + directory + "/: " + name);
    const parts = name.split(path.sep);
    let target = root;
    let stat;
    for (const part of parts) {
      target = path.join(target, part);
      stat = await lstat(target);
      if (stat.isSymbolicLink()) throw new Error("Function file links are not allowed: " + name);
    }
    if (!stat.isFile()) throw new Error("Expected a function file: " + name);
    return { path: parts.join("/"), content: await readFile(target, "utf8") };
  }));
}
