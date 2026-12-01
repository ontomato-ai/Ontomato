import { computed, onBeforeUnmount, ref, watch } from "vue";
import { mountPanel, usePanelContext, usePanelOutput } from "@ontomato/sdk/panel";

/*
 * Built-in automatic test execution panel:
 * - Left pane (resizable from 260px, default 380px): Start/Stop operation buttons, owner-driven
 *   create form (concurrency, rounds, case timeout, mode switch, case set or temporary fields),
 *   and owner-computed live progress card.
 * - Right pane: generic append-only LogTerminal streaming timestamped run logs.
 * - Zero panel timers or client-side accuracy calculations; multi-round chaining follows
 *   the owner's terminal `nextRunId` output, and idle page opens discover active batches via
 *   `activeCheck`.
 */

const DEFAULT_LEFT_WIDTH = 380;
const MIN_LEFT_WIDTH = 260;
const MIN_RIGHT_WIDTH = 300;

await mountPanel({
  setup() {
    const { instance, t } = usePanelContext();
    const stateValues = instance.state.values;

    const activeRunKey = computed(() => stateValues.value.activeRun?.primaryKey ?? "");
    const hasSelectedCaseSet = computed(() => Boolean(stateValues.value.selectedCaseSet?.primaryKey));

    // Read-only owner outputs published by mounted projections.
    const discoveredRunId = usePanelOutput("activeCheck", "runId");
    const discoveredActive = usePanelOutput("activeCheck", "active");
    const selectedCaseCount = usePanelOutput("caseSetSummary", "caseCount");
    const formDraft = usePanelOutput("runForm", "draft");

    const progressStatus = usePanelOutput("progressCard", "status");
    const progressStatusLabel = usePanelOutput("progressCard", "statusLabel");
    const progressActive = usePanelOutput("progressCard", "active");
    const progressPercent = usePanelOutput("progressCard", "progressPercent");
    const progressNextRunId = usePanelOutput("progressCard", "nextRunId");

    // Reattach automatically when opening idle while a batch is already running on the server.
    watch(
      [activeRunKey, discoveredActive, discoveredRunId],
      ([currentKey, active, runId]) => {
        if (!currentKey && active === true && typeof runId === "string" && runId.length > 0) {
          instance.state.set("activeRun", { className: "platform:AutotestRun", primaryKey: runId });
        }
      },
      { immediate: true },
    );

    // Sync selectedCaseSet from runForm's /caseSetId draft so idle readiness displays 0/{caseCount}.
    watch(
      () => {
        const draft = formDraft.value;
        if (!draft || typeof draft !== "object" || Array.isArray(draft)) return "";
        const mode = draft.mode === "temporary" ? "temporary" : "caseset";
        if (mode !== "caseset") return "";
        return typeof draft.caseSetId === "string" ? draft.caseSetId.trim() : "";
      },
      (caseSetId) => {
        const current = stateValues.value.selectedCaseSet?.primaryKey ?? "";
        if (!caseSetId) {
          if (current) instance.state.set("selectedCaseSet", null);
          return;
        }
        if (current !== caseSetId) {
          instance.state.set("selectedCaseSet", {
            className: "platform:AutotestCaseSet",
            primaryKey: caseSetId,
          });
        }
      },
      { immediate: true },
    );

    // Multi-round chaining: switch immediately to the owner-launched next round runId.
    watch(
      [activeRunKey, progressNextRunId],
      ([currentKey, nextRunId]) => {
        if (typeof nextRunId === "string" && nextRunId.length > 0 && nextRunId !== currentKey) {
          instance.state.set("activeRun", {
            className: "platform:AutotestRun",
            primaryKey: nextRunId,
          });
        }
      },
    );

    const isActive = computed(() => Boolean(activeRunKey.value) && progressActive.value === true);

    const idleTotal = computed(() => {
      const draft = formDraft.value;
      if (draft && typeof draft === "object" && !Array.isArray(draft) && draft.mode === "temporary") {
        const repeat = typeof draft.repeatCount === "number" && Number.isFinite(draft.repeatCount)
          ? Math.max(1, Math.floor(draft.repeatCount))
          : 1;
        return repeat;
      }
      const count = selectedCaseCount.value;
      return typeof count === "number" && Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
    });

    const idleMetricItems = computed(() => [
      { value: `0/${idleTotal.value}` },
      { value: t("panel.correctCount", { count: 0 }), tone: "success" },
      { value: t("panel.wrongCount", { count: 0 }), tone: "warning" },
      { value: t("panel.abnormalCount", { count: 0 }), tone: "danger" },
      { value: t("panel.accuracyRate", { rate: "0.0" }) },
    ]);

    const displayStatusLabel = computed(() => {
      if (activeRunKey.value && typeof progressStatusLabel.value === "string" && progressStatusLabel.value) {
        return progressStatusLabel.value;
      }
      return t("panel.ready");
    });

    const displayPercent = computed(() => {
      if (!activeRunKey.value) return 0;
      const raw = progressPercent.value;
      if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
      return Math.max(0, Math.min(100, Math.round(raw)));
    });

    const statusClass = computed(() => {
      if (!activeRunKey.value || typeof progressStatus.value !== "string") return "";
      return `is-${progressStatus.value}`;
    });

    const progressBarStatus = computed(() => {
      if (!activeRunKey.value) return undefined;
      if (progressStatus.value === "completed") return "success";
      if (progressStatus.value === "failed") return "exception";
      if (progressStatus.value === "cancelled" || progressStatus.value === "stopping") return "warning";
      return undefined;
    });

    function onRunStarted(savedObject) {
      const primaryKey = savedObject?.primaryKey;
      if (typeof primaryKey === "string" && primaryKey.length > 0) {
        instance.state.set("activeRun", {
          className: "platform:AutotestRun",
          primaryKey,
        });
      }
    }

    function onNumberFieldChange(setField, value, fallback) {
      if (typeof value === "number" && Number.isFinite(value)) {
        setField(Math.trunc(value));
      } else {
        setField(fallback);
      }
    }

    // ---- Resizable split pane ----
    const splitContainer = ref(null);
    const leftWidth = ref(DEFAULT_LEFT_WIDTH);
    const isDragging = ref(false);
    let cleanupDragListeners = null;

    function stopDragging() {
      if (cleanupDragListeners) {
        cleanupDragListeners();
        cleanupDragListeners = null;
      }
      isDragging.value = false;
    }

    function onDragStart(event) {
      if (event.button !== 0) return;
      event.preventDefault();
      stopDragging();
      isDragging.value = true;
      const startX = event.clientX;
      const startWidth = leftWidth.value;

      function onMove(moveEvent) {
        const containerW = splitContainer.value?.clientWidth || 1000;
        const maxWidth = Math.max(MIN_LEFT_WIDTH, containerW - MIN_RIGHT_WIDTH);
        const delta = moveEvent.clientX - startX;
        leftWidth.value = Math.max(MIN_LEFT_WIDTH, Math.min(maxWidth, startWidth + delta));
      }

      function onUp() {
        stopDragging();
      }

      if (typeof document !== "undefined") {
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
        if (typeof window !== "undefined") {
          window.addEventListener("blur", onUp);
        }
        cleanupDragListeners = () => {
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
          if (typeof window !== "undefined") {
            window.removeEventListener("blur", onUp);
          }
        };
      }
    }

    onBeforeUnmount(() => {
      stopDragging();
    });

    return {
      t,
      splitContainer,
      leftWidth,
      isDragging,
      onDragStart,
      activeRunKey,
      hasSelectedCaseSet,
      isActive,
      idleMetricItems,
      displayStatusLabel,
      displayPercent,
      statusClass,
      progressBarStatus,
      onRunStarted,
      onNumberFieldChange,
    };
  },
});
