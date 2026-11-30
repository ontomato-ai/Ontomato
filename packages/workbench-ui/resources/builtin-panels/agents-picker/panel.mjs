import { watch } from "vue";
import { mountPanel, usePanelContext, usePanelOutput } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const { state } = usePanelContext().instance;
    const selectedAgentDisplay = usePanelOutput("picker", "selectedAgentDisplay");
    watch(selectedAgentDisplay, value => state.set("selectedAgentDisplay", value ?? null), { immediate: true });
  },
});
