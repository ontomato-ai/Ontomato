import { nextTick, onBeforeUnmount, reactive, ref, type Ref } from "vue";

export const DEFAULT_MAX_LOG_LINES = 5000;
const DEFAULT_FLUSH_INTERVAL_MS = 100;

export type BufferedLogLine<T> = T & { readonly key: number };

export interface AppendLogBufferOptions {
  /** Maximum lines retained in the visible window before trimming to 80%. Defaults to 5000. */
  maxLines?: () => number | undefined;
  /** Batching interval in milliseconds before flushing enqueued lines to the reactive list. Defaults to 100ms. */
  flushIntervalMs?: number;
  /** Scrollable element ref for sticky-bottom follow and manual scroll-to-bottom. */
  container: Ref<HTMLElement | null>;
}

/** Maps a log level string to its shared severity class name. */
export function logLevelClass(level?: string): string {
  const value = level?.toLowerCase();
  if (value === "error") return "log-error";
  if (value === "warn" || value === "warning") return "log-warn";
  if (value === "debug") return "log-debug";
  return "log-info";
}

/**
 * Shared append-only log line buffer with batched flushes, bounded window trimming, sticky-bottom scrolling, and
 * unmount timer cleanup. Used internally by `ServiceLogColumn` and `LogTerminal`.
 */
export function useAppendLogBuffer<T extends object>(options: AppendLogBufferOptions) {
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const lines = reactive<BufferedLogLine<T>[]>([]) as BufferedLogLine<T>[];
  const pending: BufferedLogLine<T>[] = [];
  let nextKey = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  function limits() {
    const raw = options.maxLines?.();
    const max = typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_LOG_LINES;
    const trimTo = Math.max(1, Math.floor(max * 0.8));
    return { max, trimTo };
  }

  function isAtBottom() {
    const view = options.container.value;
    return !view || view.scrollHeight - view.scrollTop - view.clientHeight <= 2;
  }

  function scrollToBottom() {
    const view = options.container.value;
    if (view) view.scrollTop = view.scrollHeight;
  }

  function flush() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pending.length) return;
    const follow = isAtBottom();
    const batch = pending.splice(0);
    lines.push(...batch);
    const { max, trimTo } = limits();
    if (lines.length > max) lines.splice(0, lines.length - trimTo);
    if (follow) void nextTick(() => scrollToBottom());
  }

  function enqueue(item: T) {
    pending.push({ ...item, key: ++nextKey });
    const { max, trimTo } = limits();
    if (pending.length > max) pending.splice(0, pending.length - trimTo);
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, flushIntervalMs);
  }

  function clear() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pending.splice(0);
    lines.splice(0);
  }

  onBeforeUnmount(() => {
    clear();
  });

  return {
    lines,
    enqueue,
    flush,
    clear,
    scrollToBottom,
    isAtBottom,
    container: options.container,
    hasPending: ref(false),
  };
}
