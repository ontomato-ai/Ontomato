import { computed, nextTick, ref, watch } from "vue";
import {
  mountPanel,
  usePanelContext,
  usePanelFormDraft,
  usePanelOperation,
  usePanelOutput,
} from "@ontomato/sdk/panel";

const CATALOG_PATH = "/ontology/assets/functions";
const FUNCTION = "platform:Function";

const TABS = [
  { key: "definition", label: "tab.definition" },
  { key: "code", label: "tab.code" },
];

function serializeFiles(files) {
  if (!Array.isArray(files)) return "";
  return JSON.stringify(
    files
      .filter((item) => item && typeof item === "object")
      .map((item) => ({ path: String(item.path ?? ""), content: String(item.content ?? "") }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
  );
}

function hasExplainableFiles(files) {
  if (!Array.isArray(files)) return false;
  return files.some(
    (item) => item
      && typeof item === "object"
      && typeof item.path === "string"
      && item.path.trim().length > 0
      && typeof item.content === "string"
      && item.content.trim().length > 0,
  );
}

/*
 * Function detail panel: full-width edit and create entry for platform:Function.
 * - Edit mode opens with ?selected=<id>; provides Definition and Code explanation tabs once header record is ready,
 *   along with a Re-explain action in the header and an on-demand Explain draft action when files are modified.
 * - Create mode opens with ?mode=create; saving converges state to ?selected=<id> and clears mode,
 *   while discarding or cancelling returns to the functions catalog.
 */
await mountPanel({
  setup() {
    const { instance, navigateBack, notify, t } = usePanelContext();
    const values = instance.state.values;

    const selected = computed(() => values.value.selected ?? null);
    const selectedKey = computed(() => selected.value?.primaryKey ?? "");
    const isCreate = computed(() => !selectedKey.value && values.value.mode === "create");
    const activeTab = computed({
      get: () => (typeof values.value.activeTab === "string" && values.value.activeTab ? values.value.activeTab : "definition"),
      set: (value) => instance.state.set("activeTab", value || "definition"),
    });

    const headerStatus = usePanelOutput("header", "status");
    const headerError = usePanelOutput("header", "errorMessage");

    const recordStatus = computed(() => {
      if (!selectedKey.value) return "empty";
      return headerStatus.value ?? "loading";
    });
    const detailReady = computed(() => Boolean(selectedKey.value) && recordStatus.value === "ready");
    const formMounted = computed(() => isCreate.value || detailReady.value);

    const recordErrorText = computed(() => {
      const message = typeof headerError.value === "string" ? headerError.value.trim() : "";
      return message || t("detail.loadError");
    });

    const detailDraft = usePanelFormDraft("definition", { when: formMounted });
    const formDraft = usePanelOutput("definition", "draft");
    const currentOperation = computed(() => (
      typeof formDraft.value?.operation === "string" ? formDraft.value.operation : ""
    ));
    const isProductOperation = computed(() => currentOperation.value === "OPERATION_PRODUCT");
    const canShowCodeExplanation = computed(
      () => detailReady.value && Boolean(currentOperation.value) && !isProductOperation.value,
    );
    const filesEditable = computed(() => {
      if (!formMounted.value) return false;
      const handle = instance.forms.handle("definition");
      if (!handle) return false;
      const filesField = handle.fields.value.find((field) => field.path === "/files");
      return !filesField || !filesField.readOnly;
    });
    const canExplainDraft = computed(
      () => formMounted.value
        && filesEditable.value
        && !isProductOperation.value
        && hasExplainableFiles(formDraft.value?.files),
    );
    const currentFilesSignature = computed(() => serializeFiles(formDraft.value?.files));
    const explainSnapshotSignature = computed(() => `${currentOperation.value}::${currentFilesSignature.value}`);

    let formContextToken = 0;
    let pendingExplainSnapshot = null;
    const explainedSignature = ref("");
    const explainDraftError = ref("");
    const draftExplanationReady = computed(
      () => Boolean(explainedSignature.value) && explainedSignature.value === explainSnapshotSignature.value,
    );

    function clearFormExplanationRef() {
      const handle = instance.forms.handle("definition");
      if (handle && handle.values.value?.explanationRef != null && handle.values.value.explanationRef !== "") {
        handle.set("/explanationRef", null);
      }
    }

    function invalidateExplainState() {
      formContextToken += 1;
      pendingExplainSnapshot = null;
      explainedSignature.value = "";
      explainDraftError.value = "";
    }

    watch(explainSnapshotSignature, (next, prev) => {
      if (prev === undefined || next === prev) return;
      if (explainedSignature.value && explainedSignature.value !== next) {
        explainedSignature.value = "";
      }
      clearFormExplanationRef();
      explainDraftError.value = "";
    });

    const explainDraftOp = usePanelOperation("explainDraft", "explainDraft", {
      available: () => canExplainDraft.value,
      prepareInput: (provided) => {
        pendingExplainSnapshot = {
          token: formContextToken,
          signature: explainSnapshotSignature.value,
        };
        return provided;
      },
      onSettled: (result) => {
        const snapshot = pendingExplainSnapshot;
        pendingExplainSnapshot = null;
        if (!snapshot || snapshot.token !== formContextToken || snapshot.signature !== explainSnapshotSignature.value) {
          return;
        }
        explainDraftError.value = "";
        const refId = result?.kind === "json" && result.value && typeof result.value === "object"
          ? result.value.explanationRef
          : null;
        if (typeof refId === "string" && refId.length > 0) {
          explainedSignature.value = snapshot.signature;
          instance.forms.handle("definition")?.set("/explanationRef", refId);
          notify({ kind: "success", text: t("draftExplain.done") });
        }
      },
      onError: (error) => {
        const snapshot = pendingExplainSnapshot;
        pendingExplainSnapshot = null;
        if (!snapshot || snapshot.token !== formContextToken || snapshot.signature !== explainSnapshotSignature.value) {
          return;
        }
        explainDraftError.value = error.message;
      },
    });
    const explainDraftRunning = explainDraftOp.running;

    function runExplainDraft() {
      if (explainDraftRunning.value || !canExplainDraft.value) return;
      explainDraftError.value = "";
      pendingExplainSnapshot = {
        token: formContextToken,
        signature: explainSnapshotSignature.value,
      };
      void explainDraftOp.run();
    }

    // Once a function is selected (for example right after creating one), clear create mode from the URL.
    watch(
      selectedKey,
      (next, prev) => {
        if (next && values.value.mode != null) {
          instance.state.set("mode", null);
        }
        if (next !== prev) {
          invalidateExplainState();
          if (values.value.activeSegmentId != null) {
            instance.state.set("activeSegmentId", null);
          }
        }
      },
      { immediate: true },
    );

    watch(
      isCreate,
      (creating, prev) => {
        if (prev !== undefined && creating !== prev) {
          invalidateExplainState();
        }
        if (creating && activeTab.value !== "definition") {
          activeTab.value = "definition";
        }
      },
      { immediate: true },
    );

    watch(
      isProductOperation,
      (isProduct) => {
        if (isProduct && activeTab.value !== "definition") {
          activeTab.value = "definition";
        }
      },
      { immediate: true },
    );

    function goBack() {
      void navigateBack(CATALOG_PATH);
    }

    function retry() {
      instance.refreshObjects();
    }

    function onReExplainDone(outcome) {
      if (outcome?.kind !== "success") return;
      notify({ kind: "success", text: t("reExplainDone") });
      instance.refreshObjects();
    }

    async function onSaved(saved) {
      // ObjectForm.settleSave calls moveTo synchronously before emitting saved, so check mode === "create" as well.
      const wasCreate = isCreate.value || values.value.mode === "create";
      invalidateExplainState();
      notify({ kind: "success", text: t("saved") });
      if (wasCreate) {
        if (!saved?.primaryKey) return;
        const patch = {};
        if (values.value.mode != null) patch.mode = null;
        if (values.value.selected?.primaryKey !== saved.primaryKey) {
          patch.selected = { className: FUNCTION, primaryKey: saved.primaryKey };
        }
        if (Object.keys(patch).length > 0) instance.state.setState(patch);
        return;
      }
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    async function onDiscarded() {
      invalidateExplainState();
      if (!isCreate.value) return;
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    async function onCancel() {
      invalidateExplainState();
      if (!isCreate.value) return;
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    async function onRemoveDone(outcome) {
      if (outcome?.kind !== "success") return;
      if (selectedKey.value) instance.state.set("selected", null);
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    return {
      t,
      tabs: TABS,
      activeTab,
      selectedKey,
      isCreate,
      recordStatus,
      detailReady,
      formMounted,
      recordErrorText,
      detailDraft,
      canShowCodeExplanation,
      canExplainDraft,
      draftExplanationReady,
      explainDraftRunning,
      explainDraftError,
      runExplainDraft,
      goBack,
      retry,
      onReExplainDone,
      onSaved,
      onDiscarded,
      onCancel,
      onRemoveDone,
    };
  },
});
