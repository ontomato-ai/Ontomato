import type { RunMeta, TestCase, RunStatus, RunEvent } from "@ontomato/contracts/autotest";
import type { CaseResult, RunConfig } from "../types";
/**
 * Run lifecycle controller.
 *
 * Responsibilities:
 *  - Create a run (one at a time).
 *  - Dispatch cases to workers with bounded concurrency.
 *  - Stop a run (mark stopping, abort active cases, cancel queued ones).
 *  - Maintain run status + progress.
 *  - Broadcast SSE events to connected listeners.
 */

import { randomUUID } from "node:crypto";
import { createLogger } from "../../../../logging/logger";
import { autotestConfig } from "../config";
import { ensureUniqueCaseIds, getCaseSet } from "../cases/repository";
import {
  computeSummary,
  createEmptyRunSummary,
  loadCaseResults,
  loadRunMeta,
  saveRunMeta,
  upsertCaseResult,
} from "../results/store";
import { getCaseVerdict, getCaseVerdictReason } from "../results/verdict";

import { executeSingleCase } from "./single-case";

const logger = createLogger("autotest:runner");
const MAX_EVENT_BUFFER = 1000;
const MAX_RUN_ROUNDS = 20;

/* ------------------------------------------------------------------ */
/*  Singleton state                                                    */
/* ------------------------------------------------------------------ */

/** Currently active run, or null if idle. */
let activeRun: ActiveRun | null = null;
let runChain: RunChain | null = null;

export interface SequencedRunEvent {
  seq: number;
  event: RunEvent;
}

export interface RunEventReplay {
  entries: readonly SequencedRunEvent[];
  gap: boolean;
}

export interface ActiveRunProgressSnapshot {
  meta: RunMeta;
  completedCount: number;
  nextRunId: string | null;
  terminal: boolean;
}

interface ActiveRun {
  meta: RunMeta;
  abortControllers: Map<string, AbortController>;
  /** Global abort for the entire run (used for stop). */
  globalAbort: AbortController;
  /** Sequenced event listeners waiting for run events. */
  listeners: Set<(entry: SequencedRunEvent) => void>;
  /** Progress listeners notified on status/progress/finalization updates. */
  progressListeners: Set<(snapshot: ActiveRunProgressSnapshot) => void>;
  /** Recent sequenced events replayed to subscribers that reconnect while the run is active. */
  eventBuffer: SequencedRunEvent[];
  /** Next monotonic sequence number for this run's events (starts at 1). */
  nextSeq: number;
  /** Lowest sequence number currently retained in `eventBuffer`. */
  firstRetainedSeq: number;
  /** Completed case count updated monotonically as workers finish cases. */
  completedCount: number;
}

interface RunChain {
  baseConfig: RunConfig;
  remainingRounds: number;
  cancelled: boolean;
}

/* ------------------------------------------------------------------ */
/*  Public API                                                         */
/* ------------------------------------------------------------------ */

export function getActiveRun(): RunMeta | null {
  return activeRun?.meta ?? null;
}

export function isRunActive(): boolean {
  return activeRun !== null || hasPendingRunChain();
}

export function getActiveRunProgress(runId: string): ActiveRunProgressSnapshot | null {
  if (!activeRun || activeRun.meta.runId !== runId) {
    return null;
  }
  return {
    meta: { ...activeRun.meta, summary: { ...activeRun.meta.summary } },
    completedCount: activeRun.completedCount,
    nextRunId: null,
    terminal: false,
  };
}

/**
 * Subscribe to live progress snapshots for an active run.
 * Returns null if `runId` is not currently active.
 */
export function subscribeRunProgress(
  runId: string,
  listener: (snapshot: ActiveRunProgressSnapshot) => void,
): (() => void) | null {
  if (!activeRun || activeRun.meta.runId !== runId) {
    return null;
  }
  const targetRun = activeRun;
  targetRun.progressListeners.add(listener);
  return () => {
    targetRun.progressListeners.delete(listener);
  };
}

/**
 * Subscribe to sequenced run events with optional `sinceSeq` continuation and gap detection.
 * Returns null if `runId` is not currently active.
 */
export function subscribeRunEvents(
  runId: string,
  listener: (entry: SequencedRunEvent) => void,
  options?: {
    sinceSeq?: number;
    onReplay?: (replay: RunEventReplay) => void;
  },
): (() => void) | null {
  if (!activeRun || activeRun.meta.runId !== runId) {
    return null;
  }

  const targetRun = activeRun;
  const sinceSeq = typeof options?.sinceSeq === "number" && Number.isFinite(options.sinceSeq) && options.sinceSeq > 0
    ? Math.floor(options.sinceSeq)
    : 0;
  const gap = sinceSeq > 0 && targetRun.eventBuffer.length > 0 && sinceSeq < targetRun.firstRetainedSeq - 1;
  const replayEntries = sinceSeq > 0
    ? targetRun.eventBuffer.filter((entry) => entry.seq > sinceSeq)
    : [...targetRun.eventBuffer];

  if (options?.onReplay) {
    try {
      options.onReplay({ entries: replayEntries, gap });
    } catch {
      // Ignore replay listener errors
    }
  } else {
    for (const entry of replayEntries) {
      try {
        listener(entry);
      } catch {
        // Ignore replay listener errors
      }
    }
  }

  targetRun.listeners.add(listener);
  return () => {
    targetRun.listeners.delete(listener);
  };
}

/**
 * Create and start a new run.
 *
 * Throws if another run is already active.
 */
export async function startRun(runConfig: RunConfig): Promise<RunMeta> {
  if (activeRun || hasPendingRunChain()) {
    throw new Error("A run is already active. Stop it first or wait for it to complete.");
  }

  const rounds = normalizeRunRounds(runConfig.rounds);
  const baseConfig: RunConfig = { ...runConfig, rounds: 1 };
  runChain =
    rounds > 1
      ? {
          baseConfig,
          remainingRounds: rounds - 1,
          cancelled: false,
        }
      : null;

  try {
    return startSingleRun(baseConfig);
  } catch (error) {
    runChain = null;
    throw error;
  }
}

/**
 * Stop the currently active run.
 */
export function stopRun(runId: string): RunMeta {
  if (!activeRun || activeRun.meta.runId !== runId) {
    throw new Error(`Run ${runId} is not the active run`);
  }

  if (activeRun.meta.status !== "running") {
    throw new Error(`Run is not in running state (current: ${activeRun.meta.status})`);
  }

  cancelRunChain();
  logger.info("Stopping run", { runId });

  activeRun.meta.status = "stopping";
  activeRun.meta.updatedAt = new Date().toISOString();
  saveRunMeta(activeRun.meta);

  // Abort all active case executions
  activeRun.globalAbort.abort();
  for (const [caseId, ac] of activeRun.abortControllers) {
    logger.debug("Aborting active case", { runId, caseId });
    ac.abort();
  }

  broadcastEvent({
    type: "status_change",
    runId,
    timestamp: Date.now(),
    data: { status: "stopping" },
  });
  notifyProgress(activeRun, null, false);

  return activeRun.meta;
}

/* ------------------------------------------------------------------ */
/*  Run creation                                                       */
/* ------------------------------------------------------------------ */

function startSingleRun(runConfig: RunConfig): RunMeta {
  if (activeRun) {
    throw new Error("A run is already active. Stop it first or wait for it to complete.");
  }

  const caseSet = getCaseSet(runConfig.caseSetId, runConfig.domainId);
  if (!caseSet) {
    throw new Error(`Case set not found: ${runConfig.caseSetId}`);
  }

  if (caseSet.cases.length === 0) {
    throw new Error("Case set has no cases");
  }

  const runId = runConfig.schedule
    ? `run-${runConfig.schedule.platformRunId}`
    : `run-${Date.now()}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  if (loadRunMeta(runId)) throw new Error("The test run already exists");
  const now = new Date().toISOString();

  const meta: RunMeta = {
    domainId: runConfig.domainId,
    runId,
    caseSetId: caseSet.id,
    caseSetName: caseSet.name,
    status: "running",
    summary: createEmptyRunSummary(caseSet.cases.length),
    createdAt: now,
    updatedAt: now,
  };

  saveRunMeta(meta, runConfig.schedule);

  const globalAbort = new AbortController();

  activeRun = {
    meta,
    abortControllers: new Map(),
    globalAbort,
    listeners: new Set(),
    progressListeners: new Set(),
    eventBuffer: [],
    nextSeq: 1,
    firstRetainedSeq: 1,
    completedCount: 0,
  };

  logger.info("Run created", {
    runId,
    caseSetId: caseSet.id,
    caseCount: caseSet.cases.length,
    concurrency: runConfig.concurrency ?? autotestConfig.concurrency,
  });

  broadcastEvent({
    type: "status_change",
    runId,
    timestamp: Date.now(),
    data: { status: "running" },
  });

  // Start execution in background (do not await here -- the caller gets the run ID immediately)
  executeRun(runId, ensureUniqueCaseIds(caseSet.cases), runConfig).catch((err) => {
    handleRunExecutionFailure(runId, err);
  });

  return meta;
}

/* ------------------------------------------------------------------ */
/*  Internal execution loop                                            */
/* ------------------------------------------------------------------ */

async function executeRun(runId: string, cases: TestCase[], runConfig: RunConfig): Promise<void> {
  const concurrency = runConfig.concurrency ?? autotestConfig.concurrency;

  // Create a queue of case indices
  let nextIndex = 0;
  let completedCount = 0;

  async function worker(): Promise<void> {
    while (nextIndex < cases.length) {
      // Check if run is stopping
      if (
        !activeRun ||
        activeRun.meta.status === "stopping" ||
        activeRun.globalAbort.signal.aborted
      ) {
        break;
      }

      const index = nextIndex++;
      const testCase = cases[index];

      // Create per-case abort controller linked to global
      const caseAbort = new AbortController();
      activeRun?.abortControllers.set(testCase.caseId, caseAbort);

      // Link to global abort
      const onGlobalAbort = () => caseAbort.abort();
      activeRun?.globalAbort.signal.addEventListener("abort", onGlobalAbort, { once: true });

      broadcastEvent({
        type: "case_start",
        runId,
        timestamp: Date.now(),
        data: { caseId: testCase.caseId, question: testCase.question, index },
      });

      let result: CaseResult;

      if (activeRun?.globalAbort.signal.aborted) {
        // Run was stopped before this case started
        result = {
          runId,
          caseId: testCase.caseId,
          threadId: "",
          status: "cancelled",
          question: testCase.question,
        };
      } else {
        result = await executeSingleCase({
          runId,
          domainId: runConfig.domainId,
          testCase,
          userId: runConfig.userId,
          tk: runConfig.tk,
          apiKey: runConfig.apiKey,
          signal: caseAbort.signal,
          caseTimeoutMs: runConfig.caseTimeoutMs,
          // Relay stage-level steps to listeners; caseId lets the frontend
          // attribute each line to its case during concurrent runs.
          onStep: (label) => {
            broadcastEvent({
              type: "case_log",
              runId,
              timestamp: Date.now(),
              data: { caseId: testCase.caseId, label },
            });
          },
        });
      }

      // Clean up
      activeRun?.abortControllers.delete(testCase.caseId);
      activeRun?.globalAbort.signal.removeEventListener("abort", onGlobalAbort);

      // Persist result
      upsertCaseResult(runId, result);
      completedCount++;
      if (activeRun && activeRun.meta.runId === runId) {
        activeRun.completedCount = completedCount;
      }

      broadcastEvent({
        type: "case_end",
        runId,
        timestamp: Date.now(),
        data: {
          caseId: testCase.caseId,
          status: result.status,
          verdict: getCaseVerdict(result),
          verdictReason: getCaseVerdictReason(result),
          durationMs: result.durationMs,
          error: result.error,
        },
      });

      // Update run meta summary (recomputes from persisted results)
      updateRunSummary(runId);

      // Progress carries the fresh summary so the UI can update verdict counts.
      broadcastEvent({
        type: "progress",
        runId,
        timestamp: Date.now(),
        data: {
          completed: completedCount,
          total: cases.length,
          percent: Math.round((completedCount / cases.length) * 100),
          summary: activeRun?.meta.summary,
        },
      });
      if (activeRun && activeRun.meta.runId === runId) {
        notifyProgress(activeRun, null, false);
      }
    }
  }

  // Spawn workers
  const workerCount = Math.min(concurrency, cases.length);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);

  // Mark remaining queued cases as cancelled if run was stopped
  if (activeRun && activeRun.meta.status === "stopping") {
    for (let i = nextIndex; i < cases.length; i++) {
      const testCase = cases[i];
      const cancelledResult: CaseResult = {
        runId,
        caseId: testCase.caseId,
        threadId: "",
        status: "cancelled",
        question: testCase.question,
      };
      upsertCaseResult(runId, cancelledResult);
    }
  }

  // Finalize
  finalizeRun(runId);
}

function updateRunSummary(runId: string): void {
  if (!activeRun || activeRun.meta.runId !== runId) return;

  const results = loadCaseResults(runId);
  activeRun.meta.summary = computeSummary(results, activeRun.meta.summary.total);
  activeRun.meta.updatedAt = new Date().toISOString();
  saveRunMeta(activeRun.meta);
}

function finalizeRun(runId: string): void {
  if (!activeRun || activeRun.meta.runId !== runId) return;

  const results = loadCaseResults(runId);
  const summary = computeSummary(results, activeRun.meta.summary.total);

  // Determine final status
  let finalStatus: RunStatus;
  if (activeRun.meta.status === "stopping") {
    finalStatus = "cancelled";
  } else if (
    results.some((r) => r.status === "error" || r.status === "failed") &&
    !results.some((r) => r.status === "success")
  ) {
    finalStatus = "failed";
  } else {
    finalStatus = "completed";
  }

  const finishedRun = activeRun;
  finishedRun.meta.status = finalStatus;
  finishedRun.meta.summary = summary;
  finishedRun.meta.updatedAt = new Date().toISOString();
  finishedRun.meta.completedAt = new Date().toISOString();
  finishedRun.completedCount = results.length;
  saveRunMeta(finishedRun.meta);

  logger.info("Run finalized", {
    runId,
    status: finalStatus,
    summary,
  });

  // Release active run and launch any chained round before emitting terminal notifications
  // so listeners immediately observe `nextRunId` when the follow-up round is already live.
  activeRun = null;
  const nextRun = startNextChainedRun();

  broadcastEvent({
    type: "status_change",
    runId,
    timestamp: Date.now(),
    data: { status: finalStatus },
  }, finishedRun);

  broadcastEvent({
    type: "run_complete",
    runId,
    timestamp: Date.now(),
    data: { summary, status: finalStatus },
  }, finishedRun);

  notifyProgress(finishedRun, nextRun?.runId ?? null, true);
}

function handleRunExecutionFailure(runId: string, error: unknown): void {
  logger.error("Run execution failed unexpectedly", { runId, error: String(error) });
  if (!activeRun || activeRun.meta.runId !== runId) {
    return;
  }

  const finishedRun = activeRun;
  finishedRun.meta.status = "failed";
  finishedRun.meta.updatedAt = new Date().toISOString();
  finishedRun.meta.completedAt = new Date().toISOString();
  saveRunMeta(finishedRun.meta);

  activeRun = null;
  const nextRun = startNextChainedRun();

  broadcastEvent({
    type: "run_complete",
    runId,
    timestamp: Date.now(),
    data: { summary: finishedRun.meta.summary, status: "failed", error: String(error) },
  }, finishedRun);

  notifyProgress(finishedRun, nextRun?.runId ?? null, true);
}

function startNextChainedRun(): RunMeta | null {
  if (!runChain || runChain.cancelled || runChain.remainingRounds <= 0) {
    runChain = null;
    return null;
  }

  const chain = runChain;
  chain.remainingRounds -= 1;
  if (chain.remainingRounds <= 0) {
    runChain = null;
  }

  try {
    return startSingleRun(chain.baseConfig);
  } catch (error) {
    runChain = null;
    logger.error("Failed to start chained autotest run", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function cancelRunChain(): void {
  if (runChain) {
    runChain.cancelled = true;
    runChain = null;
  }
}

function hasPendingRunChain(): boolean {
  return !!runChain && !runChain.cancelled && runChain.remainingRounds > 0;
}

function normalizeRunRounds(rounds: unknown): number {
  const value = Number(rounds);
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.min(MAX_RUN_ROUNDS, Math.max(1, Math.trunc(value)));
}

/* ------------------------------------------------------------------ */
/*  SSE broadcast                                                      */
/* ------------------------------------------------------------------ */

function broadcastEvent(event: RunEvent, target: ActiveRun | null = activeRun): void {
  if (!target) return;
  const entry: SequencedRunEvent = { seq: target.nextSeq++, event };
  target.eventBuffer.push(entry);
  if (target.eventBuffer.length > MAX_EVENT_BUFFER) {
    target.eventBuffer.splice(0, target.eventBuffer.length - MAX_EVENT_BUFFER);
    target.firstRetainedSeq = target.eventBuffer[0]!.seq;
  }
  for (const listener of target.listeners) {
    try {
      listener(entry);
    } catch {
      // Ignore listener errors
    }
  }
}

function notifyProgress(target: ActiveRun, nextRunId: string | null, terminal: boolean): void {
  const snapshot: ActiveRunProgressSnapshot = {
    meta: { ...target.meta, summary: { ...target.meta.summary } },
    completedCount: target.completedCount,
    nextRunId,
    terminal,
  };
  for (const listener of target.progressListeners) {
    try {
      listener(snapshot);
    } catch {
      // Ignore listener errors
    }
  }
}
