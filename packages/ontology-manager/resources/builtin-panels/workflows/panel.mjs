import { computed, nextTick } from "vue";
import {
  mountPanel,
  usePanelBack,
  usePanelContext,
  usePanelOutput,
} from "@ontomato/sdk/panel";

function presetLayout(nodes, transitions, startNode = null) {
  if (!nodes.length) return [];
  const ids = nodes.map(node => node.id);
  const levels = new Map();
  if (startNode && ids.includes(startNode)) levels.set(startNode, 0);
  for (let pass = 0; pass <= nodes.length; pass += 1) {
    let changed = false;
    for (const edge of transitions) {
      if (!ids.includes(edge.from) || !ids.includes(edge.to)) continue;
      const sourceLevel = levels.get(edge.from);
      if (sourceLevel === undefined) continue;
      const next = sourceLevel + 1;
      if ((levels.get(edge.to) ?? -1) < next) {
        levels.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  let freeLevel = Math.max(-1, ...levels.values()) + 1;
  for (const id of ids) {
    if (!levels.has(id)) levels.set(id, freeLevel++);
  }
  const rowByLevel = new Map();
  return nodes.map(node => {
    const level = levels.get(node.id) ?? 0;
    const row = rowByLevel.get(level) ?? 0;
    rowByLevel.set(level, row + 1);
    return {
      ...node,
      x: 24 + level * 210,
      y: 24 + row * 76,
      tone: node.tone ?? (node.id === startNode ? "accent" : "default"),
    };
  });
}

function normalizeGraph(raw) {
  const field = raw?.fields?.graph ?? raw?.graph ?? raw;
  const graph = field?.kind === "json" ? field.value : field;
  return {
    ...graph,
    schema: graph?.schema ?? null,
    startNode: graph?.startNode ?? null,
    nodes: Array.isArray(graph?.nodes) ? graph.nodes : [],
    transitions: Array.isArray(graph?.transitions)
      ? graph.transitions
      : Array.isArray(graph?.edges) ? graph.edges : [],
  };
}

function edgeList(transitions) {
  return transitions.flatMap((edge, index) => {
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") return [];
    return [{
      id: `${edge.from}:${edge.to}:${edge.outcome ?? "completed"}:${index}`,
      source: edge.from,
      target: edge.to,
      tone: edge.isDefault ? "neighbor" : edge.guard ? "accent" : "default",
    }];
  });
}

function placedLines(nodes, edges) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  return edges.flatMap(edge => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (!source || !target) return [];
    return [{
      ...edge,
      x1: source.x + 82,
      y1: source.y + 26,
      x2: target.x + 82,
      y2: target.y + 26,
    }];
  });
}

function graphDimensions(nodes) {
  return {
    width: Math.max(320, ...nodes.map(node => node.x + 190)),
    height: Math.max(180, ...nodes.map(node => node.y + 92)),
  };
}

function nodeTitle(node) {
  return String(node?.name ?? node?.id ?? "—");
}

function actorSummary(actor) {
  if (!actor) return "—";
  const expansion = actor.expansion?.kind ?? "none";
  const eligible = actor.eligible?.kind ?? "any";
  const role = actor.eligible?.roleCode ? `:${actor.eligible.roleCode}` : "";
  return `${expansion} · ${actor.multiplicity ?? "single"} · ${eligible}${role} · ${actor.dispatch ?? "assign"}`;
}

function valueText(value) {
  if (value === null || value === undefined || value === "") return "—";
  return typeof value === "string" ? value : JSON.stringify(value);
}

await mountPanel({
  setup() {
    const panel = usePanelContext();
    const { instance, t } = panel;
    const state = instance.state.values;

    const viewing = computed(() => state.value.viewing ?? null);
    const viewingKey = computed(() => viewing.value?.primaryKey ?? "");
    const inspectingGrants = computed(() => state.value.inspectingGrants ?? null);
    const inspectingGrantsKey = computed(() => inspectingGrants.value?.primaryKey ?? "");
    const workflowGraph = computed(() => state.value.workflowGraph ?? null);
    const graphLoading = computed(() => state.value.graphLoading === true);
    const graphError = computed(() => state.value.graphError || "");
    const selectedNodeId = computed(() => state.value.selectedGraphNode ?? "");
    const viewLabel = usePanelOutput("viewForm", "label");
    const viewDialogTitle = computed(() =>
      viewLabel.value ? t("view.titleNamed", { name: viewLabel.value }) : t("view.title"),
    );
    const grantsDialogTitle = computed(() => {
      const ref = inspectingGrants.value;
      const name = ref?.primaryKey ? instance.objectName("platform:Workflow", ref.primaryKey) : null;
      return name ? t("grants.titleNamed", { name }) : t("grants.title");
    });

    function readGrantGroup(member) {
      const status = usePanelOutput(member, "status");
      const loadedCount = usePanelOutput(member, "loadedCount");
      return computed(() => {
        const currentStatus = status.value;
        const count = typeof loadedCount.value === "number" ? loadedCount.value : 0;
        const loading = currentStatus === null || currentStatus === "awaiting" || currentStatus === "loading";
        const error = currentStatus === "error" || currentStatus === "forbidden";
        return { count, loading, error };
      });
    }

    const grantGroups = {
      caseScoped: readGrantGroup("grantCaseScopedSteps"),
      inForce: readGrantGroup("grantInForce"),
      superseded: readGrantGroup("grantSuperseded"),
      direct: readGrantGroup("grantDirect"),
    };

    const grantStates = computed(() => ({
      caseScoped: grantGroups.caseScoped.value,
      inForce: grantGroups.inForce.value,
      superseded: grantGroups.superseded.value,
      direct: grantGroups.direct.value,
    }));
    const grantsLoading = computed(() =>
      grantStates.value.caseScoped.loading
      || grantStates.value.inForce.loading
      || grantStates.value.superseded.loading
      || grantStates.value.direct.loading);
    const grantsError = computed(() =>
      grantStates.value.caseScoped.error
      || grantStates.value.inForce.error
      || grantStates.value.superseded.error
      || grantStates.value.direct.error);
    const grantsHasWorkflowAuthority = computed(() =>
      grantStates.value.caseScoped.count > 0
      || grantStates.value.inForce.count > 0
      || grantStates.value.superseded.count > 0);
    const grantsEmpty = computed(() => !grantsLoading.value && !grantsError.value && !grantsHasWorkflowAuthority.value);

    async function loadWorkflowGraph(ref) {
      instance.state.setState({ workflowGraph: null, graphLoading: true, graphError: "", selectedGraphNode: null });
      try {
        await nextTick();
        const context = await instance.memberContext("graphSource");
        const answer = await context.data.read("record", {}, { primaryKey: ref.primaryKey });
        if (answer.status !== "ready") {
          instance.state.setState({
            graphLoading: false,
            graphError: answer.status === "forbidden" ? t("graph.unavailable") : answer.message || t("graph.unavailable"),
          });
          return;
        }
        instance.state.setState({ workflowGraph: normalizeGraph(answer.value), graphLoading: false, graphError: "" });
      } catch (error) {
        instance.state.setState({
          graphLoading: false,
          graphError: error instanceof Error ? error.message : t("graph.unavailable"),
        });
      }
    }

    async function openView(ref) {
      if (!ref?.primaryKey) return;
      instance.state.setState({
        viewing: ref,
        inspectingGrants: null,
        selectedScenario: null,
        selectedGraphNode: null,
      });
      await loadWorkflowGraph(ref);
    }

    function closeView() {
      instance.state.setState({ viewing: null, workflowGraph: null, selectedGraphNode: null, graphError: "" });
    }

    const graphNodes = computed(() => {
      const graph = workflowGraph.value;
      return graph ? presetLayout(graph.nodes, graph.transitions, graph.startNode) : [];
    });
    const graphEdges = computed(() => workflowGraph.value ? edgeList(workflowGraph.value.transitions) : []);
    const graphLines = computed(() => placedLines(graphNodes.value, graphEdges.value));
    const graphBounds = computed(() => graphDimensions(graphNodes.value));
    const graphWidth = computed(() => graphBounds.value.width);
    const graphHeight = computed(() => graphBounds.value.height);
    const selectedNode = computed(() => workflowGraph.value?.nodes.find(node => node.id === selectedNodeId.value) ?? null);
    const nodeDialogOpen = computed({
      get: () => Boolean(selectedNode.value),
      set: open => {
        if (!open) instance.state.set("selectedGraphNode", null);
      },
    });
    const selectedNodeFields = computed(() => {
      const node = selectedNode.value;
      if (!node) return [];
      return [
        { label: t("node.kind"), value: valueText(node.kind) },
        { label: t("node.performer"), value: valueText(node.performer) },
        { label: t("node.capability"), value: valueText(node.capability) },
        { label: t("node.actor"), value: actorSummary(node.actor) },
        { label: t("node.completion"), value: valueText(node.completionPolicy) },
        { label: t("node.invocation"), value: valueText(node.invocationMode ?? node.startPolicy) },
        { label: t("node.identity"), value: valueText(node.executionIdentity) },
        { label: t("node.input"), value: valueText(node.input) },
        { label: t("node.agent"), value: valueText(node.agent) },
        { label: t("node.wait"), value: valueText(node.wait) },
      ];
    });

    function selectGraphNode(id) {
      instance.state.set("selectedGraphNode", id || null);
    }

    function closeNode() {
      instance.state.set("selectedGraphNode", null);
    }

    function openGrants(ref) {
      if (!ref?.primaryKey) return;
      instance.state.setState({ inspectingGrants: ref, viewing: null, selectedScenario: null });
    }

    function closeGrants() {
      instance.state.set("inspectingGrants", null);
    }

    usePanelBack(() => Boolean(viewing.value), closeView, { pushHistory: false });
    usePanelBack(() => Boolean(selectedNode.value), closeNode, { pushHistory: false });
    usePanelBack(() => Boolean(inspectingGrants.value), closeGrants, { pushHistory: false });

    const viewDialogOpen = computed({
      get: () => Boolean(viewing.value),
      set: open => {
        if (!open) closeView();
      },
    });
    const grantsDialogOpen = computed({
      get: () => Boolean(inspectingGrants.value),
      set: open => {
        if (!open) closeGrants();
      },
    });

    function onRowAction({ id, ref }) {
      if (id === "view") void openView(ref);
    }

    return {
      t,
      refreshing: instance.refreshing,
      viewingKey,
      viewDialogOpen,
      viewDialogTitle,
      inspectingGrantsKey,
      grantsDialogOpen,
      grantsDialogTitle,
      grantStates,
      grantsLoading,
      grantsError,
      grantsHasWorkflowAuthority,
      grantsEmpty,
      closeView,
      openGrants,
      closeGrants,
      onRowAction,
      refresh: () => instance.refreshObjects(),
      workflowGraph,
      graphNodes,
      graphEdges,
      graphLines,
      graphWidth,
      graphHeight,
      graphLoading,
      graphError,
      selectedNodeId,
      selectedNode,
      selectedNodeFields,
      nodeDialogOpen,
      nodeLabel: nodeTitle,
      selectGraphNode,
      closeNode,
      pretty: value => JSON.stringify(value, null, 2),
    };
  },
});
