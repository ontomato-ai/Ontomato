import type { ParsedLogRecord } from "@ontomato/contracts/observe";
import type { LiveLogFilter } from "./types";
import { workbenchLogging } from "../../../logging/logger";
import { observedRecord, queryOntologyServiceLogs, readServiceLogWindow } from "./service-logs";
import { workbenchProduct } from "../../../product/installed";
const closers = new Set<() => void>();
const sequenceStart = Date.now() * 2048;
let sequence = sequenceStart;
let backendSubscriptions = 0;
// The sequence at the last transition into zero collection per source, or -1 while never interrupted.
// Workbench collection is process-wide and stops after the last reader's stop grace expires; backend
// polling belongs to subscriptions whose filter reads the backend.
const collectionStoppedAt = { workbench: -1, backend: -1 };
const recent: Array<{ seq: number; record: ParsedLogRecord }> = [];
const workbenchStopDelayMs = 5_000;
type WorkbenchReader = {
  filter: LiveLogFilter;
  send: (seq: number, record: ParsedLogRecord) => void;
  position: number;
};
const workbenchReaders = new Set<WorkbenchReader>();
let unsubscribeWorkbench: (() => void) | undefined;
let workbenchStopTimer: ReturnType<typeof setTimeout> | undefined;
function matches(record: ParsedLogRecord, filter: LiveLogFilter) {
  return (!filter.source?.length || filter.source.includes(record.source))
    && (!filter.level?.length || (record.level && filter.level.includes(record.level)))
    && (!filter.keyword || record.message.toLowerCase().includes(filter.keyword.toLowerCase()));
}
function storeRecord(record: ParsedLogRecord) {
  let entry = record.logId ? recent.find(item => item.record.logId === record.logId) : undefined;
  if (!entry) {
    entry = { seq: ++sequence, record }; recent.push(entry);
    if (recent.length > 2000) recent.shift();
  }
  return entry;
}
function dispatchWorkbenchRecord(record: ParsedLogRecord) {
  const entry = storeRecord(record);
  for (const reader of workbenchReaders) {
    if (entry.seq <= reader.position) continue;
    reader.position = entry.seq;
    if (matches(entry.record, reader.filter)) reader.send(entry.seq, entry.record);
  }
}
function ensureWorkbenchCollection() {
  if (workbenchStopTimer) {
    clearTimeout(workbenchStopTimer);
    workbenchStopTimer = undefined;
  }
  if (!unsubscribeWorkbench) {
    unsubscribeWorkbench = workbenchLogging.subscribe(record => dispatchWorkbenchRecord(observedRecord(record, "workbench")));
  }
}
function stopWorkbenchCollection() {
  if (workbenchStopTimer) {
    clearTimeout(workbenchStopTimer);
    workbenchStopTimer = undefined;
  }
  if (!unsubscribeWorkbench) return;
  unsubscribeWorkbench();
  unsubscribeWorkbench = undefined;
  collectionStoppedAt.workbench = sequence;
}
export function subscribeLiveLogs(
  _id: string,
  filter: LiveLogFilter,
  send: (seq: number, record: ParsedLogRecord) => void,
  onError: (error: unknown) => void,
  options: { token?: string } = {},
): () => void {
  let stopped = false;
  const resumePosition = filter.sinceSeq;
  const externalPosition = resumePosition !== undefined && (resumePosition < sequenceStart || resumePosition > sequence);
  const readsBackend = !filter.source?.length || filter.source.includes("backend");
  const readsWorkbench = !filter.source?.length || filter.source.includes(workbenchProduct().logSource);
  const backendSeen = readsBackend ? new Set<string>() : undefined;
  if (resumePosition !== undefined) {
    const interrupted = (readsWorkbench && collectionStoppedAt.workbench >= resumePosition)
      || (readsBackend && collectionStoppedAt.backend >= resumePosition);
    const overflow = recent.length > 0 && resumePosition < recent[0].seq - 1;
    // Readers format every line by its source and draw no separate gap marker, so the warning row
    // carries this read's own source; every formal read names exactly one resolved source.
    if (externalPosition || overflow || interrupted) send(-1, { source: filter.source?.length ? filter.source[0] : "backend", level: "warn", message: "live log history is incomplete; some lines may be missing" });
    for (const entry of recent) if ((externalPosition || entry.seq > resumePosition) && matches(entry.record, filter)) {
      send(entry.seq, entry.record); if (entry.record.logId) backendSeen?.add(entry.record.logId);
    }
  }
  const reader: WorkbenchReader | undefined = readsWorkbench ? { filter, send, position: sequence } : undefined;
  if (reader) {
    workbenchReaders.add(reader);
    ensureWorkbenchCollection();
  }
  let stopBackendPolling: (() => void) | undefined;
  if (backendSeen) {
    const emitBackend = (record: ParsedLogRecord) => {
      if (stopped || (record.logId && backendSeen.has(record.logId))) return;
      if (record.logId) backendSeen.add(record.logId);
      if (backendSeen.size > 4000) backendSeen.delete(backendSeen.values().next().value!);
      const entry = storeRecord(record);
      if (!externalPosition && resumePosition !== undefined && entry.seq <= resumePosition) return;
      if (matches(record, filter)) send(entry.seq, record);
    };
    const controller = new AbortController();
    let running = false, since = Date.now();
    backendSubscriptions += 1;
    const timer = setInterval(() => {
      if (running || stopped) return;
      running = true;
      const until = Date.now();
      void readServiceLogWindow({ from: new Date(since - 5000).toISOString(), to: new Date(until).toISOString() },
        q => queryOntologyServiceLogs(q, { ...options, signal: controller.signal }), controller.signal)
        .then(records => { records.forEach(emitBackend); since = until; })
        .catch((error: unknown) => {
          if (stopped) return;
          cleanup();
          onError(error);
        })
        .finally(() => { running = false; });
    }, 2000).unref();
    stopBackendPolling = () => {
      clearInterval(timer);
      controller.abort();
    };
  }
  function cleanup() {
    if (stopped) return;
    stopped = true;
    stopBackendPolling?.();
    closers.delete(cleanup);
    if (reader) {
      workbenchReaders.delete(reader);
      if (workbenchReaders.size === 0) workbenchStopTimer = setTimeout(stopWorkbenchCollection, workbenchStopDelayMs).unref();
    }
    if (readsBackend && --backendSubscriptions === 0) collectionStoppedAt.backend = sequence;
  }
  closers.add(cleanup);
  return cleanup;
}
export function shutdownLiveLogs(): void {
  for (const close of closers) close();
  stopWorkbenchCollection();
}
export function refreshLiveLogSources(): void { shutdownLiveLogs(); }
