import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { SESSION_FILE_MAX_BYTES, sessionFileDirectory, stagedSessionFileSchema } from "@ontomato/contracts/session-file";
import { RuntimeError } from "../errors";
import { createRuntimeHttp } from "../http";
import { AgentRuntime } from "../runtime";
import { sessionSandboxDirectory } from "../sandbox";
import { stageSessionFile } from "../session-file";

const scope = { hostId: "test-host", domainId: "test-domain" };
const sessionId = "00000000-0000-4000-8000-000000000001";
const hosts = [{ id: scope.hostId, token: "test-secret" }];

async function sessionFileHttp(runtime: AgentRuntime) {
  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const endpoint = `/v1/sessions/${sessionId}/files`;
  const headers = {
    Authorization: "Bearer test-secret", "X-Domain-Id": scope.domainId, "X-Correlation-Id": "session-file-test",
    "Content-Type": "application/json",
  };
  return {
    call: (body: string) => fetch(origin + endpoint, { method: "POST", headers, body }),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

it("writes a session file under an owner-generated path after runtime session admission", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "session-file-"));
  const session = vi.fn();
  const runtime: AgentRuntime = Object.assign(Object.create(AgentRuntime.prototype), {
    options: { root, hosts }, store: { session }, locks: new Map(),
  });
  const http = await sessionFileHttp(runtime);
  const call = (body: object) => http.call(JSON.stringify(body));
  const bytes = Buffer.from([0, 255, 10, 5]);
  const body = { bytes: bytes.toString("base64") };
  try {
    session.mockRejectedValueOnce(new RuntimeError(404, "NOT_FOUND", "Session not found"));
    expect((await call(body)).status).toBe(404);
    expect(await readdir(root)).toEqual([]);
    expect((await call({ ...body, path: "elsewhere.bin" })).status).toBe(400);
    expect(await readdir(root)).toEqual([]);

    const response = await call(body);
    expect(response.status).toBe(201);
    const staged = stagedSessionFileSchema.parse(await response.json());
    expect(session).toHaveBeenLastCalledWith(scope, sessionId);
    const workspace = path.join(sessionSandboxDirectory(root, scope, sessionId), "workspace");
    expect(await readFile(path.join(workspace, staged.path))).toEqual(bytes);
    expect(await readdir(path.join(workspace, sessionFileDirectory))).toEqual([path.basename(staged.path)]);
  } finally {
    await http.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects truncated, noncanonical and whitespace-containing base64 before the owner receives bytes", async () => {
  const stageFile = vi.fn();
  const http = await sessionFileHttp({ options: { hosts }, stageFile } as unknown as AgentRuntime);
  try {
    for (const bytes of ["Zg=", "Zh==", "Z g=", "Zg==AAAA", ""]) {
      const response = await http.call(JSON.stringify({ bytes }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "INVALID_SESSION_FILE" } });
    }
    expect(stageFile).not.toHaveBeenCalled();
  } finally {
    await http.close();
  }
});

it("accepts a full-size file in formatted JSON and refuses decoded and HTTP body overflows", async () => {
  const admitted: number[] = [];
  const stageFile: AgentRuntime["stageFile"] = async (_scope, _sessionId, bytes) => {
    admitted.push(bytes.length);
    return { path: `session-files/${sessionId}` };
  };
  const http = await sessionFileHttp({ options: { hosts }, stageFile } as unknown as AgentRuntime);
  try {
    const encoded = Buffer.alloc(SESSION_FILE_MAX_BYTES).toString("base64");
    expect((await http.call(`{\n  "bytes" : "${encoded}"\n}\n`)).status).toBe(201);
    const oversized = Buffer.alloc(SESSION_FILE_MAX_BYTES + 1).toString("base64");
    const decodedOverflow = await http.call(JSON.stringify({ bytes: oversized }));
    expect(decodedOverflow.status).toBe(413);
    expect(await decodedOverflow.json()).toMatchObject({ error: { code: "SESSION_FILE_TOO_LARGE" } });
    const requestOverflow = await http.call(`{"bytes":"${encoded}"}${" ".repeat(2048)}`);
    expect(requestOverflow.status).toBe(413);
    expect(await requestOverflow.json()).toMatchObject({ error: { code: "REQUEST_TOO_LARGE" } });
    expect(admitted).toEqual([SESSION_FILE_MAX_BYTES]);
  } finally {
    await http.close();
  }
}, 20_000);

it("reports a directory conflict for files occupying the workspace or staging directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "session-file-conflict-"));
  try {
    const workspace = path.join(root, "workspace");
    await writeFile(workspace, "workspace conflict");
    const conflict = { status: 409, code: "SESSION_FILE_DIRECTORY_UNAVAILABLE" };
    await expect(stageSessionFile(workspace, Buffer.from("data"))).rejects.toMatchObject(conflict);
    await expect(stageSessionFile(path.join(workspace, "child"), Buffer.from("data"))).rejects.toMatchObject(conflict);
    await rm(workspace);
    await mkdir(workspace);
    const directory = path.join(workspace, sessionFileDirectory);
    await writeFile(directory, "staging conflict");
    await expect(stageSessionFile(workspace, Buffer.from("data"))).rejects.toMatchObject(conflict);
    expect(await readFile(directory, "utf8")).toBe("staging conflict");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("makes staged content readable by sandbox workers under a restrictive umask", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "session-file-mode-"));
  try {
    const moduleUrl = new URL("../session-file.ts", import.meta.url).href;
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { stageSessionFile } from ${JSON.stringify(moduleUrl)};
      process.umask(0o077);
      console.log(JSON.stringify(await stageSessionFile(process.argv[1], Buffer.from("data"))));
    `, root]);
    const { path: relative } = stagedSessionFileSchema.parse(JSON.parse(stdout));
    expect((await stat(path.join(root, sessionFileDirectory))).mode & 0o777).toBe(0o755);
    expect((await stat(path.join(root, relative))).mode & 0o777).toBe(0o444);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
