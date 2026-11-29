import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { createRuntimeHttp } from "../http";
import { RuntimeError } from "../errors";
import { AgentRuntime } from "../runtime";
import { RuntimeStore, type Scope } from "../store";

const id = (value: number) => `22222222-2222-4222-8222-${String(value).padStart(12, "0")}`;
const session = id(1), otherSession = id(2), earlier = id(3), current = id(4), empty = id(5), otherRun = id(6), missingRun = id(7);
const scope: Scope = { hostId: "workbench-host", domainId: "fixture-domain" };
const token = "fixture-workbench-token";
const time = "2026-11-29T00:10:00.000Z";
const artifact = (runId: string, value: number, seq: number, sessionId = session): RuntimeArtifact => ({
  id: id(value), sessionId, runId, seq, path: "outputs/report.md", toolCallId: "write", size: value,
  createdAt: time, mediaType: "text/markdown", sha256: "a".repeat(64),
});
const olderArtifact = artifact(earlier, 19, 1);
const produced = [artifact(current, 20, 3), artifact(current, 21, 3), artifact(current, 22, 9)];
const unrelated = artifact(otherRun, 23, 5, otherSession);
const otherSessionReference = {
  id: id(24), session_id: session, source_run_id: unrelated.runId, source_artifact_id: unrelated.id,
  path: unrelated.path, size: unrelated.size, created_at: new Date(time), media_type: unrelated.mediaType, sha256: unrelated.sha256,
};

function fixture() {
  const runs = new Map([earlier, current, empty, otherRun].map(runId => [runId, {
    id: runId, sessionId: runId === otherRun ? otherSession : session, status: "stopped",
    stopReason: "stop", createdAt: time, finishedAt: time, answerMessageId: null,
  }]));
  const run = vi.fn(async (caller: Scope, runId: string) => {
    const value = runs.get(runId);
    if (caller.hostId !== scope.hostId || caller.domainId !== scope.domainId || !value) throw new RuntimeError(404, "NOT_FOUND", "Run not found");
    return { run: value, seq: 9, streamId: id(8) };
  });
  // Seed rows in non-display order. The SQL seam only yields the run's rows in the order the store requested.
  const query = vi.fn(async (statement: string, args: string[]) => {
    if (statement.includes('"artifact_references"')) return { rows: [otherSessionReference] };
    expect(statement).toContain('"artifacts"');
    expect(statement).toMatch(/WHERE host_id=\$1 AND domain_id=\$2 AND run_id=\$3\s+ORDER BY seq\s*,\s*id/i);
    expect(args.slice(0, 2)).toEqual([scope.hostId, scope.domainId]);
    const rows = [produced[2]!, unrelated, produced[1]!, olderArtifact, produced[0]!]
      .filter(row => row.runId === args[2]).sort((left, right) => left.seq - right.seq || left.id.localeCompare(right.id));
    return { rows: rows.map(row => ({ id: row.id, session_id: row.sessionId, run_id: row.runId, seq: row.seq, path: row.path,
      tool_call_id: row.toolCallId, size: row.size, created_at: new Date(row.createdAt), media_type: row.mediaType, sha256: row.sha256 })) };
  });
  const store = Object.assign(Object.create(RuntimeStore.prototype) as RuntimeStore, {
    schema: "artifact_fixture", pool: { query }, run,
    session: async () => ({ id: session, latestRunId: current, activeRunId: null, domainId: scope.domainId, workspaceId: null, createdAt: time, updatedAt: time }),
    historyWindow: async () => ({ messages: [], page: { olderCursor: null, nextCursor: null, throughCursor: `${session}:0`, messageSeq: 0 } }),
    historyRuns: async (_scope: Scope, ids: string[]) => ids.map(runId => runs.get(runId)),
    runPresentation: async () => new Map(), consumedInputs: async () => [], toolEvents: async () => [],
  });
  const runtime = Object.assign(Object.create(AgentRuntime.prototype) as AgentRuntime, {
    options: { hosts: [{ id: scope.hostId, token }, { id: "other-host", token: "fixture-other-token" }] },
    store, locks: new Map(), active: new Map(), channel: { facts: { pendingQuestions: async () => [] } },
  });
  const app = createRuntimeHttp(runtime);
  function get(path: string, headers: Record<string, string> = {}) {
    const req = new IncomingMessage(new Socket());
    req.method = "GET";
    req.url = path;
    req.headers = { authorization: `Bearer ${token}`, "x-domain-id": scope.domainId, "x-correlation-id": "fixture-06e", ...headers };
    const res = new ServerResponse(req);
    // Dispatch the real Express router without listening on a port.
    return new Promise<{ status: number; body: unknown }>(resolve => {
      Object.assign(res, { end(chunk: string | Buffer) {
        resolve({ status: res.statusCode, body: JSON.parse(String(chunk)) });
        return res;
      } });
      app(req, res);
    });
  }
  return { get, query, run };
}

const artifacts = (run: string) => `/v1/runs/${run}/produced-artifacts`;

it("reads the stored artifacts of each run even though the lightweight history snapshot has none", async () => {
  const { get, query } = fixture();
  const history = await get(`/v1/sessions/${session}/history`);
  expect(history.status).toBe(200);
  expect(history.body).toMatchObject({ latestRun: { run: { id: current }, artifacts: [] } });
  expect(query).not.toHaveBeenCalled();
  await expect(get(artifacts(current))).resolves.toEqual({ status: 200, body: produced });
  await expect(get(artifacts(earlier))).resolves.toEqual({ status: 200, body: [olderArtifact] });
  await expect(get(artifacts(empty))).resolves.toEqual({ status: 200, body: [] });
  expect(query.mock.calls.map(([, args]) => args)).toEqual([current, earlier, empty].map(run => [scope.hostId, scope.domainId, run]));
});

it("authenticates before looking up a run and never lists artifacts for an invalid or out-of-scope run", async () => {
  const { get, query, run } = fixture();
  await expect(get(artifacts(current), { authorization: "" })).resolves.toMatchObject({ status: 401, body: { error: { code: "UNAUTHENTICATED" } } });
  await expect(get(artifacts(current), { authorization: "Bearer invalid" })).resolves.toMatchObject({ status: 401 });
  await expect(get(artifacts("not-a-uuid"))).resolves.toMatchObject({ status: 400 });
  expect(run).not.toHaveBeenCalled();
  for (const [runId, headers] of [
    [missingRun, {}], [current, { "x-domain-id": "other-domain" }], [current, { authorization: "Bearer fixture-other-token" }],
  ] as const) await expect(get(artifacts(runId), headers)).resolves.toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
  expect(query).not.toHaveBeenCalled();
});

it("returns an HTTP failure when artifact storage fails", async () => {
  const { get, run, query } = fixture();
  query.mockRejectedValueOnce(new Error("Artifact store unavailable"));
  await expect(get(artifacts(current))).resolves.toMatchObject({ status: 500, body: { error: { code: "INTERNAL_ERROR" } } });
  expect(run).toHaveBeenCalledWith(scope, current);
});
