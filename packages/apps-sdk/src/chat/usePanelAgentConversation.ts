import { computed, effectScope, inject, onScopeDispose, ref, shallowRef, watch, type EffectScope } from "vue";
import { pageSessionStream, sessionRunNotices, type ConversationDisplay } from "@ontomato/agent-shell-ui";
import type { AgentHostSendRequest, AgentRunComplete } from "@ontomato/contracts/agent-host";
import { agentInputDeliverySchema } from "@ontomato/contracts/agent-channel";
import {
  agentSessionHistoryValueSchema,
  agentSessionRunArtifactsShape,
  agentSessionTaskProcessItemSchema,
  type AgentSessionRunValue,
  type AgentSessionTaskProcessSnapshot,
} from "@ontomato/contracts/agent-session-read-values";
import { agentSessionTaskSnapshotSchema, type AgentSessionTaskSnapshot } from "@ontomato/contracts/agent-session-task-snapshot";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import { runtimeIdSchema, type RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { panelObjectRefSchema } from "@ontomato/contracts/panel-object-ref";
import { AGENT_DEFINITION, AGENT_SESSION } from "@ontomato/contracts/platform-object-identifiers";
import { usePanelContext } from "../panel/context";
import { useMember, useMemberParam, useMemberRead } from "../panel/member";
import type { MemberDataAppendConsume, MemberDataObserveOptions } from "../panel/direct";
import type { MemberDataState } from "../panel/member-data-state";
import { sameSubmissionValue } from "../panel/operation-binding";
import { agentSessionRunUsage, createAgentSessionReadState, orderAgentSessionProcess, type AgentSessionReplyValue } from "./session-read";
import { agentSessionReaderControls, sessionReadDenied, useAgentSessionReader } from "./useAgentSessionReader";

type Selection = NonNullable<ReturnType<typeof agentSessionReaderControls>["selection"]["value"]>;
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

function targetId(value: RuntimeJsonValue | undefined, type: string) {
  const target = panelObjectRefSchema.safeParse(value);
  return target.success && target.data.className === type ? target.data.primaryKey : null;
}

export function memberReadError(state: MemberDataState, fallback: string) {
  if (state.status === "error") return state.message || fallback;
  if (state.status === "forbidden") return state.reason || fallback;
  return fallback;
}

export function usePanelAgentConversation(options: ConversationOptions) {
  const member = useMember();
  const { instance } = usePanelContext();
  const stream = inject(pageSessionStream, null);
  const notices = inject(sessionRunNotices, null);
  const sessionTarget = useMemberParam("sessionTarget");
  const agentTarget = useMemberParam("agentTarget");
  const agentTargetId = computed(() => targetId(member.inputs.value.agentTarget, AGENT_DEFINITION));
  const reader = useAgentSessionReader();
  const reads = agentSessionReaderControls(reader);
  const { selection: current, messages, historyRuns, pendingQuestions, olderCursor, historyRevision } = reads;
  const sessionId = computed(() => current.value?.id ?? null);
  onScopeDispose(reads.setHistoryAdmission(page => {
    const application = options.sessionApplicationId?.();
    return application !== undefined && page.session.applicationId !== application
      ? { status: "forbidden", reason: options.otherApplication?.() ?? options.loadFailed() } : null;
  }));
  const readArtifacts = useMemberRead("runArtifacts");
  const session = computed(() => reader.history.value?.session ?? null);
  const liveRun = computed(() => reader.reply.value?.run ?? null);
  const pendingMessages = computed(() => reader.reply.value?.pendingMessages ?? []);
  const tasks = shallowRef<AgentSessionTaskSnapshot | null>(null);
  const artifacts = shallowRef<RuntimeArtifact[]>([]);
  const accessDenied = computed(() => reads.denied.value !== null);
  const loading = computed(() => !current.value?.firstSend && !session.value && reader.historyState.value.status === "loading");
  const loadingOlder = computed(() => reads.olderState.value.status === "loading");
  const loadIssue = computed(() => reads.denied.value
    ?? (reader.historyState.value.status === "error" ? reader.historyState.value : null)
    ?? (reader.replyState.value.status === "error" ? reader.replyState.value : null));
  const loadError = computed(() => loadIssue.value ? memberReadError(loadIssue.value, options.loadFailed()) : null);
  const olderError = computed(() => reads.olderState.value.status === "error"
    ? memberReadError(reads.olderState.value, options.loadFailed()) : null);
  const sendError = ref<string | null>(null);
  const sending = ref(false);
  const pendingInput = ref<string | null>(null);
  const submittedRun = ref<string | null>(null);
  const reported = new Set<string>();
  const runs = computed(() => {
    const live = liveRun.value;
    const records = messages.value;
    const visible = historyRuns.value
      .filter(run => run.id !== live?.id)
      .map<AgentSessionReplyValue["run"]>(run => ({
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
  let taskScope: EffectScope | undefined;
  const processStops = new Set<() => void>();
  const observedRuns = new WeakMap<Selection, Set<string>>();
  let sendSequence = 0;
  let pendingCreationAgentId: string | null = null;

  function report(reason: unknown) {
    const message = reason instanceof Error ? reason.message : String(reason);
    options.error(message);
    return message;
  }

  function clearPresentation() {
    taskScope?.stop();
    taskScope = undefined;
    for (const stop of processStops) stop();
    artifacts.value = [];
    tasks.value = null;
    submittedRun.value = null;
  }

  function observeRun(selection: Selection, runId: string) {
    let known = observedRuns.get(selection);
    if (!known) {
      known = new Set();
      observedRuns.set(selection, known);
    }
    known.add(runId);
  }

  async function emitComplete(selection: Selection, run: AgentSessionRunValue) {
    if (run.status !== "stopped" || !observedRuns.get(selection)?.has(run.id)) return;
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
        if (current.value === selection) indexArtifacts(produced);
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

  watch(loadIssue, issue => { if (issue) report(memberReadError(issue, options.loadFailed())); });
  watch(reads.olderState, state => {
    if (state.status === "error") report(memberReadError(state, options.loadFailed()));
  });
  watch(reader.reply, (snapshot, previous) => {
    const selection = current.value;
    if (!selection || !snapshot || accessDenied.value) return;
    if (snapshot.artifacts.length && snapshot.artifacts !== previous?.artifacts) indexArtifacts(snapshot.artifacts);
    if (submittedRun.value === snapshot.run.id) submittedRun.value = null;
    if (snapshot.run.status === "running") observeRun(selection, snapshot.run.id);
  }, { flush: "sync" });
  watch(runs, values => {
    const selection = current.value;
    if (selection && !accessDenied.value) for (const run of values) void emitComplete(selection, run);
  });

  function observeTask(
    consume: MemberDataAppendConsume,
    settings: MemberDataObserveOptions,
  ) {
    const scope = effectScope(true);
    const release = scope.run(() => member.data.observe("taskProcess", consume, settings));
    return () => {
      release?.();
      scope.stop();
    };
  }

  async function initialInstruction(written: (text: string) => string) {
    const selection = current.value;
    if (!selection) return "";
    const revision = selection.revision;
    let rows = messages.value;
    let cursor = olderCursor.value;
    while (cursor) {
      const found = await reads.readBefore(cursor);
      if (!found?.page || current.value !== selection || selection.revision !== revision) return "";
      rows = [...found.page.messages, ...rows];
      cursor = found.page.page.olderCursor;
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
    const selection = current.value;
    if (!selection || selection.id !== target.sessionId || accessDenied.value) return () => {};
    let reader: ReturnType<typeof createTaskReader> | undefined;
    let stopped = false;
    const release = observeTask(items => {
      if (current.value !== selection || stopped) return;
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
        if (current.value !== selection || stopped) return;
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
    if (result.status !== "ready") return { status: sessionReadDenied(result) ? "forbidden" as const : "error" as const,
      message: memberReadError(result, options.loadFailed()) };
    const page = agentSessionHistoryValueSchema.parse(result.value);
    if (page.session.id !== id) return { status: "error" as const, message: options.loadFailed() };
    if (page.session.applicationId !== applicationId) return {
      status: "other-application" as const, message: options.otherApplication?.() ?? options.loadFailed(),
    };
    if (sessionId.value !== id) {
      const clear = reads.offerAdmittedTail(page);
      try {
        if (!await bindSession(id, true)) return { status: "error" as const, message: options.loadFailed() };
      } finally {
        clear();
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
    if (outcome?.kind === "success") return { receipt, data: outcome.data };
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
        id = runtimeIdSchema.parse(created.data.sessionId);
        const clear = reads.holdInitialTail(id);
        try {
          if (!await bindSession(id)) throw new Error("Bind sessionTarget to the created conversation");
        } finally {
          clear();
        }
        if (sequence !== sendSequence || sessionId.value !== id) return null;
        opened = current.value;
        if (!stillInContext()) {
          await bindSession(null);
          return null;
        }
        options.sessionChanged(id);
      }
      if (!id) return null;
      const selection = current.value;
      const result = await write(reply ? "answer" : "send", AGENT_SESSION, id, input);
      if (!selection || current.value !== selection || sequence !== sendSequence) return null;
      if (!result) {
        if (stillInContext()) restoreDraft?.();
        return null;
      }
      const delivery = messageReceipt.parse(result.data.delivery);
      if (delivery.delivery !== "receipt") {
        observeRun(selection, delivery.runId);
        const terminal = runs.value.find(run => run.id === delivery.runId && run.status === "stopped");
        if (terminal) void emitComplete(selection, terminal);
        else if (delivery.status !== "completed" && activeRun.value !== delivery.runId) submittedRun.value = delivery.runId;
      }
      void reader.refreshTail(result.receipt);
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
        if (opened && opened === current.value) {
          void reads.resumeInitialTail(opened);
          if (!taskScope) startTaskSnapshot(opened);
        }
      }
    }
  }

  async function cancel() {
    const selection = current.value;
    const runId = cancelRun.value;
    if (!selection || !runId) return;
    try {
      const cancelled = await write("cancel", AGENT_SESSION, selection.id, { runId });
      if (cancelled && selection === current.value) {
        if (submittedRun.value === runId) submittedRun.value = null;
        void reader.refreshTail(cancelled.receipt);
      }
    } catch (reason) {
      if (selection === current.value) sendError.value = report(reason);
    }
  }

  watch(agentTargetId, id => {
    if (pendingCreationAgentId && id !== pendingCreationAgentId && sessionId.value === null) discardPendingSend();
  }, { flush: "sync" });

  watch(current, selection => {
    if (!selection?.firstSend) discardPendingSend();
    clearPresentation();
    if (selection && !selection.firstSend && options.sessionApplicationId?.() === undefined) startTaskSnapshot(selection);
  }, { immediate: true, flush: "sync" });

  watch(reads.denied, issue => {
    const selection = current.value;
    if (!issue || !selection) return;
    observedRuns.delete(selection);
    clearPresentation();
    discardPendingSend();
    options.sessionRevoked(selection.id);
  }, { flush: "sync" });

  watch(reader.history, page => {
    const selection = current.value;
    if (page && selection && page.session.id === selection.id && !taskScope) startTaskSnapshot(selection, false);
  });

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
    if (selection !== current.value) return;
    if (sessionReadDenied(result)) {
      reads.revoke(result);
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
      if (refreshHistory && reader.history.value) void reader.refreshTail();
    } catch (reason) {
      report(reason);
    }
  }

  if (notices) watch(notices, notice => {
    const selection = current.value;
    if (notice?.type === "run_started" && selection && !accessDenied.value && notice.sessionId === selection.id) {
      observeRun(selection, notice.runId);
    }
  });
  onScopeDispose(() => {
    sendSequence++;
    clearPresentation();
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
    loadOlder: reads.loadOlder,
    refreshTail: reader.refreshTail,
    retry: () => reader.refreshTail(),
    observeTaskProcess,
  };
}
