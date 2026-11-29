import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { sessionFileDirectory } from "@ontomato/contracts/session-file";
import { RuntimeError } from "./errors";

async function ensureDirectory(directory: string, mode: number) {
  try {
    await mkdir(directory, { recursive: true, mode });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== "ENOTDIR" && code !== "EEXIST") throw error;
    throw new RuntimeError(409, "SESSION_FILE_DIRECTORY_UNAVAILABLE", "The session file directory is unavailable");
  }
}

export async function stageSessionFile(workspace: string, bytes: Buffer) {
  await ensureDirectory(workspace, 0o700);
  if (!(await lstat(workspace)).isDirectory())
    throw new RuntimeError(409, "SESSION_FILE_DIRECTORY_UNAVAILABLE", "The session workspace is unavailable");
  const directory = path.join(workspace, sessionFileDirectory);
  await ensureDirectory(directory, 0o755);
  // A sandbox worker can write in the workspace, but only the host may own this directory.
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)
    throw new RuntimeError(409, "SESSION_FILE_DIRECTORY_UNAVAILABLE", "The session file directory is unavailable");
  await chmod(directory, 0o755);
  const relative = `${sessionFileDirectory}/${randomUUID()}`;
  const file = path.join(workspace, relative);
  await writeFile(file, bytes, { flag: "wx", mode: 0o444 });
  await chmod(file, 0o444);
  return { path: relative };
}
