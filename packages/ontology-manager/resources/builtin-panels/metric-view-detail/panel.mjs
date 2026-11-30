import { computed, nextTick, ref, shallowRef, watch } from "vue";
import {
  mountPanel,
  usePanelContext,
  usePanelFormDraft,
  usePanelOperation,
  usePanelOutput,
} from "@ontomato/sdk/panel";

const CATALOG_PATH = "/ontology/assets/metrics";
const TABS = [
  { key: "definition", label: "metricViews.tabDefinition" },
  { key: "code", label: "metricViews.tabCode" },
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
 * Metric view detail panel: full-width edit and create entry with a single-row <page-header>, header Save/Discard draft
 * controls, in-place status handling, owner delete OperationButton, and unsaved-draft test dialog.
 *
 * Reads, form validation, read-only rules, deletion availability/impact, and both unsaved-draft trials stay with the
 * MetricView owner behind the declared official projections.
 */
await mountPanel({
  setup() {
    const panel = usePanelContext();
    const { instance, navigateBack, t } = panel;
    const state = instance.state.values;

    const selected = computed(() => state.value.selected ?? null);
    const selectedKey = computed(() => selected.value?.primaryKey ?? "");
    const isCreateMode = computed(() => !selectedKey.value && state.value.mode === "create");
    const activeTab = computed({
      get: () => (typeof state.value.activeTab === "string" && state.value.activeTab ? state.value.activeTab : "definition"),
      set: (value) => instance.state.set("activeTab", value || "definition"),
    });

    const headerStatus = usePanelOutput("header", "status");
    const headerError = usePanelOutput("header", "errorMessage");

    const recordStatus = computed(() => {
      if (!selectedKey.value) return isCreateMode.value ? "create" : "missing";
      return headerStatus.value ?? "loading";
    });

    const detailReady = computed(() => Boolean(selectedKey.value) && recordStatus.value === "ready");
    const formMounted = computed(() => isCreateMode.value || detailReady.value);

    const detailDraft = usePanelFormDraft("definition", { when: formMounted });

    function goBack() {
      void navigateBack(CATALOG_PATH);
    }

    function cloneJson(value) {
      return value === undefined ? null : JSON.parse(JSON.stringify(value));
    }

    function normalizeParams(raw) {
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    }

    function bindingSourceValue(index) {
      return `binding:${index}`;
    }

    function parseBindingIndex(source) {
      if (typeof source !== "string" || !source.startsWith("binding:")) return null;
      const index = Number(source.slice("binding:".length));
      return Number.isInteger(index) && index >= 0 ? index : null;
    }

    // Read unsaved form values through the official ObjectForm `draft` output.
    const formDraft = usePanelOutput("definition", "draft");
    const formValues = computed(() => (
      formDraft.value && typeof formDraft.value === "object" && !Array.isArray(formDraft.value)
        ? formDraft.value
        : {}
    ));
    const createTitle = computed(() => {
      const draftName = typeof formValues.value.name === "string" ? formValues.value.name.trim() : "";
      return draftName || t("metricViews.new");
    });

    const hasFunctionDraft = computed(() => Boolean(
      formValues.value.function
      && typeof formValues.value.function === "object"
      && !Array.isArray(formValues.value.function),
    ));
    const functionRecord = computed(() => (hasFunctionDraft.value ? formValues.value.function : {}));
    const parameterDefs = computed(() => {
      const declared = functionRecord.value.parameters ?? [];
      return Array.isArray(declared) ? declared.filter((def) => def && def.name && String(def.name).trim() !== "") : [];
    });
    const bindingRows = computed(() => (Array.isArray(formValues.value.bindings) ? formValues.value.bindings : []));

    const currentFilesSignature = computed(() => serializeFiles(functionRecord.value.files));
    const filesEditable = computed(() => {
      if (!formMounted.value) return false;
      const handle = instance.forms.handle("definition");
      if (!handle) return false;
      const filesField = handle.fields.value.find((field) => field.path === "/function/files");
      return !filesField || !filesField.readOnly;
    });
    const canExplainDraft = computed(
      () => formMounted.value && filesEditable.value && hasExplainableFiles(functionRecord.value.files),
    );

    let formContextToken = 0;
    let pendingExplainSnapshot = null;
    const explainedSignature = ref("");
    const explainDraftError = ref("");
    const draftExplanationReady = computed(
      () => Boolean(explainedSignature.value) && explainedSignature.value === currentFilesSignature.value,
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

    watch(currentFilesSignature, (next, prev) => {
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
          signature: currentFilesSignature.value,
        };
        return provided;
      },
      onSettled: (result) => {
        const snapshot = pendingExplainSnapshot;
        pendingExplainSnapshot = null;
        if (!snapshot || snapshot.token !== formContextToken || snapshot.signature !== currentFilesSignature.value) {
          return;
        }
        explainDraftError.value = "";
        const refId = result?.kind === "json" && result.value && typeof result.value === "object"
          ? result.value.explanationRef
          : null;
        if (typeof refId === "string" && refId.length > 0) {
          explainedSignature.value = snapshot.signature;
          instance.forms.handle("definition")?.set("/explanationRef", refId);
          panel.notify({ kind: "success", text: t("metricViews.draftExplainDone") });
        }
      },
      onError: (error) => {
        const snapshot = pendingExplainSnapshot;
        pendingExplainSnapshot = null;
        if (!snapshot || snapshot.token !== formContextToken || snapshot.signature !== currentFilesSignature.value) {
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
        signature: currentFilesSignature.value,
      };
      void explainDraftOp.run();
    }

    watch(
      isCreateMode,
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

    async function onSaved(saved) {
      // ObjectForm.settleSave calls moveTo synchronously before emitting saved, so check mode === "create" as well.
      const wasCreate = isCreateMode.value || state.value.mode === "create";
      invalidateExplainState();
      panel.notify({ kind: "success", text: t("metricViews.saved") });
      if (wasCreate) {
        const patch = {};
        if (state.value.mode) patch.mode = null;
        if (saved?.primaryKey && selectedKey.value !== saved.primaryKey) {
          patch.selected = { className: "platform:MetricView", primaryKey: saved.primaryKey };
        }
        if (Object.keys(patch).length > 0) instance.state.setState(patch);
        return;
      }
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    async function onDiscarded() {
      invalidateExplainState();
      if (!isCreateMode.value) return;
      instance.state.set("mode", null);
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    async function onRemoveDone(outcome) {
      if (outcome?.kind !== "success") return;
      // Clear selection and wait a tick so any dirty form unmounts before navigating back.
      if (selectedKey.value) instance.state.set("selected", null);
      await nextTick();
      void navigateBack(CATALOG_PATH);
    }

    // ---- Test current unsaved draft via declared OperationButton projections ----

    const testValues = ref({});
    const testErrors = ref({});
    let explicitParams = null;
    let pendingInputParamsJson = null;

    function clearExplicitTestDraft() {
      explicitParams = null;
      testValues.value = {};
      testErrors.value = {};
      pendingInputParamsJson = null;
    }

    function defaultExplicitParams() {
      const defaults = {};
      for (const def of parameterDefs.value) {
        defaults[def.name] = def.value === undefined ? null : cloneJson(def.value);
      }
      return defaults;
    }

    function mergeExplicitDefaults(source) {
      const merged = { ...normalizeParams(source) };
      for (const def of parameterDefs.value) {
        if (!Object.hasOwn(merged, def.name)) {
          merged[def.name] = def.value === undefined ? null : cloneJson(def.value);
        }
      }
      return merged;
    }

    function buildExplicitValues(params, preserveErrors) {
      const nextValues = {};
      for (const def of parameterDefs.value) {
        if (preserveErrors && Object.hasOwn(testErrors.value, def.name) && Object.hasOwn(testValues.value, def.name)) {
          nextValues[def.name] = testValues.value[def.name];
          continue;
        }
        const value = Object.hasOwn(params, def.name)
          ? params[def.name]
          : (def.value === undefined ? null : def.value);
        nextValues[def.name] = JSON.stringify(value);
      }
      return nextValues;
    }

    const testOpen = computed({
      get: () => state.value.testOpen === true,
      set: (next) => instance.state.set("testOpen", Boolean(next)),
    });
    const dialogOpen = computed({
      get: () => formMounted.value && testOpen.value,
      set: (next) => {
        testOpen.value = Boolean(next);
      },
    });
    const testSource = computed({
      get: () => (typeof state.value.testSource === "string" && state.value.testSource ? state.value.testSource : "explicit"),
      set: (next) => instance.state.set("testSource", typeof next === "string" && next ? next : "explicit"),
    });
    const testTab = computed({
      get: () => (state.value.testTab === "json" ? "json" : "markdown"),
      set: (next) => instance.state.set("testTab", next === "json" ? "json" : "markdown"),
    });
    const testParameters = computed(() => normalizeParams(state.value.testParameters));

    watch(
      selectedKey,
      (next, prev) => {
        const patched = new Set(instance.state.lastPatchedKeys);
        const patch = {};
        if (next && state.value.mode) patch.mode = null;
        if (prev !== undefined && prev !== next) {
          clearExplicitTestDraft();
          if (!patched.has("testOpen")) patch.testOpen = false;
          if (!patched.has("testSource")) patch.testSource = "explicit";
          if (!patched.has("testTab")) patch.testTab = "markdown";
          if (!patched.has("testParameters")) patch.testParameters = {};
        }
        if (Object.keys(patch).length > 0) instance.state.setState(patch);
      },
      { immediate: true },
    );

    watch(testOpen, (open, prevOpen) => {
      if (open || prevOpen !== true) return;
      clearExplicitTestDraft();
      const patched = new Set(instance.state.lastPatchedKeys);
      const patch = {};
      if (!patched.has("testSource") && state.value.testSource !== "explicit") patch.testSource = "explicit";
      if (!patched.has("testTab") && state.value.testTab !== "markdown") patch.testTab = "markdown";
      if (!patched.has("testParameters") && Object.keys(normalizeParams(state.value.testParameters)).length > 0) {
        patch.testParameters = {};
      }
      if (Object.keys(patch).length > 0) instance.state.setState(patch);
    });

    watch(formMounted, (mounted, prevMounted) => {
      if (mounted || prevMounted !== true) return;
      clearExplicitTestDraft();
      if (
        state.value.testOpen !== false
        || state.value.testSource !== "explicit"
        || state.value.testTab !== "markdown"
        || Object.keys(normalizeParams(state.value.testParameters)).length > 0
      ) {
        instance.state.setState({
          testOpen: false,
          testSource: "explicit",
          testTab: "markdown",
          testParameters: {},
        });
      }
    });

    function syncTestState(next, prev) {
      if (!formMounted.value || !testOpen.value) {
        testErrors.value = {};
        return;
      }

      const bindingIndex = parseBindingIndex(testSource.value);
      if (bindingIndex !== null) {
        if (!hasFunctionDraft.value) return;
        const row = bindingRows.value[bindingIndex];
        // Copy parameters from the current draft binding row (never bindingId) so unsaved edits are tested.
        const nextParams = cloneJson(normalizeParams(row?.parameters));
        const nextJson = JSON.stringify(nextParams);
        if (nextJson !== JSON.stringify(testParameters.value)) {
          pendingInputParamsJson = nextJson;
          instance.state.set("testParameters", nextParams);
        }
        return;
      }

      const prevDialogOpen = prev ? (prev[0] && prev[1]) : false;
      const prevSource = prev ? prev[2] : null;
      const sameMetric = prev !== undefined && next[7] === prev[7];
      const paramsChanged = prev !== undefined && next[6] !== prev[6];
      const switchedFromBinding = sameMetric && prevSource !== null && parseBindingIndex(prevSource) !== null;
      const patchedParams = instance.state.lastPatchedKeys.has("testParameters");
      const takeExternalParams =
        (!prevDialogOpen && explicitParams === null)
        || (switchedFromBinding && patchedParams)
        || (!switchedFromBinding && paramsChanged);

      // Keep explicit edits isolated from binding values when toggling back from a binding source.
      const base = takeExternalParams
        ? testParameters.value
        : (switchedFromBinding ? (explicitParams ?? {}) : (explicitParams ?? testParameters.value));
      const merged = mergeExplicitDefaults(base);
      explicitParams = cloneJson(merged);

      const preserveErrors = !takeExternalParams;
      if (!preserveErrors) {
        testErrors.value = {};
      } else {
        const validNames = new Set(parameterDefs.value.map((def) => def.name));
        const keptErrors = {};
        for (const [key, msg] of Object.entries(testErrors.value)) {
          if (validNames.has(key)) keptErrors[key] = msg;
        }
        testErrors.value = keptErrors;
      }
      testValues.value = buildExplicitValues(merged, preserveErrors);

      const mergedJson = JSON.stringify(merged);
      if (mergedJson !== JSON.stringify(testParameters.value)) {
        pendingInputParamsJson = mergedJson;
        instance.state.set("testParameters", merged);
      }
    }

    watch(
      [formMounted, testOpen, testSource, hasFunctionDraft, parameterDefs, bindingRows, testParameters, selectedKey],
      (next, prev) => {
        const onlyParamsChanged =
          prev !== undefined
          && next[0] === prev[0]
          && next[1] === prev[1]
          && next[2] === prev[2]
          && next[3] === prev[3]
          && next[4] === prev[4]
          && next[5] === prev[5]
          && next[7] === prev[7];
        if (onlyParamsChanged && pendingInputParamsJson !== null && JSON.stringify(next[6]) === pendingInputParamsJson) {
          pendingInputParamsJson = null;
          return;
        }
        pendingInputParamsJson = null;
        syncTestState(next, prev);
      },
      { immediate: true },
    );

    function onParamInput(name, rawText) {
      const text = typeof rawText === "string" ? rawText : "";
      testValues.value = { ...testValues.value, [name]: text };
      const nextErrors = { ...testErrors.value };
      let parsed;
      if (text.trim() === "") {
        parsed = null;
      } else {
        try {
          parsed = JSON.parse(text);
        } catch {
          nextErrors[name] = t("metricViews.testInvalidValue", { name });
          testErrors.value = nextErrors;
          return;
        }
      }
      delete nextErrors[name];
      testErrors.value = nextErrors;
      const nextParams = { ...(explicitParams ?? testParameters.value), [name]: parsed };
      explicitParams = cloneJson(nextParams);
      pendingInputParamsJson = JSON.stringify(nextParams);
      instance.state.set("testParameters", nextParams);
    }

    const hasInvalidTestParams = computed(() => (
      testSource.value === "explicit" && Object.keys(testErrors.value).length > 0
    ));
    const isDraftPublished = computed(() => formValues.value.status === "PUBLISHED");
    const trialDisabled = computed(() => (
      !formMounted.value || !hasFunctionDraft.value || hasInvalidTestParams.value
    ));

    const markdownResult = shallowRef(null);
    const jsonResult = shallowRef(null);
    const markdownMode = ref("preview");
    const markdownText = computed(() => (
      markdownResult.value?.kind === "markdown" ? markdownResult.value.markdown : ""
    ));
    const markdownError = ref("");
    const jsonError = ref("");

    function invalidParamsReason() {
      const firstError = Object.values(testErrors.value).find((msg) => typeof msg === "string" && msg.length > 0);
      return firstError || true;
    }

    const markdownDisabledReason = computed(() => {
      if (!formMounted.value || !hasFunctionDraft.value) return t("metricViews.testNoDraft");
      if (hasInvalidTestParams.value) return invalidParamsReason();
      return false;
    });

    const jsonDisabledReason = computed(() => {
      if (!formMounted.value || !hasFunctionDraft.value) return t("metricViews.testNoDraft");
      if (hasInvalidTestParams.value) return invalidParamsReason();
      if (!isDraftPublished.value) return t("metricViews.testJsonPublishedOnly");
      return false;
    });

    let testMarkdownOp;
    let testJsonOp;
    // Share a single busy guard across both trial operations so Markdown and JSON runs cannot overlap.
    const trialBusy = computed(() => Boolean(testMarkdownOp?.running.value || testJsonOp?.running.value));

    testMarkdownOp = usePanelOperation("testMarkdown", "test", {
      available: () => formMounted.value && testOpen.value,
      disabled: () => markdownDisabledReason.value,
      busy: () => trialBusy.value,
      onSettled: (result) => {
        markdownError.value = "";
        markdownResult.value = result;
        testTab.value = "markdown";
      },
      onError: (error) => {
        markdownError.value = error.message;
        testTab.value = "markdown";
      },
    });

    testJsonOp = usePanelOperation("testJson", "testExecute", {
      available: () => formMounted.value && testOpen.value,
      disabled: () => jsonDisabledReason.value,
      busy: () => trialBusy.value,
      onSettled: (result) => {
        jsonError.value = "";
        jsonResult.value = result;
        testTab.value = "json";
      },
      onError: (error) => {
        jsonError.value = error.message;
        testTab.value = "json";
      },
    });

    const markdownTrialRunning = testMarkdownOp.running;
    const jsonTrialRunning = testJsonOp.running;
    const markdownTrialDisabled = computed(() => trialDisabled.value || trialBusy.value);
    const jsonTrialDisabled = computed(() => trialDisabled.value || trialBusy.value || !isDraftPublished.value);

    function resetTrialResults() {
      markdownResult.value = null;
      jsonResult.value = null;
      markdownMode.value = "preview";
      markdownError.value = "";
      jsonError.value = "";
    }

    watch(selectedKey, (next, prev) => {
      resetTrialResults();
      if (next !== prev) {
        invalidateExplainState();
        if (state.value.activeSegmentId != null) {
          instance.state.set("activeSegmentId", null);
        }
      }
    });

    function parameterLabel(parameter) {
      return parameter.type ? `${parameter.name} (${parameter.type})` : parameter.name;
    }

    function bindingLabel(row, index) {
      const name = row?.name ? String(row.name).trim() : "";
      return name ? t("metricViews.testBinding", { name }) : t("metricViews.testBindingUnnamed", { index: index + 1 });
    }

    function openTest() {
      clearExplicitTestDraft();
      resetTrialResults();
      instance.state.setState({
        testOpen: true,
        testSource: "explicit",
        testTab: "markdown",
        testParameters: defaultExplicitParams(),
      });
    }

    function runMarkdownTest() {
      if (markdownTrialDisabled.value) return;
      markdownError.value = "";
      void testMarkdownOp.run();
    }

    function runJsonTest() {
      if (jsonTrialDisabled.value) return;
      jsonError.value = "";
      void testJsonOp.run();
    }

    return {
      tabs: TABS,
      activeTab,
      selectedKey,
      isCreateMode,
      recordStatus,
      headerError,
      detailReady,
      formMounted,
      detailDraft,
      canExplainDraft,
      draftExplanationReady,
      explainDraftRunning,
      explainDraftError,
      runExplainDraft,
      createTitle,
      hasFunctionDraft,
      parameterDefs,
      bindingRows,
      goBack,
      onSaved,
      onDiscarded,
      onRemoveDone,
      testOpen,
      dialogOpen,
      testSource,
      testTab,
      testValues,
      testErrors,
      isDraftPublished,
      markdownResult,
      markdownMode,
      markdownText,
      jsonResult,
      markdownError,
      jsonError,
      markdownTrialRunning,
      jsonTrialRunning,
      markdownTrialDisabled,
      jsonTrialDisabled,
      bindingSourceValue,
      parameterLabel,
      bindingLabel,
      openTest,
      onParamInput,
      runMarkdownTest,
      runJsonTest,
      refresh: () => instance.refreshObjects(),
    };
  },
});
