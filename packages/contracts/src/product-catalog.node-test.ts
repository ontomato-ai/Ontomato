import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_PRODUCT_ID_PREFIX,
  applicationEntryResolutionSchema,
  applicationPanelUseSchema,
  registerApplicationPanelUsesRequestSchema,
  builtinApplicationPanelUseSchema,
  builtinNativeEntrySchema,
  builtinProductIdSchema,
  builtinProductPanelInputSchema,
  builtinProductProjectionInputSchema,
  copyProductCurrentRequestSchema,
  currentPanelRecordSchema,
  currentProjectionRecordSchema,
  domainProductIdParamsSchema,
  deleteProductCurrentQuerySchema,
  deleteProductCurrentResponseSchema,
  deleteProductPanelResponseSchema,
  productCatalogQuerySchema,
  productProjectionCatalogQuerySchema,
  projectionBoundObjectTypes,
  productCurrentIdParamsSchema,
  productPanelInUseErrorSchema,
  productPanelListResponseSchema,
  productProjectionInputSchema,
  productPanelUsedBySchema,
  productProjectionInUseErrorSchema,
  productProjectionListResponseSchema,
  productProjectionUsedBySchema,
  registerProductPanelRequestSchema,
  registerProductProjectionRequestSchema,
} from "./product-panels";
import {
  changeProductDomainGrantRequestSchema,
  productGrantChangeResponseSchema,
} from "./product-governance";

test("the product catalog accepts HTTP queries and returns cursor pages of summaries", () => {
  assert.deepEqual(productCatalogQuerySchema.parse({}), {
    q: "", scope: "all", sort: "updated", limit: 20,
  });
  assert.deepEqual(productCatalogQuerySchema.parse({
    q: " Sales ", scope: "shared", sort: "name", cursor: "owner:cursor==", limit: "100",
  }), { q: "Sales", scope: "shared", sort: "name", cursor: "owner:cursor==", limit: 100 });
  assert.equal(productCatalogQuerySchema.safeParse({ limit: "101" }).success, false);

  const summary = {
    id: "sales", name: "Sales", description: "", ownerId: "owner", visibility: "private",
    updatedAt: "2026-11-20T00:00:00Z", revision: 1, editable: false,
  };
  const panels = { items: [{ ...summary, template: true }, { ...summary, id: "regular" }], nextCursor: null };
  const projections = {
    items: [{ ...summary, componentId: "@ontomato/sdk:ObjectList" }],
    nextCursor: "owner:cursor==",
  };
  assert.deepEqual(productPanelListResponseSchema.parse(panels), panels);
  assert.deepEqual(productProjectionListResponseSchema.parse(projections), projections);
  assert.equal(productProjectionListResponseSchema.safeParse(panels).success, false);
});

test("a panel name uses authored locale messages and falls back to its stored name", async () => {
  const { PANEL_NAME_MESSAGE_KEY, panelMessagesSchema, productPanelDisplayName } = await import("./product-panels");
  const messages = panelMessagesSchema.parse({
    "zh-CN": { [PANEL_NAME_MESSAGE_KEY]: "治理报告" },
    en: { [PANEL_NAME_MESSAGE_KEY]: "Governance report" },
  });
  const panel = { name: "Stored panel name", content: { html: "", module: "", messages } };
  assert.equal(productPanelDisplayName(panel, "zh-CN", "en"), "治理报告");
  assert.equal(productPanelDisplayName(panel, "fr", "en"), "Governance report");
  assert.equal(productPanelDisplayName(panel, "fr", "de"), panel.name);
  assert.equal(panelMessagesSchema.safeParse({ en: { [PANEL_NAME_MESSAGE_KEY]: "  " } }).success, false);
});

test("platform products use a reserved identity and are read-only without a domain owner", async () => {
  const { panelAuthoringMemberSchema } = await import("./panel-check");
  const panelId = `${BUILTIN_PRODUCT_ID_PREFIX}sales-panel`;
  const projectionId = `${BUILTIN_PRODUCT_ID_PREFIX}sales-list`;
  const definition = { name: "Sales", description: "", visibility: "platform" };
  const record = {
    domainId: null, ownerId: null, editable: false, revision: 1,
    createdAt: "2026-11-20T00:00:00Z", updatedAt: "2026-11-20T00:00:00Z",
  };
  const panelInput = {
    ...definition,
    content: { html: '<div id="app"></div>', module: "export default {}" },
    manifest: { state: {}, members: {} },
  };
  const projectionInput = {
    ...definition, componentId: "@ontomato/sdk:ObjectList", inputs: {}, outputs: {}, config: {}, data: {},
  };
  assert.equal(builtinProductPanelInputSchema.safeParse(panelInput).success, true);
  assert.equal(builtinProductProjectionInputSchema.safeParse(projectionInput).success, true);
  // Ordinary and platform projections may omit `data` when they declare no data reads; it normalizes to `{}`.
  const { data: _omittedData, ...projectionWithoutData } = projectionInput;
  const parsedBuiltinWithoutData = builtinProductProjectionInputSchema.parse(projectionWithoutData);
  assert.deepEqual(parsedBuiltinWithoutData.data, {});
  const parsedDomainWithoutData = productProjectionInputSchema.parse({
    ...projectionWithoutData,
    visibility: "domain",
    componentId: "@ontomato/sdk:OperationButton",
    operations: { approve: { operation: { kind: "Action", id: "order.approve" } } },
    config: { operation: "approve" },
  });
  assert.deepEqual(parsedDomainWithoutData.data, {});
  const panel = { ...panelInput, ...record, id: panelId };
  const projection = { ...projectionInput, ...record, id: projectionId };
  assert.equal(currentPanelRecordSchema.safeParse(panel).success, true);
  assert.equal(currentProjectionRecordSchema.safeParse(projection).success, true);
  assert.equal(currentPanelRecordSchema.safeParse({ ...panel, editable: true }).success, false);
  assert.equal(currentProjectionRecordSchema.safeParse({ ...projection, ownerId: "owner" }).success, false);
  assert.equal(currentPanelRecordSchema.safeParse({ ...panel, id: "sales-panel" }).success, false);
  assert.equal(currentPanelRecordSchema.safeParse({ ...panel, domainId: "domain", ownerId: "owner", visibility: "domain" }).success, false);
  assert.equal(registerProductPanelRequestSchema.safeParse({ ...panelInput, revision: 0 }).success, false);
  assert.equal(registerProductProjectionRequestSchema.safeParse({ ...projectionInput, revision: 0 }).success, false);

  const summary = { ...definition, id: panelId, ownerId: null, editable: false, revision: 1, updatedAt: record.updatedAt };
  assert.equal(productPanelListResponseSchema.safeParse({ items: [summary], nextCursor: null, total: 1 }).success, true);
  assert.equal(productPanelListResponseSchema.safeParse({ items: [summary], nextCursor: null, total: -1 }).success, false);
  assert.equal(productProjectionListResponseSchema.safeParse({
    items: [{ ...summary, id: projectionId, componentId: projectionInput.componentId }], nextCursor: null, total: 1,
  }).success, true);

  assert.equal(builtinProductIdSchema.safeParse(BUILTIN_PRODUCT_ID_PREFIX).success, false);
  assert.equal(domainProductIdParamsSchema.safeParse({ id: panelId }).success, false);
  assert.equal(domainProductIdParamsSchema.safeParse({ id: "sales-panel" }).success, true);
  assert.equal(panelAuthoringMemberSchema.safeParse({
    id: projectionId, component: "ObjectList", type: "platform:Trigger", data: { rows: "list" },
  }).success, true);
  const use = { id: "sales", pageKey: "sales", path: "/sales", names: { en: "Sales" }, panelId };
  assert.deepEqual(builtinApplicationPanelUseSchema.parse(use), use);
  assert.equal(builtinApplicationPanelUseSchema.safeParse({ ...use, panelId: "sales-panel" }).success, false);
});

test("platform projections bind declared types and runtime state instead of stored domain identities", () => {
  const taskType = "platform:Trigger";
  const object = { className: taskType, primaryKey: "domain-task" };
  const base = {
    name: "Example", description: "", visibility: "platform", componentId: "@ontomato/sdk:PanelData",
    inputs: { task: { kind: "object", objectType: taskType } }, outputs: {}, data: {}, config: {},
  };
  assert.equal(builtinProductProjectionInputSchema.safeParse({
    ...base, data: { record: { source: { object: { input: "task" } }, read: "record", params: {} } },
  }).success, true);
  const button = { ...base, componentId: "@ontomato/sdk:ConversationEntry", inputs: {} };
  for (const target of [{ kind: "page-default" }, { kind: "preset", agentKind: "knowledge-governance" }]) {
    assert.equal(builtinProductProjectionInputSchema.safeParse({ ...button, conversationEntry: { target } }).success, true);
  }
  const metricChartBuiltin = {
    ...base,
    componentId: "@ontomato/sdk:MetricChart",
    inputs: { target: { kind: "object", objectType: "platform:DashboardCard" } },
    data: {
      template: { source: { object: { input: "target" } }, read: "chartTemplate", params: {} },
      result: { source: { object: { input: "target" } }, read: "result", params: {} },
    },
  };
  assert.equal(builtinProductProjectionInputSchema.safeParse(metricChartBuiltin).success, true);
  const platformOperation = { operation: { kind: "PlatformOperation", id: "triggers.runNow" } };
  for (const [changes, field] of [
    [{ componentId: "domain-component:custom-list" }, "componentId"],
    [{ conversationEntry: { target: { kind: "id", id: "domain-agent" } } }, "conversationEntry.target.id"],
    [{ data: { record: { source: { object: { literal: object } }, read: "record", params: {} } } }, "data.record.source.object.literal"],
    [{ data: { rows: { source: { type: { kind: "ObjectType", id: "Account" } }, read: "query", params: {} } } }, "data.rows.source.type"],
    [{ data: { selected: { source: { type: { kind: "PlatformObjectType", id: "platform:User" } },
      read: "resolve", params: { values: { literal: ["domain-user"] } } } } }, "data.selected.params.values.literal"],
    [{ operations: { run: { ...platformOperation, target: { literal: object } } } }, "operations.run.target.literal"],
    [{ operations: { run: { operation: { kind: "Action", id: "domain-action" }, target: { input: "task" } } } }, "operations.run.operation.id"],
  ] as const) {
    const result = builtinProductProjectionInputSchema.safeParse({ ...base, ...changes });
    assert(!result.success);
    assert(result.error.issues.some(issue => issue.path.join(".") === field && issue.message.includes(field)), field);
  }
});

test("platform projections take a domain run identity from state, never as a stored literal", () => {
  const taskType = "platform:Trigger";
  const projection = (runId: object) => ({
    name: "Task run", description: "", visibility: "platform", componentId: "@ontomato/sdk:PanelData",
    inputs: { task: { kind: "object", objectType: taskType }, runId: { kind: "scalar", type: "string" } },
    outputs: {}, config: {},
    data: { run: { source: { object: { input: "task" } }, read: "run", params: { runId } } },
  });
  assert.equal(builtinProductProjectionInputSchema.safeParse(projection({ input: "runId" })).success, true);
  const pinned = builtinProductProjectionInputSchema.safeParse(projection({ literal: "run-1" }));
  assert(!pinned.success);
  assert(pinned.error.issues.some(issue => issue.path.join(".") === "data.run.params.runId.literal"));
});

for (const [read, param, label] of [
  ["taskProcess", "taskId", "task"],
  ["runArtifacts", "runId", "run"],
] as const) {
  test(`a built-in session projection takes the ${label} ID from the card at runtime`, () => {
    const projection = (binding: { input: string } | { literal: string }) => ({
      name: "Session data", description: "", visibility: "platform", componentId: "@ontomato/sdk:PanelData",
      inputs: {
        session: { kind: "object", objectType: "platform:AgentSession" },
        [param]: { kind: "scalar", type: "string" },
      },
      outputs: {}, config: {},
      data: { [read]: { source: { object: { input: "session" } }, read, params: { [param]: binding } } },
    });
    assert.equal(builtinProductProjectionInputSchema.safeParse(projection({ input: param })).success, true);
    const pinned = builtinProductProjectionInputSchema.safeParse(projection({
      literal: "1a111111-1111-4111-8111-111111111111",
    }));
    assert(!pinned.success);
    assert(pinned.error.issues.some(issue =>
      issue.path.join(".") === `data.${read}.params.${param}.literal`
      && issue.message.includes("cannot bind a domain object")));
  });
}

test("platform panels place only packaged products and do not pin domain object inputs", () => {
  const base = { name: "Example", description: "", visibility: "platform", content: { html: "", module: "" } };
  const projectionId = `${BUILTIN_PRODUCT_ID_PREFIX}related-tasks`;
  const taskType = "platform:Trigger";
  const state = { selected: { type: { kind: "object", objectType: taskType } } };
  const member = { target: { projectionId }, inputs: { task: { state: "selected" } } };
  const manifest = { state, members: { related: member } };
  assert.equal(builtinProductPanelInputSchema.safeParse({ ...base, manifest }).success, true);
  for (const [changes, field] of [
    [{ target: { projectionId: "domain-projection" } }, "manifest.members.related.target.projectionId"],
    [{ inputs: { task: { literal: { className: taskType, primaryKey: "domain-task" } } } }, "manifest.members.related.inputs.task.literal"],
  ] as const) {
    const result = builtinProductPanelInputSchema.safeParse({
      ...base, manifest: { ...manifest, members: { related: { ...member, ...changes } } },
    });
    assert(!result.success);
    assert(result.error.issues.some(issue => issue.path.join(".") === field && issue.message.includes(field)), field);
  }
});

test("copy and deletion reuse current ID rules and require a valid revision for deletion", () => {
  const reserved = `${BUILTIN_PRODUCT_ID_PREFIX}copy`;
  assert.equal(productCurrentIdParamsSchema.safeParse({ id: reserved }).success, true);
  assert.equal(copyProductCurrentRequestSchema.safeParse({ id: reserved, name: "Copy" }).success, false);
  assert.deepEqual(copyProductCurrentRequestSchema.parse({ id: "copy", name: " Copy " }), { id: "copy", name: "Copy" });
  assert.deepEqual(deleteProductCurrentQuerySchema.parse({ revision: "2" }), { revision: 2 });
  for (const query of [{}, { revision: "0" }, { revision: "2.5" }]) {
    assert.equal(deleteProductCurrentQuerySchema.safeParse(query).success, false);
  }
  assert.deepEqual(deleteProductCurrentResponseSchema.parse({ success: true }), { success: true });
  const panelDeletion = { success: true, deletedProjectionIds: ["removed"], retainedProjectionIdsWithoutEdit: ["retained"] };
  assert.deepEqual(deleteProductPanelResponseSchema.parse(panelDeletion), panelDeletion);
});

test("a blocked deletion returns exactly the corresponding used-by details", () => {
  const projection = { panels: [{ id: "p", name: "Panel" }], hiddenCount: 2 };
  const panel = { ...projection, classNames: ["Account"], applicationEntries: [{ applicationId: "app", applicationName: "App", entryId: "entry", path: "/sales" }] };
  const error = { success: false, error: "In use", code: "PRODUCT_IN_USE" };
  assert.equal(productProjectionInUseErrorSchema.shape.details, productProjectionUsedBySchema);
  assert.equal(productPanelInUseErrorSchema.shape.details, productPanelUsedBySchema);
  assert.deepEqual(productProjectionInUseErrorSchema.parse({ ...error, details: projection }).details, projection);
  assert.deepEqual(productPanelInUseErrorSchema.parse({ ...error, details: panel }).details, panel);
  assert.equal(productPanelInUseErrorSchema.safeParse({ ...error, details: projection }).success, false);
  assert.equal(productProjectionUsedBySchema.safeParse({ ...projection, hiddenCount: -1 }).success, false);
  assert.equal(productPanelUsedBySchema.safeParse({ ...panel, classNames: [42] }).success, false);
});

test("product governance changes domain sharing through its own request", () => {
  assert.deepEqual(changeProductDomainGrantRequestSchema.parse({ shared: false }), { shared: false });
  assert.deepEqual(productGrantChangeResponseSchema.parse({ success: true }), { success: true });
});

test("declares typed catalogue reads that reuse the current product records and list responses", async () => {
  const { APPLICATION, PRODUCT_PANEL, PRODUCT_PROJECTION, platformObjectTypes } = await import("./platform-object-types");
  const { panelReadResultSchemas } = await import("./panel-operations");
  const { panelReadParameterSchemas } = await import("./panel-projection");
  const { currentProjectionRecordSchema } = await import("./product-panels");

  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.query.result, "panelRecordQuery");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.record.result, "panelRecord");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.usedByRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.usedByRows.rowType, PRODUCT_PANEL);
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.grantRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.dataRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.configRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.inputRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.outputRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.operationRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.query.result, "panelRecordQuery");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.record.result, "panelRecord");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.usedBy.result, "platform:ProductPanel/UsedBy");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.usedByRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.grantRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.memberRows.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.sourceFiles.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PANEL].reads?.sourceFile.result, "panelRecord");
  assert.equal(platformObjectTypes[APPLICATION].reads?.form.result, "panelFormDescription");
  assert.equal(platformObjectTypes[APPLICATION].reads?.query.result, "panelRecordQuery");
  assert.equal(platformObjectTypes[APPLICATION].reads?.record.result, "panelRecord");
  assert.equal(platformObjectTypes[APPLICATION].reads?.entries.result, "platform:ApplicationCatalogue/Entries");
  assert.equal(Object.hasOwn(panelReadResultSchemas, "applicationCatalogue"), false);
  assert.equal(Object.hasOwn(panelReadResultSchemas, "applicationRecord"), false);
  assert.equal(panelReadParameterSchemas.productScope.safeParse("mine").success, true);
  assert.equal(panelReadParameterSchemas.productScope.safeParse("maintainable").success, false);
  assert.equal(panelReadParameterSchemas.applicationScope.safeParse("maintainable").success, true);
});

test("named entries can stay out of the menu and retain their descriptions", async () => {
  const { applicationCatalogueEntriesSchema } = await import("./application-catalogue");
  const applicationId = "app-reviews";
  const entry = { path: "/applications/app-reviews", renderer: "panels" };
  const base = {
    id: "report", pageKey: "report", panelId: "review-report", path: entry.path + "/report",
  };
  const descriptions = { en: "Review the current report", "zh-CN": "查看当前报告" };
  const use = { ...base, names: { en: "Report" }, inMenu: false, descriptions };
  const unnamed = registerApplicationPanelUsesRequestSchema.safeParse({ entry, panelUses: [base] });
  assert.equal(unnamed.success, false);
  if (!unnamed.success) assert.match(unnamed.error.issues[0]!.message, /Panel entry report names/);
  assert.deepEqual(applicationPanelUseSchema.parse(use), use);
  assert.deepEqual(
    applicationPanelUseSchema.parse({ ...base, names: { "zh-CN": "报告" }, descriptions: { "zh-CN": "查看当前报告" } }).names,
    { "zh-CN": "报告" },
  );
  for (const invalid of [null, {}, { en: " " }, { en: "Report", "zh-CN": "" }, { en: null }]) {
    assert.equal(applicationPanelUseSchema.safeParse({ ...use, descriptions: invalid }).success, false);
  }
  const { applicationMetadataSchema, localizedApplicationText } = await import("./application-metadata");
  assert.equal(
    applicationMetadataSchema.safeParse({
      names: { "zh-CN": "中文应用" }, descriptions: {}, icon: "pages",
      groups: [{ key: "main", names: { "zh-CN": "主分组" }, sort: 0 }],
    }).success,
    true,
  );
  assert.equal(
    applicationMetadataSchema.safeParse({
      names: {}, descriptions: {}, icon: "pages", groups: [],
    }).success,
    false,
  );
  assert.equal(localizedApplicationText({ "zh-CN": "中文应用" }, "en"), "中文应用");
  assert.equal(localizedApplicationText({ "zh-CN": "中文应用", en: "English App" }, "zh-CN"), "中文应用");
  assert.equal(localizedApplicationText({ "zh-CN": "中文应用", en: "English App" }, "fr-FR"), "English App");
  const builtin = { ...use, panelId: BUILTIN_PRODUCT_ID_PREFIX + base.panelId };
  assert.deepEqual(builtinApplicationPanelUseSchema.parse(builtin), builtin);
  assert.deepEqual(registerApplicationPanelUsesRequestSchema.parse({ entry, panelUses: [use] }).panelUses, [use]);
  assert.equal(registerApplicationPanelUsesRequestSchema.safeParse({ entry, panelUses: [use], shared: true }).success, false);
  const entries = {
    applicationId, entry: { ...entry, home: use.path, entryKey: use.id }, panelUses: [use], groups: [{ key: "reports", names: { en: "Reports" }, sort: 0 }],
    framePanelId: "review-frame", theme: { light: { "--brand-primary": "#336699" } },
  };
  assert.deepEqual(applicationCatalogueEntriesSchema.parse(entries), entries);
  assert.equal(applicationPanelUseSchema.safeParse({ ...use, access: { kind: "domain-member" } }).success, false);
  const resolution = { applicationId, use, menu: { singleEntry: true, groups: [], panelUses: [] } };
  assert.deepEqual(applicationEntryResolutionSchema.parse(resolution), resolution);
});

test("all catalogue icons are available to domain applications while unknown keys are rejected", async () => {
  const { domainApplicationIconKeys } = await import("./panel-check");
  const { applicationIconKeys, recommendApplicationIcon } = await import("./application-icons");
  const { applicationPanelReferencesRequestSchema, applicationPanelUseSchema } = await import("./product-panels");
  const { applicationCatalogSchema } = await import("./platform-identity");
  const { applicationIdentityUpdateSchema } = await import("./application-catalogue");
  const request = { domainId: "test-domain", uses: [], delivery: { panels: [], projections: [] } };
  assert.deepEqual([...domainApplicationIconKeys], [...applicationIconKeys]);
  for (const icon of ["settings", "ontology", "book", "user-cog", "shield-check", "building-2"] as const) {
    assert.equal(domainApplicationIconKeys.includes(icon), true);
    assert.equal(applicationPanelReferencesRequestSchema.parse({ ...request, icon }).icon, icon);
  }
  assert.equal(applicationIdentityUpdateSchema.parse({ names: { en: "Legacy" }, descriptions: {}, icon: "not-a-platform-icon" }).icon, "not-a-platform-icon");
  const invalid = applicationPanelReferencesRequestSchema.safeParse({ ...request, icon: "not-a-platform-icon" });
  assert.equal(invalid.success, false);
  if (!invalid.success) assert.match(invalid.error.issues[0]!.message, /Choose one of app-window/);
  // Entry icons share the same unified icon list on write while keeping stored keys readable.
  const entryUse = { id: "entry-roles", pageKey: "roles", panelId: "panel-roles", path: "/applications/app-a/roles", names: { en: "Roles" }, icon: "user-cog" };
  assert.equal(applicationPanelUseSchema.parse(entryUse).icon, "user-cog");
  assert.equal(applicationPanelUseSchema.parse({ ...entryUse, icon: "legacy-stored-key" }).icon, "legacy-stored-key");
  assert.equal(applicationPanelUseSchema.safeParse({ ...entryUse, icon: "   " }).success, false);
  assert.equal(applicationPanelReferencesRequestSchema.parse({
    ...request,
    uses: [{ id: entryUse.id, panelId: entryUse.panelId, icon: "user-cog" }],
  }).uses[0]!.icon, "user-cog");
  assert.equal(applicationPanelReferencesRequestSchema.safeParse({
    ...request,
    uses: [{ id: entryUse.id, panelId: entryUse.panelId, icon: "not-a-platform-icon" }],
  }).success, false);
  // Navigation catalog preserves application groups for initial frame rendering.
  const catalogParsed = applicationCatalogSchema.parse([{
    id: "app-grouped", kind: "product", names: { en: "Grouped" }, descriptions: {}, icon: "app-window",
    rail: "apps", category: "business", sort: 10, entry: { path: "/applications/app-grouped", renderer: "panels" },
    scheduleAdapter: null, releaseId: null,
    groups: [{ key: "main", names: { en: "Main" }, sort: 0 }],
    panelUses: [{ ...entryUse, groupKey: "main" }],
    framePanelId: "builtin-product-platform-frame",
  }]);
  assert.deepEqual(catalogParsed[0]!.groups, [{ key: "main", names: { en: "Main" }, sort: 0 }]);
  const icon = recommendApplicationIcon("Knowledge");
  assert.ok(domainApplicationIconKeys.includes(icon));
  assert.equal(applicationPanelReferencesRequestSchema.parse({ ...request, icon }).icon, icon);
  assert.equal(applicationPanelReferencesRequestSchema.safeParse(request).success, true);
});

test("accepts a legacy hosted application entry without widening the panel registration response", async () => {
  const { applicationCatalogueEntriesSchema, applicationCatalogueRecordSchema } = await import("./application-catalogue");
  const { applicationPanelUsesResponseSchema } = await import("./product-panels");
  const entry = { path: "/applications/hosted-example" };
  const record = {
    id: "hosted-example", names: { en: "Existing hosted application" }, descriptions: {}, icon: "pages",
    source: "domain", canMaintain: true, canEditEntries: false, entryCount: 0, allowStandalone: true,
    entry, panelUses: [], groups: [],
  };
  assert.deepEqual(applicationCatalogueRecordSchema.parse(record).entry, entry);
  assert.equal(applicationCatalogueRecordSchema.safeParse({ ...record, entry: { ...entry, upstream: "private" } }).success, false);
  const entries = { applicationId: record.id, entry, panelUses: [] };
  assert.deepEqual(applicationCatalogueEntriesSchema.parse(entries), entries);
  assert.equal(applicationPanelUsesResponseSchema.safeParse(entries).success, false);
});

test("accepts application catalogue ordering on its query read", async () => {
  const { APPLICATION } = await import("./platform-object-types");
  const { productProjectionInputSchema } = await import("./product-panels");
  const query = (sort: string) => productProjectionInputSchema.safeParse({
    name: "Applications", description: "", visibility: "private", componentId: "@ontomato/sdk:PanelData",
    inputs: {}, outputs: {}, config: {},
    data: { apps: {
      source: { type: { kind: "PlatformObjectType", id: APPLICATION } }, read: "query", params: { sort: { literal: sort } },
    } },
  });

  for (const sort of ["id", "name", "updated"]) assert.equal(query(sort).success, true);
  assert.equal(query("structure").success, false);
});

test("declares application creation and editing forms from their actual sources", async () => {
  const { APPLICATION, platformObjectTypes } = await import("./platform-object-types");
  const { missingRequiredReadParameters } = await import("./panel-projection");
  const { productProjectionInputSchema } = await import("./product-panels");
  const projection = {
    name: "Application forms", description: "", visibility: "private", componentId: "@ontomato/sdk:PanelData",
    inputs: { application: { kind: "object", objectType: APPLICATION } }, outputs: {}, config: {},
  };
  const draft = { source: { type: { kind: "PlatformObjectType", id: APPLICATION } }, read: "createForm", params: {} };
  const edit = (section: string) => ({
    source: { object: { input: "application" } }, read: "form", params: { section: { literal: section } },
  });

  assert.equal(productProjectionInputSchema.safeParse({
    ...projection, data: { draft, identity: edit("identity"), entries: edit("entries") },
  }).success, true);
  assert.equal(productProjectionInputSchema.safeParse({ ...projection, data: { wrong: edit("create") } }).success, false);
  assert.deepEqual(missingRequiredReadParameters(platformObjectTypes[APPLICATION].reads!.form, {}), ["section"]);
});

test("declares grant reads for both resource classes and a panel-only template filter", async () => {
  const { PRODUCT_PANEL, PRODUCT_PROJECTION, platformObjectTypes } = await import("./platform-object-types");
  const { panelReadResultSchemas } = await import("./panel-operations");
  const { panelReadParameterSchemas } = await import("./panel-projection");

  for (const type of [PRODUCT_PANEL, PRODUCT_PROJECTION]) {
    assert.deepEqual(platformObjectTypes[type].reads?.grants,
      { source: "object", parameterMode: "fixed", params: {}, result: "platform:ProductAuthorization/ObjectAccess" });
  }
  const access = { grants: [{ policyId: "edit-policy", name: "Editors", verb: "EDIT" }], shared: false };
  const { productObjectAccessSchema } = await import("./object-policy-access");
  assert.deepEqual(productObjectAccessSchema.parse(access), access);
  const panelQuery = platformObjectTypes[PRODUCT_PANEL].reads?.query;
  assert.equal(panelQuery?.parameterMode === "fixed" && panelQuery.params.template, "productTemplate");
  assert.equal(panelReadParameterSchemas.productTemplate.safeParse(true).success, true);
  assert.equal(panelReadParameterSchemas.productTemplate.safeParse("true").success, false);
  const projectionQuery = platformObjectTypes[PRODUCT_PROJECTION].reads?.query;
  assert.equal(projectionQuery?.parameterMode === "fixed" && Object.hasOwn(projectionQuery.params, "template"), false);
  assert.equal(projectionQuery?.parameterMode === "fixed" && projectionQuery.params.componentId, "productProjectionComponent");
  assert.equal(projectionQuery?.parameterMode === "fixed" && projectionQuery.params.objectType, "productProjectionObjectType");
  assert.equal(panelQuery?.parameterMode === "fixed" && Object.hasOwn(panelQuery.params, "componentId"), false);
  assert.equal(panelQuery?.parameterMode === "fixed" && Object.hasOwn(panelQuery.params, "objectType"), false);
});

test("declares projection-only componentId and objectType catalog filters and derives bound object types from existing facts", async () => {
  const { productPanelCatalogQuerySchema } = await import("./product-catalog-query");
  const { METRIC_VIEW, ONTOLOGY_TYPE, PRODUCT_PROJECTION, TRIGGER, SDK_COMPONENT, platformObjectTypes } = await import("./platform-object-types");
  const { panelReadParameterSchemas } = await import("./panel-projection");

  assert.equal(productPanelCatalogQuerySchema.safeParse({ componentId: "@ontomato/sdk:ObjectList" }).success, false);
  assert.equal(productPanelCatalogQuerySchema.safeParse({ objectType: "Student" }).success, false);
  assert.deepEqual(productProjectionCatalogQuerySchema.parse({
    q: " tasks ",
    componentId: " @ontomato/sdk:ObjectList ",
    objectType: " platform:Trigger ",
    limit: "20",
  }), {
    q: "tasks",
    scope: "all",
    sort: "updated",
    limit: 20,
    componentId: "@ontomato/sdk:ObjectList",
    objectType: "platform:Trigger",
  });
  assert.deepEqual(productProjectionCatalogQuerySchema.parse({ componentId: "   ", objectType: "" }), {
    q: "",
    scope: "all",
    sort: "updated",
    limit: 20,
    componentId: undefined,
    objectType: undefined,
  });

  assert.equal(panelReadParameterSchemas.productProjectionComponent.safeParse("@ontomato/sdk:ObjectList").success, true);
  assert.equal(panelReadParameterSchemas.productProjectionComponent.safeParse("   ").success, false);
  assert.equal(panelReadParameterSchemas.productProjectionObjectType.safeParse("Student").success, true);
  assert.equal(panelReadParameterSchemas.productProjectionObjectType.safeParse("").success, false);
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.componentOptions?.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.componentOptions?.rowType, SDK_COMPONENT);
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.objectTypeOptions?.result, "panelRecordList");
  assert.equal(platformObjectTypes[PRODUCT_PROJECTION].reads?.objectTypeOptions?.rowType, ONTOLOGY_TYPE);

  assert.deepEqual(projectionBoundObjectTypes({
    data: { rows: { source: { type: { kind: "ObjectType", id: "Student" } }, read: "query", params: {} } },
    inputs: {},
  }), ["Student"]);
  assert.deepEqual(projectionBoundObjectTypes({
    data: {
      record: { source: { object: { input: "target" } }, read: "record", params: {} },
      rows: { source: { object: { literal: { className: "Order", primaryKey: "o-1" } } }, read: "list", params: {} },
    },
    inputs: { target: { kind: "object", objectType: "Course" } },
  }), ["Course", "Order"]);
  assert.deepEqual(projectionBoundObjectTypes({
    data: {},
    inputs: { target: { kind: "list", items: { kind: "object", objectType: "Order" } } },
    operations: {
      approve: { operation: { kind: "Action", id: "approveOrder" }, target: { input: "target" } },
      runNow: { operation: { kind: "PlatformOperation", id: "triggers.runNow" } },
    },
  }), ["Order", TRIGGER]);
  assert.deepEqual(projectionBoundObjectTypes({
    data: {},
    inputs: { target: { kind: "object", objectType: "@any" } },
    metricId: "m-1",
  }), [METRIC_VIEW]);
  assert.deepEqual(projectionBoundObjectTypes({
    data: {},
    inputs: {},
    conversationEntry: { target: { kind: "page-default" } },
  }), []);
});

test("application contracts accept optional allowStandalone toggle and route it to identity rather than entries", async () => {
  const { allowsStandalone, applicationCatalogSchema } = await import("./platform-identity");
  const {
    applicationCatalogueCreateSchema, applicationCatalogueRecordSchema, applicationEntriesUpdateSchema,
    applicationIdentityUpdateSchema,
  } = await import("./application-catalogue");

  assert.equal(allowsStandalone(undefined), true);
  assert.equal(allowsStandalone({}), true);
  assert.equal(allowsStandalone({ allowStandalone: true }), true);
  assert.equal(allowsStandalone({ allowStandalone: false }), false);

  const baseApp = {
    id: "app-one", kind: "product" as const, names: { en: "One" }, descriptions: {}, icon: "pages",
    rail: "apps" as const, category: "business" as const, sort: 1,
    entry: { path: "/applications/app-one", renderer: "panels" },
    scheduleAdapter: null, releaseId: null,
  };
  assert.equal(applicationCatalogSchema.parse([baseApp])[0]?.allowStandalone, undefined);
  assert.equal(applicationCatalogSchema.parse([{ ...baseApp, allowStandalone: false }])[0]?.allowStandalone, false);

  const identity = applicationIdentityUpdateSchema.parse({ names: { en: "One" }, descriptions: {}, icon: "pages", allowStandalone: false });
  assert.equal(identity.allowStandalone, false);
  assert.equal(applicationIdentityUpdateSchema.parse({ names: { en: "One" }, descriptions: {}, icon: "pages" }).allowStandalone, undefined);

  const createPayload = {
    entry: { path: "/applications/app-one", renderer: "panels" as const },
    panelUses: [],
    declaration: { names: { en: "One" }, descriptions: {}, icon: "pages", groups: [] },
    initialOpenEntryIds: [],
    allowStandalone: false,
  };
  assert.equal(applicationCatalogueCreateSchema.parse(createPayload).allowStandalone, false);
  assert.equal(
    applicationEntriesUpdateSchema.safeParse({
      entry: { path: "/applications/app-one", renderer: "panels" }, panelUses: [], allowStandalone: false,
    }).success,
    false,
  );

  const record = applicationCatalogueRecordSchema.parse({
    id: "app-one", names: { en: "One" }, descriptions: {}, icon: "pages", source: "domain",
    canMaintain: true, canEditEntries: true, entryCount: 0, allowStandalone: false,
    entry: { path: "/applications/app-one", renderer: "panels" }, panelUses: [], groups: [],
  });
  assert.equal(record.allowStandalone, false);
});

test("built-in native entries validate in catalog and menu schemas while domain write contracts reject them", async () => {
  const { applicationCatalogSchema } = await import("./platform-identity");
  const {
    applicationEntryMenuSchema, builtinNativeEntrySchema, isNativeApplicationEntry,
    registerApplicationPanelUsesRequestSchema,
  } = await import("./product-panels");

  const nativeEntry = builtinNativeEntrySchema.parse({
    id: "system-monitor",
    pageKey: "system-monitor",
    kind: "native",
    path: "/settings/records/system-monitor",
    icon: "activity",
    groupKey: "records",
    names: { en: "System monitoring", "zh-CN": "系统监控" },
  });
  assert.equal(isNativeApplicationEntry(nativeEntry), true);

  assert.equal(
    builtinNativeEntrySchema.safeParse({ ...nativeEntry, panelId: "builtin-product-audit-log" }).success,
    false,
  );
  assert.equal(
    builtinNativeEntrySchema.safeParse({ ...nativeEntry, inputs: { a: { literal: "x" } } }).success,
    false,
  );
  assert.equal(
    builtinNativeEntrySchema.safeParse({ ...nativeEntry, defaultAgent: { kind: "id", id: "agent-1" } }).success,
    false,
  );
  assert.equal(
    registerApplicationPanelUsesRequestSchema.safeParse({
      entry: { path: "/applications/app-one", renderer: "panels" },
      panelUses: [nativeEntry],
    }).success,
    false,
  );

  const panelEntry = {
    id: "audit-log",
    pageKey: "audit-log",
    panelId: "builtin-product-audit-log",
    path: "/settings/records/audit-log",
    icon: "clipboard-list",
    groupKey: "records",
    names: { en: "Audit log", "zh-CN": "审计日志" },
  };
  assert.equal(isNativeApplicationEntry(panelEntry), false);

  const menu = applicationEntryMenuSchema.parse({
    singleEntry: false,
    names: { en: "System settings" },
    groups: [{ key: "records", names: { en: "Logs and monitoring" }, sort: 3 }],
    panelUses: [panelEntry, nativeEntry],
  });
  assert.equal(menu.panelUses.length, 2);

  const catalog = applicationCatalogSchema.parse([{
    id: "settings", kind: "native", names: { en: "System settings" }, descriptions: {}, icon: "settings",
    rail: "bottom", category: "admin", sort: 20,
    entry: { path: "/settings", renderer: "settings", entryKey: nativeEntry.id, home: nativeEntry.path },
    scheduleAdapter: null, releaseId: null,
    framePanelId: "builtin-product-platform-frame",
    allowStandalone: false,
    groups: [{ key: "records", names: { en: "Logs and monitoring" }, sort: 3 }],
    panelUses: [panelEntry, nativeEntry],
  }]);
  assert.equal(catalog[0]?.panelUses?.filter(isNativeApplicationEntry).length, 1);
});

test("applicationPanelUseSchema accepts pageComposer bottom/none and rejects invalid values or native pageComposer", () => {
  const base = {
    id: "home",
    pageKey: "home",
    panelId: "builtin-product-personal-workspace",
    path: "/home", names: { en: "Home" },
  };
  assert.equal(applicationPanelUseSchema.parse({ ...base, pageComposer: "none" }).pageComposer, "none");
  assert.equal(applicationPanelUseSchema.parse({ ...base, pageComposer: "bottom" }).pageComposer, "bottom");
  assert.equal(applicationPanelUseSchema.safeParse({ ...base, pageComposer: "inline" }).success, false);
  assert.equal(builtinNativeEntrySchema.safeParse({
    id: "native-entry",
    pageKey: "native-entry",
    kind: "native",
    path: "/settings/native",
    names: { en: "Native page" },
    pageComposer: "none",
  }).success, false);
});

test("applicationSourceManifestSchema rejects author-supplied entry.home and matches panel entry contract", async () => {
  const { applicationSourceManifestSchema } = await import("./application-catalogue");
  const validManifest = {
    declaration: { names: { en: "Inventory" }, descriptions: {}, icon: "builder", groups: [] },
    entry: { path: "/applications/inventory", renderer: "panels" as const },
    panelUses: [],
  };
  assert.deepEqual(applicationSourceManifestSchema.parse(validManifest).entry, {
    path: "/applications/inventory",
    renderer: "panels",
  });

  const withHome = applicationSourceManifestSchema.safeParse({
    ...validManifest,
    entry: { ...validManifest.entry, home: "/applications/inventory/main" },
  });
  assert.equal(withHome.success, false);
  if (!withHome.success) {
    assert.match(withHome.error.issues[0]?.message ?? "", /derived by the platform/i);
  }
});
