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
    watch([busy, status, sessionId, cancelRunId], ([isBusy, currentStatus, selectedSession, cancellableRun]) => {
      state.setState({ busy: isBusy === true, status: currentStatus, sessionId: selectedSession, cancelRunId: cancellableRun });
    }, { immediate: true });
    return {
      diagnosisPath,
      openDiagnosis(receipt) {
        if (receipt.kind === "success")
          return panel.navigate(diagnosisPath.value + "?frame.sessionId=" + encodeURIComponent(receipt.data.sessionId));
      },
    };
  },
});
