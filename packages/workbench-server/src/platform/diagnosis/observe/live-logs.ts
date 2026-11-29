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
// Workbench records enter the buffer through every subscription, so their collection stops only when
// no subscription remains; backend polling belongs to subscriptions whose filter reads the backend.
const collectionStoppedAt = { workbench: -1, backend: -1 };
const recent: Array<{ seq: number; record: ParsedLogRecord }> = [];
function matches(record: ParsedLogRecord, filter: LiveLogFilter) {
  return (!filter.source?.length || filter.source.includes(record.source))
    && (!filter.level?.length || (record.level && filter.level.includes(record.level)))
    && (!filter.keyword || record.message.toLowerCase().includes(filter.keyword.toLowerCase()));
}
export function subscribeLiveLogs(
  _id: string,
  filter: LiveLogFilter,
  send: (seq: number, record: ParsedLogRecord) => void,
  onError: (error: unknown) => void,
  options: { token?: string } = {},
): () => void {
  const seen = new Set<string>();
  let stopped = false, running = false, since = Date.now();
  const resumePosition = filter.sinceSeq;
  const externalPosition = resumePosition !== undefined && (resumePosition < sequenceStart || resumePosition > sequence);
  const emit = (record: ParsedLogRecord) => {
    if (stopped || (record.logId && seen.has(record.logId))) return;
    if (record.logId) seen.add(record.logId);
    if (seen.size > 4000) seen.delete(seen.values().next().value!);
    let entry = record.logId ? recent.find(item => item.record.logId === record.logId) : undefined;
    if (entry && !externalPosition && resumePosition !== undefined && entry.seq <= resumePosition) return;
    if (!entry) {
      entry = { seq: ++sequence, record }; recent.push(entry);
      if (recent.length > 2000) recent.shift();
    }
    if (matches(record, filter)) send(entry.seq, record);
  };
  const readsBackend = !filter.source?.length || filter.source.includes("backend");
  if (resumePosition !== undefined) {
    const readsWorkbench = !filter.source?.length || filter.source.includes(workbenchProduct().logSource);
    const interrupted = (readsWorkbench && collectionStoppedAt.workbench >= resumePosition)
      || (readsBackend && collectionStoppedAt.backend >= resumePosition);
    const overflow = recent.length > 0 && resumePosition < recent[0].seq - 1;
    // Readers format every line by its source and draw no separate gap marker, so the warning row
    // carries this read's own source; every formal read names exactly one resolved source.
    if (externalPosition || overflow || interrupted) send(-1, { source: filter.source?.length ? filter.source[0] : "backend", level: "warn", message: "live log history is incomplete; some lines may be missing" });
    for (const entry of recent) if ((externalPosition || entry.seq > resumePosition) && matches(entry.record, filter)) {
      send(entry.seq, entry.record); if (entry.record.logId) seen.add(entry.record.logId);
    }
  }
  const unsubscribe = workbenchLogging.subscribe(record => emit(observedRecord(record, "workbench")));
  const controller = new AbortController();
  if (readsBackend) backendSubscriptions += 1;
  const timer = setInterval(() => {
    if (running || stopped || !readsBackend) return;
    running = true;
    const until = Date.now();
    void readServiceLogWindow({ from: new Date(since - 5000).toISOString(), to: new Date(until).toISOString() },
      q => queryOntologyServiceLogs(q, { ...options, signal: controller.signal }), controller.signal)
      .then(records => { records.forEach(emit); since = until; })
      .catch((error: unknown) => {
        if (stopped) return;
        cleanup();
        onError(error);
      })
      .finally(() => { running = false; });
  }, 2000).unref();
  function cleanup() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    unsubscribe();
    controller.abort();
    closers.delete(cleanup);
    if (closers.size === 0) collectionStoppedAt.workbench = sequence;
    if (readsBackend && --backendSubscriptions === 0) collectionStoppedAt.backend = sequence;
  }
  closers.add(cleanup);
  return cleanup;
}
export function shutdownLiveLogs(): void { for (const close of closers) close(); }
export function refreshLiveLogSources(): void { shutdownLiveLogs(); }
