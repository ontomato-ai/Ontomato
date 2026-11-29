import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { sessionFileDirectory, stagedSessionFileSchema } from "@ontomato/contracts/session-file";
import { RuntimeError } from "../errors";
import { createRuntimeHttp } from "../http";
import { AgentRuntime } from "../runtime";
import { sessionSandboxDirectory } from "../sandbox";

it("writes a session file under an owner-generated path after runtime session admission", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "session-file-"));
  const scope = { hostId: "test-host", domainId: "test-domain" };
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const session = vi.fn();
  const options = { root, hosts: [{ id: scope.hostId, token: "test-secret" }] };
  const runtime: AgentRuntime = Object.assign(Object.create(AgentRuntime.prototype), {
    options, store: { session }, locks: new Map(),
  });
  const server = createRuntimeHttp(runtime).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const endpoint = `/v1/sessions/${sessionId}/files`;
  const headers = {
    Authorization: "Bearer test-secret", "X-Domain-Id": scope.domainId, "X-Correlation-Id": "session-file-test",
    "Content-Type": "application/json",
  };
  const call = (body: object) => fetch(origin + endpoint, { method: "POST", headers, body: JSON.stringify(body) });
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
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
