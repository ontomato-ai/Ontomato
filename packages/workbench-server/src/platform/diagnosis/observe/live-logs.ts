import type { ParsedLogRecord } from "@ontomato/contracts/observe";
import type { LiveLogFilter } from "./types";
import { workbenchLogging } from "../../../logging/logger";
import { observedRecord } from "./service-logs";
import { workbenchProduct } from "../../../product/installed";
const closers = new Set<() => void>();
const sequenceStart = Date.now() * 2048;
let sequence = sequenceStart;
// The sequence at the last transition into zero workbench collection, or -1 while never interrupted.
let collectionStoppedAt = -1;
const recent: Array<{ seq: number; record: ParsedLogRecord }> = [];
const workbenchStopDelayMs = 5_000;
type WorkbenchReader = {
  filter: LiveLogFilter;
  send: (seq: number, record: ParsedLogRecord) => void;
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
  const entry = { seq: ++sequence, record };
  recent.push(entry);
  if (recent.length > 2000) recent.shift();
  return entry;
}
function dispatchWorkbenchRecord(record: ParsedLogRecord) {
  const entry = storeRecord(record);
  for (const reader of workbenchReaders) {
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
  collectionStoppedAt = sequence;
}
export function subscribeLiveLogs(
  _id: string,
  filter: LiveLogFilter,
  send: (seq: number, record: ParsedLogRecord) => void,
): () => void {
  let stopped = false;
  const resumePosition = filter.sinceSeq;
  const externalPosition = resumePosition !== undefined && (resumePosition < sequenceStart || resumePosition > sequence);
  if (resumePosition !== undefined) {
    const interrupted = collectionStoppedAt >= resumePosition;
    const overflow = recent.length > 0 && resumePosition < recent[0].seq - 1;
    // Readers format every line by its source and draw no separate gap marker, so the warning row
    // carries this read's own source; every formal read names exactly one resolved source.
    if (externalPosition || overflow || interrupted) send(-1, {
      source: filter.source?.length ? filter.source[0] : workbenchProduct().logSource,
      level: "warn", message: "live log history is incomplete; some lines may be missing",
    });
    for (const entry of recent) if ((externalPosition || entry.seq > resumePosition) && matches(entry.record, filter)) {
      send(entry.seq, entry.record);
    }
  }
  const reader: WorkbenchReader = { filter, send };
  workbenchReaders.add(reader);
  ensureWorkbenchCollection();
  function cleanup() {
    if (stopped) return;
    stopped = true;
    closers.delete(cleanup);
    workbenchReaders.delete(reader);
    if (workbenchReaders.size === 0) workbenchStopTimer = setTimeout(stopWorkbenchCollection, workbenchStopDelayMs).unref();
  }
  closers.add(cleanup);
  return cleanup;
}
export function shutdownLiveLogs(): void {
  for (const close of closers) close();
  stopWorkbenchCollection();
}
export function refreshLiveLogSources(): void { shutdownLiveLogs(); }
