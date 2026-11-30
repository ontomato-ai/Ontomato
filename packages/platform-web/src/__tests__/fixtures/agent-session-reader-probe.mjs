import { effectScope, onScopeDispose, shallowRef, watch } from "vue";
import { observeMemberData, useMember, useMemberData, useMemberOperation } from "@ontomato/sdk/panel";
import { createAgentSessionReadState, useAgentSessionReader } from "@ontomato/sdk/chat";

export default {
  setup() {
    const reader = useAgentSessionReader();
    const otherReader = useAgentSessionReader();
    const shared = reader.history === otherReader.history && reader.reply === otherReader.reply
      && reader.historyState === otherReader.historyState && reader.replyState === otherReader.replyState;
    const held = shallowRef(false);
    let heldReceipt;
    async function holdReceipt() {
      heldReceipt = await send.run({ message: "Held successful write" });
      held.value = heldReceipt.decision === "confirm" && heldReceipt.response.kind === "dispatched"
        && heldReceipt.response.outcome?.kind === "success";
    }
    function refreshHeld() {
      if (held.value) return reader.refreshTail(heldReceipt);
    }
    const member = useMember();
    const sessionId = () => member.inputs.value.sessionTarget?.primaryKey;
    const send = useMemberOperation("send");
    const answer = useMemberOperation("answer");
    const cancel = useMemberOperation("cancel");
    const taskSnapshot = useMemberData("taskSnapshot");
    const tasks = useExpandedTaskProcess(sessionId);
    const draft = shallowRef("");
    const writeError = shallowRef(null);

    async function write(operation, input) {
      const selected = sessionId();
      writeError.value = null;
      try {
        const receipt = await operation.run(input);
        if (receipt.decision === "cancel") return null;
        const { response } = receipt;
        if (response.kind === "not-dispatched") throw new Error(response.message);
        const { outcome } = response;
        if (outcome?.kind !== "success") {
          throw new Error(outcome?.message ?? "The operation returned no success receipt.");
        }
        await reader.refreshTail(receipt);
        return sessionId() === selected ? outcome.data : null;
      } catch (error) {
        if (sessionId() === selected) writeError.value = error instanceof Error ? error.message : String(error);
        return null;
      }
    }

    async function sendMessage() {
      const message = draft.value;
      if (message.trim() && await write(send, { message }) && draft.value === message) draft.value = "";
    }

    return {
      ...reader, ...tasks, shared, held, holdReceipt, refreshHeld, draft, taskSnapshot, writeError, sendMessage,
      sendState: send.state, answerState: answer.state, cancelState: cancel.state,
      answerQuestion: (message, replyTo, selectedOption) =>
        write(answer, { message, replyTo, ...(selectedOption === undefined ? {} : { selectedOption }) }),
      stopRun: runId => write(cancel, { runId }),
    };
  },
};

function useExpandedTaskProcess(sessionId) {
  const observe = observeMemberData("taskProcess");
  const taskProcess = shallowRef(null);
  const taskProcessError = shallowRef(null);
  let open = null;
  function collapseTask() {
    const previous = open;
    open = null;
    previous?.stop();
  }
  watch(sessionId, () => {
    collapseTask();
    taskProcess.value = null;
    taskProcessError.value = null;
  });
  onScopeDispose(collapseTask);

  function expandTask(task) {
    collapseTask();
    taskProcess.value = null;
    taskProcessError.value = null;
    if (task.kind !== "agent" || task.process.mode !== "inline" || task.root.sessionId !== sessionId()) return;
    const scope = effectScope(true);
    const observation = open = { stop: () => scope.stop() };
    const selected = sessionId();
    const isCurrent = () => open === observation && sessionId() === selected;
    let child;
    scope.run(() => observe(items => {
      if (!isCurrent()) return;
      for (const item of items) {
        if (child) child.apply(item);
        else {
          if (item.type !== "snapshot") throw new Error("Expected a task process snapshot first.");
          child = createAgentSessionReadState(item.snapshot);
        }
      }
      if (!child) return;
      taskProcess.value = child.value;
      if (child.value.run.status === "stopped") void Promise.resolve().then(() => {
        if (isCurrent()) collapseTask();
      });
    }, {
      fixedParams: { taskId: task.id },
      onEnd(result) {
        if (!isCurrent()) return;
        if (result.status === "forbidden") taskProcess.value = null;
        taskProcessError.value = result.message ?? result.reason ?? null;
        collapseTask();
      },
    }));
  }
  return { taskProcess, taskProcessError, expandTask, collapseTask };
}
