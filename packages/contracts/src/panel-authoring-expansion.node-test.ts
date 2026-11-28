import assert from "node:assert/strict";
import { test } from "node:test";
import { agentArtifactTargetSchema, agentRunCompleteSchema } from "./agent-host";
import { appsSdkComponentCatalogEntrySchema } from "./apps-sdk";
import { bindPanelAuthoringChart, expandPanelAuthoringMember, panelAuthoringMemberSchema, panelManifestSchema } from "./panel-check";
import { panelOperationDeclarationSchema } from "./panel-operations";
import { declaredCustomerFormSaveName, hasDeclaredPlatformFormSave } from "./panel-projection";
import { dashboardCardPrimaryKey } from "./dashboard";
import { ATTRIBUTE, OBJECT_TYPE, CREATE_TRIGGER, DASHBOARD_CARD, customerOntologyReads, platformObjectTypes } from "./platform-object-types";
import { platformTypeTableEntrySchema } from "./platform-type-table";
import { productProjectionInputSchema } from "./product-panels";

const type = "platform:BusinessKnowledge";
const selected = { kind: "object", objectType: type };
const search = { kind: "scalar", type: "string" };
const buildComponent = (name: string, fields: object) => appsSdkComponentCatalogEntrySchema.parse({
  componentId: name, module: "@ontomato/sdk/base", exportName: name, role: "control", meaning: name,
  ports: { props: [], slots: [], events: [{ name: "navigate", type: "PanelObjectRef", description: "" }] }, ...fields,
});
const components = [
  buildComponent("ObjectList", {
    data: { rows: { results: ["panelRecordQuery"], required: true, runtimeParams: ["cursor", "size"] } },
    outputs: { selected: { kind: "object", objectType: "@binding" }, search },
  }),
  buildComponent("OperationButton", {
    data: {}, config: [{ name: "operation", type: "string", description: "The local operation name.", required: true }],
  }),
  buildComponent("ObjectForm", {
    data: {
      form: { results: ["panelFormDescription"], required: false },
      createForm: { results: ["panelFormDescription"], required: false },
    },
  }),
];
const approve = panelOperationDeclarationSchema.parse({
  id: "knowledge.approve", kind: "action", effect: "write", batch: true,
  target: { source: "input", input: "knowledge" }, inputSchema: { type: "object" },
});
const save = panelOperationDeclarationSchema.parse({
  id: "platform:BusinessKnowledge.save", kind: "form.save", effect: "write", batch: false,
  target: { source: "draft" }, inputSchema: { type: "object" },
});
const typeTable = { objectTypes: {
  [type]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[type].reads, operations: [approve, save] }),
} };
const state = panelManifestSchema.parse({
  state: {
    selected: { type: selected }, search: { type: search },
    other: { type: { kind: "object", objectType: "org" } },
  },
  members: {},
}).state;

const expand = (key: string, source: unknown, table: Parameters<typeof expandPanelAuthoringMember>[2]["typeTable"] = typeTable) => {
  const member = panelAuthoringMemberSchema.parse(source);
  assert("component" in member);
  return expandPanelAuthoringMember(key, member, { typeTable: table, components, state });
};

test("short reads bind declared input parameters and resolve typed SDK outputs", () => {
  const { projection, placement } = expand("list", {
    component: "ObjectList", type, data: { rows: "query" }, state: { selected: "selected", search: "search" },
  });
  assert.deepEqual(projection.data.rows, {
    source: { type: { kind: "PlatformObjectType", id: type } }, read: "query", params: { search: { input: "search" } },
  });
  assert.deepEqual(projection.inputs, { search });
  assert.deepEqual(projection.outputs, { selected, search });
  assert.deepEqual(placement, {
    inputs: { search: { state: "search" } },
    outputs: { selected: { state: "selected" }, search: { state: "search" } },
  });
});

test("short members bind object identity fields to read parameters and scalar ports", () => {
  const component = buildComponent("AttributeList", {
    data: { rows: { results: ["panelRecordList"], required: true } },
    inputs: { title: search },
  });
  const table = { objectTypes: { [ATTRIBUTE]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[ATTRIBUTE].reads }) } };
  const fields = panelManifestSchema.parse({
    state: { selectedNode: { type: { kind: "object", objectType: OBJECT_TYPE } }, search: { type: search } },
    members: {},
  }).state;
  const expandList = (source: string) => {
    const member = panelAuthoringMemberSchema.parse({
      component: "AttributeList", type: ATTRIBUTE,
      data: { rows: { read: "list", params: { className: { state: source, field: "primaryKey" } } } },
      inputs: { title: { state: "selectedNode", field: "objectType" } },
    });
    assert("component" in member);
    return expandPanelAuthoringMember("attributes", member, { typeTable: table, components: [component], state: fields });
  };
  const { projection, placement } = expandList("selectedNode");
  assert.deepEqual(placement.inputs?.className, { state: "selectedNode", field: "primaryKey" });
  assert.deepEqual(placement.inputs?.title, { state: "selectedNode", field: "objectType" });
  assert.deepEqual(projection.inputs.className, search);
  assert.deepEqual(projection.data.rows.params.className, { input: "className" });
  productProjectionInputSchema.parse({ ...projection, name: "Attributes", description: "", visibility: "domain" });
  assert.throws(() => expandList("search"), /data\.rows\.params\.className.*must be an object/);
});

test("explicit parameters take precedence over a same-named state binding", () => {
  const { projection, placement } = expand("list", {
    component: "@ontomato/sdk:ObjectList", type,
    data: { rows: { read: "query", params: { search: { literal: "exact" } } } },
    state: { search: "search" },
  });
  assert.deepEqual(projection.data.rows.params, { search: { literal: "exact" } });
  assert.deepEqual(projection.inputs, {});
  assert.deepEqual(placement, { outputs: { search: { state: "search" } } });
});

test("short operations take their target and local name from the owner declaration", () => {
  const { projection, placement } = expand("approve", {
    component: "OperationButton", operation: "knowledge.approve", target: "selected", config: { type: "primary" },
  });
  assert.deepEqual(projection.config, { type: "primary", operation: "approve" });
  assert.deepEqual(projection.operations, { approve: {
    operation: { kind: "PlatformOperation", id: "knowledge.approve" }, target: { input: "knowledge" },
  } });
  assert.deepEqual(placement, { inputs: { knowledge: { state: "selected" } } });
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...projection, name: "Approve", description: "", visibility: "domain",
  }));
});

test("short draft reads must name their form member and keep the binding on the placement", () => {
  const trial = panelOperationDeclarationSchema.parse({
    id: "metricViews.testExecute", kind: "action", effect: "read", batch: false,
    target: { source: "draft" }, inputSchema: { type: "object" },
  });
  const table = { objectTypes: { "platform:MetricView": { reads: undefined, operations: [trial] } } };
  const member = { component: "OperationButton", operation: trial.id };
  assert.throws(() => expand("trial", member, table), /Member 'trial', field 'draft'.*metricViews.testExecute/);
  const { projection, placement } = expand("trial", { ...member, draft: "metricEditor" }, table);
  assert.deepEqual(projection.operations, {
    testExecute: { operation: { kind: "PlatformOperation", id: trial.id } },
  });
  assert.deepEqual(placement, {
    readOperationInputs: { testExecute: { draft: { slot: "metricEditor" }, parameters: { fields: {} } } },
  });

  const parameters = { formField: { slot: "trialOptions", path: "/parameters" } };
  const bindingId = { state: "search" };
  const withParameters = expand("trial", { ...member, draft: "metricEditor", parameters, bindingId }, table);
  assert.deepEqual(withParameters.placement.readOperationInputs?.testExecute, {
    draft: { slot: "metricEditor" }, parameters, bindingId,
  });
  const writeWithDraft = expand("approve", {
    component: "OperationButton", operation: approve.id, target: "selected", draft: "metricEditor",
  });
  assert.deepEqual(writeWithDraft.placement.operationDrafts, { approve: { slot: "metricEditor" } });
  const nonDraftRead = panelOperationDeclarationSchema.parse({
    id: "knowledge.export", kind: "action", effect: "read", batch: false,
    target: { source: "none" }, inputSchema: { type: "object" },
  });
  assert.throws(() => expand("exporter", {
    component: "OperationButton", operation: nonDraftRead.id, draft: "metricEditor",
  }, { objectTypes: { [type]: { reads: undefined, operations: [nonDraftRead] } } }),
    /Member 'exporter', field 'draft'.*requires a write operation or a read operation that reads a form draft/);
  assert.throws(() => expand("approve", {
    component: "OperationButton", operation: approve.id, target: "selected", parameters,
  }), /Member 'approve', field 'parameters'.*requires an operation that reads a form draft/);

  const formWithDraftRead = expand("definition", {
    component: "ObjectForm",
    target: "selected",
    data: { form: "form" },
    operation: save.id,
    operations: {
      testExecute: { operation: trial.id, draft: "definition" },
    },
  }, { objectTypes: { [type]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[type].reads, operations: [save, trial] }) } });
  assert.deepEqual(formWithDraftRead.projection.operations?.testExecute, {
    operation: { kind: "PlatformOperation", id: trial.id },
  });
  assert.deepEqual(formWithDraftRead.placement.readOperationInputs?.testExecute, {
    draft: { slot: "definition" }, parameters: { fields: {} },
  });
});

test("short forms share the object input between the form read and save operation", () => {
  const { projection } = expand("form", {
    component: "ObjectForm", target: "selected", data: { form: "form", createForm: "createForm" }, operation: save.id,
  });
  assert.deepEqual(projection.data.form.source, { object: { input: "target" } });
  assert.deepEqual(projection.operations?.save.target, { input: "target" });
  assert.deepEqual(projection.data.createForm.source, { type: { kind: "PlatformObjectType", id: type } });
});

test("short authoring reports bad ports and ambiguous operations at the member's field", () => {
  assert.throws(() => expand("list", {
    component: "ObjectList", type, data: { rows: "query" }, state: { selected: "other" },
  }), /Member 'list', field 'state.selected'.*cannot receive component output/);
  assert.throws(() => expand("list", {
    component: "ObjectList", type, data: { rows: "query" }, state: { navigate: "selected" },
  }), /Member 'list', field 'state.navigate'.*registered read parameter/);
  assert.throws(() => expand("approve", {
    component: "OperationButton", operation: approve.id, target: "selected", config: { operation: "delete" },
  }), /Member 'approve', field 'config.operation'.*Expected 'approve'/);
  assert.throws(() => expand("approve", {
    component: "OperationButton", operation: approve.id,
  }, { objectTypes: { ...typeTable.objectTypes, org: { reads: undefined, operations: [approve] } } }),
  /Member 'approve', field 'operation'.*ambiguous/);
});

test("a required read parameter can come from the component's declared runtime values", () => {
  const owner = "platform:OntologyType";
  const table = { objectTypes: {
    [owner]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[owner].reads }),
  } };
  const member = panelAuthoringMemberSchema.parse({
    component: "Graph", type: owner, data: { neighborhood: "neighbors" },
  });
  assert("component" in member);
  const graph = (runtimeParams: string[]) => buildComponent("Graph", {
    data: { "*": { results: ["platform:OntologyGraph/Neighbors"], required: false, runtimeParams } },
  });
  assert.deepEqual(expandPanelAuthoringMember("graph", member, {
    state, typeTable: table, components: [graph(["node"])],
  }).projection.data.neighborhood.params, {});
  assert.throws(() => expandPanelAuthoringMember("graph", member, {
    state, typeTable: table, components: [graph([])],
  }), /Member 'graph', field 'data.neighborhood.params.node'.*Required/);
});

test("ObjectRelations specializes education state and resolves the customer relationship owner", () => {
  const selection = { kind: "object-union", objectTypes: ["Student", "Class", "Course"] };
  const start = { kind: "object", objectType: "Course" };
  const ids = { kind: "list", items: { kind: "scalar", type: "string" } };
  const refs = { kind: "list", items: { kind: "object", objectType: "SchoolRelationKind" } };
  const anyObject = { kind: "object", objectType: "@any" };
  const component = buildComponent("ObjectRelations", {
    data: { neighbors: { results: ["platform:Relationship/Neighbors"], required: true, runtimeParams: ["node"] } },
    inputs: { selected: anyObject, visibleRelationKinds: ids },
    outputs: { selected: anyObject, start: anyObject, visibleRelationKinds: ids },
  });
  const state = panelManifestSchema.parse({
    state: {
      selection: { type: selection }, start: { type: start },
      ids: { type: ids }, refs: { type: refs }, search: { type: search },
    },
    members: {},
  }).state;
  const options = { state, components: [component], typeTable: { objectTypes: {} } };
  function expand(relationship: string, filterState: string, selectionState = "selection") {
    const member = panelAuthoringMemberSchema.parse({
      component: "ObjectRelations",
      data: { neighbors: { read: "neighbors", type: relationship, params: { node: { state: selectionState } } } },
      state: { selected: selectionState, start: "start", visibleRelationKinds: filterState },
    });
    assert("component" in member);
    return expandPanelAuthoringMember("relations", member, options);
  }
  for (const [relationship, field, filterType] of [
    ["enrolledIn", "ids", ids], ["covers", "refs", refs],
  ] as const) {
    const { projection, placement } = expand(relationship, field);
    assert.deepEqual(projection.data.neighbors.source, { type: { kind: "Relationship", id: relationship } });
    assert.deepEqual(projection.inputs, { node: selection, selected: selection, visibleRelationKinds: filterType });
    assert.deepEqual(projection.outputs, { selected: selection, start, visibleRelationKinds: filterType });
    assert.deepEqual(placement.inputs?.visibleRelationKinds, { state: field });
    assert.deepEqual(placement.outputs?.visibleRelationKinds, { state: field });
  }
  assert.throws(() => expand("covers", "search"), /state.visibleRelationKinds.*list of strings or object references/);
});

test("a short conversation entry stores its target and prefill on an ordinary projection", () => {
  const component = buildComponent("ConversationEntry", { data: {} });
  const prefill = "Review this domain's business knowledge entries.";
  const member = panelAuthoringMemberSchema.parse({ component: "ConversationEntry", agent: "page-default", prefill });
  assert("component" in member);
  const { projection, placement } = expandPanelAuthoringMember("governance", member, {
    state, components: [component], typeTable,
  });
  assert.deepEqual(placement, {});
  assert.deepEqual(productProjectionInputSchema.parse({
    ...projection, name: "Governance", description: "", visibility: "domain",
  }), {
    name: "Governance", description: "", visibility: "domain",
    componentId: "@ontomato/sdk:ConversationEntry", inputs: {}, outputs: {}, data: {}, config: {},
    conversationEntry: { target: { kind: "page-default" }, prefill },
  });

  for (const agent of [{ kind: "id", id: "review-agent" }, { kind: "preset", agentKind: "knowledge-governance" }]) {
    const specified = panelAuthoringMemberSchema.parse({ component: "@ontomato/sdk:ConversationEntry", agent });
    assert("component" in specified);
    const expanded = expandPanelAuthoringMember("review", specified, { state, components: [component], typeTable });
    assert.deepEqual(expanded.projection.conversationEntry, { target: agent });
  }

  const instant = panelAuthoringMemberSchema.parse({
    component: "ConversationEntry",
    agent: "page-default",
    prefillKey: "panel.diagnosePrefill",
    submit: true,
    newSession: true,
  });
  assert("component" in instant);
  const instantExpanded = expandPanelAuthoringMember("diagnose", instant, { state, components: [component], typeTable });
  assert.deepEqual(instantExpanded.projection.conversationEntry, {
    target: { kind: "page-default" },
    prefillKey: "panel.diagnosePrefill",
    submit: true,
    newSession: true,
  });
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "AgentChat",
    agent: { kind: "preset", agentKind: "ops-diagnosis" },
    submit: true,
  }).success, false);
});

test("short graph ports resolve their individual datum owners and bind personal positions", () => {
  const nodeType = "platform:ObjectType";
  const edgeType = "platform:Relationship";
  const object = (objectType: string) => ({ kind: "object", objectType });
  const positions = { kind: "json" };
  const graph = buildComponent("RecordGraph", {
    data: {
      nodes: { results: ["panelRecordList"], required: true },
      edges: { results: ["panelRecordList"], required: false },
    },
    inputs: { positions },
    outputs: {
      positions,
      selectedNode: object("@data:nodes"),
      selectedEdge: object("@data:edges"),
      checked: { kind: "list", items: object("@data:nodes") },
    },
  });
  const table = { objectTypes: Object.fromEntries([nodeType, edgeType].map(id => [
    id, platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[id].reads }),
  ])) };
  const member = panelAuthoringMemberSchema.parse({
    component: "RecordGraph",
    data: { nodes: { type: nodeType, read: "list" }, edges: { type: edgeType, read: "list" } },
    state: { selectedNode: "node", selectedEdge: "edge", checked: "checked", positions: "positions" },
  });
  assert("component" in member);
  const graphState = panelManifestSchema.parse({
    state: {
      node: { type: object(nodeType) }, edge: { type: object(edgeType) },
      checked: { type: { kind: "list", items: object(nodeType) } },
      positions: { type: positions, personal: true },
    },
    members: {},
  }).state;
  const context = { state: graphState, components: [graph], typeTable: table };
  const { projection, placement } = expandPanelAuthoringMember("scope", member, context);
  assert.deepEqual(projection.data.nodes.source, { type: { kind: "PlatformObjectType", id: nodeType } });
  assert.deepEqual(projection.data.edges.source, { type: { kind: "PlatformObjectType", id: edgeType } });
  assert.deepEqual(projection.inputs, { positions });
  assert.deepEqual(projection.outputs, {
    positions,
    selectedNode: object(nodeType),
    selectedEdge: object(edgeType),
    checked: { kind: "list", items: object(nodeType) },
  });
  assert.deepEqual(placement.inputs, { positions: { state: "positions" } });
  assert.deepEqual(placement.outputs?.positions, { state: "positions" });
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...projection, name: "Scope", description: "", visibility: "domain",
  }));
  assert.throws(() => expandPanelAuthoringMember("scope", {
    ...member, data: { nodes: member.data!.nodes },
  }, context), /Member 'scope', field 'state.selectedEdge'.*requires data 'edges'/);
  assert.throws(() => expandPanelAuthoringMember("scope", {
    ...member, state: { selectedEdge: "node" },
  }, context), /Member 'scope', field 'state.selectedEdge'.*cannot receive component output/);
});

test("a datum's object owner cannot replace the target state's type", () => {
  const otherType = "platform:AgentDefinition";
  const member = panelAuthoringMemberSchema.parse({
    component: "ObjectForm", target: "selected", data: { form: { type: otherType, read: "form" } },
  });
  assert("component" in member);
  assert.throws(() => expandPanelAuthoringMember("form", member, {
    state, components, typeTable: { objectTypes: {
      ...typeTable.objectTypes, [otherType]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[otherType].reads }),
    } },
  }), /Member 'form', field 'data.form.type'.*does not match target state type/);
});

test("a chart short member binds only the formal projection returned for its source card", () => {
  const sourceCard = { dashboardId: "board", cardId: "card" };
  const source = { object: { literal: { className: DASHBOARD_CARD, primaryKey: dashboardCardPrimaryKey(sourceCard) } } };
  const projection = {
    id: "chart-from-owner", domainId: "domain", ownerId: "viewer", name: "Report chart", description: "", visibility: "domain",
    componentId: "@ontomato/sdk:MetricChart", revision: 1, editable: true, metricId: "metric",
    createdAt: "2026-11-20T00:00:00.000Z", updatedAt: "2026-11-20T00:00:00.000Z",
    inputs: { region: search }, outputs: {}, config: {},
    data: {
      template: { source, read: "chartTemplate", params: {} },
      result: { source, read: "result", params: { region: { input: "region" } } },
    },
  };
  const member = panelAuthoringMemberSchema.parse({ component: "MetricChart", sourceCard, state: { region: "search" } });
  assert("component" in member);
  assert.deepEqual(bindPanelAuthoringChart("chart", member, { state, projection }), {
    target: { projectionId: "chart-from-owner" }, inputs: { region: { state: "search" } },
  });
  assert.throws(() => expandPanelAuthoringMember("chart", member, { state, components, typeTable }),
    /Member 'chart', field 'sourceCard'.*chart owner/);
  assert.throws(() => bindPanelAuthoringChart("chart", {
    ...member, sourceCard: { ...sourceCard, cardId: "another-card" },
  }, { state, projection }), /Member 'chart', field 'sourceCard'.*different source card/);
  assert.throws(() => bindPanelAuthoringChart("chart", { ...member, state: { absent: "search" } }, { state, projection }),
    /Member 'chart', field 'state.absent'.*does not expose this input/);
  assert.throws(() => bindPanelAuthoringChart("chart", { ...member, state: { region: "selected" } }, { state, projection }),
    /Member 'chart', field 'state.region'.*incompatible type/);
});

test("short list row operations, fromSlot nested projections, object-union targets, and rejection of removed hooks", () => {
  const summary = buildComponent("ObjectSummary", {
    data: { record: { results: ["panelRecord"], required: true } },
    inputs: {},
    outputs: {},
  });
  const extraComponents = [...components, summary];

  // 1. ObjectList declares row operations directly on the projection (`target: "row"` + row params).
  const listWithRowOps = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type,
    data: { rows: "query" },
    operations: {
      approve: {
        operation: approve.id,
        target: "row",
        params: {
          force: { literal: true },
          note: { state: "search" },
          sourceRow: { row: "primaryKey" },
          extra: { rowField: "reason" },
        },
      },
    },
  });
  assert("component" in listWithRowOps);
  // The row and state targets have one spelling each: `"row"` and `{state: …}`; an ObjectList omits the target for the row.
  const withTarget = (target: unknown) => ({
    component: "ObjectList" as const,
    type,
    data: { rows: "query" as const },
    operations: { approve: { operation: approve.id, target } },
  });
  assert.doesNotThrow(() => panelAuthoringMemberSchema.parse(withTarget("row")));
  assert.doesNotThrow(() => panelAuthoringMemberSchema.parse(withTarget({ state: "search" })));
  assert.throws(() => panelAuthoringMemberSchema.parse(withTarget({ row: true })), /Invalid input/);
  assert.throws(() => panelAuthoringMemberSchema.parse(withTarget("search")), /Invalid input/);
  const listExpanded = expandPanelAuthoringMember("items", listWithRowOps, {
    state, components: extraComponents, typeTable,
  });
  assert.deepEqual(listExpanded.projection.operations?.approve, {
    operation: { kind: "PlatformOperation", id: approve.id },
    target: { row: true },
    params: {
      force: { literal: true },
      note: { input: "note" },
      sourceRow: { row: "primaryKey" },
      extra: { rowField: "reason" },
    },
  });
  assert.deepEqual(listExpanded.placement.inputs?.note, { state: "search" });
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...listExpanded.projection, name: "Items with row actions", description: "", visibility: "domain",
  }));

  // 2. Nested projection inside `#row-detail` receives its target from Vue slot via `{ fromSlot: true }`.
  const detailMember = panelAuthoringMemberSchema.parse({
    component: "ObjectSummary",
    type,
    inputs: { target: { fromSlot: true } },
    data: { record: "record" },
  });
  assert("component" in detailMember);
  const detailExpanded = expandPanelAuthoringMember("rowDetail", detailMember, {
    state, components: extraComponents, typeTable,
  });
  assert.deepEqual(detailExpanded.projection.data.record, {
    source: { object: { input: "target" } },
    read: "record",
    params: {},
  });
  assert.equal(detailExpanded.placement.inputs, undefined);

  // 3. A read parameter takes another member's read-only output as its value, typed by the read's own signature.
  const searchFromOutput = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type,
    data: { rows: { read: "query", params: { search: { output: { member: "graph", name: "version" } } } } },
  });
  assert("component" in searchFromOutput);
  const searchExpanded = expand("searchResults", searchFromOutput);
  assert.deepEqual(searchExpanded.projection.data.rows.params, { search: { input: "search" } });
  assert.deepEqual(searchExpanded.projection.inputs, { search });
  assert.deepEqual(searchExpanded.placement.inputs, { search: { output: { member: "graph", name: "version" } } });

  // 3. Removed listColumn / listRowDetail / formField / item / itemField syntax is rejected.
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "ObjectSummary",
    listColumn: { slot: "list", column: "a" },
  }).success, false);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "ObjectSummary",
    listRowDetail: { slot: "list" },
  }).success, false);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "ObjectSummary",
    formField: { slot: "form", path: "/a" },
  }).success, false);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "ObjectSummary",
    type,
    inputs: { target: { item: true } },
    data: { record: "record" },
  }).success, false);

  // 4. Accepts object-union target state for operations.
  const unionState = panelManifestSchema.parse({
    state: {
      chosen: { type: { kind: "object-union", objectTypes: [type, "platform:Trigger"] } },
    },
    members: {},
  }).state;
  const unionOpMember = panelAuthoringMemberSchema.parse({
    component: "OperationButton",
    type,
    target: "chosen",
    operation: approve.id,
  });
  assert("component" in unionOpMember);
  const unionOpExpanded = expandPanelAuthoringMember("approveChosen", unionOpMember, {
    state: unionState, components: extraComponents, typeTable,
  });
  assert.equal(unionOpExpanded.projection.inputs.knowledge?.kind, "object-union");
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...unionOpExpanded.projection, name: "Approve chosen", description: "", visibility: "domain",
  }));
});

test("customer ObjectType expands standard form/createForm, cross-member operations.<name>.draft, and ObjectRefCard navigate output", async () => {
  const { customerOntologyReads } = await import("./platform-object-types");
  const { platformTypeTableResponseSchema } = await import("./platform-type-table");
  const { productProjectionInputSchema } = await import("./product-panels");
  const updateCustomerAction = panelOperationDeclarationSchema.parse({
    id: "action-update-student", kind: "action", effect: "write", batch: false,
    target: { source: "input", input: "target" },
    inputSchema: { type: "object", properties: { values: { type: "object", properties: { name: { type: "string" } } } }, required: ["values"] },
  });
  const customerTable = platformTypeTableResponseSchema.parse({
    objectTypes: {
      ...typeTable.objectTypes,
      Student: { reads: customerOntologyReads, operations: [updateCustomerAction] },
      "platform:Relationship": {
        reads: { record: { source: "object", parameterMode: "fixed", params: {}, result: "panelRecord" } },
        operations: [save],
      },
    },
    resultSchemas: {
      panelRecordQuery: {},
      panelGroupCounts: {},
      panelRecord: {},
      panelFormDescription: {},
    },
  });
  const customerState = panelManifestSchema.parse({
    state: {
      selectedStudent: { type: { kind: "object", objectType: "Student" } },
      selectedRelation: { type: { kind: "object", objectType: "platform:Relationship" } },
      navigatedObjectType: { type: { kind: "object", objectType: "platform:ObjectType" } },
      navigatedAny: { type: { kind: "object-union", layers: ["fact", "capability", "governance", "product"], objectTypes: ["platform:OntologyType"] } },
    },
    members: {},
  }).state;
  const extendedComponents: Parameters<typeof expandPanelAuthoringMember>[2]["components"] = [
    ...components,
    buildComponent("ObjectRefCard", {
      role: "presentation",
      meaning: "Reference card",
      data: { record: { results: ["panelRecord"], required: false }, result: { results: ["platform:MetricView/Output"], required: false } },
      outputs: {
        navigate: {
          kind: "object-union",
          layers: ["fact", "capability", "governance", "product"],
          objectTypes: ["platform:OntologyType"],
        },
      },
    }),
  ];

  // 1. Customer ObjectType ObjectForm expands form + createForm + customer write Action.
  const studentFormMember = panelAuthoringMemberSchema.parse({
    component: "ObjectForm",
    type: "Student",
    target: "selectedStudent",
    data: { form: "form", createForm: "createForm" },
    operation: updateCustomerAction.id,
  });
  assert("component" in studentFormMember);
  const studentFormExpanded = expandPanelAuthoringMember("studentForm", studentFormMember, {
    state: customerState, components: extendedComponents, typeTable: customerTable,
  });
  assert.deepEqual(studentFormExpanded.projection.data.form.source, { object: { input: "target" } });
  assert.deepEqual(studentFormExpanded.projection.data.createForm.source, { type: { kind: "ObjectType", id: "Student" } });
  assert.deepEqual(studentFormExpanded.projection.operations, {
    "action-update-student": {
      operation: { kind: "Action", id: "action-update-student" },
      target: { input: "target" },
    },
  });
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...studentFormExpanded.projection, name: "Student form", description: "", visibility: "domain",
  }));

  // 2. Cross-member write operation with draft in both `operation` + `draft` and `operations.<name>.draft`.
  const crossSaveMember = panelAuthoringMemberSchema.parse({
    component: "OperationButton",
    type: "platform:Relationship",
    operations: {
      save: { operation: save.id, draft: "relationForm" },
    },
  });
  assert("component" in crossSaveMember);
  const crossSaveExpanded = expandPanelAuthoringMember("headerSave", crossSaveMember, {
    state: customerState, components: extendedComponents, typeTable: customerTable,
  });
  assert.deepEqual(crossSaveExpanded.placement.operationDrafts, { save: { slot: "relationForm" } });

  // 3. ObjectRefCard declarative `state: { navigate }` output port works with targetClassName, direct record, and object-union.
  const typedEndpointCard = panelAuthoringMemberSchema.parse({
    component: "ObjectRefCard",
    type: "platform:Relationship",
    target: "selectedRelation",
    data: { record: "record" },
    config: { field: "fromclass", targetClassName: "platform:ObjectType" },
    state: { navigate: "navigatedObjectType" },
  });
  assert("component" in typedEndpointCard);
  const typedCardExpanded = expandPanelAuthoringMember("sourceCard", typedEndpointCard, {
    state: customerState, components: extendedComponents, typeTable: customerTable,
  });
  assert.deepEqual(typedCardExpanded.projection.outputs.navigate, { kind: "object", objectType: "platform:ObjectType" });
  assert.deepEqual(typedCardExpanded.placement.outputs, { navigate: { state: "navigatedObjectType" } });

  const unionEndpointCard = panelAuthoringMemberSchema.parse({
    component: "ObjectRefCard",
    type: "platform:Relationship",
    target: "selectedRelation",
    data: { record: "record" },
    config: { field: "fromObject" },
    state: { navigate: "navigatedAny" },
  });
  assert("component" in unionEndpointCard);
  const unionCardExpanded = expandPanelAuthoringMember("unionCard", unionEndpointCard, {
    state: customerState, components: extendedComponents, typeTable: customerTable,
  });
  assert.equal(unionCardExpanded.projection.outputs.navigate.kind, "object-union");
  assert.deepEqual(unionCardExpanded.placement.outputs, { navigate: { state: "navigatedAny" } });

  const selfRecordCard = panelAuthoringMemberSchema.parse({
    component: "ObjectRefCard",
    type: "Student",
    target: "selectedStudent",
    data: { record: "record" },
    state: { navigate: "selectedStudent" },
  });
  assert("component" in selfRecordCard);
  const selfCardExpanded = expandPanelAuthoringMember("studentCard", selfRecordCard, {
    state: customerState, components: extendedComponents, typeTable: customerTable,
  });
  assert.deepEqual(selfCardExpanded.projection.outputs.navigate, { kind: "object", objectType: "Student" });
});

test("cross-type collection reads declare rowType so ObjectList state.selected binds to the row object type", () => {
  const applicationType = "platform:Application";
  const panelType = "platform:ProductPanel";
  const listComponent = {
    componentId: "ObjectList",
    module: "@ontomato/sdk/base",
    exportName: "ObjectList",
    role: "control" as const,
    meaning: "Object list",
    ports: { props: [], events: [], slots: [] },
    data: {
      rows: { results: ["panelRecordList", "panelRecordQuery"] as ("panelRecordList" | "panelRecordQuery")[], required: false },
    },
    outputs: {
      selected: { kind: "object" as const, objectType: "@binding" },
      checked: { kind: "list" as const, items: { kind: "object" as const, objectType: "@binding" } },
      listed: { kind: "list" as const, items: { kind: "object" as const, objectType: "@binding" } },
    },
  };
  const appState = panelManifestSchema.parse({
    state: {
      selected: { type: { kind: "object", objectType: applicationType }, deepLink: true },
      inspectedPanel: { type: { kind: "object", objectType: panelType }, deepLink: true },
      checkedPanels: { type: { kind: "list", items: { kind: "object", objectType: panelType } } },
    },
    members: {},
  }).state;
  const appTable = {
    objectTypes: {
      [applicationType]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[applicationType].reads }),
      [panelType]: platformTypeTableEntrySchema.parse({ reads: platformObjectTypes[panelType].reads }),
    },
  };
  // Verify the owner read declares both rowType (Item 4) and typed scalar outputs (Item 2).
  assert.equal(appTable.objectTypes[applicationType].reads?.usedPanels?.rowType, panelType);
  assert.deepEqual(appTable.objectTypes[applicationType].reads?.record?.outputs, {
    canMaintain: { kind: "scalar", type: "boolean" },
    canEditEntries: { kind: "scalar", type: "boolean" },
    openPath: { kind: "scalar", type: "string" },
  });

  const usedPanelsMember = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: applicationType,
    target: "selected",
    data: { rows: "usedPanels" },
    state: { selected: "inspectedPanel", checked: "checkedPanels" },
  });
  assert("component" in usedPanelsMember);
  const expanded = expandPanelAuthoringMember("usedPanelsList", usedPanelsMember, {
    state: appState,
    components: [listComponent],
    typeTable: appTable,
  });
  assert.deepEqual(expanded.projection.inputs.target, { kind: "object", objectType: applicationType });
  assert.deepEqual(expanded.projection.outputs.selected, { kind: "object", objectType: panelType });
  assert.deepEqual(expanded.projection.outputs.checked, { kind: "list", items: { kind: "object", objectType: panelType } });
  assert.deepEqual(expanded.placement.outputs, {
    selected: { state: "inspectedPanel" },
    checked: { state: "checkedPanels" },
  });

  // Binding selected to the parent Application state must be rejected when rowType is ProductPanel.
  const wrongSelection = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: applicationType,
    target: "selected",
    data: { rows: "usedPanels" },
    state: { selected: "selected" },
  });
  assert("component" in wrongSelection);
  assert.throws(
    () => expandPanelAuthoringMember("usedPanelsList", wrongSelection, {
      state: appState,
      components: [listComponent],
      typeTable: appTable,
    }),
    /State 'selected' cannot receive component output 'selected'/,
  );
});

test("ObjectList binds selected output to child-object state when rows reads from a parent object with that collection", async () => {
  const { ACTION, platformObjectTypes } = await import("./platform-object-types");
  const { platformTypeTableEntrySchema } = await import("./platform-type-table");
  const listComponent = appsSdkComponentCatalogEntrySchema.parse({
    componentId: "ObjectList",
    module: "@ontomato/sdk/base",
    exportName: "ObjectList",
    role: "control",
    meaning: "Lists child records.",
    effects: "Reads rows.",
    data: { rows: { results: ["panelRecordList", "panelRecordQuery"], required: false } },
    outputs: {
      selected: { kind: "object", objectType: "@binding" },
      checked: { kind: "list", items: { kind: "object", objectType: "@binding" } },
    },
    ports: { props: [], events: [], slots: [] },
  });
  const actionState = panelManifestSchema.parse({
    state: {
      selected: { type: { kind: "object", objectType: ACTION } },
      selectedParameter: { type: { kind: "child-object", parentType: ACTION, collection: "parameters" } },
      undeclaredChild: { type: { kind: "child-object", parentType: ACTION, collection: "unknown" } },
      otherParentChild: { type: { kind: "child-object", parentType: "platform:Skill", collection: "parameters" } },
    },
    members: {},
  }).state;
  const actionTable = {
    objectTypes: {
      [ACTION]: platformTypeTableEntrySchema.parse({
        reads: platformObjectTypes[ACTION].reads,
        childCollections: platformObjectTypes[ACTION].childCollections,
      }),
    },
  };

  assert.deepEqual(platformObjectTypes[ACTION].childCollections, ["parameters", "codeSegments"]);

  const derivedParametersMember = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: ACTION,
    target: "selected",
    data: { rows: "derivedParameters" },
    state: { selected: "selectedParameter" },
  });
  assert("component" in derivedParametersMember);
  const expanded = expandPanelAuthoringMember("derivedParameters", derivedParametersMember, {
    state: actionState,
    components: [listComponent],
    typeTable: actionTable,
  });
  assert.deepEqual(expanded.projection.inputs.target, { kind: "object", objectType: ACTION });
  assert.deepEqual(expanded.projection.outputs.selected, {
    kind: "child-object",
    parentType: ACTION,
    collection: "parameters",
  });
  assert.deepEqual(expanded.placement.outputs, { selected: { state: "selectedParameter" } });

  // Undeclared collection on the parent type must be rejected.
  const undeclaredMember = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: ACTION,
    target: "selected",
    data: { rows: "derivedParameters" },
    state: { selected: "undeclaredChild" },
  });
  assert("component" in undeclaredMember);
  assert.throws(
    () => expandPanelAuthoringMember("derivedParameters", undeclaredMember, {
      state: actionState,
      components: [listComponent],
      typeTable: actionTable,
    }),
    /State 'undeclaredChild' cannot receive component output 'selected'/,
  );

  // Mismatched parentType must be rejected.
  const wrongParentMember = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: ACTION,
    target: "selected",
    data: { rows: "derivedParameters" },
    state: { selected: "otherParentChild" },
  });
  assert("component" in wrongParentMember);
  assert.throws(
    () => expandPanelAuthoringMember("derivedParameters", wrongParentMember, {
      state: actionState,
      components: [listComponent],
      typeTable: actionTable,
    }),
    /State 'otherParentChild' cannot receive component output 'selected'/,
  );

  // Type-level list reads cannot bind selected to a child-object state.
  const typeLevelListMember = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: ACTION,
    data: { rows: "list" },
    state: { selected: "selectedParameter" },
  });
  assert("component" in typeLevelListMember);
  assert.throws(
    () => expandPanelAuthoringMember("catalog", typeLevelListMember, {
      state: actionState,
      components: [listComponent],
      typeTable: actionTable,
    }),
    /State 'selectedParameter' cannot receive component output 'selected'/,
  );
});

test("operation params support declarative formField and formFields wiring for customer Action saves", async () => {
  const { customerOntologyReads } = await import("./platform-object-types");
  const { platformTypeTableResponseSchema } = await import("./platform-type-table");
  const { productProjectionInputSchema } = await import("./product-panels");
  const customerState = panelManifestSchema.parse({
    state: {
      selectedCustomer: { type: { kind: "object", objectType: "Customer" } },
    },
    members: {},
  }).state;
  const updateAction = panelOperationDeclarationSchema.parse({
    id: "action-update-customer",
    kind: "action",
    effect: "write",
    target: { source: "input", input: "target" },
    inputSchema: { type: "object", properties: { values: { type: "object", properties: {} } } },
    batch: false,
  });
  const table = platformTypeTableResponseSchema.parse({
    objectTypes: {
      ...typeTable.objectTypes,
      Customer: { reads: customerOntologyReads, operations: [updateAction] },
    },
    resultSchemas: {
      panelRecordQuery: {},
      panelGroupCounts: {},
      panelRecord: {},
      panelFormDescription: {},
    },
  });

  const member = panelAuthoringMemberSchema.parse({
    component: "ObjectForm",
    type: "Customer",
    target: "selectedCustomer",
    data: { form: "form" },
    operations: {
      save: {
        operation: updateAction.id,
        params: {
          customer_name: { formField: "/name" },
          payload: { formFields: { level: "/grade", note: "/remark" } },
        },
      },
      approveKnowledge: {
        operation: approve.id, type, target: { literal: { className: type, primaryKey: "article" } },
      },
    },
  });
  assert("component" in member);
  const expanded = expandPanelAuthoringMember("customerForm", member, {
    state: customerState,
    components,
    typeTable: table,
  });
  assert.deepEqual(expanded.projection.operations?.save?.params, {
    customer_name: { formField: "/name" },
    payload: { formFields: { level: "/grade", note: "/remark" } },
  });
  assert.equal(expanded.projection.operations?.approveKnowledge?.operation.kind, "PlatformOperation");
  assert.equal(hasDeclaredPlatformFormSave(expanded.projection.operations), false);
  assert.equal(declaredCustomerFormSaveName(expanded.projection.operations, false), "save");
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...expanded.projection,
    name: "Customer form",
    description: "",
    visibility: "domain",
  }));

  // When a projection declares a platform form.save, customer Actions on the same form never become fallback form saves.
  const mixedWithPlatformSave = {
    save: { operation: { kind: "PlatformOperation" as const, id: `${type}.save` }, target: { input: "target" } },
    review: { operation: { kind: "Action" as const, id: "review-customer" } },
  };
  assert.equal(hasDeclaredPlatformFormSave(mixedWithPlatformSave), true);
  assert.equal(declaredCustomerFormSaveName(mixedWithPlatformSave, true), undefined);
  assert.equal(declaredCustomerFormSaveName(mixedWithPlatformSave, false), undefined);

  const mixedWithPlatformCreate = {
    create: { operation: { kind: "PlatformOperation" as const, id: CREATE_TRIGGER } },
    review: { operation: { kind: "Action" as const, id: "review-task" } },
  };
  assert.equal(hasDeclaredPlatformFormSave(mixedWithPlatformCreate), true);
  assert.equal(declaredCustomerFormSaveName(mixedWithPlatformCreate, true), undefined);
  assert.equal(declaredCustomerFormSaveName(mixedWithPlatformCreate, false), undefined);

  // Non-pointer formField and empty formFields maps are rejected by the schema.
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "ObjectForm",
    type: "Customer",
    target: "selectedCustomer",
    data: { form: "form" },
    operations: { save: { operation: updateAction.id, params: { customer_name: { formField: "name" } } } },
  }).success, false);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "ObjectForm",
    type: "Customer",
    target: "selectedCustomer",
    data: { form: "form" },
    operations: { save: { operation: updateAction.id, params: { payload: { formFields: {} } } } },
  }).success, false);
});

test("top-level targetless Actions expand cleanly on both ObjectForm and OperationButton without duplicating across objectTypes", async () => {
  const { platformTypeTableResponseSchema } = await import("./platform-type-table");
  const { customerOntologyReads } = await import("./platform-object-types");

  const table = platformTypeTableResponseSchema.parse({
    objectTypes: {
      Order: { reads: customerOntologyReads },
      AuditLog: { reads: customerOntologyReads },
    },
    operations: [
      {
        id: "create-order",
        kind: "action",
        effect: "write",
        target: { source: "none" },
        inputSchema: {
          type: "object",
          properties: { values: { type: "object", properties: { customer: { type: "string" } }, additionalProperties: false } },
          required: ["values"],
          additionalProperties: false,
        },
        batch: false,
        affects: ["Order", "AuditLog"],
      },
    ],
    resultSchemas: {
      panelRecordQuery: { type: "object" },
      panelRecord: { type: "object" },
      panelFormDescription: { type: "object" },
    },
  });

  const emptyPorts = { props: [], events: [], slots: [] };
  const formComponent: Parameters<typeof expandPanelAuthoringMember>[2]["components"][number] = {
    componentId: "ObjectForm",
    module: "@ontomato/sdk/base",
    exportName: "ObjectForm",
    role: "control",
    meaning: "Form",
    effects: "Writes",
    bindsElement: ["ObjectType:*"],
    ports: emptyPorts,
    data: {
      form: { results: ["panelFormDescription"], required: false, runtimeParams: ["values", "changedField"] },
      createForm: { results: ["panelFormDescription"], required: false, runtimeParams: ["values", "changedField"] },
    },
  };
  const buttonComponent: Parameters<typeof expandPanelAuthoringMember>[2]["components"][number] = {
    componentId: "OperationButton",
    module: "@ontomato/sdk/base",
    exportName: "OperationButton",
    role: "control",
    meaning: "Button",
    effects: "Writes",
    bindsElement: ["Action:*"],
    ports: emptyPorts,
    config: [{ name: "operation", type: "string", description: "Operation", required: true }],
  };

  const formMember = panelAuthoringMemberSchema.parse({
    component: "ObjectForm",
    type: "Order",
    data: { createForm: "createForm" },
    operations: { save: "create-order" },
  });
  assert("component" in formMember);
  const expandedForm = expandPanelAuthoringMember("orderCreate", formMember, {
    state: {},
    components: [formComponent, buttonComponent],
    typeTable: table,
  });
  assert.deepEqual(expandedForm.projection.operations, {
    save: { operation: { kind: "Action", id: "create-order" } },
  });

  const btnMember = panelAuthoringMemberSchema.parse({
    component: "OperationButton",
    operation: "create-order",
  });
  assert("component" in btnMember);
  const expandedBtn = expandPanelAuthoringMember("createBtn", btnMember, {
    state: {},
    components: [formComponent, buttonComponent],
    typeTable: table,
  });
  assert.deepEqual(expandedBtn.projection.operations, {
    "create-order": { operation: { kind: "Action", id: "create-order" } },
  });
});

test("declarative targetTypes allows cross-owner OperationButton and ObjectList row bindings while rejecting disallowed types", async () => {
  const { platformTypeTableResponseSchema } = await import("./platform-type-table");
  const { productProjectionInputSchema } = await import("./product-panels");
  const { operationAcceptsTargetType } = await import("./panel-projection");

  const targetTypes = {
    platformTypes: ["platform:Application", "platform:Dashboard"],
    customerObjects: true,
  };
  const addFavorite = panelOperationDeclarationSchema.parse({
    id: "favorites.add",
    kind: "action",
    effect: "write",
    batch: false,
    target: { source: "input", input: "target" },
    targetTypes,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  });

  assert.equal(operationAcceptsTargetType("platform:Application", undefined, targetTypes), true);
  assert.equal(operationAcceptsTargetType("Student", undefined, targetTypes), true);
  assert.equal(operationAcceptsTargetType("platform:Role", undefined, targetTypes), false);

  const favoriteTable = platformTypeTableResponseSchema.parse({
    objectTypes: {
      "platform:Favorite": {
        reads: { list: { source: "type", parameterMode: "fixed", params: {}, result: "panelRecordList" } },
        operations: [addFavorite],
      },
      "platform:Application": {
        reads: { available: { source: "type", parameterMode: "fixed", params: {}, result: "panelRecordList" } },
      },
      "platform:Role": {
        reads: { list: { source: "type", parameterMode: "fixed", params: {}, result: "panelRecordList" } },
      },
    },
    resultSchemas: { panelRecordList: {} },
  });

  const multiState = panelManifestSchema.parse({
    state: {
      selectedApp: { type: { kind: "object", objectType: "platform:Application" } },
      selectedAnyCustomer: { type: { kind: "object", objectType: "@any" } },
      selectedRole: { type: { kind: "object", objectType: "platform:Role" } },
    },
    members: {},
  }).state;

  const appBtnMember = panelAuthoringMemberSchema.parse({
    component: "OperationButton",
    type: "platform:Favorite",
    operation: "favorites.add",
    target: "selectedApp",
  });
  assert("component" in appBtnMember);
  const appBtn = expandPanelAuthoringMember("favApp", appBtnMember, {
    state: multiState, components, typeTable: favoriteTable,
  });
  assert.equal(appBtn.projection.inputs.target?.kind, "object");
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...appBtn.projection, name: "Favorite app", description: "", visibility: "domain",
  }));

  const anyBtnMember = panelAuthoringMemberSchema.parse({
    component: "OperationButton",
    type: "platform:Favorite",
    operation: "favorites.add",
    target: "selectedAnyCustomer",
  });
  assert("component" in anyBtnMember);
  const anyBtn = expandPanelAuthoringMember("favCustomer", anyBtnMember, {
    state: multiState, components, typeTable: favoriteTable,
  });
  assert.deepEqual(anyBtn.projection.inputs.target, { kind: "object", objectType: "@any" });

  const disallowedMember = panelAuthoringMemberSchema.parse({
    component: "OperationButton",
    type: "platform:Favorite",
    operation: "favorites.add",
    target: "selectedRole",
  });
  assert("component" in disallowedMember);
  assert.throws(() => expandPanelAuthoringMember("favRole", disallowedMember, {
    state: multiState, components, typeTable: favoriteTable,
  }), /does not match target state type|compatible target/);
});

test("customer ObjectList expands json state bindings for server filters and sort on query read", async () => {
  const { customerOntologyReads } = await import("./platform-object-types");
  const { platformTypeTableResponseSchema } = await import("./platform-type-table");
  const { productProjectionInputSchema } = await import("./product-panels");
  const customerTable = platformTypeTableResponseSchema.parse({
    objectTypes: {
      WorkItem: { reads: customerOntologyReads, operations: [] },
    },
    resultSchemas: {
      panelRecordQuery: {},
      panelRecord: {},
      panelFormDescription: {},
    },
  });
  const listComponent = buildComponent("ObjectList", {
    data: {
      rows: { results: ["panelRecordList", "panelRecordQuery"], required: true, runtimeParams: ["search", "page", "size", "cursor"] },
    },
    inputs: {
      selected: { kind: "object", objectType: "@binding" },
      search: { kind: "scalar", type: "string" },
    },
    outputs: {
      selected: { kind: "object", objectType: "@binding" },
      search: { kind: "scalar", type: "string" },
    },
  });
  const state = panelManifestSchema.parse({
    state: {
      selected: { type: { kind: "object", objectType: "WorkItem" }, deepLink: true },
      search: { type: { kind: "scalar", type: "string" }, default: "", deepLink: true },
      listFilters: { type: { kind: "json" }, default: null },
      listSort: { type: { kind: "json" }, default: null },
    },
    members: {},
  }).state;
  const member = panelAuthoringMemberSchema.parse({
    component: "ObjectList",
    type: "WorkItem",
    data: {
      rows: {
        read: "query",
        params: {
          filters: { state: "listFilters" },
          sort: { state: "listSort" },
        },
      },
    },
    state: { selected: "selected", search: "search" },
  });
  assert("component" in member);
  const expanded = expandPanelAuthoringMember("list", member, {
    state, components: [listComponent], typeTable: customerTable,
  });
  assert.deepEqual(expanded.projection.inputs.filters, { kind: "json" });
  assert.deepEqual(expanded.projection.inputs.sort, { kind: "json" });
  assert.deepEqual(expanded.projection.data.rows.params.filters, { input: "filters" });
  assert.deepEqual(expanded.projection.data.rows.params.sort, { input: "sort" });
  assert.deepEqual(expanded.placement.inputs?.filters, { state: "listFilters" });
  assert.deepEqual(expanded.placement.inputs?.sort, { state: "listSort" });
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...expanded.projection, name: "Work items", description: "", visibility: "domain",
  }));
});

test("AgentChat short member expands declared agent target and optional sessionId state", async () => {
  const { builtinProductProjectionInputSchema, productProjectionInputSchema } = await import("./product-panels");
  const chatComponent = buildComponent("AgentChat", {
    data: {},
    inputs: { sessionId: { kind: "scalar", type: "string" } },
    outputs: { sessionId: { kind: "scalar", type: "string" } },
  });
  const chatState = panelManifestSchema.parse({
    state: {
      sessionId: { type: { kind: "scalar", type: "string" }, deepLink: true },
    },
    members: {},
  }).state;
  const agentId = "11111111-1111-4111-8111-111111111111";

  const withId = panelAuthoringMemberSchema.parse({
    component: "AgentChat",
    agent: { kind: "id", id: agentId },
    state: { sessionId: "sessionId" },
    config: { showHeader: false },
  });
  assert("component" in withId);
  const expanded = expandPanelAuthoringMember("chat", withId, {
    state: chatState, components: [chatComponent], typeTable,
  });
  assert.deepEqual(expanded.projection, {
    componentId: "@ontomato/sdk:AgentChat",
    inputs: { sessionId: { kind: "scalar", type: "string" } },
    outputs: { sessionId: { kind: "scalar", type: "string" } },
    data: {},
    config: { showHeader: false },
    conversationEntry: { target: { kind: "id", id: agentId } },
  });
  assert.deepEqual(expanded.placement.inputs, { sessionId: { state: "sessionId" } });
  assert.deepEqual(expanded.placement.outputs, { sessionId: { state: "sessionId" } });
  assert.doesNotThrow(() => productProjectionInputSchema.parse({
    ...expanded.projection, name: "Assistant chat", description: "", visibility: "domain",
  }));
  // Built-in projections still forbid domain-specific agent IDs.
  assert.equal(builtinProductProjectionInputSchema.safeParse({
    ...expanded.projection, name: "Assistant chat", description: "", visibility: "platform",
  }).success, false);

  const withDefault = panelAuthoringMemberSchema.parse({
    component: "AgentChat",
    agent: "page-default",
  });
  assert("component" in withDefault);
  const defaultExpanded = expandPanelAuthoringMember("chat", withDefault, {
    state: {}, components: [chatComponent], typeTable,
  });
  assert.deepEqual(defaultExpanded.projection.conversationEntry, { target: { kind: "page-default" } });

  // AgentChat requires agent and forbids prefill/prefillKey/data.
  assert.equal(panelAuthoringMemberSchema.safeParse({ component: "AgentChat" }).success, false);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "AgentChat", agent: "page-default", prefill: "hi",
  }).success, false);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    component: "AgentChat", agent: "page-default", data: { rows: "list" },
  }).success, false);
});

test("read parameter named target allocates a distinct input port when member.target already uses port target", () => {
  const diffTable = {
    ...typeTable,
    objectTypes: {
      ...typeTable.objectTypes,
      "platform:Application": {
        reads: {
          sourceDiff: { source: "object" as const, parameterMode: "fixed" as const, params: { target: "workspaceDiffTarget" as const }, result: "panelRecord" as const },
        },
        operations: [],
      },
    },
  };
  const diffState = panelManifestSchema.parse({
    state: {
      workspace: { type: { kind: "object", objectType: "platform:Application" } },
      diffTarget: { type: { kind: "scalar", type: "string" } },
    },
    members: {},
  }).state;
  const member = panelAuthoringMemberSchema.parse({
    component: "ObjectSummary",
    type: "platform:Application",
    target: "workspace",
    data: { record: { read: "sourceDiff", params: { target: { state: "diffTarget" } } } },
  });
  assert("component" in member);
  const expanded = expandPanelAuthoringMember("diffSummary", member, {
    state: diffState,
    components: [...components, buildComponent("ObjectSummary", { data: { record: { results: ["panelRecord"], required: true } } })],
    typeTable: diffTable,
  });
  assert.deepEqual(expanded.projection.data.record, {
    source: { object: { input: "target" } },
    read: "sourceDiff",
    params: { target: { input: "diffTarget" } },
  });
  assert.deepEqual(expanded.placement.inputs, {
    target: { state: "workspace" },
    diffTarget: { state: "diffTarget" },
  });
});

test("ObjectTree expands both files + scalar selected and rows + object selected, and rejects missing data", () => {
  const objectTreeComponent = buildComponent("ObjectTree", {
    data: {
      files: { results: ["panelRecordList"], required: false },
      rows: { results: ["panelRecordList"], required: false },
    },
    outputs: {
      selected: { kind: "scalar", type: "string" },
      search: { kind: "scalar", type: "string" },
    },
  });
  const treeTable = {
    objectTypes: {
      "platform:Skill": {
        reads: {
          files: { source: "object" as const, parameterMode: "fixed" as const, params: {}, result: "panelRecordList" as const },
        },
        operations: [],
      },
      "platform:OrgUnit": {
        reads: {
          list: { source: "type" as const, parameterMode: "fixed" as const, params: {}, result: "panelRecordList" as const },
        },
        operations: [
          panelOperationDeclarationSchema.parse({
            id: "org.refresh",
            kind: "action",
            effect: "write",
            batch: false,
            target: { source: "input", input: "target" },
            inputSchema: { type: "object" },
          }),
        ],
      },
    },
  };
  const treeState = panelManifestSchema.parse({
    state: {
      skill: { type: { kind: "object", objectType: "platform:Skill" } },
      selectedFile: { type: { kind: "scalar", type: "string" } },
      selectedOrg: { type: { kind: "object", objectType: "platform:OrgUnit" } },
      wrongOrg: { type: { kind: "object", objectType: "platform:Skill" } },
      search: { type: { kind: "scalar", type: "string" } },
    },
    members: {},
  }).state;

  // 1. Path mode: data.files + scalar string selected.
  const filesMember = panelAuthoringMemberSchema.parse({
    component: "ObjectTree",
    type: "platform:Skill",
    target: "skill",
    data: { files: "files" },
    state: { selected: "selectedFile", search: "search" },
  });
  assert("component" in filesMember);
  const expandedFiles = expandPanelAuthoringMember("skillFiles", filesMember, {
    state: treeState,
    components: [...components, objectTreeComponent],
    typeTable: treeTable,
  });
  assert.deepEqual(expandedFiles.projection.outputs, {
    selected: { kind: "scalar", type: "string" },
    search: { kind: "scalar", type: "string" },
  });
  assert.deepEqual(expandedFiles.placement.outputs, {
    selected: { state: "selectedFile" },
    search: { state: "search" },
  });

  // 2. Hierarchy mode: data.rows + object-ref selected bound to platform:OrgUnit.
  const rowsMember = panelAuthoringMemberSchema.parse({
    component: "ObjectTree",
    type: "platform:OrgUnit",
    data: { rows: "list" },
    state: { selected: "selectedOrg", search: "search" },
    config: { parentField: "parentId" },
  });
  assert("component" in rowsMember);
  const expandedRows = expandPanelAuthoringMember("orgTree", rowsMember, {
    state: treeState,
    components: [...components, objectTreeComponent],
    typeTable: treeTable,
  });
  assert.deepEqual(expandedRows.projection.outputs, {
    selected: { kind: "object", objectType: "platform:OrgUnit" },
    search: { kind: "scalar", type: "string" },
  });
  assert.deepEqual(expandedRows.placement.outputs, {
    selected: { state: "selectedOrg" },
    search: { state: "search" },
  });

  // 3. Rejects mismatched object state type for selected.
  const wrongObjectMember = panelAuthoringMemberSchema.parse({
    component: "ObjectTree",
    type: "platform:OrgUnit",
    data: { rows: "list" },
    state: { selected: "wrongOrg" },
  });
  assert("component" in wrongObjectMember);
  assert.throws(
    () => expandPanelAuthoringMember("badOrgTree", wrongObjectMember, {
      state: treeState,
      components: [...components, objectTreeComponent],
      typeTable: treeTable,
    }),
    /cannot receive component output 'selected'/,
  );

  // 4. Rejects ObjectTree when neither data.files nor data.rows is declared.
  const noDataMember = panelAuthoringMemberSchema.parse({
    component: "ObjectTree",
    type: "platform:OrgUnit",
    target: "selectedOrg",
    operation: "org.refresh",
  });
  assert("component" in noDataMember);
  assert.throws(
    () => expandPanelAuthoringMember("emptyTree", noDataMember, {
      state: treeState,
      components: [...components, objectTreeComponent],
      typeTable: treeTable,
    }),
    /ObjectTree requires either 'data\.files' or 'data\.rows'/,
  );
});

test("InstanceGraph accepts customer Relationship.neighbors via capability declaration, and collection components accept customer ObjectType.query", () => {
  const customerTypeTable = {
    objectTypes: {
      Department: platformTypeTableEntrySchema.parse({ reads: customerOntologyReads }),
      Course: platformTypeTableEntrySchema.parse({ reads: customerOntologyReads }),
      CourseLink: platformTypeTableEntrySchema.parse({ reads: customerOntologyReads }),
    },
  };
  const anyObject = { kind: "object" as const, objectType: "@any" };
  const instanceGraphComp = buildComponent("InstanceGraph", {
    bindsElement: ["PlatformObjectType:*", "ObjectType:*", "Relationship:*"],
    data: {
      neighbors: {
        results: ["platform:OntologyGraph/Neighbors", "platform:Relationship/Neighbors"],
        required: true,
        runtimeParams: ["node", "layers", "relationKinds", "targetClass", "direction", "limit", "offset"],
      },
    },
    inputs: { start: anyObject, selected: anyObject },
    outputs: { selected: anyObject, visibleRelationKinds: { kind: "list", items: { kind: "object", objectType: "platform:OntologyRelationKind" } } },
  });
  const objectTreeComp = buildComponent("ObjectTree", {
    bindsElement: ["PlatformObjectType:*", "ObjectType:*"],
    data: {
      rows: { results: ["panelRecordList", "panelRecordQuery"], required: false, runtimeParams: ["page", "size"] },
      files: { results: ["panelRecordList", "panelRecordQuery"], required: false, runtimeParams: ["page", "size"] },
    },
    outputs: { selected: { kind: "scalar", type: "string" } },
  });
  const recordGraphComp = buildComponent("RecordGraph", {
    bindsElement: ["PlatformObjectType:*", "ObjectType:*"],
    data: {
      nodes: { results: ["panelRecordList", "panelRecordQuery"], required: true, runtimeParams: ["page", "size"] },
      edges: { results: ["panelRecordList", "panelRecordQuery"], required: true, runtimeParams: ["page", "size"] },
    },
    outputs: {
      selectedNode: { kind: "object", objectType: "@data:nodes" },
      selectedEdge: { kind: "object", objectType: "@data:edges" },
    },
  });
  const groupedGridComp = buildComponent("GroupedGrid", {
    bindsElement: ["PlatformObjectType:*", "ObjectType:*"],
    data: {
      rows: { results: ["panelRecordList", "panelRecordQuery"], required: false, runtimeParams: ["page", "size"] },
    },
    outputs: { selected: { kind: "object", objectType: "@data:rows" } },
  });

  const manifestState = panelManifestSchema.parse({
    state: {
      dept: { type: { kind: "object", objectType: "Department" } },
      course: { type: { kind: "object", objectType: "Course" } },
      link: { type: { kind: "object", objectType: "CourseLink" } },
      relKinds: { type: { kind: "list", items: { kind: "scalar", type: "string" } } },
    },
    members: {},
  }).state;

  // 1. InstanceGraph binds customer Relationship.neighbors without hardcoding ObjectRelations.
  const graphRelMember = panelAuthoringMemberSchema.parse({
    component: "InstanceGraph",
    data: { neighbors: { read: "neighbors", type: "prereqOf" } },
    state: { start: "course", selected: "course", visibleRelationKinds: "relKinds" },
  });
  assert("component" in graphRelMember);
  const expandedRel = expandPanelAuthoringMember("courseGraph", graphRelMember, {
    state: manifestState,
    components: [instanceGraphComp],
    typeTable: customerTypeTable,
  });
  assert.deepEqual(expandedRel.projection.data.neighbors.source, { type: { kind: "Relationship", id: "prereqOf" } });

  // 2. ObjectTree binds customer ObjectType.query with object selection.
  const treeMember = panelAuthoringMemberSchema.parse({
    component: "ObjectTree",
    type: "Department",
    data: { rows: "query" },
    state: { selected: "dept" },
    config: { parentField: "parentId" },
  });
  assert("component" in treeMember);
  const expandedTree = expandPanelAuthoringMember("deptTree", treeMember, {
    state: manifestState,
    components: [objectTreeComp],
    typeTable: customerTypeTable,
  });
  assert.deepEqual(expandedTree.projection.data.rows.source, { type: { kind: "ObjectType", id: "Department" } });
  assert.deepEqual(expandedTree.projection.outputs.selected, { kind: "object", objectType: "Department" });

  // 3. RecordGraph binds customer ObjectType.query for nodes & edges.
  const recordGraphMember = panelAuthoringMemberSchema.parse({
    component: "RecordGraph",
    data: {
      nodes: { type: "Course", read: "query" },
      edges: { type: "CourseLink", read: "query" },
    },
    state: { selectedNode: "course", selectedEdge: "link" },
    config: { edgeEnds: { source: "/fromId", target: "/toId" } },
  });
  assert("component" in recordGraphMember);
  const expandedGraph = expandPanelAuthoringMember("courseMap", recordGraphMember, {
    state: manifestState,
    components: [recordGraphComp],
    typeTable: customerTypeTable,
  });
  assert.deepEqual(expandedGraph.projection.data.nodes.source, { type: { kind: "ObjectType", id: "Course" } });
  assert.deepEqual(expandedGraph.projection.data.edges.source, { type: { kind: "ObjectType", id: "CourseLink" } });

  // 4. GroupedGrid binds customer ObjectType.query.
  const gridMember = panelAuthoringMemberSchema.parse({
    component: "GroupedGrid",
    type: "Course",
    data: { rows: "query" },
    state: { selected: "course" },
  });
  assert("component" in gridMember);
  const expandedGrid = expandPanelAuthoringMember("courseGrid", gridMember, {
    state: manifestState,
    components: [groupedGridComp],
    typeTable: customerTypeTable,
  });
  assert.deepEqual(expandedGrid.projection.data.rows.source, { type: { kind: "ObjectType", id: "Course" } });
});

test("agent artifact target, run complete, AgentArtifactPreview short member, and panelUsable enforcement contracts", () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const runId = "22222222-2222-4222-8222-222222222222";
  const artifactId = "33333333-3333-4333-8333-333333333333";
  const target = agentArtifactTargetSchema.parse({
    sessionId,
    runId,
    path: "outputs/report.md",
    title: "Monthly report",
  });
  assert.deepEqual(target, {
    sessionId,
    runId,
    path: "outputs/report.md",
    title: "Monthly report",
  });
  assert.throws(() => agentArtifactTargetSchema.parse({ sessionId, runId, path: "../secret.txt" }));
  assert.throws(() => agentArtifactTargetSchema.parse({ sessionId: "not-a-uuid", runId, path: "outputs/a.md" }));

  const withoutArtifacts = agentRunCompleteSchema.parse({ sessionId, runId, ok: true });
  assert.equal("artifacts" in withoutArtifacts, false);
  const emptyArtifacts = agentRunCompleteSchema.parse({ sessionId, runId, ok: true, artifacts: [] });
  assert.deepEqual(emptyArtifacts.artifacts, []);
  const withArtifacts = agentRunCompleteSchema.parse({
    sessionId,
    runId,
    ok: true,
    outcome: { result: "complete" },
    artifacts: [{
      id: artifactId,
      sessionId,
      runId,
      toolCallId: null,
      path: "outputs/report.md",
      sha256: "a".repeat(64),
      size: 128,
      mediaType: "text/markdown",
      createdAt: "2026-11-28T00:00:00.000Z",
      seq: 1,
    }],
  });
  assert.equal(withArtifacts.artifacts?.length, 1);

  const previewComponent = buildComponent("AgentArtifactPreview", {
    module: "@ontomato/sdk/chat",
    role: "presentation",
    data: {},
    inputs: { artifact: { kind: "json" } },
    outputs: { artifact: { kind: "json" } },
    config: [{ name: "inline", type: "boolean", description: "Inline mode", required: false }],
  });
  const previewMember = panelAuthoringMemberSchema.parse({
    component: "AgentArtifactPreview",
    state: { artifact: "activeArtifact" },
    config: { inline: true },
  });
  assert("component" in previewMember);
  const expandedPreview = expandPanelAuthoringMember("preview", previewMember, {
    state: { activeArtifact: { type: { kind: "json" }, personal: false, deepLink: false, external: false } },
    components: [previewComponent],
    typeTable,
  });
  assert.deepEqual(expandedPreview.projection.data, {});
  assert.deepEqual(expandedPreview.placement.inputs, { artifact: { state: "activeArtifact" } });
  assert.deepEqual(expandedPreview.placement.outputs, { artifact: { state: "activeArtifact" } });

  assert.throws(
    () => appsSdkComponentCatalogEntrySchema.parse({
      componentId: "ForbiddenShell",
      module: "@ontomato/sdk/chat",
      exportName: "ForbiddenShell",
      role: "control",
      panelUsable: false,
      meaning: "Host only",
      ports: { props: [], slots: [], events: [] },
    }),
    /Invalid literal value|expected true/i,
  );
});
