import { computed, watch } from "vue";
import { mountPanel, usePanelContext, usePanelOutput } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const panel = usePanelContext();
    const { state } = panel.instance;
    const diagnosisPath = computed(() => state.values.value.diagnosisPath);
    const busy = usePanelOutput("chat", "busy");
    const status = usePanelOutput("chat", "status");
    const sessionId = usePanelOutput("chat", "sessionId");
    const cancelRunId = usePanelOutput("chat", "cancelRunId");
    const contextSuffix = usePanelOutput("chat", "contextSuffix");
    watch([() => state.values.value.requestedAgentId, () => state.values.value.requestedAgentKind], ([id, kind]) => {
      if ((id || kind) && sessionId.value === null && status.value === "error") void panel.refreshObjects();
    }, { flush: "sync" });
    watch([busy, status, sessionId, cancelRunId, contextSuffix], ([isBusy, currentStatus, selectedSession, cancellableRun, suffix]) => {
      state.setState({ busy: isBusy === true, status: currentStatus, sessionId: selectedSession, cancelRunId: cancellableRun, contextSuffix: suffix });
    }, { immediate: true });
    return {
      diagnosisPath,
      reportConversationError(text) { panel.notify({ kind: "error", text }); },
      openDiagnosis(receipt) {
        if (receipt.kind === "success")
          return panel.navigate(diagnosisPath.value + "?frame.sessionId=" + encodeURIComponent(receipt.data.sessionId));
      },
    };
  },
});
