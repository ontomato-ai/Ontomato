import { computed, nextTick } from "vue";
import {
  mountPanel,
  usePanelBack,
  usePanelContext,
  usePanelOutput,
} from "@ontomato/sdk/panel";

const NODE_WIDTH = 136;
const COLUMN_GAP = 20;
const LEVEL_GAP = 92;

function presetLayout(nodes, transitions, startNode = null) {
  if (!nodes.length) return [];
  const ids = nodes.map(node => node.id);
  const nodeOrder = new Map(ids.map((id, index) => [id, index]));
  const levels = new Map();
  if (startNode && ids.includes(startNode)) levels.set(startNode, 0);
  for (let pass = 0; pass <= nodes.length; pass += 1) {
    let changed = false;
    for (const edge of transitions) {
      if (!ids.includes(edge.from) || !ids.includes(edge.to)) continue;
      if ((nodeOrder.get(edge.from) ?? 0) >= (nodeOrder.get(edge.to) ?? 0)) continue;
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
  const rows = new Map();
  const rowCounts = new Map();
  for (const node of nodes) {
    const level = levels.get(node.id) ?? 0;
    const row = rowByLevel.get(level) ?? 0;
    rowByLevel.set(level, row + 1);
    rowCounts.set(level, row + 1);
    rows.set(node.id, row);
  }
  const maxRows = Math.max(1, ...rowCounts.values());
  const levelWidth = NODE_WIDTH + COLUMN_GAP;
  return nodes.map(node => {
    const level = levels.get(node.id) ?? 0;
    const row = rows.get(node.id) ?? 0;
    const centeredOffset = ((maxRows - (rowCounts.get(level) ?? 1)) * levelWidth) / 2;
    return {
      ...node,
      x: 24 + centeredOffset + row * levelWidth,
      y: 24 + level * LEVEL_GAP,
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
      outcome: edge.outcome ?? "completed",
      guard: edge.guard ?? null,
      isDefault: edge.isDefault === true,
      priority: edge.priority ?? 0,
      raw: edge,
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
    const x1 = source.x + NODE_WIDTH / 2;
    const y1 = source.y + 58;
    const x2 = target.x + NODE_WIDTH / 2;
    const y2 = target.y;
    const bend = Math.max(28, Math.abs(y2 - y1) * 0.42);
    return [{
      ...edge,
      x1,
      y1,
      x2,
      y2,
      path: `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2,
    }];
  });
}

function graphDimensions(nodes) {
  return {
    width: Math.max(320, ...nodes.map(node => node.x + NODE_WIDTH + 24)),
    height: Math.max(180, ...nodes.map(node => node.y + 82)),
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
    const selectedEdgeId = computed(() => state.value.selectedGraphEdge ?? "");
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
      instance.state.setState({
        workflowGraph: null,
        graphLoading: true,
        graphError: "",
        selectedGraphNode: null,
        selectedGraphEdge: null,
      });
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
        selectedGraphEdge: null,
      });
      await loadWorkflowGraph(ref);
    }

    function closeView() {
      instance.state.setState({
        viewing: null,
        workflowGraph: null,
        selectedGraphNode: null,
        selectedGraphEdge: null,
        graphError: "",
      });
    }

    const graphNodes = computed(() => {
      const graph = workflowGraph.value;
      return graph ? presetLayout(graph.nodes, graph.transitions, graph.startNode) : [];
    });
    const graphEdges = computed(() => workflowGraph.value ? edgeList(workflowGraph.value.transitions) : []);
    const graphLines = computed(() =>
      placedLines(graphNodes.value, graphEdges.value).map(line => ({
        ...line,
        label: edgeLabel(line),
      })));
    const graphBounds = computed(() => graphDimensions(graphNodes.value));
    const graphWidth = computed(() => graphBounds.value.width);
    const graphHeight = computed(() => graphBounds.value.height);
    const selectedNode = computed(() => workflowGraph.value?.nodes.find(node => node.id === selectedNodeId.value) ?? null);
    const selectedEdge = computed(() => graphLines.value.find(edge => edge.id === selectedEdgeId.value) ?? null);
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
    const selectedEdgeFields = computed(() => {
      const edge = selectedEdge.value;
      if (!edge) return [];
      return [
        { label: t("edge.from"), value: edge.source },
        { label: t("edge.to"), value: edge.target },
        { label: t("edge.outcome"), value: t(`edge.${edge.outcome}`) },
        { label: t("edge.priority"), value: String(edge.priority) },
        { label: t("edge.isDefault"), value: edge.isDefault ? t("edge.yes") : t("edge.no") },
        { label: t("edge.guard"), value: valueText(edge.guard) },
      ];
    });

    function edgeLabel(edge) {
      const outcome = t(`edge.${edge.outcome}`);
      if (edge.guard) return `${outcome} · ${t("edge.condition")}`;
      if (edge.outcome !== "completed") return outcome;
      if (edge.isDefault) return t("edge.default");
      return "";
    }

    function selectGraphNode(id) {
      instance.state.set("selectedGraphNode", id || null);
    }

    function closeNode() {
      instance.state.set("selectedGraphNode", null);
    }

    function selectEdge(edge) {
      instance.state.set("selectedGraphEdge", edge.id);
    }

    const edgeDialogOpen = computed({
      get: () => Boolean(selectedEdge.value),
      set: open => {
        if (!open) instance.state.set("selectedGraphEdge", null);
      },
    });

    function closeEdge() {
      instance.state.set("selectedGraphEdge", null);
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
    usePanelBack(() => Boolean(selectedEdge.value), closeEdge, { pushHistory: false });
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
      selectedEdge,
      selectedEdgeFields,
      edgeDialogOpen,
      selectEdge,
      closeEdge,
      closeNode,
      pretty: value => JSON.stringify(value, null, 2),
    };
  },
});
