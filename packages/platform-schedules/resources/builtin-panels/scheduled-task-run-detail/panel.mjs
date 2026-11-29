import { computed, watch } from "vue";
import { mountPanel, usePanelContext, usePanelOutput } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const { instance, t, navigate } = usePanelContext();
    const headerResultPath = usePanelOutput("header", "resultPath");
    const headerRunning = usePanelOutput("header", "isRunning");
    const summaryStatus = usePanelOutput("summary", "status");
    const values = instance.state.values;
    const resultPath = computed(() => (typeof values.value.resultPath === "string" ? values.value.resultPath : ""));
    const chatPath = computed(() => (typeof values.value.chatPath === "string" ? values.value.chatPath.trim() : ""));

    watch(
      summaryStatus,
      (next) => {
        const value = typeof next === "string" ? next : "";
        if ((instance.state.values.value.loadStatus ?? "") !== value) {
          instance.state.set("loadStatus", value);
        }
      },
      { immediate: true },
    );

    watch(
      headerResultPath,
      (next) => {
        const value = typeof next === "string" ? next : "";
        if ((instance.state.values.value.resultPath ?? "") !== value) {
          instance.state.set("resultPath", value);
        }
      },
      { immediate: true },
    );

    watch(
      headerRunning,
      (next) => {
        const value = next === true;
        if (Boolean(instance.state.values.value.isRunning) !== value) {
          instance.state.set("isRunning", value);
        }
      },
      { immediate: true },
    );

    function conversationResultPath(reference) {
      if (!chatPath.value || reference?.className !== "platform:AgentSession" || typeof reference.primaryKey !== "string" || !reference.primaryKey) {
        return resultPath.value;
      }
      return `${chatPath.value}${chatPath.value.includes("?") ? "&" : "?"}sessionId=${encodeURIComponent(reference.primaryKey)}`;
    }

    function openResult() {
      if (resultPath.value) void navigate(resultPath.value).catch(() => {});
    }

    function openResultObject(reference) {
      const path = conversationResultPath(reference);
      if (path) void navigate(path).catch(() => {});
    }

    function refreshRun() {
      instance.refreshObjects();
    }

    return {
      t,
      resultPath,
      openResult,
      openResultObject,
      refreshRun,
    };
  },
});
