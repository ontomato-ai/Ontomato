import { afterEach, expect, it, vi } from "vitest";
import { h } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { appsSdkComponentCatalogEntrySchema } from "@ontomato/contracts/apps-sdk";
import { expandPanelAuthoringMember } from "@ontomato/contracts/panel-authoring-expansion";
import { panelAuthoringManifestSchema } from "@ontomato/contracts/panel-authoring";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import type { ProductPanelReadRequest } from "@ontomato/contracts/panel-host";
import { applicationPanelUseSchema, type ProductProjection } from "@ontomato/contracts/product-panels";
import { platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { platformTaskRunSchema, platformTaskSchema } from "@ontomato/contracts/platform-schedules";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import { platformRoutes } from "@ontomato/platform-shell/routes";
import { components } from "../../../../../packages/apps-sdk/src/catalogue";
import examples from "../../../../../packages/contracts/examples/platform-schedules.json";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import { DETAIL_SELECTIONS, detailSelectionGuard } from "../../../../../packages/platform-web/src/detail-selection";
import { panelEntryGuard, unknownAddressRoute } from "../../../../../packages/platform-web/src/panel-entries";
import { catalogFixture } from "../../../../../packages/platform-web/src/__tests__/fixtures";
import source from "../../../../../packages/platform-schedules/resources/builtin-panels/schedules/panel.json";
import html from "../../../../../packages/platform-schedules/resources/builtin-panels/schedules/panel.html?raw";
import module from "../../../../../packages/platform-schedules/resources/builtin-panels/schedules/panel.mjs?raw";
import runDetailSource from "../../../../../packages/platform-schedules/resources/builtin-panels/scheduled-task-run-detail/panel.json";
import runDetailHtml from "../../../../../packages/platform-schedules/resources/builtin-panels/scheduled-task-run-detail/panel.html?raw";
import runDetailModule from "../../../../../packages/platform-schedules/resources/builtin-panels/scheduled-task-run-detail/panel.mjs?raw";
import { createTriggerReadPresenter } from "../../../../../packages/platform-schedules/src/panel-reads";
import { confirmDiscard, sentPanelReadItems, humanIntents, installPlatform, leaveFrame, mountPlatformPage, nothingAt, panelAnswer, panelRecord, panelSnapshot } from "./panel-frame";

const application = catalogFixture().find(app => app.id === "schedules")!;
const use = applicationPanelUseSchema.parse(application.panelUses![0]!);
const id = "00000000-0000-4000-8000-000000000001";
const operationId = "renew.renewCredential";
const deleteOperation = "tasks.delete";
const deleteMessage = "Task “Nightly test” deleted";
const taskId = "10000000-0000-4000-8000-000000000001";
const runId = "20000000-0000-4000-8000-000000000001";
const sessionId = "40000000-0000-4000-8000-000000000001";
const conversationResultLink = {
  appId: "agents",
  path: `/agents/chat?sessionId=${sessionId}`,
  object: { className: "platform:AgentSession", primaryKey: sessionId },
};
const plainResultLink = { appId: "operations", path: "/reports/non-conversation" };
const run = { ...examples.runs.find(item => item.response.status === "completed")!.response, id: runId, taskId, resultLink: conversationResultLink };
const olderRun = {
  ...run, id: "20000000-0000-4000-8000-000000000002", result: "Earlier run result",
  executionDetails: { source: "owner snapshot" }, resultLink: plainResultLink,
};
function toRunRecord(item: {
  id: string;
  trigger: string;
  status: string;
  startedAt: string;
  resultSummary: string | null;
  result: string | null;
  executionDetails: Record<string, unknown> | null;
  resultLink: { path: string; object?: { className: string; primaryKey: string } } | null;
}) {
  return {
    primaryKey: item.id,
    label: `Scheduled · ${item.status}`,
    subtitle: item.resultSummary ?? "",
    fields: {
      status: item.status,
      trigger: item.trigger,
      startedAt: item.startedAt,
      ...(item.resultSummary ? { resultSummary: item.resultSummary } : {}),
      ...(item.result !== null ? { result: item.result } : {}),
      ...(item.executionDetails !== null ? { executionDetails: { kind: "json" as const, value: item.executionDetails } } : {}),
      ...(item.resultLink?.path ? { resultPath: item.resultLink.path } : {}),
      ...(item.resultLink ? { resultLink: { kind: "json" as const, value: item.resultLink } } : {}),
      ...(item.resultLink?.object
        ? { resultObject: { kind: "reference" as const, ...item.resultLink.object, label: "View result" } }
        : {}),
    },
    tones: { status: "success" as const },
    outputs: {
      resultPath: item.resultLink?.path ?? "",
      isRunning: item.status === "running",
    },
  };
}
const row = {
  primaryKey: taskId,
  label: "Nightly test",
  fields: {
    application: "agents",
    targetKind: "application",
    targetName: "Agents",
    status: "PUBLISHED",
    definitionStatus: "Published",
    version: 1,
    settings: "Agent: Daily helper",
    frequency: "Every Monday",
    state: "off",
    stateLabel: "Switched off",
    enabled: false,
    revision: 1,
    pauseCode: "",
    nextRun: "",
    timeZone: "UTC",
    notifyEmail: "",
    lastRun: "completed",
    lastRunAt: "2026-11-21T00:00:00Z",
    lastRunSummary: "Finished",
    latestResultPath: "",
  },
  tones: { state: "info" as const, stateLabel: "info" as const, lastRun: "success" as const },
  outputs: {
    revision: 1,
    definitionStatus: "PUBLISHED",
    targetKind: "application",
    enabled: false,
    paused: false,
    pauseCode: "",
    latestResultPath: "",
    isRunning: false,
  },
};
const operationsRow = {
  ...row,
  primaryKey: "10000000-0000-4000-8000-000000000002",
  label: "Operations test",
  fields: { ...row.fields, application: "operations", targetName: "Operations", lastRunSummary: "" },
};
const pausedRow = {
  ...operationsRow,
  fields: {
    ...operationsRow.fields,
    state: "paused: The application form changed.",
    stateLabel: "Paused",
    enabled: true,
    pauseCode: "definition_changed",
    pauseReason: "The application form changed.",
  },
  tones: { ...operationsRow.tones, state: "warning" as const, stateLabel: "warning" as const },
  outputs: {
    ...operationsRow.outputs,
    enabled: true,
    paused: true,
    pauseCode: "definition_changed",
  },
};
const otherApplications = Array.from({ length: 4 }, (_, index) => ({
  ...row,
  primaryKey: `10000000-0000-4000-8000-00000000000${index + 3}`,
  label: `Application ${index + 1} task`,
  fields: {
    ...row.fields,
    application: `app-schedule-fixture-${index + 1}`,
    targetName: `app-schedule-fixture-${index + 1}`,
    lastRunSummary: "",
  },
}));
const allTaskRows = [row, pausedRow, ...otherApplications];
const countsFixture = [
  { key: "", label: "All", count: allTaskRows.length },
  { key: "agents", label: "Agents", count: 1 },
  { key: "operations", label: "Operations", count: 1 },
  ...otherApplications.map(item => ({ key: item.fields.application, label: item.fields.targetName, count: 1 })),
];
const target = { kind: "object", objectType: "platform:Application", primaryKey: "schedules" };
const objectTypes = Object.fromEntries(Object.entries(platformObjectTypes).map(([type, entry]) => [
  type,
  platformTypeTableEntrySchema.parse({ ...entry, operations: entry.operations?.map(id => {
    const form = id === "platform:Trigger.save" || id === "triggers.create";
    return {
      id, kind: form ? "form.save" : "action", effect: "write", batch: false, inputSchema: {},
      target: form ? { source: "draft" } : { source: "input", input: type === "platform:Application" ? "application" : "task" },
    };
  }) }),
]));
const { members: authoring, ...manifest } = panelAuthoringManifestSchema.parse(source.manifest);
const catalogue = components.map(component => appsSdkComponentCatalogEntrySchema.parse({
  ...component, ports: { props: [], events: [], slots: [] },
}));
const projections = new Map<string, ProductProjection>();
const members = Object.fromEntries(Object.entries(authoring).map(([name, definition]) => {
  if (!("component" in definition)) return [name, definition];
  const { projection, placement } = expandPanelAuthoringMember(name, definition, { state: manifest.state, typeTable: { objectTypes }, components: catalogue });
  projections.set(definition.id!, {
    ...projection, id: definition.id!, name, description: name, visibility: "platform",
    domainId: null, ownerId: null, editable: false, revision: 1,
    createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z",
  });
  return [name, { ...placement, target: { projectionId: definition.id! } }];
}));
const runDetailPanelId = "builtin-product-scheduled-task-run-detail";
const { members: runDetailAuthoring, ...runDetailManifest } = panelAuthoringManifestSchema.parse(runDetailSource.manifest);
const runDetailMembers = Object.fromEntries(Object.entries(runDetailAuthoring).map(([name, definition]) => {
  if (!("component" in definition)) return [name, definition];
  const { projection, placement } = expandPanelAuthoringMember(name, definition, { state: runDetailManifest.state, typeTable: { objectTypes }, components: catalogue });
  projections.set(definition.id!, {
    ...projection, id: definition.id!, name: definition.name ?? name, description: definition.description ?? name, visibility: "platform",
    domainId: null, ownerId: null, editable: false, revision: 1,
    createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z",
  });
  return [name, { ...placement, target: { projectionId: definition.id! } }];
}));
const runDetailPanel = {
  ...panelRecord(runDetailPanelId, "Scheduled task run detail", definePanel({ ...runDetailManifest, members: runDetailMembers })),
  visibility: "platform" as const, domainId: null, ownerId: null, editable: false as const,
  content: { html: runDetailHtml, module: runDetailModule, messages: runDetailSource.content.messages },
};
const panel = {
  ...panelRecord(use.panelId, "Scheduled tasks", definePanel({ ...manifest, members })),
  visibility: "platform" as const, domainId: null, ownerId: null, editable: false as const,
  content: { html, module, messages: source.content.messages },
};

const nestedSchedules = { ...panel, id: "builtin-product-schedules-embedded-test" };
const agentId = "30000000-0000-4000-8000-000000000001";
const triggerRef = { className: "platform:Trigger", primaryKey: taskId };
const parent = {
  ...panelRecord(use.panelId, "Schedule composer host", definePanel({
    state: {
      compose: { type: { kind: "scalar", type: "string" }, default: "new" },
      created: { type: { kind: "object", objectType: "platform:Trigger" } },
      cancelled: { type: { kind: "scalar", type: "boolean" } },
      initialValues: { type: { kind: "json" }, default: { "/task/title": "Review", "/instruction": "Summarize the conversation" } },
    },
    members: {
      schedules: {
        target: { panelId: nestedSchedules.id },
        inputs: {
          workspace: { literal: "agent" }, app: { literal: "agents" }, workspaceAgent: { literal: agentId },
          workspaceCompose: { state: "compose" }, initialValues: { state: "initialValues" },
          chatPath: { literal: "/applications/conversation-host/workbench" },
        },
        outputs: {
          workspaceCompose: { state: "compose" }, createdTask: { state: "created" }, createCancelled: { state: "cancelled" },
        },
      },
    },
  })),
  visibility: "platform" as const, domainId: null, ownerId: null, editable: false as const,
};
parent.content.html = `<div>
  <button data-change-default @click="changeDefault">Change default</button>
  <button data-reopen @click="reopen">Reopen</button>
  <output :data-created="values.created?.primaryKey" :data-cancelled="values.cancelled"></output>
  <projection slot="schedules"></projection>
</div>`;
parent.content.module = `import { mountPanel, usePanelContext } from "@ontomato/sdk/panel";
await mountPanel({
  setup() {
    const { state } = usePanelContext().instance;
    return {
      values: state.values,
      changeDefault: () => state.set("initialValues", { "/task/title": "Next draft" }),
      reopen: () => state.set("compose", "new"),
    };
  },
});`;

afterEach(() => {
  leaveFrame();
  useApplicationCatalog().applications.value = [];
});

it("exposes structured result object references on latest and single-run panel records", () => {
  const task = platformTaskSchema.parse({
    ...examples.creates.find(item => item.name === "agents-instruction")!.response,
    id: taskId,
    latestResult: { runId, link: conversationResultLink },
  });
  const singleRun = platformTaskRunSchema.parse(run);
  const presenter = createTriggerReadPresenter("en", key => key);
  const row = presenter.rows([{ task, attention: { isRunning: false, needsIntervention: false, attentionGroup: "none" } }])[0]!;
  expect(row.fields.latestResultLink).toEqual({ kind: "json", value: conversationResultLink });
  expect(row.outputs?.latestResultPath).toBe(conversationResultLink.path);
  const record = presenter.runRecord(runId, singleRun);
  expect(record.fields.resultLink).toEqual({ kind: "json", value: conversationResultLink });
  expect(record.fields.resultObject).toMatchObject({
    kind: "reference", className: "platform:AgentSession", primaryKey: sessionId,
  });
  expect(record.outputs?.resultPath).toBe(conversationResultLink.path);
});

it("removes usePanelData, setInterval, and business-data PanelData members from the schedules builtin panel", () => {
  expect(module).not.toContain("usePanelData");
  expect(module).not.toContain("setInterval");
  for (const [name, definition] of Object.entries(authoring)) {
    if ("component" in definition && definition.component === "PanelData") {
      expect(name).toBe("renew");
      expect(definition.data).toBeUndefined();
    }
  }
});

it.each([
  { scenario: "normalizes a legacy address and renews", credentialStatus: "renewal-required", refused: false },
  { scenario: "keeps the schedule panel open when renewal is refused", credentialStatus: "renewal-required", refused: true },
  { scenario: "opens without renewing a valid credential", credentialStatus: "valid", refused: false },
  { scenario: "opens without renewing when there are no remote tasks", credentialStatus: "no-remote-tasks", refused: false },
  { scenario: "shows the selected task, its history and editing inline in the agent workspace", credentialStatus: "valid", refused: false, inline: true },
  { scenario: "opens an unconfigured conversation run result through the provider link", credentialStatus: "valid", refused: false, unconfiguredResult: true },
  { scenario: "opens a configured conversation focus result in the owning chat surface", credentialStatus: "valid", refused: false, focusNavigation: "conversation" },
  { scenario: "prefills editable values and returns create outcomes to an embedding panel", credentialStatus: "valid", refused: false, embedded: true },
  { scenario: "opens a configured conversation latest result in the owning chat surface", credentialStatus: "valid", refused: false, embedded: true, resultNavigation: "conversation" },
  { scenario: "keeps a configured non-conversation latest result on the provider link", credentialStatus: "valid", refused: false, embedded: true, resultNavigation: "plain" },
])("$scenario", async ({ credentialStatus, refused, inline, embedded, unconfiguredResult, resultNavigation, focusNavigation }) => {
  const destination = { render: () => h("div") };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { ...platformRoutes.layout, component: RouterView, children: [
      { path: "/agents/chat", name: "test-agent-chat", component: destination },
      { path: "/applications/conversation-host/workbench", name: "test-conversation-host", component: destination },
      { path: "/reports/non-conversation", name: "test-non-conversation-result", component: destination },
    ] }, unknownAddressRoute,
  ] });
  router.beforeEach(detailSelectionGuard(DETAIL_SELECTIONS));
  router.beforeEach(panelEntryGuard(router));
  const shouldRenew = credentialStatus === "renewal-required";
  let ownerCredentialStatus = credentialStatus;
  const historyReads: Array<string | null> = [];
  let checkHistory = false;
  const writes = humanIntents((operation) => {
    if (operation === deleteOperation) return { kind: "success", message: deleteMessage, data: { id: taskId } };
    if (embedded) return {
      kind: "success", data: { id: taskId }, created: { objectType: triggerRef.className, primaryKey: taskId },
      affected: { objects: [{ objectType: triggerRef.className, primaryKey: taskId }], objectTypes: [triggerRef.className] },
    };
    return { kind: "success", data: {} };
  }, undefined, {
    admitted(member, inputs) {
      if (member === "newForm") return {
        save: {
          kind: "form.save", handlerRef: "triggers.create", effect: "write", label: "Create task", batch: false,
          target: { source: "draft", slot: member }, inputSchema: {}, resultSchema: {},
        },
      };
      if ((member === "tasks" || member === "opDelete") && inputs.task) return {
        delete: {
          kind: "action", handlerRef: "triggers.delete", effect: "write", label: "Delete task", batch: false,
          target: { source: "input", input: "task" }, inputSchema: {}, resultSchema: {},
        },
      };
      return {};
    },
  });
  const entryUse = focusNavigation
    ? { ...use, inputs: { ...use.inputs, chatPath: { literal: "/applications/conversation-host/workbench" } } }
    : use;
  const sent = installPlatform(request => {
    const { path } = request;
    if (path === "/api/data-query/platform/applications/schedules/panel-uses")
      return Response.json({ data: { applicationId: application.id, entry: application.entry, panelUses: [entryUse] } });
    const entryPanel = embedded ? parent : panel;
    if (path === `/api/product-panels/${entryPanel.id}`) return panelAnswer(entryPanel, request);
    if (path === `/api/product-panels/${runDetailPanel.id}`) return panelAnswer(runDetailPanel, request);
    if (path === `/api/product-panels/${entryPanel.id}/snapshot`) return panelSnapshot(entryPanel, Object.fromEntries(projections), request);
    if (path === `/api/product-panels/${nestedSchedules.id}/snapshot`) return panelSnapshot(nestedSchedules, Object.fromEntries(projections), request);
    if (path === `/api/product-panels/${runDetailPanel.id}/snapshot`) return panelSnapshot(runDetailPanel, Object.fromEntries(projections), request);
    if (path === "/api/product-panels/nested") {
      const { memberPath } = request.body as { memberPath: Array<{ member: string }> };
      const { id, revision, manifest, content } = memberPath.at(-1)?.member === "schedules" ? nestedSchedules : runDetailPanel;
      return Response.json({ panel: { id, revision, manifest, content } });
    }
    if (path.startsWith("/api/product-projections/")) return Response.json({ projection: projections.get(path.split("/").at(-1)!) });
    if (path === "/api/product-panels/read") {
      const body = request.body as ProductPanelReadRequest;
      const member = body.memberPath.at(-1)!.member;
      if ("operations" in body && member === "tasks") {
        return Response.json({
          status: "ready",
          value: {
            setEnabled: {
              kind: "action", handlerRef: "triggers.setEnabled", effect: "write", label: "Toggle task", batch: false,
              target: { source: "row" }, inputSchema: {}, resultSchema: {},
            },
            publish: {
              kind: "action", handlerRef: "triggers.setStatus", effect: "write", label: "Publish", batch: false,
              target: { source: "row" }, inputSchema: {}, resultSchema: {},
            },
            unuse: {
              kind: "action", handlerRef: "triggers.setStatus", effect: "write", label: "Mark unused", batch: false,
              target: { source: "row" }, inputSchema: {}, resultSchema: {},
            },
            runNow: {
              kind: "action", handlerRef: "triggers.runNow", effect: "write", label: "Run now", batch: false,
              target: { source: "row" }, inputSchema: {}, resultSchema: {},
            },
            delete: {
              kind: "action", handlerRef: "triggers.delete", effect: "write", label: "Delete task", batch: false,
              target: { source: "row" }, inputSchema: {}, resultSchema: {},
            },
          },
        });
      }
      if ("operations" in body && (member === "opDelete" || member === "newForm")) return writes(request)!;
      if ("operations" in body) return Response.json({ status: "ready", value: member === "renew" ? {
        renewCredential: {
          kind: "action", label: "Renew background credential", handlerRef: "triggers.renewCredential",
          effect: "write", batch: false, target: { source: "input", input: "application" }, inputSchema: {}, resultSchema: {},
        },
      } : {} });
      if (member === "pageNotice" && body.dataName === "record") {
        return Response.json({
          status: "ready",
          value: {
            primaryKey: "status",
            label: "Status",
            fields: {},
            outputs: {
              canCreate: true,
              createBlockedReason: "",
              hasCredentialPaused: refused,
              credentialStatus: ownerCredentialStatus,
            },
          },
        });
      }
      if (member === "appFilter" && body.dataName === "counts") {
        return Response.json({ status: "ready", value: countsFixture });
      }
      if (member === "tasks" && body.dataName === "rows") {
        const link = resultNavigation === "plain" ? plainResultLink : conversationResultLink;
        const rows = resultNavigation ? [{
          ...row,
          fields: {
            ...row.fields,
            latestResultPath: link.path,
            latestResultLink: { kind: "json" as const, value: link },
            hasLatestResult: true,
            resultActionState: "latest",
            resultStateLabel: "View result",
          },
          outputs: { ...row.outputs, latestResultPath: link.path },
        }] : allTaskRows;
        const app = typeof body.inputs.scope === "string" ? body.inputs.scope : "";
        const search = typeof body.inputs.search === "string" ? body.inputs.search.trim().toLowerCase() : "";
        const selected = body.inputs.workspace === "agent" && typeof body.inputs.selectedTask === "object"
          ? (body.inputs.selectedTask as { primaryKey?: string } | null)?.primaryKey
          : undefined;
        const filtered = rows.filter((item) => {
          if (selected && item.primaryKey !== selected) return false;
          if (app && item.fields.application !== app) return false;
          if (search && !item.label.toLowerCase().includes(search)) return false;
          return true;
        });
        return Response.json({ status: "ready", value: filtered });
      }
      if ((body.memberPath.at(-2)?.member === "focus" || member === "runDetail") && body.dataName === "record") {
        return Response.json({ status: "ready", value: toRunRecord(body.inputs.runId === olderRun.id ? olderRun : run) });
      }
      if (member === "history" && body.dataName === "rows") {
        if (!checkHistory) return Response.json({ status: "ready", value: { rows: [toRunRecord(run)] } });
        const cursor = body.runtimeParams?.cursor === "older" ? "older" : null;
        const firstAttempt = !historyReads.includes(cursor);
        historyReads.push(cursor);
        if (firstAttempt) return Response.json({ status: "error", message: "Run records unavailable" });
        return Response.json({
          status: "ready",
          value: { rows: [toRunRecord(cursor ? olderRun : run)], ...(cursor ? {} : { nextCursor: "older" }) },
        });
      }
      if (body.dataName === "record") {
        const targetId = (body.inputs.target as { primaryKey?: string } | undefined)?.primaryKey;
        const found = allTaskRows.find(item => item.primaryKey === targetId) ?? row;
        return Response.json({ status: "ready", value: found });
      }
      if (body.dataName === "createForm") {
        expect(body.inputs.defaultAgentId).toBe(embedded ? agentId : undefined);
        return Response.json({ status: "ready", value: {
          fields: ["/task/title", "/instruction", "/agentId"].map(path => ({
            path, label: path, readOnly: false, required: true, valueSchema: { type: "string" }, control: { kind: "text" },
          })),
          values: { task: { title: "" }, instruction: "", agentId: body.inputs.defaultAgentId ?? "" },
          errors: [], save: { method: "POST", path: "/scheduled-tasks", bodySchema: {} },
        } });
      }
      if (body.dataName === "form") {
        return Response.json({ status: "ready", value: {
          fields: [], values: {}, errors: [], revision: 1,
          save: { method: "PUT", path: `/scheduled-tasks/${taskId}`, bodySchema: {} },
        } });
      }
      return Response.json({ status: "empty" });
    }
    if (embedded && path.startsWith("/api/panel-operation")) return writes(request) ?? nothingAt(request);
    if (path === "/api/panel-operations/intents") {
      if (refused) return Response.json({ error: { code: "DEPENDENCY_UNAVAILABLE", message: "Credential service unavailable" } }, { status: 503 });
      if ((request.body as { operationId: string }).operationId === deleteOperation) return writes(request)!;
      return Response.json({ intentId: id, operationId, label: "Renew background credential", confirmation: { kind: "none" } });
    }
    if (path === `/api/panel-operation-intents/${id}`)
      return Response.json({ intentId: id, operationId, label: "Renew background credential", confirmation: { kind: "none" } });
    if (path === `/api/panel-operations/intents/${id}/dispatch`) {
      ownerCredentialStatus = "valid";
      return Response.json({
        kind: "dispatched", intentId: id,
        outcome: { kind: "success", data: {}, affected: { objects: [], objectTypes: ["platform:Trigger"] } },
      });
    }
    if (path.startsWith("/api/panel-operation-intents/") || path.startsWith("/api/panel-operations/intents/")) {
      return writes(request) ?? nothingAt(request);
    }
    return nothingAt(request);
  }, router);
  useApplicationCatalog().applications.value = catalogFixture();
  await router.push(inline
    ? `/schedules?workspace=agent&app=agents&selectedTask=${taskId}`
    : shouldRenew && !refused ? `/schedules?app=agents&taskId=${taskId}&runId=${runId}` : "/schedules");
  const { app, element } = mountPlatformPage(() => h(RouterView), router);
  try {
    const noticeReads = () => sentPanelReadItems(sent).filter(({ body }) => {
      const read = body as ProductPanelReadRequest;
      return read.memberPath[0].member === "pageNotice" && "dataName" in read && read.dataName === "record";
    });
    if (embedded) {
      const field = (path: string) => element.querySelector<HTMLInputElement>(`[data-field="${path}"] input`)!;
      const button = (selector: string) => element.querySelector<HTMLButtonElement>(selector)!;
      const output = () => element.querySelector("output")!;
      const formActions = ".schedules-form-actions";
      await vi.waitFor(() => expect(field("/task/title")?.value ?? element.querySelector("[role=alert]")?.textContent).toBe("Review"));
      expect(field("/instruction").value).toBe("Summarize the conversation");
      expect(field("/agentId").value).toBe(agentId);
      expect(field("/task/title").readOnly).toBe(false);
      field("/task/title").value = "Edited title";
      field("/task/title").dispatchEvent(new Event("input", { bubbles: true }));
      button("[data-change-default]").click();
      await vi.waitFor(() => expect(field("/task/title").value).toBe("Edited title"));

      button(`${formActions} button.el-button--primary`).click();
      await vi.waitFor(() => expect(output().dataset.created).toBe(taskId));
      expect(sent).toContainEqual(expect.objectContaining({
        path: "/api/panel-operations/intents",
        body: expect.objectContaining({ call: expect.objectContaining({
          input: expect.objectContaining({ values: { task: { title: "Edited title" }, instruction: "Summarize the conversation", agentId } }),
        }) }),
      }));

      button("[data-reopen]").click();
      await vi.waitFor(() => expect(field("/task/title")?.value).toBe("Next draft"));
      expect(output().dataset.created).toBeUndefined();
      field("/task/title").value = "Discard this change";
      field("/task/title").dispatchEvent(new Event("input", { bubbles: true }));
      button(`${formActions} > button:not(.el-button--primary)`).click();
      expect(output().dataset.cancelled).toBeUndefined();
      await confirmDiscard();
      await vi.waitFor(() => expect(output().dataset.cancelled).toBe("true"));
      expect(element.querySelector('[data-form="create"]')).toBeNull();
      if (resultNavigation) {
        const resultButton = await vi.waitFor(() => {
          const button = element.querySelector<HTMLButtonElement>('[data-local-action="viewResult"]');
          expect(button).not.toBeNull();
          return button!;
        });
        resultButton.click();
        if (resultNavigation === "conversation") {
          await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/applications/conversation-host/workbench"));
          expect(router.currentRoute.value.query.sessionId).toBe(sessionId);
        } else {
          await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(plainResultLink.path));
        }
      }
      return;
    }
    if (inline) {
      await vi.waitFor(() => {
        expect(element.querySelectorAll(".schedules-list-col .sdk-sts-card")).toHaveLength(1);
        expect(element.querySelector(".schedules-inline-section .schedules-runs .sdk-object-list-card")).not.toBeNull();
      });
      expect(document.querySelector(".el-drawer")).toBeNull();
      expect(element.querySelector(".schedules-toolbar")).toBeNull();

      const heading = element.querySelector(".schedules-shell > .sdk-page-header");
      expect(heading).not.toBeNull();
      await router.push("/schedules?workspace=agent&app=agents&workspaceCompose=new");
      await vi.waitFor(() => expect(element.querySelector('[data-form="create"]')).not.toBeNull());
      expect(element.querySelector(".schedules-shell > .sdk-page-header")).toBe(heading);

      await router.push(`/schedules?workspace=agent&app=agents&selectedTask=${taskId}&workspaceCompose=edit`);
      await vi.waitFor(() => expect(element.querySelector('.schedules-inline-section [data-form="edit"]')).not.toBeNull());
      expect(document.querySelector(".el-dialog")).toBeNull();
      return;
    }
    if (!shouldRenew) {
      await vi.waitFor(() => expect(element.querySelector(".schedules-list-col .sdk-sts-card")?.textContent).toContain("Finished"));
      expect(noticeReads()).toHaveLength(1);
      expect(sent.some(({ path }) => path === "/api/panel-operations/intents")).toBe(false);
      if (unconfiguredResult || focusNavigation) {
        await router.push(`/schedules?taskId=${taskId}&runId=${runId}`);
        const focus = `.schedules-focus[data-run="${runId}"]`;
        const resultButton = await vi.waitFor(() => {
          const button = document.body.querySelector<HTMLButtonElement>(`${focus} .sdk-typed-value-link`);
          expect(button).not.toBeNull();
          return button!;
        });
        expect(document.body.querySelector<HTMLElement>(`${focus} [data-action="run-result"]`)).not.toBeNull();
        resultButton.click();
        await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(
          focusNavigation ? "/applications/conversation-host/workbench" : "/agents/chat",
        ));
        expect(router.currentRoute.value.query.sessionId).toBe(sessionId);
      }
      return;
    }
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({
      path: "/api/panel-operations/intents",
      body: { applicationId: "schedules", useId: use.id, operationId, call: { target, input: {} } },
    })));
    if (refused) {
      await vi.waitFor(() => expect(element.querySelector(".schedules [role=alert]")?.textContent).toContain("Credential service unavailable"));
      expect(noticeReads()).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ path: `/api/panel-operations/intents/${id}/dispatch` })));
      await vi.waitFor(() => expect(sentPanelReadItems(sent)).toContainEqual(expect.objectContaining({
        body: expect.objectContaining({
          memberPath: [{ member: "focus" }, { member: "summary" }], dataName: "record",
          inputs: { target: { className: "platform:Trigger", primaryKey: taskId }, runId },
        }),
      })));
      await vi.waitFor(() => expect(router.currentRoute.value.query.taskId).toBeUndefined());
      expect(router.currentRoute.value.query).toEqual({
        app: "agents", selectedTask: taskId, runId,
      });
      await vi.waitFor(() => expect(document.body.querySelector(`.schedules-focus[data-run="${runId}"]`)).not.toBeNull());
      await vi.waitFor(() => expect(noticeReads()).toHaveLength(2));
      expect(sent.filter(({ path }) => path === `/api/panel-operations/intents/${id}/dispatch`)).toHaveLength(1);
    }
    await vi.waitFor(() => expect(element.querySelector(".schedules-list-col .sdk-sts-card")?.textContent).toContain("Finished"));
    if (!refused) {
      const list = element.querySelector(".schedules");
      await router.push("/schedules?app=operations");
      expect(router.currentRoute.value.query).toEqual({ app: "operations" });
      await vi.waitFor(() => expect(element.querySelector('.sdk-segmented-option[data-value="operations"]')?.getAttribute("aria-checked")).toBe("true"));
      await vi.waitFor(() => {
        const cards = element.querySelectorAll(".schedules-list-col .sdk-sts-card");
        expect(cards).toHaveLength(1);
        expect(cards[0]?.textContent).toContain("Operations test");
      });
      // SC-04: Pause reason is collapsible inside the card and reveals the owner's message on expand.
      const pauseToggle = element.querySelector<HTMLButtonElement>(".schedules-list-col .sdk-sts-card-pause button");
      expect(pauseToggle).not.toBeNull();
      pauseToggle!.click();
      await vi.waitFor(() => expect(element.querySelector(".schedules-list-col .sdk-sts-card-pause")?.textContent).toContain("The application form changed."));
      expect(element.querySelector(".schedules")).toBe(list);

      const reviewButton = await vi.waitFor(() => {
        const btn = element.querySelector<HTMLButtonElement>('.schedules-list-col [data-local-action="review"]');
        expect(btn).not.toBeNull();
        return btn!;
      });
      reviewButton.click();
      await vi.waitFor(() => expect(document.body.querySelector('[data-form="edit"]')).not.toBeNull());
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({
        app: "operations",
        selectedTask: operationsRow.primaryKey,
      }));
      const closeBtn = await vi.waitFor(() => {
        const btn = [...document.body.querySelectorAll<HTMLButtonElement>('[data-form="edit"] button')]
          .find(item => item.textContent?.trim() === "Cancel");
        expect(btn).toBeDefined();
        return btn!;
      });
      closeBtn.click();
      await vi.waitFor(() => expect(document.body.querySelector('[data-form="edit"]')).toBeNull());

      const other = otherApplications.at(-1)!;
      await router.push(`/schedules?app=${other.fields.application}`);
      await vi.waitFor(() => {
        const trigger = element.querySelector<HTMLButtonElement>('[data-overflow-trigger="true"]');
        expect(trigger?.classList.contains("active")).toBe(true);
        expect(trigger?.getAttribute("data-value")).toBe(other.fields.application);
        expect(trigger?.textContent).toContain(other.fields.targetName);
      });
      await vi.waitFor(() => {
        const cards = element.querySelectorAll(".schedules-list-col .sdk-sts-card");
        expect(cards).toHaveLength(1);
        expect(cards[0]?.textContent).toContain(other.label);
      });

      checkHistory = true;
      await router.push(`/schedules?taskId=${taskId}&runId=${olderRun.id}`);
      const linked = `.schedules-focus[data-run="${olderRun.id}"]`;
      await vi.waitFor(() => expect(document.body.querySelector(linked)?.textContent ?? "").toContain("Earlier run result"));
      expect(document.body.querySelector(linked)?.textContent).toContain("owner snapshot");
      expect(document.body.querySelector(`${linked} [data-action="run-result"], ${linked} .sdk-typed-value-link`)).not.toBeNull();

      const retryHistory = async () => {
        const retry = await vi.waitFor(() => {
          const button = [...document.body.querySelectorAll<HTMLButtonElement>(".schedules-runs button")]
            .find(item => item.textContent?.trim() === "Retry");
          expect(button).toBeDefined();
          return button!;
        });
        retry.click();
      };
      await retryHistory();
      const more = await vi.waitFor(() => {
        const button = document.body.querySelector<HTMLButtonElement>(".schedules-runs .sdk-object-list-load-more");
        expect(button).not.toBeNull();
        return button!;
      });
      more.click();
      await retryHistory();
      await vi.waitFor(() => expect(historyReads).toEqual([null, null, "older", "older"]));
      await vi.waitFor(() => expect(document.body.querySelectorAll(".schedules-runs .sdk-object-list-card")).toHaveLength(2));

      // SC-12: Expanding both loaded runs keeps both independent runDetail sub-reads open concurrently.
      const expandBtns = document.body.querySelectorAll<HTMLButtonElement>(".schedules-runs .sdk-object-list-expand-btn");
      expect(expandBtns).toHaveLength(2);
      if (expandBtns[0]!.getAttribute("aria-expanded") !== "true") expandBtns[0]!.click();
      if (expandBtns[1]!.getAttribute("aria-expanded") !== "true") expandBtns[1]!.click();
      await vi.waitFor(() => {
        const details = document.body.querySelectorAll<HTMLElement>(".schedules-runs [data-run-detail]");
        expect(details).toHaveLength(2);
        expect(details[1]!.textContent).toContain("Earlier run result");
        expect(details[1]!.textContent).toContain("owner snapshot");
      });

      await router.push("/schedules");
      await vi.waitFor(() => expect(element.querySelectorAll(".schedules-list-col .sdk-sts-card")).toHaveLength(allTaskRows.length));
      // SC-04: Card header switch dispatches setEnabled directly on the card.
      const firstCard = element.querySelector<HTMLElement>(".schedules-list-col .sdk-sts-card")!;
      const firstSwitch = firstCard.querySelector<HTMLElement>(".el-switch");
      expect(firstSwitch).not.toBeNull();
      firstSwitch!.click();
      await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({
        path: "/api/panel-operations/intents",
        body: {
          applicationId: "schedules",
          useId: use.id,
          operationId: "tasks.setEnabled",
          call: {
            target: { kind: "object", objectType: "platform:Trigger", primaryKey: taskId },
            input: { enabled: true, revision: 1 },
          },
        },
      })));

      // Open overflow actions on the first card to trigger Delete after setEnabled settles.
      const overflowTrigger = await vi.waitFor(() => {
        const btn = firstCard.querySelector<HTMLButtonElement>(".sdk-object-list-action-more-btn");
        expect(btn).not.toBeNull();
        expect(btn!.disabled).toBe(false);
        return btn!;
      });
      overflowTrigger.click();
      const deleteMenuItem = await vi.waitFor(() => {
        const popperId = overflowTrigger.closest("[aria-controls]")?.getAttribute("aria-controls")
          ?? overflowTrigger.getAttribute("aria-controls");
        const scope = popperId ? document.getElementById(popperId) : document.body;
        const item = [...(scope ?? document.body).querySelectorAll<HTMLElement>('[role="menuitem"]')]
          .find(el => el.textContent?.trim() === "Delete");
        expect(item).toBeDefined();
        expect(item!.getAttribute("aria-disabled")).not.toBe("true");
        return item!;
      });
      deleteMenuItem.click();
      await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({
        path: "/api/panel-operations/intents",
        body: { applicationId: "schedules", useId: use.id, operationId: deleteOperation,
          call: { target: { kind: "object", objectType: "platform:Trigger", primaryKey: taskId }, input: { revision: 1 } } },
      })));
      await vi.waitFor(() => expect([...document.querySelectorAll(".el-message__content")].map(item => item.textContent)).toContain(deleteMessage));
    }
  } finally {
    app.unmount();
  }
});
