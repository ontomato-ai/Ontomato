import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { sessionFileDirectory } from "@ontomato/contracts/session-file";
import { RuntimeError } from "./errors";

export async function stageSessionFile(workspace: string, bytes: Buffer) {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  if (!(await lstat(workspace)).isDirectory())
    throw new RuntimeError(409, "SESSION_FILE_DIRECTORY_UNAVAILABLE", "The session workspace is unavailable");
  const directory = path.join(workspace, sessionFileDirectory);
  await mkdir(directory, { recursive: true, mode: 0o755 });
  // A sandbox worker can write in the workspace, but only the host may own this directory.
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)
    throw new RuntimeError(409, "SESSION_FILE_DIRECTORY_UNAVAILABLE", "The session file directory is unavailable");
  const relative = `${sessionFileDirectory}/${randomUUID()}`;
  await writeFile(path.join(workspace, relative), bytes, { flag: "wx", mode: 0o444 });
  return { path: relative };
}
