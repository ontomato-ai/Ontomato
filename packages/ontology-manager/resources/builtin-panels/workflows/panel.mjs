import { computed, nextTick } from "vue";
import {
  mountPanel,
  usePanelBack,
  usePanelContext,
  usePanelOutput,
} from "@ontomato/sdk/panel";

const WORKFLOW_SCENARIOS = [
  scenario("one", "单人承办", "api", "一个步骤固定生成一个工作项，由一个明确主体完成。", "产生 1 个 assigned WorkItem，决定后 Run 完成。", ["one", "single", "preset"], ["HR 核对"], "workflow-api.e2e.test.ts:57"),
  scenario("pool", "角色池领取", "api", "一个步骤只生成一个可领取工作项，同角色成员先到先得。", "初始 actor 为空；领取后固定到领取人，只能决定一次。", ["pool", "single", "claim"], ["角色池待领取", "领取人办理"], "workflow-api.e2e.test.ts:88"),
  scenario("all", "全体逐人任务", "api", "按角色成员展开，每位员工都有一份独立工作项，最后 all join。", "生成 N 个工作项；所有人完成后节点才完成。", ["all", "actors", "perActor"], ["员工甲", "员工乙", "全员汇合"], "workflow-api.e2e.test.ts:112"),
  scenario("per-item-outcome", "员工核对与 HR 验收", "api", "员工按记录逐项核对，HR 按产出逐项验收，只有被退回的产出进入返工。", "员工项、HR 项、返工项分别保持 itemKey/outcomeKey 身份。", ["perItem", "perOutcome", "rejected", "rework"], ["员工核对", "HR 逐项验收", "退回员工返工"], "workflow-api.e2e.test.ts:134"),
  scenario("fixed-trigger", "Trigger 固定步骤", "api", "Trigger 启动后的 service step 使用 Trigger.executor，然后进入人工确认。", "Action 以 requester/Trigger.executor 执行，而不是系统服务账号。", ["triggerExecutor", "service", "human"], ["固定同步", "HR 确认"], "workflow-api.e2e.test.ts:194"),
  scenario("selectors", "规则与 Agent 选人", "api", "rule 和 Agent selector 只决定承办人，实际 WorkItem 仍由人选执行。", "候选范围不被 selector 绕过，最终决定人来自候选集。", ["selector.rule", "selector.agent", "human"], ["规则选人", "Agent 选人", "人工决定"], "workflow-api.e2e.test.ts:226"),
  scenario("agent-performer", "Agent 真正执行工作项", "api", "performer=agent，Agent 完成工作项并把 JSON 输出传给下游。", "Agent Run 成功，WorkItem/Artifact 写回，下游人工项继续。", ["agent", "performer", "json"], ["Agent 起草", "HR 发布"], "workflow-api.e2e.test.ts:262"),
  scenario("scheduled-agent", "定时 Agent 扫描待办", "api", "定时 Trigger 的首节点由 Agent 以 Trigger.executor 身份执行。", "Agent 收到 Trigger 执行身份，完成后 Run 正常结束。", ["schedule", "triggerExecutor", "agent"], ["定时 Trigger", "Agent 扫描", "完成"], "workflow-api.e2e.test.ts:305"),
  scenario("agent-proxy", "Agent 代理并恢复会话", "api", "Agent 代表业务主体执行；需要补充信息时保存 Session，回答后恢复同一 Session。", "WorkItem 进入 waiting_input；回答后使用同一 Session 继续并完成。", ["agent", "actor", "waiting_input", "session resume"], ["业务主体", "Agent 提问", "主体回答", "Agent 完成"], "workflow-api.e2e.test.ts:335"),
  scenario("quorum", "法定人数提前完成", "api", "多名董事各自有工作项，达到 quorum 后提前完成并取消剩余项。", "第 2 个同意达到阈值，第 3 个工作项自动 cancelled。", ["quorum", "actors", "cancel remainder"], ["董事甲", "董事乙", "董事丙（取消）"], "workflow-api.e2e.test.ts:378"),
  scenario("agent-mailbox", "AgentMailbox 拉取式工作", "api", "不启动 Workflow Run，外部待办直接进入 AgentMailbox，由 Agent 拉取执行。", "pending → waiting_input → completed，保留 executeAs/onBehalfOf。", ["mailbox", "queue", "waiting_input"], ["Queue 事件", "Mailbox 待办", "Agent 执行", "人工回答"], "workflow-api.e2e.test.ts:399"),
  scenario("cancel-run", "取消等待中的 Run", "api", "人工取消 Workflow Run，级联关闭 NodeInstance 和 WorkItem。", "Run、节点、工作项全部 cancelled，取消幂等。", ["cancel", "workflow run"], ["等待人工", "后台取消", "级联关闭"], "workflow-api.e2e.test.ts:430"),
  scenario("cancel-agent", "取消 Agent 与 Mailbox", "api", "等待输入的 Agent 执行、AgentMailbox 均可后台取消；失败的 Mailbox 可显式重试。", "远端执行请求 cancelled；重试创建新 attempt 并重新进入 pending。", ["cancel", "agent", "mailbox retry"], ["Agent 等待输入", "取消", "Mailbox 重试"], "workflow-api.e2e.test.ts:451"),
  scenario("any", "任一响应即可", "api", "同一节点为多人生成工作项，任意一个完成即可结束节点。", "首个响应后其余工作项 cancelled。", ["any", "actors", "cancel remainder"], ["值班甲", "值班乙（取消）"], "workflow-api.e2e.test.ts:493"),
  scenario("parallel-join", "固定并行与全部汇合", "api", "一个节点完成后并行进入法务和财务，两个分支都完成后才进入最终审批。", "单分支完成不触发 final；两分支都完成后 all join 才触发。", ["parallel", "all join"], ["开案", "法务复核", "财务复核", "最终审批"], "workflow-api.e2e.test.ts:513"),
  scenario("guard", "声明式条件路由", "api", "Transition guard 按 JSON Pointer 判断输出；未命中走 default，priority 决定命中顺序。", "高优先级命中分支执行，低优先级分支不产生 WorkItem。", ["guard", "default", "priority"], ["路由", "返工分支", "默认审批"], "workflow-api.e2e.test.ts:567"),
  scenario("timer", "Timer Wait 恢复", "api", "wait:timer 节点不生成工作项，持久化 wakeAt 后由 WaitWorker 到期恢复。", "Run 先停在 timer，到期后创建下游人工项。", ["wait:timer", "wakeAt", "worker"], ["进入等待", "到期唤醒", "人工确认"], "workflow-api.e2e.test.ts:636"),
  scenario("queue", "Queue 事件启动 Workflow", "local", "队列事件通过 Trigger activation 启动 Workflow，事件 payload 进入 variables.event。", "事件幂等键只启动一次，service 节点以 Trigger.executor 执行。", ["queue", "workflow activation", "event"], ["Queue 事件", "Trigger", "Workflow", "人工确认"], "univ-local-workflow-e2e.ts", {
    nodes: [{ id: "queue", label: "Queue" }, { id: "trigger", label: "Trigger" }, { id: "workflow", label: "Workflow" }],
    transitions: [{ from: "queue", to: "trigger" }, { from: "trigger", to: "workflow" }],
  }),
  scenario("http", "HTTP 事件启动 Workflow", "local", "外部事件通过 httpService 来源投递，与 Queue 共用 canonical activation。", "HTTP 事件启动同构 Workflow 并完成。", ["httpService", "workflow activation"], ["HTTP 事件", "Trigger", "Workflow"], "univ-local-workflow-e2e.ts"),
  scenario("queue-order", "Queue 分区保序", "local", "同一 orderingKey 的事件串行，前一条 Run 终态后后一条才开始。", "第一条等待人工时第二条不启动；第一条完成后第二条启动。", ["queue", "orderingKey", "serial"], ["staff01 事件 1", "等待终态", "staff01 事件 2"], "univ-local-workflow-e2e.ts"),
  scenario("queue-concurrency", "Queue 并发上限", "local", "不同 orderingKey 可以并行，但 Trigger 级 maxConcurrency 限制在途数量。", "maxConcurrency=1 时第二个分区事件等待第一个完成。", ["queue", "maxConcurrency", "partitions"], ["staff01", "staff02（等待）", "释放名额"], "univ-local-workflow-e2e.ts"),
  scenario("trigger-control", "Trigger Run 取消与 Replay", "local", "后台取消 Trigger Run 会先取消下游 Workflow，再原子关闭 wrapper；失败 Run 可显式 replay。", "取消后下游 Run cancelled；replay 使用新幂等键和冻结定义重新调度。", ["trigger", "cancel", "replay"], ["Trigger Run", "Workflow Run", "取消", "Replay"], "univ-local-workflow-e2e.ts"),
  scenario("mailbox-trigger", "AgentMailbox Trigger", "local", "Queue Trigger 不启动 Workflow，而是创建 AgentMailbox item；并发额度持有到 Mailbox 终态。", "Mailbox 保留 sourceKind/sourceRef；失败或取消后可重试。", ["queue", "agentMailbox", "retry"], ["Queue 事件", "AgentMailbox", "Agent", "终态"], "univ-local-workflow-e2e.ts"),
  scenario("real-agent", "真实 Agent 模型链路", "local", "E2E 自动选择启用且模型可用的流程 Agent，实际调用模型完成工作项。", "Runtime 正常启动、模型完成 JSON 输出、HR 后续确认并完成。", ["real model", "agent", "runtime"], ["Workflow", "Agent Runtime", "模型输出", "HR 确认"], "univ-local-workflow-e2e.ts"),
];

function scenario(id, title, kind, description, assertion, dimensions, path, source, graph = null) {
  return {
    id,
    title,
    kind,
    description,
    assertion,
    dimensions,
    path,
    source,
    graph: graph ?? chainGraph(path),
    detail: { assertion, dimensions, path, source },
  };
}

function chainGraph(path) {
  const nodes = path.map((label, index) => ({ id: `step-${index + 1}`, label }));
  const transitions = nodes.slice(1).map((node, index) => ({
    from: nodes[index].id,
    to: node.id,
    outcome: "completed",
  }));
  return { nodes, transitions };
}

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
    const selectedScenarioId = computed(() => state.value.selectedScenario ?? "");
    const selectedScenario = computed(() => WORKFLOW_SCENARIOS.find(item => item.id === selectedScenarioId.value) ?? null);

    const viewLabel = usePanelOutput("viewForm", "label");
    const viewDialogTitle = computed(() =>
      viewLabel.value ? t("view.titleNamed", { name: viewLabel.value }) : t("view.title"),
    );
    const grantsDialogTitle = computed(() => {
      const ref = inspectingGrants.value;
      const name = ref?.primaryKey ? instance.objectName("platform:Workflow", ref.primaryKey) : null;
      return name ? t("grants.titleNamed", { name }) : t("grants.title");
    });

    const tabModel = computed({
      get: () => state.value.tab === "scenarios" ? "scenarios" : "workflows",
      set: value => instance.state.set("tab", value === "scenarios" ? "scenarios" : "workflows"),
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

    const scenarioGraphNodes = computed(() => {
      const graph = selectedScenario.value?.graph;
      return graph ? presetLayout(graph.nodes ?? [], graph.transitions ?? [], graph.startNode ?? null) : [];
    });
    const scenarioGraphEdges = computed(() => edgeList(selectedScenario.value?.graph?.transitions ?? []));
    const scenarioGraphLines = computed(() => placedLines(scenarioGraphNodes.value, scenarioGraphEdges.value));
    const scenarioGraphBounds = computed(() => graphDimensions(scenarioGraphNodes.value));
    const scenarioGraphWidth = computed(() => scenarioGraphBounds.value.width);
    const scenarioGraphHeight = computed(() => scenarioGraphBounds.value.height);
    const scenarioDialogOpen = computed({
      get: () => Boolean(selectedScenario.value),
      set: open => {
        if (!open) instance.state.set("selectedScenario", null);
      },
    });

    function selectGraphNode(id) {
      instance.state.set("selectedGraphNode", id || null);
    }

    function closeNode() {
      instance.state.set("selectedGraphNode", null);
    }

    function openScenario(item) {
      instance.state.set("selectedScenario", item.id);
    }

    function closeScenario() {
      instance.state.set("selectedScenario", null);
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
    usePanelBack(() => Boolean(selectedScenario.value), closeScenario, { pushHistory: false });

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
      tabModel,
      scenarios: WORKFLOW_SCENARIOS,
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
      selectedScenario,
      scenarioGraphNodes,
      scenarioGraphEdges,
      scenarioGraphLines,
      scenarioGraphWidth,
      scenarioGraphHeight,
      scenarioDialogOpen,
      openScenario,
      closeScenario,
      pretty: value => JSON.stringify(value, null, 2),
    };
  },
});
