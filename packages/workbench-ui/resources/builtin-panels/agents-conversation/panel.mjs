import { watch } from "vue";
import { mountPanel, usePanelContext, usePanelOutput } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const { state } = usePanelContext().instance;
    const busy = usePanelOutput("chat", "busy");
    const status = usePanelOutput("chat", "status");
    const sessionId = usePanelOutput("chat", "sessionId");
    watch([busy, status, sessionId], ([isBusy, currentStatus, selectedSession]) => {
      state.setState({ busy: isBusy === true, status: currentStatus, sessionId: selectedSession });
    }, { immediate: true });
  },
});
