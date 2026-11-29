import { computed, effectScope, inject, onScopeDispose, ref, shallowRef, watch, type EffectScope } from "vue";
import { pageSessionStream, sessionRunNotices, type ConversationDisplay } from "@ontomato/agent-shell-ui";
import type { AgentHostSendRequest, AgentRunComplete } from "@ontomato/contracts/agent-host";
import { agentInputDeliverySchema } from "@ontomato/contracts/agent-channel";
import { orderedSessionRecords } from "@ontomato/contracts/agent-session-message-process";
import {
  agentSessionHistoryValueSchema,
  agentSessionReplyItemSchema,
  agentSessionRunArtifactsShape,
  agentSessionTaskProcessItemSchema,
  type AgentSessionHistoryValue,
  type AgentSessionMessageRecord,
  type AgentSessionRunSnapshotValue,
  type AgentSessionRunValue,
  type AgentSessionTaskProcessSnapshot,
} from "@ontomato/contracts/agent-session-read-values";
import { agentSessionTaskSnapshotSchema, type AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { runtimeIdSchema, type RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { panelObjectRefSchema } from "@ontomato/contracts/panel-object-ref";
import { AGENT_DEFINITION, AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import { onDocumentVisibility } from "@ontomato/foundation-ui/visibility";
import { usePanelContext } from "../panel/context";
import { useMember, useMemberParam, useMemberRead } from "../panel/member";
import type { MemberDataAppendConsume, MemberDataObserveOptions } from "../panel/direct";
import type { MemberDataState } from "../panel/member-data-state";
import { sameSubmissionValue } from "../panel/operation-binding";
import { agentSessionRunUsage, createAgentSessionReadState, orderAgentSessionProcess } from "./session-read";

type ReadPage = AgentSessionHistoryValue;
type PendingQuestion = ReadPage["pendingQuestions"][number];
type ReplyReader = ReturnType<typeof createAgentSessionReadState>;
type ReplySnapshot = ReplyReader["value"];
const messageReceipt = agentInputDeliverySchema.pick({ messageId: true, runId: true, delivery: true, status: true });
type ChatOperation = "createSession" | "send" | "cancel" | "answer";

interface ConversationOptions {
  agentId: () => string | null;
  createInput: () => { context?: Record<string, RuntimeJsonValue>; workspaceId?: string };
  display: () => ConversationDisplay | null;
  sessionApplicationId?: () => string | undefined;
  otherApplication?: () => string;
  loadFailed: () => string;
  error: (message: string) => void;
  complete: (result: AgentRunComplete) => void;
  sessionChanged: (id: string | null) => void;
  sessionRevoked: (id: string) => void;
}

interface Selection {
  id: string;
  watermark: number | null;
  refreshing: boolean;
  refreshAgain: boolean;
  revision: number;
  firstSend: "pending" | "settled" | null;
  observedRuns: Set<string>;
}

function mergeHistoryProcess(older: AgentSessionRunValue | undefined, newer: AgentSessionRunValue) {
  if (!older) return newer;
  const keys = new Set(newer.process.map(entry => entry.key));
  const prefix = older.process.filter(entry =>
    !keys.has(entry.key) && (entry.kind !== "note" || entry.messageId !== newer.answerMessageId));
  if (!prefix.length) return newer;
  return { ...newer, process: [...prefix, ...newer.process] };
}

function targetId(value: RuntimeJsonValue | undefined, type: string) {
  const target = panelObjectRefSchema.safeParse(value);
  return target.success && target.data.className === type ? target.data.primaryKey : null;
}

export function memberReadError(state: MemberDataState, fallback: string) {
  if (state.status === "error") return state.message || fallback;
  if (state.status === "forbidden") return state.reason || fallback;
  return fallback;
}

function accessLost(state: MemberDataState) {
  // The session owner deliberately uses NOT_FOUND for an unowned session.
  return state.status === "forbidden" || (state.status === "error" && state.code === "NOT_FOUND");
}

export function usePanelAgentConversation(options: ConversationOptions) {
  const member = useMember();
  const { instance } = usePanelContext();
  const stream = inject(pageSessionStream, null);
  const notices = inject(sessionRunNotices, null);
  const sessionTarget = useMemberParam("sessionTarget");
  const agentTarget = useMemberParam("agentTarget");
  const sessionId = computed(() => targetId(member.inputs.value.sessionTarget, AGENT_SESSION));
  const agentTargetId = computed(() => targetId(member.inputs.value.agentTarget, AGENT_DEFINITION));
  const readHistory = useMemberRead("history");
  const readArtifacts = useMemberRead("runArtifacts");
  const session = shallowRef<ReadPage["session"] | null>(null);
  const messages = shallowRef<AgentSessionMessageRecord[]>([]);
  const runValues = shallowRef<AgentSessionRunValue[]>([]);
  const pendingMessages = shallowRef<AgentSessionRunSnapshotValue["pendingMessages"]>([]);
  const pendingQuestions = shallowRef<PendingQuestion[]>([]);
  const tasks = shallowRef<AgentSessionTaskSnapshot | null>(null);
  const artifacts = shallowRef<RuntimeArtifact[]>([]);
  const olderCursor = ref<string | null>(null);
  const loading = ref(false);
  const loadingOlder = ref(false);
  const loadError = ref<string | null>(null);
  const accessDenied = ref(false);
  const olderError = ref<string | null>(null);
  const sendError = ref<string | null>(null);
  const sending = ref(false);
  const pendingInput = ref<string | null>(null);
  const historyRevision = ref(0);
  const liveRun = shallowRef<ReplySnapshot["run"] | null>(null);
  const submittedRun = ref<string | null>(null);
  const reported = new Set<string>();
  const runs = computed(() => {
    const live = liveRun.value;
    const records = messages.value;
    const visible = runValues.value
      .filter(run => run.id !== live?.id)
      .map<ReplySnapshot["run"]>(run => ({
        ...run,
        process: orderAgentSessionProcess(run.process, records),
        usage: agentSessionRunUsage(run, records),
      }));
    if (live) visible.push(live);
    return visible;
  });
  const activeRun = computed(() => liveRun.value?.status === "running" ? liveRun.value.id : null);
  const cancelRun = computed(() => activeRun.value
    ?? tasks.value?.tasks.find(task => task.kind === "agent"
      && (task.status === "running" || task.status === "starting"))?.root.runId
    ?? (tasks.value === null && session.value?.latestRun?.delegatedRunning ? session.value.latestRun.id : null)
    ?? tasks.value?.queuedRuns[0]?.runId
    ?? submittedRun.value);
  const busy = computed(() => sending.value || cancelRun.value !== null);
  let stopReply: (() => void) | undefined;
  let taskScope: EffectScope | undefined;
  const processStops = new Set<() => void>();
  let current: Selection | null = null;
  let sendSequence = 0;
  let creatingSessionId: string | null = null;
  let pendingCreationAgentId: string | null = null;
  let admittedTail: ReadPage | null = null;

  function report(reason: unknown) {
    const message = reason instanceof Error ? reason.message : String(reason);
    options.error(message);
    return message;
  }

  function releaseReply() {
    stopReply?.();
    stopReply = undefined;
  }

  function clearData() {
    releaseReply();
    taskScope?.stop();
    taskScope = undefined;
    for (const stop of processStops) stop();
    session.value = null;
    messages.value = [];
    runValues.value = [];
    liveRun.value = null;
    replyReader = undefined;
    pendingMessages.value = [];
    pendingQuestions.value = [];
    artifacts.value = [];
    tasks.value = null;
    olderCursor.value = null;
    olderError.value = null;
    loadingOlder.value = false;
    submittedRun.value = null;
    historyRevision.value = 0;
  }

  function revoke(selection: Selection, result: MemberDataState) {
    accessDenied.value = true;
    selection.revision++;
    selection.watermark = null;
    selection.observedRuns.clear();
    selection.refreshAgain = false;
    clearData();
    sendSequence++;
    sending.value = false;
    pendingInput.value = null;
    loading.value = false;
    loadError.value = report(memberReadError(result, options.loadFailed()));
    options.sessionRevoked(selection.id);
  }

  function indexMessages(rows: readonly AgentSessionMessageRecord[], keepCurrent = false) {
    const byId = new Map(messages.value.map(row => [row.id, row]));
    for (const row of rows) {
      const known = byId.get(row.id);
      if (!known || (!keepCurrent && (known.runId === null || row.runId !== null))) byId.set(row.id, row);
    }
    messages.value = orderedSessionRecords([...byId.values()]);
  }

  function indexPage(page: ReadPage, older: boolean) {
    indexMessages(page.messages, older);
    const byId = new Map(runValues.value.map(run => [run.id, run]));
    for (const run of page.runs) {
      const known = byId.get(run.id);
      const keepKnown = known && (older || (known.status === "stopped" && run.status !== "stopped"));
      byId.set(run.id, keepKnown ? mergeHistoryProcess(run, known) : mergeHistoryProcess(known, run));
    }
    runValues.value = [...byId.values()];
  }

  async function emitComplete(selection: Selection, run: AgentSessionRunValue) {
    if (run.status !== "stopped" || !selection.observedRuns.has(run.id)) return;
    const key = `${selection.id}:${run.id}`;
    if (reported.has(key)) return;
    reported.add(key);
    const payload: AgentRunComplete = {
      sessionId: selection.id,
      runId: run.id,
      ok: run.stopReason !== "aborted" && !run.errorMessage,
    };
    try {
      const revision = selection.revision;
      const result = await readArtifacts({ runId: run.id });
      const produced = result.status === "ready" ? agentSessionRunArtifactsShape.schema.parse(result.value) : null;
      if (!produced) throw new Error(memberReadError(result, options.loadFailed()));
      if (selection.revision === revision) {
        payload.artifacts = produced;
        if (current === selection) indexArtifacts(produced);
      }
    } catch (reason) {
      report(reason);
    }
    options.complete(payload);
  }

  function indexArtifacts(rows: readonly RuntimeArtifact[]) {
    const byId = new Map(artifacts.value.map(row => [row.id, row]));
    for (const row of rows) byId.set(row.id, row);
    artifacts.value = [...byId.values()];
  }

  let replyReader: ReplyReader | undefined;

  function mergeReplyHistory(reader: ReplyReader) {
    const process = runValues.value.find(run => run.id === reader.value.run.id)?.process ?? [];
    return reader.mergeHistory(messages.value, process);
  }

  function observe(
    name: "reply" | "taskProcess",
    consume: MemberDataAppendConsume,
    settings: MemberDataObserveOptions,
  ) {
    const scope = effectScope(true);
    const release = scope.run(() => member.data.observe(name, consume, settings));
    return () => {
      release?.();
      scope.stop();
    };
  }

  function releaseTerminalReply(selection: Selection, reader: ReplyReader, reread: boolean) {
    const release = stopReply;
    queueMicrotask(() => {
      if (current !== selection || replyReader !== reader || stopReply !== release) return;
      releaseReply();
      if (reread) void refresh();
    });
  }

  function useReplyCut(selection: Selection, cut: AgentSessionRunSnapshotValue, replyPosition: string | null) {
    const old = replyReader;
    const sameStream = old?.value.cursor.runId === cut.cursor.runId && old.value.cursor.streamId === cut.cursor.streamId;
    if (sameStream && (stopReply || old.value.run.status === "stopped")) {
      const previous = old.value;
      if (cut.cursor.seq > previous.cursor.seq) old.applyHistoryCut(cut);
      const next = mergeReplyHistory(old);
      publishReply(selection, next, false, previous);
      if (stopReply && next.run.status === "stopped") releaseTerminalReply(selection, old, false);
      return;
    }
    releaseReply();
    const reader = createAgentSessionReadState(cut, messages.value);
    replyReader = reader;
    publishReply(selection, mergeReplyHistory(reader), false);
    if (reader.value.run.status === "stopped" || replyPosition === null) return;
    stopReply = observe("reply", items => {
      if (current !== selection || replyReader !== reader) return;
      const previous = reader.value;
      let changedQuestions = false;
      for (const raw of items) {
        const item = agentSessionReplyItemSchema.parse(raw);
        if (item.type === "event" && item.envelope.sessionId !== selection.id) {
          throw new Error("Reply event belongs to another conversation");
        }
        const before = reader.value;
        const next = reader.apply(item);
        if (next !== before && (item.type === "snapshot" || item.envelope.event.type === "pending_questions_changed")) {
          changedQuestions = true;
        }
      }
      const next = reader.value;
      if (next === previous) return;
      publishReply(selection, next, changedQuestions, previous);
      if (next.run.status === "stopped") releaseTerminalReply(selection, reader, true);
    }, {
      fixedParams: { position: replyPosition },
      onEnd(result) {
        if (current !== selection || replyReader !== reader) return;
        releaseReply();
        if (accessLost(result)) revoke(selection, result);
        else if (result.status === "error") loadError.value = report(memberReadError(result, options.loadFailed()));
      },
    });
  }

  function publishReply(
    selection: Selection,
    cut: ReplySnapshot,
    questionsChanged: boolean,
    previous?: AgentSessionRunSnapshotValue,
  ) {
    const { run } = cut;
    if (cut.messages !== previous?.messages) indexMessages(cut.messages);
    liveRun.value = run;
    pendingMessages.value = cut.pendingMessages;
    if (questionsChanged) pendingQuestions.value = cut.pendingQuestions;
    if (cut.artifacts.length && cut.artifacts !== previous?.artifacts) indexArtifacts(cut.artifacts);
    if (submittedRun.value === run.id) submittedRun.value = null;
    if (run.status === "running") selection.observedRuns.add(run.id);
    else void emitComplete(selection, run);
  }

  async function historyPage(selection: Selection, revision: number, before?: string) {
    const page = !before && admittedTail?.session.id === selection.id ? admittedTail : null;
    if (page) {
      admittedTail = null;
      return page;
    }
    const result = await readHistory(before ? { before } : {});
    if (current !== selection || selection.revision !== revision) return null;
    if (accessLost(result)) {
      revoke(selection, result);
      return null;
    }
    if (result.status !== "ready") throw new Error(memberReadError(result, options.loadFailed()));
    const loaded = agentSessionHistoryValueSchema.parse(result.value);
    const application = options.sessionApplicationId?.();
    if (application !== undefined && loaded.session.applicationId !== application) {
      revoke(selection, { status: "forbidden", reason: options.otherApplication?.() ?? options.loadFailed() });
      return null;
    }
    return loaded;
  }

  async function refresh(retry = false) {
    const selection = current;
    if (!selection || selection.firstSend === "pending" || (accessDenied.value && !retry)) return;
    if (selection.refreshing) {
      selection.refreshAgain = true;
      return;
    }
    selection.refreshing = true;
    const revision = selection.revision;
    loading.value = session.value === null && selection.firstSend === null;
    if (!accessDenied.value) loadError.value = null;
    try {
      const page = await historyPage(selection, revision);
      if (!page) return;
      const previousWatermark = selection.watermark;
      const recovered: ReadPage[] = [];
      let cursor = page.page.olderCursor;
      let earliest = page.messages[0]?.messageSeq ?? page.page.messageSeq;
      // A reconnect can cross more than one page. Join the tail to the last loaded cut before publishing it.
      while (previousWatermark !== null && earliest > previousWatermark + 1 && cursor) {
        const older = await historyPage(selection, revision, cursor);
        if (!older) return;
        recovered.push(older);
        cursor = older.page.olderCursor;
        earliest = older.messages[0]?.messageSeq ?? older.page.messageSeq;
      }
      const firstLoaded = messages.value.reduce((first, row) => Math.min(first, row.messageSeq), Infinity);
      if (previousWatermark === null || earliest < firstLoaded) olderCursor.value = cursor;
      for (const older of recovered.reverse()) indexPage(older, false);
      indexPage(page, false);
      selection.watermark = page.page.messageSeq;
      selection.firstSend = null;
      const restoreTasks = accessDenied.value;
      accessDenied.value = false;
      loadError.value = null;
      session.value = page.session;
      const livePosition = replyReader?.value.cursor;
      const pagePosition = page.latestRun?.cursor;
      if (!livePosition || !pagePosition || livePosition.runId !== pagePosition.runId ||
          livePosition.streamId !== pagePosition.streamId || livePosition.seq <= pagePosition.seq) {
        pendingQuestions.value = page.pendingQuestions;
      }
      if (liveRun.value && liveRun.value.id !== page.latestRun?.run.id) {
        releaseReply();
        replyReader = undefined;
        liveRun.value = null;
        pendingMessages.value = [];
      }
      if (page.latestRun) useReplyCut(selection, page.latestRun, page.replyPosition);
      for (const run of [...page.runs, ...recovered.flatMap(item => item.runs)]) {
        if (run.id !== page.latestRun?.run.id) void emitComplete(selection, run);
      }
      if (restoreTasks || (options.sessionApplicationId?.() !== undefined && !taskScope)) startTaskSnapshot(selection, false);
    } catch (reason) {
      if (current === selection && selection.revision === revision) loadError.value = report(reason);
    } finally {
      selection.refreshing = false;
      if (current === selection) {
        loading.value = false;
        if (selection.refreshAgain) {
          selection.refreshAgain = false;
          void refresh(accessDenied.value);
        }
      }
    }
  }

  async function loadOlder() {
    const selection = current;
    const cursor = olderCursor.value;
    if (!selection || !cursor || loadingOlder.value) return;
    const revision = selection.revision;
    loadingOlder.value = true;
    olderError.value = null;
    try {
      const page = await historyPage(selection, revision, cursor);
      if (!page) return;
      indexPage(page, true);
      if (replyReader) {
        const previous = replyReader.value;
        publishReply(selection, mergeReplyHistory(replyReader), false, previous);
      }
      olderCursor.value = page.page.olderCursor;
      historyRevision.value++;
    } catch (reason) {
      if (current === selection && selection.revision === revision) olderError.value = report(reason);
    } finally {
      if (current === selection && selection.revision === revision) loadingOlder.value = false;
    }
  }

  async function initialInstruction(written: (text: string) => string) {
    const selection = current;
    if (!selection) return "";
    const revision = selection.revision;
    let rows = messages.value;
    let cursor = olderCursor.value;
    while (cursor) {
      const page = await historyPage(selection, revision, cursor);
      if (!page) return "";
      rows = [...page.messages, ...rows];
      cursor = page.page.olderCursor;
    }
    const queued = new Set(tasks.value?.queuedRuns.flatMap(run => run.inputIds));
    for (const { id, message } of rows) {
      if (message.role !== "user" || queued.has(id)) continue;
      const content = typeof message.content === "string" ? message.content
        : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("");
      const text = written(content);
      if (text) return text;
    }
    return "";
  }

  function observeTaskProcess(
    target: { sessionId: string; taskId: string },
    consume: (snapshot: AgentSessionTaskProcessSnapshot) => void,
    fail: (message: string) => void,
  ) {
    const selection = current;
    if (!selection || selection.id !== target.sessionId || accessDenied.value) return () => {};
    let reader: ReturnType<typeof createTaskReader> | undefined;
    let stopped = false;
    const release = observe("taskProcess", items => {
      if (current !== selection || stopped) return;
      for (const raw of items) {
        const item = agentSessionTaskProcessItemSchema.parse(raw);
        if (!reader) {
          if (item.type !== "snapshot") throw new Error("Task process requires an initial snapshot");
          reader = createTaskReader(item.snapshot);
        } else {
          reader.apply(item);
        }
      }
      if (reader) {
        consume(reader.value);
        if (reader.value.run.status === "stopped") queueMicrotask(stop);
      }
    }, {
      fixedParams: { taskId: target.taskId },
      onEnd(result) {
        if (current !== selection || stopped) return;
        fail(memberReadError(result, options.loadFailed()));
        stop();
      },
    });
    function stop() {
      if (stopped) return;
      stopped = true;
      processStops.delete(stop);
      release();
    }
    processStops.add(stop);
    return stop;
  }

  function createTaskReader(snapshot: AgentSessionTaskProcessSnapshot) {
    return createAgentSessionReadState(snapshot);
  }

  function discardPendingSend() {
    sendSequence++;
    pendingCreationAgentId = null;
    sending.value = false;
    pendingInput.value = null;
    sendError.value = null;
  }

  async function bindSession(id: string | null, publish = false) {
    if (sessionId.value === id) {
      if (id === null && publish) discardPendingSend();
      return true;
    }
    if (!await sessionTarget.set(id === null ? null : { className: AGENT_SESSION, primaryKey: id }) ||
        sessionId.value !== id) return false;
    if (publish) options.sessionChanged(id);
    return true;
  }

  async function bindAgent(id: string) {
    if (agentTargetId.value !== id && !await agentTarget.set({ className: AGENT_DEFINITION, primaryKey: id })) return false;
    return agentTargetId.value === id;
  }

  async function openSession(id: string, applicationId: string, stillRequested: () => boolean) {
    const result = await member.data.read("history", {}, { sessionTarget: { className: AGENT_SESSION, primaryKey: id } });
    if (!stillRequested()) return null;
    if (result.status !== "ready") return { status: accessLost(result) ? "forbidden" as const : "error" as const,
      message: memberReadError(result, options.loadFailed()) };
    const page = agentSessionHistoryValueSchema.parse(result.value);
    if (page.session.id !== id) return { status: "error" as const, message: options.loadFailed() };
    if (page.session.applicationId !== applicationId) return {
      status: "other-application" as const, message: options.otherApplication?.() ?? options.loadFailed(),
    };
    if (sessionId.value !== id) {
      admittedTail = page;
      try {
        if (!await bindSession(id, true)) return { status: "error" as const, message: options.loadFailed() };
      } finally {
        if (admittedTail === page) admittedTail = null;
      }
    }
    return { status: "ready" as const };
  }

  async function write(name: ChatOperation, objectType: string, primaryKey: string, input: Record<string, unknown>) {
    const binding = member.projection.operations?.[name];
    if (!binding) throw new Error(`The conversation member declares no '${name}' operation`);
    const path = instance.memberPathOf(member.key);
    const receipt = await instance.writeOperation(instance.operationIdOf(member.key, name), {
      call: { target: { kind: "object", objectType, primaryKey }, input },
    }, path.length > 1 || path[0].selection ? { memberPath: path } : undefined);
    if (receipt.decision === "cancel") return null;
    const response = receipt.response;
    if (response.kind === "not-dispatched") throw new Error(response.message);
    const outcome = response.outcome;
    if (outcome?.kind === "success") return outcome.data;
    throw new Error(outcome && "message" in outcome ? outcome.message : options.loadFailed());
  }

  async function deliver(
    text: string,
    reply?: { replyTo: string; selectedOption?: number },
    restoreDraft?: () => void,
  ) {
    if (!text.trim() || sending.value || accessDenied.value) return null;
    const selectedAgent = options.agentId();
    let id = sessionId.value;
    if (!id && (reply || !selectedAgent)) return null;
    const sequence = ++sendSequence;
    pendingCreationAgentId = id ? null : selectedAgent;
    let opened: Selection | null = null;
    let stillInContext = () => true;
    sending.value = true;
    sendError.value = null;
    pendingInput.value = text;
    try {
      const display = options.display();
      const observed = display?.snapshot();
      const initialPage = observed?.known && observed.target?.kind === "page" ? observed.target : undefined;
      const pageSkillContext = display?.pageSkill.value;
      const input: AgentHostSendRequest = {
        message: text,
        ...reply,
        ...(pageSkillContext ? { pageSkillContext } : {}),
        ...(display && stream ? { presentationBinding: { viewId: stream.binding.viewId, ...(initialPage && { initialPage }) } } : {}),
      };
      if (!id && selectedAgent) {
        const values = options.createInput();
        const creation = JSON.parse(JSON.stringify(values)) as typeof values;
        const applicationId = pageSkillContext?.applicationId;
        stillInContext = () => {
          const currentApplicationId = options.display()?.pageSkill.value?.applicationId;
          return options.agentId() === selectedAgent
            && (applicationId === undefined || currentApplicationId === undefined || applicationId === currentApplicationId)
            && sameSubmissionValue(creation, options.createInput());
        };
        if (!await bindAgent(selectedAgent)) throw new Error("Bind agentTarget to the selected agent");
        if (sequence !== sendSequence || sessionId.value || !stillInContext()) return null;
        const created = await write("createSession", AGENT_DEFINITION, selectedAgent, creation);
        if (sequence !== sendSequence || sessionId.value || !stillInContext()) return null;
        if (!created) {
          restoreDraft?.();
          return null;
        }
        id = runtimeIdSchema.parse(created.sessionId);
        creatingSessionId = id;
        try {
          if (!await bindSession(id)) throw new Error("Bind sessionTarget to the created conversation");
        } finally {
          if (creatingSessionId === id) creatingSessionId = null;
        }
        if (sequence !== sendSequence || sessionId.value !== id) return null;
        opened = current;
        if (!stillInContext()) {
          await bindSession(null);
          return null;
        }
        options.sessionChanged(id);
      }
      if (!id) return null;
      const selection = current;
      const result = await write(reply ? "answer" : "send", AGENT_SESSION, id, input);
      if (!selection || current !== selection || sequence !== sendSequence) return null;
      if (!result) {
        if (stillInContext()) restoreDraft?.();
        return null;
      }
      const delivery = messageReceipt.parse(result.delivery);
      if (delivery.delivery !== "receipt") {
        selection.observedRuns.add(delivery.runId);
        const terminal = runs.value.find(run => run.id === delivery.runId && run.status === "stopped");
        if (terminal) void emitComplete(selection, terminal);
        else if (delivery.status !== "completed" && activeRun.value !== delivery.runId) submittedRun.value = delivery.runId;
      }
      if (!opened) void refresh();
      return delivery;
    } catch (reason) {
      if (sequence === sendSequence && stillInContext()) {
        sendError.value = report(reason);
        restoreDraft?.();
      }
      return null;
    } finally {
      if (sequence === sendSequence) {
        pendingCreationAgentId = null;
        sending.value = false;
        pendingInput.value = null;
        if (opened && opened === current) {
          opened.firstSend = "settled";
          void refresh();
          startTaskSnapshot(opened);
        }
      }
    }
  }

  async function cancel() {
    const selection = current;
    const runId = cancelRun.value;
    if (!selection || !runId) return;
    try {
      if (await write("cancel", AGENT_SESSION, selection.id, { runId }) && selection === current) {
        if (submittedRun.value === runId) submittedRun.value = null;
        void refresh();
      }
    } catch (reason) {
      if (selection === current) sendError.value = report(reason);
    }
  }

  watch(agentTargetId, id => {
    if (pendingCreationAgentId && id !== pendingCreationAgentId && sessionId.value === null) discardPendingSend();
  }, { flush: "sync" });

  watch(sessionId, id => {
    const isFirstSend = id !== null && id === creatingSessionId;
    current = id ? {
      id, watermark: null, refreshing: false, refreshAgain: false, revision: 0,
      firstSend: isFirstSend ? "pending" : null,
      observedRuns: new Set(),
    } : null;
    if (!isFirstSend) discardPendingSend();
    loadError.value = null;
    accessDenied.value = false;
    loading.value = false;
    clearData();
    if (current && !isFirstSend) {
      void refresh();
      if (options.sessionApplicationId?.() === undefined) startTaskSnapshot(current);
    }
  }, { immediate: true, flush: "sync" });

  function startTaskSnapshot(selection: Selection, refreshOnFirst = true) {
    taskScope?.stop();
    const scope = effectScope(true);
    taskScope = scope;
    // Starting a new datum scope reopens value delivery after an owner terminal state.
    // A datum's ordinary retry only rereads its current value.
    scope.run(() => {
      const data = member.data.use("taskSnapshot");
      watch(data, result => {
        const refreshHistory = refreshOnFirst || tasks.value !== null;
        handleTaskSnapshot(selection, result, refreshHistory);
      }, { immediate: true });
    });
  }

  function handleTaskSnapshot(selection: Selection, result: MemberDataState, refreshHistory: boolean) {
    if (selection !== current) return;
    if (accessLost(result)) {
      revoke(selection, result);
      return;
    }
    if (accessDenied.value || result.status !== "ready" || result.refreshing) {
      if (result.status === "error") report(memberReadError(result, options.loadFailed()));
      return;
    }
    try {
      const next = agentSessionTaskSnapshotSchema.parse(result.value);
      if (next.sessionId !== selection.id) return;
      tasks.value = next;
      if (next.preparationFailures.some(item => item.runId === submittedRun.value)) submittedRun.value = null;
      if (refreshHistory && selection.watermark !== null) void refresh();
    } catch (reason) {
      report(reason);
    }
  }

  if (notices) watch(notices, notice => {
    if (!notice || !current || ("sessionId" in notice && notice.sessionId !== current.id)) return;
    if (notice.type === "run_started") {
      current.observedRuns.add(notice.runId);
      // A lifecycle notice can prove that the first run exists before the write receipt reaches this page.
      if (current.firstSend === "pending") current.firstSend = "settled";
    }
    void refresh();
  });
  if (typeof document !== "undefined") {
    onScopeDispose(onDocumentVisibility(visible => { if (visible) void refresh(); }));
  }
  onScopeDispose(() => {
    current = null;
    sendSequence++;
    clearData();
  });

  return {
    conversation: computed(() => ({
      sessionId: sessionId.value,
      session: session.value,
      messages: messages.value,
      runs: runs.value,
      pendingMessages: pendingMessages.value,
      pendingQuestions: pendingQuestions.value,
      tasks: tasks.value,
      artifacts: artifacts.value,
      busy: busy.value,
      sending: sending.value,
      loading: loading.value,
      loadingOlder: loadingOlder.value,
      hasOlder: olderCursor.value !== null,
      loadError: loadError.value,
      olderError: olderError.value,
      sendError: sendError.value,
      pendingInput: pendingInput.value,
      historyRevision: historyRevision.value,
    })),
    sessionId,
    agentTargetId,
    accessDenied,
    bindSession,
    bindAgent,
    openSession,
    initialInstruction,
    hasInitialInstruction: computed(() => olderCursor.value !== null || messages.value.some(row => row.message.role === "user")),
    deliver,
    cancel,
    cancelRun,
    loadOlder,
    refresh,
    retry: () => refresh(true),
    observeTaskProcess,
  };
}
