import { computed, effectScope, getCurrentScope, inject, onScopeDispose, ref, shallowRef, watch, type ComputedRef } from "vue";
import { sessionRunNotices } from "@ontomato/agent-shell-ui";
import { orderedSessionRecords } from "@ontomato/contracts/agent-session-message-process";
import {
  agentSessionHistoryValueSchema,
  agentSessionReplyItemSchema,
  type AgentSessionHistoryValue,
  type AgentSessionMessageRecord,
  type AgentSessionRunSnapshotValue,
  type AgentSessionRunValue,
} from "@ontomato/contracts/agent-session-read-values";
import { AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import { panelObjectRefSchema } from "@ontomato/contracts/panel-object-ref";
import { onDocumentVisibility } from "@ontomato/foundation-ui/visibility";
import type { MemberDataAppendConsume } from "../panel/direct";
import type { PanelWriteResult } from "../panel/instance";
import { readerDataState, useMember, useMemberRead, type PanelMemberContext } from "../panel/member";
import { type MemberDataState, type MemberReadyData, withMemberReadRetry } from "../panel/member-data-state";
import { createAgentSessionReadState, type AgentSessionReplyValue } from "./session-read";

interface AgentSessionReader {
  readonly history: ComputedRef<AgentSessionHistoryValue | null>;
  readonly reply: ComputedRef<AgentSessionReplyValue | null>;
  readonly historyState: ComputedRef<MemberDataState>;
  readonly replyState: ComputedRef<MemberDataState>;
  refreshTail(receipt?: PanelWriteResult): Promise<void>;
}

type ReplyReader = ReturnType<typeof createAgentSessionReadState>;
type PendingQuestion = AgentSessionHistoryValue["pendingQuestions"][number];
type HistoryAdmission = (page: AgentSessionHistoryValue) => MemberDataState | null;

interface Selection {
  readonly id: string;
  readonly firstSend: boolean;
  held: boolean;
  revision: number;
  watermark: number | null;
  pending?: { revision: number; request: Promise<void> };
  readAgain: boolean;
  readonly receipts: Set<string>;
  readonly terminalReads: Set<string>;
}

export function sessionReadDenied(result: MemberDataState): boolean {
  // The owner deliberately uses NOT_FOUND for an unowned session.
  return result.status === "forbidden" || (result.status === "error" && result.code === "NOT_FOUND");
}

function mergeHistoryProcess(older: AgentSessionRunValue | undefined, newer: AgentSessionRunValue) {
  if (!older) return newer;
  const keys = new Set(newer.process.map(entry => entry.key));
  const prefix = older.process.filter(entry =>
    !keys.has(entry.key) && (entry.kind !== "note" || entry.messageId !== newer.answerMessageId));
  return prefix.length ? { ...newer, process: [...prefix, ...newer.process] } : newer;
}

function successfulReceipt(receipt: PanelWriteResult) {
  if (receipt.decision !== "confirm" || receipt.response.kind !== "dispatched") return null;
  const { outcome, intentId } = receipt.response;
  return outcome?.kind === "success" ? { sessionId: outcome.data.sessionId, intentId } : null;
}

function readFailure(reason: unknown): MemberDataState {
  return { status: "error", message: reason instanceof Error ? reason.message : String(reason) };
}

function createReader(member: PanelMemberContext) {
  const readHistory = useMemberRead("history");
  const notices = inject(sessionRunNotices, null);
  const current = shallowRef<Selection | null>(null);
  const history = shallowRef<AgentSessionHistoryValue | null>(null);
  const reply = shallowRef<AgentSessionReplyValue | null>(null);
  const historyState = shallowRef<MemberDataState>({ status: "awaiting" });
  const replyState = shallowRef<MemberDataState>({ status: "awaiting" });
  const messages = shallowRef<AgentSessionMessageRecord[]>([]);
  const historyRuns = shallowRef<AgentSessionRunValue[]>([]);
  const pendingQuestions = shallowRef<PendingQuestion[]>([]);
  const olderCursor = ref<string | null>(null);
  const olderState = shallowRef<MemberDataState>({ status: "awaiting" });
  const historyRevision = ref(0);
  const denied = shallowRef<MemberDataState | null>(null);
  let lastHistory: MemberReadyData | undefined;
  let replyReader: ReplyReader | undefined;
  let observation: { release?: () => void } | undefined;
  let admittedTail: AgentSessionHistoryValue | null = null;
  let heldTarget: string | null = null;
  let admitHistory: HistoryAdmission | undefined;

  function releaseReply() {
    const link = observation;
    observation = undefined;
    link?.release?.();
  }

  function clearReply(state: MemberDataState) {
    releaseReply();
    replyReader = undefined;
    reply.value = null;
    replyState.value = state;
  }

  function clearHistory() {
    history.value = null;
    lastHistory = undefined;
    messages.value = [];
    historyRuns.value = [];
    pendingQuestions.value = [];
    olderCursor.value = null;
    olderState.value = { status: "awaiting" };
    historyRevision.value = 0;
  }

  function revoke(result: MemberDataState) {
    const selection = current.value;
    if (!selection) return;
    selection.revision++;
    selection.watermark = null;
    selection.readAgain = false;
    denied.value = result;
    clearReply(result);
    clearHistory();
    historyState.value = result;
  }

  function indexMessages(rows: readonly AgentSessionMessageRecord[], keepCurrent = false) {
    const indexed = new Map(messages.value.map(row => [row.id, row]));
    for (const row of rows) {
      const known = indexed.get(row.id);
      if (!known || (!keepCurrent && (known.runId === null || row.runId !== null))) indexed.set(row.id, row);
    }
    messages.value = orderedSessionRecords([...indexed.values()]);
  }

  function indexPage(page: AgentSessionHistoryValue, older: boolean) {
    indexMessages(page.messages, older);
    const indexed = new Map(historyRuns.value.map(run => [run.id, run]));
    for (const run of page.runs) {
      const known = indexed.get(run.id);
      const keepKnown = known && (older || (known.status === "stopped" && run.status !== "stopped"));
      indexed.set(run.id, keepKnown ? mergeHistoryProcess(run, known) : mergeHistoryProcess(known, run));
    }
    historyRuns.value = [...indexed.values()];
  }

  function mergeReplyHistory(reader: ReplyReader) {
    const process = historyRuns.value.find(run => run.id === reader.value.run.id)?.process ?? [];
    return reader.mergeHistory(messages.value, process);
  }

  function publishReply(value: AgentSessionReplyValue, questionsChanged = false) {
    if (value.messages !== reply.value?.messages) indexMessages(value.messages);
    if (questionsChanged) pendingQuestions.value = value.pendingQuestions;
    reply.value = value;
    replyState.value = { status: "ready", value };
  }

  function terminal(selection: Selection, reader: ReplyReader, link: NonNullable<typeof observation>, readTail: boolean) {
    const runId = reader.value.run.id;
    const first = !selection.terminalReads.has(runId);
    selection.terminalReads.add(runId);
    queueMicrotask(() => {
      if (current.value !== selection || replyReader !== reader) return;
      if (observation === link) releaseReply();
      if (readTail && first) void queueTail(selection, true);
    });
  }

  function useReplyCut(selection: Selection, cut: AgentSessionRunSnapshotValue, position: string | null) {
    const old = replyReader;
    const sameStream = old?.value.cursor.runId === cut.cursor.runId && old.value.cursor.streamId === cut.cursor.streamId;
    if (sameStream && (observation || (old.value.run.status === "stopped"
      && (cut.run.status === "stopped" || cut.cursor.seq <= old.value.cursor.seq)))) {
      if (cut.cursor.seq > old.value.cursor.seq) old.applyHistoryCut(cut);
      publishReply(mergeReplyHistory(old));
      if (observation && old.value.run.status === "stopped") terminal(selection, old, observation, false);
      return;
    }
    releaseReply();
    const reader = createAgentSessionReadState(cut, messages.value);
    replyReader = reader;
    publishReply(mergeReplyHistory(reader));
    if (cut.run.status === "stopped" || position === null) return;

    const link: NonNullable<typeof observation> = {};
    observation = link;
    const scope = effectScope(true);
    const onEnd = (result: MemberDataState) => {
      if (current.value !== selection || observation !== link) return;
      releaseReply();
      if (sessionReadDenied(result)) revoke(result);
      else if (result.status === "error") replyState.value = withMemberReadRetry(result,
        reply.value ? { status: "ready", value: reply.value } : undefined, () => {
          if (current.value === selection) void refreshTail();
        });
      else clearReply(result);
    };
    const consume: MemberDataAppendConsume = items => {
      if (current.value !== selection || observation !== link) return;
      const previous = reader.value;
      let changedQuestions = false;
      for (const raw of items) {
        const item = agentSessionReplyItemSchema.parse(raw);
        if (item.type === "event" && item.envelope.sessionId !== selection.id) {
          throw new Error("Reply event belongs to another conversation");
        }
        const before = reader.value;
        const after = reader.apply(item);
        if (after !== before && (item.type === "snapshot" || item.envelope.event.type === "pending_questions_changed")) {
          changedQuestions = true;
        }
      }
      if (reader.value === previous) return;
      publishReply(reader.value, changedQuestions);
      if (reader.value.run.status === "stopped") terminal(selection, reader, link, true);
    };
    let release: (() => void) | undefined;
    try {
      release = scope.run(() => member.data.observe("reply", consume, { fixedParams: { position }, onEnd }));
    } catch (reason) {
      scope.stop();
      onEnd(readFailure(reason));
      return;
    }
    link.release = () => {
      release?.();
      scope.stop();
    };
    if (observation !== link) link.release();
  }

  function isCurrent(selection: Selection, revision: number) {
    return current.value === selection && selection.revision === revision;
  }

  async function readPage(selection: Selection, revision: number, before?: string) {
    try {
      const page = !before && admittedTail?.session.id === selection.id ? admittedTail : null;
      if (page) admittedTail = null;
      const result: MemberDataState = page ? { status: "ready", value: page } : await readHistory(before ? { before } : {});
      if (!isCurrent(selection, revision)) return null;
      if (result.status !== "ready") return { state: result, page: null };
      const loaded = page ?? agentSessionHistoryValueSchema.parse(result.value);
      if (loaded.session.id !== selection.id) throw new Error("History belongs to another conversation");
      const refused = admitHistory?.(loaded);
      return refused ? { state: refused, page: null } : { state: result, page: loaded };
    } catch (reason) {
      return isCurrent(selection, revision) ? { state: readFailure(reason), page: null } : null;
    }
  }

  function historyFailed(selection: Selection, result: MemberDataState) {
    if (sessionReadDenied(result)) {
      revoke(result);
      return;
    }
    if (result.status === "empty" || result.status === "awaiting") {
      clearHistory();
      clearReply(result);
    } else if (!reply.value && !observation) {
      replyState.value = { status: "awaiting" };
    }
    historyState.value = withMemberReadRetry(result, lastHistory, () => {
      if (current.value === selection) void refreshTail();
    });
  }

  async function readTail(selection: Selection) {
    const revision = selection.revision;
    historyState.value = { status: "loading", ...(lastHistory && { previous: lastHistory }) };
    const fresh = await readPage(selection, revision);
    if (!fresh || !isCurrent(selection, revision)) return;
    if (!fresh.page) {
      historyFailed(selection, fresh.state);
      return;
    }
    const page = fresh.page;
    const recovered: AgentSessionHistoryValue[] = [];
    let cursor = page.page.olderCursor;
    let earliest = page.messages[0]?.messageSeq ?? page.page.messageSeq;
    // A reconnect can cross more than one page. Join the tail to the last loaded cut.
    while (selection.watermark !== null && earliest > selection.watermark + 1 && cursor) {
      const older = await readPage(selection, revision, cursor);
      if (!older || !isCurrent(selection, revision)) return;
      if (!older.page) {
        historyFailed(selection, older.state);
        return;
      }
      recovered.push(older.page);
      cursor = older.page.page.olderCursor;
      earliest = older.page.messages[0]?.messageSeq ?? older.page.page.messageSeq;
    }
    const firstLoaded = messages.value.reduce((first, row) => Math.min(first, row.messageSeq), Infinity);
    if (selection.watermark === null || earliest < firstLoaded) olderCursor.value = cursor;
    for (const older of recovered.reverse()) indexPage(older, false);
    indexPage(page, false);
    selection.watermark = page.page.messageSeq;
    const livePosition = replyReader?.value.cursor;
    const pagePosition = page.latestRun?.cursor;
    if (!livePosition || !pagePosition || livePosition.runId !== pagePosition.runId ||
        livePosition.streamId !== pagePosition.streamId || livePosition.seq <= pagePosition.seq) {
      pendingQuestions.value = page.pendingQuestions;
    }
    denied.value = null;
    if (replyReader && replyReader.value.run.id !== page.latestRun?.run.id) clearReply({ status: "empty" });
    if (page.latestRun) useReplyCut(selection, page.latestRun, page.replyPosition);
    else replyState.value = { status: "empty" };
    if (!isCurrent(selection, revision)) return;
    history.value = page;
    lastHistory = { status: "ready", value: page };
    historyState.value = lastHistory;
  }

  function queueTail(selection: Selection, afterInFlight = false) {
    if (current.value !== selection || selection.held) return Promise.resolve();
    const revision = selection.revision;
    if (selection.pending?.revision === revision) {
      if (afterInFlight) selection.readAgain = true;
      return selection.pending.request;
    }
    const request = Promise.resolve().then(async () => {
      do {
        selection.readAgain = false;
        if (!isCurrent(selection, revision)) return;
        try {
          await readTail(selection);
        } catch (reason) {
          if (isCurrent(selection, revision)) historyFailed(selection, readFailure(reason));
        }
      } while (selection.readAgain && isCurrent(selection, revision));
    }).finally(() => {
      if (selection.pending?.request === request) selection.pending = undefined;
    });
    selection.pending = { revision, request };
    return request;
  }

  function refreshTail(receipt?: PanelWriteResult): Promise<void> {
    const selection = current.value;
    if (!selection) return Promise.resolve();
    if (!receipt) return queueTail(selection);
    const success = successfulReceipt(receipt);
    if (!success || success.sessionId !== selection.id || selection.receipts.has(success.intentId) || denied.value) {
      return Promise.resolve();
    }
    selection.receipts.add(success.intentId);
    selection.held = false;
    return queueTail(selection, true);
  }

  async function readBefore(before: string) {
    const selection = current.value;
    if (!selection || denied.value) return null;
    const revision = selection.revision;
    const result = await readPage(selection, revision, before);
    if (!result || !isCurrent(selection, revision)) return null;
    if (sessionReadDenied(result.state)) revoke(result.state);
    return result;
  }

  async function loadOlder() {
    const selection = current.value;
    const cursor = olderCursor.value;
    if (!selection || !cursor || olderState.value.status === "loading") return;
    olderState.value = { status: "loading" };
    const revision = selection.revision;
    const found = await readBefore(cursor);
    if (!isCurrent(selection, revision)) return;
    if (!found?.page) {
      olderState.value = found?.state ?? { status: "awaiting" };
      return;
    }
    indexPage(found.page, true);
    if (replyReader) publishReply(mergeReplyHistory(replyReader));
    olderCursor.value = found.page.page.olderCursor;
    olderState.value = found.state;
    historyRevision.value++;
  }

  if (notices) watch(notices, notice => {
    const selection = current.value;
    if (!notice || !selection || denied.value || ("sessionId" in notice && notice.sessionId !== selection.id)) return;
    if (notice.type === "run_started" || notice.type === "run_stopped") {
      if (selection.terminalReads.has(notice.runId)) return;
      if (notice.type === "run_started") {
        selection.held = false;
        if (reply.value?.run.id === notice.runId && observation) return;
      }
      if (notice.type === "run_stopped") selection.terminalReads.add(notice.runId);
    }
    void queueTail(selection, notice.type === "run_started" || notice.type === "run_stopped");
  });

  if (typeof document !== "undefined") {
    onScopeDispose(onDocumentVisibility(visible => {
      if (visible && !denied.value) void refreshTail();
    }));
  }
  watch(() => {
    const target = panelObjectRefSchema.safeParse(member.inputs.value.sessionTarget);
    return target.success && target.data.className === AGENT_SESSION ? target.data.primaryKey : null;
  }, id => {
    const held = id !== null && id === heldTarget;
    const selection: Selection | null = id ? {
      id, firstSend: held, held, revision: 0, watermark: null, readAgain: false, receipts: new Set(), terminalReads: new Set(),
    } : null;
    if (!selection || admittedTail?.session.id !== selection.id) admittedTail = null;
    clearReply({ status: id && !held ? "loading" : "awaiting" });
    clearHistory();
    denied.value = null;
    historyState.value = { status: id && !held ? "loading" : "awaiting" };
    current.value = selection;
    if (selection && !held) void queueTail(selection);
  }, { immediate: true, flush: "sync" });

  onScopeDispose(() => {
    current.value = null;
    clearReply({ status: "awaiting" });
    clearHistory();
    historyState.value = { status: "awaiting" };
    denied.value = null;
  });

  const reader: AgentSessionReader = {
    history: computed(() => history.value),
    reply: computed(() => reply.value),
    historyState: readerDataState(computed(() => historyState.value)),
    replyState: readerDataState(computed(() => replyState.value)),
    refreshTail,
  };
  const controls = {
    selection: computed(() => current.value),
    messages: computed(() => messages.value),
    historyRuns: computed(() => historyRuns.value),
    pendingQuestions: computed(() => pendingQuestions.value),
    olderCursor: computed(() => olderCursor.value),
    olderState: readerDataState(computed(() => olderState.value)),
    historyRevision: computed(() => historyRevision.value),
    denied: computed(() => denied.value),
    readBefore, loadOlder, revoke,
    setHistoryAdmission(policy: HistoryAdmission) {
      admitHistory = policy;
      return () => { if (admitHistory === policy) admitHistory = undefined; };
    },
    offerAdmittedTail(page: AgentSessionHistoryValue) {
      admittedTail = page;
      return () => { if (admittedTail === page) admittedTail = null; };
    },
    holdInitialTail(id: string) {
      heldTarget = id;
      return () => { if (heldTarget === id) heldTarget = null; };
    },
    resumeInitialTail(selection: Selection) {
      if (current.value !== selection || !selection.held) return;
      selection.held = false;
      return queueTail(selection);
    },
  };
  return { reader, controls };
}

const readers = new WeakMap<PanelMemberContext, { reader: AgentSessionReader; acquire: () => void }>();
const controlsByReader = new WeakMap<AgentSessionReader, ReturnType<typeof createReader>["controls"]>();

/** The registered member's history and continued reply. Writes remain the caller's responsibility. */
export function useAgentSessionReader(): AgentSessionReader {
  const member = useMember();
  for (const [part, hasBinding] of [
    ["sessionTarget", Object.hasOwn(member.projection.inputs ?? {}, "sessionTarget")],
    ["history", Object.hasOwn(member.projection.data ?? {}, "history")],
    ["reply", Object.hasOwn(member.projection.data ?? {}, "reply")],
  ] as const) {
    if (!hasBinding) throw new Error(`AgentSessionReader member '${member.key}' is missing '${part}'`);
  }
  if (!getCurrentScope()) throw new Error("Call useAgentSessionReader during member setup");
  let held = readers.get(member);
  if (!held) {
    const scope = effectScope(true);
    try {
      const { reader, controls } = scope.run(() => createReader(member))!;
      let consumers = 0;
      held = {
        reader,
        acquire() {
          consumers++;
          onScopeDispose(() => {
            if (--consumers > 0) return;
            readers.delete(member);
            scope.stop();
          });
        },
      };
      controlsByReader.set(reader, controls);
      readers.set(member, held);
    } catch (reason) {
      scope.stop();
      throw reason;
    }
  }
  held.acquire();
  return held.reader;
}

/** @internal AgentChat's authorized admission, pagination, and first-send handoff into the same reader. */
export function agentSessionReaderControls(reader: AgentSessionReader) {
  return controlsByReader.get(reader)!;
}
