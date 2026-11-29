import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { basename, resolve } from "node:path";
import {
  agentHostRunSnapshotSchema,
  agentHostSessionHistorySchema,
  type AgentHostRunSnapshot,
  type AgentHostSessionHistory,
} from "@ontomato/contracts/agent-host";
import { runtimeStreamFrameSchema, type RuntimeCursor, type RuntimeStreamFrame } from "@ontomato/contracts/agent-runtime-events";
import { runtimeCursorSchema } from "@ontomato/contracts/agent-runtime-values";
import { agentTasksSnapshotSchema, type AgentTasksSnapshot } from "@ontomato/contracts/agent-tasks";
import { runtimeSessionHistorySchema, sessionHistoryQuerySchema, type SessionHistoryQuery } from "@ontomato/contracts/session-history";
import { publicHistoryRuns, publicSnapshot, runStatusView } from "../../../../../../../packages/workbench-server/src/platform/agent-runtime/projection";

export const scenarios = [
  "ordinary", "tool", "question", "collaboration", "artifact", "stop", "error", "input-during-run",
] as const;

type Scenario = typeof scenarios[number];

const captureNames: Record<Scenario, RegExp> = {
  ordinary: /普通回复$|^ordinary reply$/,
  tool: /工具|\btool\b/i,
  question: /提问|\bquestion\b/i,
  collaboration: /协作|\bcollaboration\b/i,
  artifact: /产物|\bartifact\b/i,
  stop: /停止|\bstop\b/i,
  error: /错误|\berror\b/i,
  "input-during-run": /再发|\bqueued\b|\binput.during.run\b|^resend$/i,
};

type SnapshotProvenance = { kind: "recorded"; evidence: string; observedBoundary?: string } | {
  kind: "runtime-replay";
  runtimeRevision: string;
  evidence: string;
  checkedAgainst: RuntimeCursor[];
};

export interface RunRecording {
  initialSnapshot: AgentHostRunSnapshot;
  frames: RuntimeStreamFrame[];
  omittedCount: number;
  checkpoints: Array<{ snapshot: AgentHostRunSnapshot; provenance: SnapshotProvenance }>;
}

export interface HistoryRecording {
  stage: "initial" | "older" | "settled";
  query: SessionHistoryQuery;
  response: AgentHostSessionHistory;
}

export interface Recording {
  scenario: Scenario;
  source: string;
  historyPages: HistoryRecording[];
  runs: RunRecording[];
  taskSnapshots: Array<{ at: RuntimeCursor; snapshot: AgentTasksSnapshot }>;
  taskReads: Array<{ received: number; snapshot: AgentTasksSnapshot }>;
  acceptedSends: Array<{ start: number; received: number; status: number }>;
}

interface CaptureManifest {
  name: string;
  fixture?: { scenario?: string };
  build: { version: string; sources: Array<{ id: string; revision: string }> };
  sessionId: string;
  runs: Array<{ runId: string; streamId: string; omitted: number; finished: boolean; runOutcome?: string; frameKinds: string[] }>;
  timeout: boolean;
  redactions: string[];
}

type Receipt = { path: string; status: number; received: number; response: unknown };
type BenchReceipt = { path: string; status: number; at: string; body: unknown };
type BenchManifest = {
  name: string;
  build: CaptureManifest["build"];
  sessionId: string;
  runId: string;
  streamId: string;
  omitted: number;
  exactCuts: Array<{ point: string; file: string; cursor: RuntimeCursor }>;
};

function inputDirectory(name: string) {
  const path = process.env[name];
  if (!path) throw new Error(`Set ${name} to its reviewed recording directory before running parity`);
  return resolve(path);
}

const captureRoot = inputDirectory("ONTOMATO_AGENT_SESSION_PARITY_RECORDINGS");
const benchCases = inputDirectory("ONTOMATO_AGENT_SESSION_PARITY_BENCH_CASES");
const localErrorRoot = inputDirectory("ONTOMATO_AGENT_SESSION_PARITY_LOCAL_ERROR");

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function loadLocalError(): Recording {
  const manifest = readJson<{
    schemaVersion: number;
    origin: { kind: string; revision: string };
    scenario: string;
    sessionId: string;
    runId: string;
    streamId: string;
    frameCount: number;
    initialCursor: RuntimeCursor;
    terminalCursor: RuntimeCursor;
    source: { moduleLoader: string };
    inputs: Record<"initial" | "terminal" | "end" | "frames" | "runtimeHistory", string>;
  }>(resolve(localErrorRoot, "manifest.json"));
  if (manifest.schemaVersion !== 1 || manifest.origin.kind !== "local-no-service-directed-evidence"
      || manifest.origin.revision !== "cc42622687817891be1152c5d890b77bbf3f0abf" || manifest.scenario !== "runtime-error"
      || manifest.source.moduleLoader !== "stock Vitest, real contracts and catalogue imports; no plugins, aliases or stubs") {
    throw new Error("The local run-error receipt must name the fixed runtime, its non-128 origin and unmodified contract loading");
  }
  const files = Object.fromEntries(Object.entries(manifest.inputs).map(([key, file]) => [key, resolve(localErrorRoot, file)]));
  const initial = agentHostRunSnapshotSchema.parse(readJson(files.initial!));
  const final = agentHostRunSnapshotSchema.parse(readJson(files.terminal!));
  const terminalFrame = runtimeStreamFrameSchema.parse(readJson(files.end!));
  const frames = readFrames(files.frames!);
  if (initial.run.sessionId !== manifest.sessionId || initial.cursor.runId !== manifest.runId
    || initial.cursor.streamId !== manifest.streamId || cursorKey(initial.cursor) !== cursorKey(manifest.initialCursor)
    || cursorKey(final.cursor) !== cursorKey(manifest.terminalCursor) || frames.length !== manifest.frameCount
    || !isDeepStrictEqual(frames.at(-1), terminalFrame)) {
    throw new Error("The local run-error payloads disagree with their receipt");
  }
  const { query, response } = readJson<{ query: unknown; response: unknown }>(files.runtimeHistory!);
  const history = runtimeSessionHistorySchema.parse(response);
  const { session, runs, latestRun, ...page } = history;
  const host = agentHostSessionHistorySchema.parse({
    ...page,
    runs: publicHistoryRuns(runs),
    latestRun: latestRun && publicSnapshot(latestRun),
    // The controlled runtime has no Workbench session row. Only the host's display metadata comes from this seam.
    session: {
      id: session.id, agentId: session.id, title: "Local runtime error", applicationId: null, workspaceId: session.workspaceId,
      createdAt: session.createdAt, updatedAt: session.updatedAt, latestRun: session.latestRun && runStatusView(session.latestRun),
    },
  });
  return {
    scenario: "error", source: localErrorRoot,
    historyPages: [{ stage: "settled", query: sessionHistoryQuerySchema.parse(query), response: host }],
    runs: [{
      initialSnapshot: initial, frames, omittedCount: 0,
      checkpoints: [{ snapshot: final, provenance: { kind: "recorded", evidence: files.terminal! } }],
    }],
    taskSnapshots: [], taskReads: [], acceptedSends: [],
  };
}

export function loadRecordings(scenario: Scenario): Recording[] {
  const captures = readdirSync(captureRoot, { withFileTypes: true }).filter(entry => entry.isDirectory());
  const candidates = captures.flatMap(entry => {
    const dir = resolve(captureRoot, entry.name);
    if (!readdirSync(dir).includes("manifest.json")) return [];
    const manifest = readJson<CaptureManifest>(resolve(dir, "manifest.json"));
    return [manifest.name, manifest.fixture?.scenario ?? ""].some(value => captureNames[scenario].test(value))
      ? [{ dir, manifest }] : [];
  });
  const outcome = scenario === "stop" ? "aborted" : scenario === "error" ? "error" : undefined;
  const matching = candidates.filter(({ manifest }) => {
    if (outcome) return manifest.runs.some(run => run.runOutcome === outcome);
    if (scenario === "input-during-run") return manifest.runs.some(run => run.frameKinds.includes("input_received"));
    return true;
  });
  const reviewed = matching
    .map(({ dir, manifest }) => loadCapture(scenario, dir, manifest));
  for (const entry of readdirSync(benchCases, { withFileTypes: true })) {
    if (!entry.isDirectory() || !captureNames[scenario].test(entry.name)) continue;
    const dir = resolve(benchCases, entry.name);
    const terminal = agentHostRunSnapshotSchema.parse(readJson(resolve(dir, "snapshots", "terminal-get.json")));
    if (outcome && terminal.run.stopReason !== outcome) continue;
    reviewed.push(loadBenchCapture(scenario, dir));
  }
  if (reviewed.length) return reviewed;
  // A preliminary attempt is used only to report what the requested interaction failed to record.
  if (candidates.length) return candidates.slice(0, 1).map(({ dir, manifest }) => loadCapture(scenario, dir, manifest));
  throw new Error(`[${scenario}] no reviewed 128 capture in ${captureRoot} or ${benchCases}`);
}

function historyReceipt({ path, status, response }: Receipt): HistoryRecording {
  if (status !== 200) throw new Error(`Recorded history returned HTTP ${status}`);
  const query = sessionHistoryQuerySchema.parse(Object.fromEntries(new URL(path, "http://recording.invalid").searchParams));
  const page = agentHostSessionHistorySchema.parse(response);
  const stage = query.before ? "older" : page.latestRun?.run.status === "running" ? "initial" : "settled";
  return { stage, query, response: page };
}

function loadCapture(scenario: Scenario, dir: string, manifest: CaptureManifest): Recording {
  if (manifest.timeout || !manifest.build.version || !manifest.build.sources.length || !manifest.redactions.length) {
    throw new Error(`[${scenario}] capture lacks a stable 128 version or redaction receipt: ${dir}`);
  }

  const runs = manifest.runs.map(run => loadRun(dir, run));
  const historyPages = readJson<Receipt[]>(resolve(dir, "history.pages.json")).map(historyReceipt);
  const taskSnapshots: Recording["taskSnapshots"] = [];
  const tasks = readJson<Receipt>(resolve(dir, "task-snapshot.json"));
  const taskReadsFile = readdirSync(dir).find(name => name === "task-snapshots-live.json");
  const taskReads = [...(taskReadsFile ? readJson<Receipt[]>(resolve(dir, taskReadsFile)) : []), tasks]
    .filter(receipt => receipt.status === 200)
    .map(({ received, response }) => ({ received, snapshot: agentTasksSnapshotSchema.parse(response) }))
    .sort((left, right) => left.received - right.received);
  if (taskReads.some(({ snapshot }) => snapshot.sessionId !== manifest.sessionId)) {
    throw new Error(`Task reads do not belong to the recorded session in ${dir}`);
  }
  if (tasks.status === 200) {
    // This legacy route's terminal response does not carry a run cursor. It is evidence only for the last observed cut.
    const lastRun = runs.at(-1);
    const last = lastRun && recordedEvents(lastRun).at(-1);
    if (last && tasks.received >= Date.parse(last.timestamp)) {
      taskSnapshots.push({ at: last.cursor, snapshot: agentTasksSnapshotSchema.parse(tasks.response) });
    }
  }
  if (readdirSync(dir).includes("task-snapshots-by-cursor.json")) {
    const captured = readJson<Array<{ at: RuntimeCursor; snapshot: unknown }>>(resolve(dir, "task-snapshots-by-cursor.json"));
    for (const { at, snapshot } of captured) {
      const cursor = runtimeCursorSchema.parse(at);
      const value = agentTasksSnapshotSchema.parse(snapshot);
      if (value.sessionId !== manifest.sessionId || !runs.some(run =>
        cursor.runId === run.initialSnapshot.cursor.runId && cursor.streamId === run.initialSnapshot.cursor.streamId)) {
        throw new Error(`Task snapshot does not belong to a captured stream in ${dir}`);
      }
      taskSnapshots.push({ at: cursor, snapshot: value });
    }
  }
  const operations = readJson<{ sends: Recording["acceptedSends"] }>(resolve(dir, "user-operation-receipts.json"));
  const acceptedSends = operations.sends.filter(receipt => receipt.status >= 200 && receipt.status < 300)
    .map(({ start, received, status }) => ({ start, received, status }));
  return { scenario, source: dir, historyPages, runs, taskSnapshots, taskReads, acceptedSends };
}

function loadBenchCapture(scenario: Scenario, dir: string): Recording {
  // Only the reviewed per-case export is read. The isolated bench's raw diagnostic streams are outside this layout.
  const manifest = readJson<BenchManifest>(resolve(dir, "manifest.json"));
  const start = agentHostRunSnapshotSchema.parse(readJson(resolve(dir, "snapshots", "initial.json")));
  if (!manifest.build.version || !manifest.build.sources.length || start.run.sessionId !== manifest.sessionId
      || start.cursor.runId !== manifest.runId || start.cursor.streamId !== manifest.streamId) {
    throw new Error(`Bench case manifest and initial snapshot disagree in ${dir}`);
  }
  const checkpoints: RunRecording["checkpoints"] = [];
  for (const name of readdirSync(resolve(dir, "snapshots")).filter(file => file.endsWith(".json"))) {
    const evidence = resolve(dir, "snapshots", name);
    const snapshot = agentHostRunSnapshotSchema.parse(readJson(evidence));
    const observed = manifest.exactCuts.find(entry => basename(entry.file) === name);
    if (observed && cursorKey(observed.cursor) !== cursorKey(snapshot.cursor)) {
      throw new Error(`Bench probe cursor and snapshot disagree in ${evidence}`);
    }
    checkpoints.push({ snapshot, provenance: { kind: "recorded", evidence, observedBoundary: observed?.point } });
  }
  const run: RunRecording = {
    initialSnapshot: start,
    frames: readFrames(resolve(dir, "runtime.frames.jsonl")),
    omittedCount: manifest.omitted,
    checkpoints,
  };
  const receipts = readJson<{ send: BenchReceipt; control?: BenchReceipt; taskSnapshots: BenchReceipt[] }>(resolve(dir, "receipts.json"));
  const historyPages = readJson<BenchReceipt[]>(resolve(dir, "history.pages.json"))
    .map(({ path, status, body, at }) => historyReceipt({ path, status, response: body, received: Date.parse(at) }));
  const acceptedSends = [receipts.send, ...(scenario === "input-during-run" && receipts.control ? [receipts.control] : [])]
    .filter(receipt => receipt.status >= 200 && receipt.status < 300)
    .map(({ at, status }) => ({ start: Date.parse(at), received: Date.parse(at), status }));
  const taskReads = receipts.taskSnapshots.filter(entry => entry.status === 200)
    .map(({ at, body }) => ({ received: Date.parse(at), snapshot: agentTasksSnapshotSchema.parse(body) }));
  const taskFile = resolve(dir, "task-snapshots-by-cursor.json");
  const taskSnapshots = existsSync(taskFile)
    ? readJson<Array<{ at: unknown; snapshot: unknown }>>(taskFile).map(({ at, snapshot }) => ({
      at: runtimeCursorSchema.parse(at), snapshot: agentTasksSnapshotSchema.parse(snapshot),
    })) : [];
  for (const { at, snapshot } of taskSnapshots) {
    if (snapshot.sessionId !== manifest.sessionId || !checkpoints.some(entry => cursorKey(entry.snapshot.cursor) === cursorKey(at))) {
      throw new Error(`Bench task evidence does not match a recorded run snapshot in ${dir}`);
    }
  }
  return { scenario, source: dir, historyPages, runs: [run], taskSnapshots, taskReads, acceptedSends };
}

function readFrames(file: string) {
  return readFileSync(file, "utf8").trim().split("\n").map(line => runtimeStreamFrameSchema.parse(JSON.parse(line)));
}

function loadRun(caseDirectory: string, manifest: CaptureManifest["runs"][number]): RunRecording {
  const runDir = resolve(caseDirectory, "runs", manifest.runId);
  const snapshotsDir = resolve(runDir, "snapshots");
  const snapshots = readdirSync(snapshotsDir).filter(name => name.endsWith(".json")).sort().map(name => {
    const file = resolve(snapshotsDir, name);
    return { snapshot: agentHostRunSnapshotSchema.parse(readJson<unknown>(file)), provenance: { kind: "recorded", evidence: file } as const };
  });
  const initial = snapshots.find(entry => entry.provenance.evidence.endsWith("/send-response.json")) ?? snapshots[0];
  if (!initial || !manifest.finished) throw new Error(`Run ${manifest.runId} lacks its real starting or terminal recording`);
  const frames = readFrames(resolve(runDir, "live.frames.jsonl"));
  if (!frames.length) throw new Error(`Run ${manifest.runId} has no real SSE recording`);
  const replayFile = readdirSync(runDir).find(name => name === "runtime-replayed-cuts.json");
  const rebuilt: RunRecording["checkpoints"] = replayFile ? readJson<RunRecording["checkpoints"]>(resolve(runDir, replayFile))
    .map(({ snapshot, provenance }) => {
      if (provenance.kind !== "runtime-replay" || !provenance.evidence || !/^[0-9a-f]{40}$/.test(provenance.runtimeRevision)
          || !provenance.checkedAgainst.length) {
        throw new Error(`Run ${manifest.runId} has a rebuilt cut without verifiable runtime provenance`);
      }
      return {
        snapshot: agentHostRunSnapshotSchema.parse(snapshot),
        provenance: { ...provenance, checkedAgainst: provenance.checkedAgainst.map(cursor => runtimeCursorSchema.parse(cursor)) },
      };
    }) : [];
  if (!Number.isSafeInteger(manifest.omitted) || manifest.omitted < 0) {
    throw new Error(`Run ${manifest.runId} needs its actual omitted-frame count in the recording manifest`);
  }
  return { initialSnapshot: initial.snapshot, frames, omittedCount: manifest.omitted, checkpoints: [...snapshots, ...rebuilt] };
}

export function recordedEvents(run: RunRecording) {
  return run.frames.map(frame => {
    if (frame.type !== "event") {
      throw new Error(`Run ${frame.runId} has a recorded ${frame.type}. Supply the complete captured segments and their reference cuts.`);
    }
    return frame.envelope;
  });
}

export function cursorKey(cursor: RuntimeCursor) {
  return JSON.stringify([cursor.runId, cursor.streamId, cursor.seq]);
}

/** Retain every observed version of a cut. The send response and run GET can record the same value twice. */
export function referenceCuts(run: RunRecording) {
  const start = run.initialSnapshot.cursor;
  const known = new Set(run.checkpoints.filter(entry => entry.provenance.kind === "recorded")
    .map(entry => cursorKey(entry.snapshot.cursor)));
  const snapshots: AgentHostRunSnapshot[] = [run.initialSnapshot];
  for (const { snapshot, provenance } of run.checkpoints) {
    const { cursor } = snapshot;
    if (cursor.runId !== start.runId || cursor.streamId !== start.streamId || cursor.seq < start.seq) {
      throw new Error(`Reference ${provenance.evidence} belongs to a different run/stream or predates the start cut`);
    }
    if (provenance.kind === "runtime-replay" && !provenance.checkedAgainst.every(anchor => known.has(cursorKey(anchor)))) {
      throw new Error(`Reference ${provenance.evidence} has no matching independent runtime anchor`);
    }
    if (!snapshots.some(previous => cursorKey(previous.cursor) === cursorKey(cursor) && isDeepStrictEqual(previous, snapshot))) {
      snapshots.push(snapshot);
    }
  }
  return snapshots.sort((left, right) => left.cursor.seq - right.cursor.seq);
}
