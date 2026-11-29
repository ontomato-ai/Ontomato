import { WORKFLOW } from "@ontomato/contracts/platform-object-types";
import { expect, it } from "vitest";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { prepareWorkflowPanelRead } from "../panel-reads";

configureI18n({
  defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false,
  packs: { en: { ...enLocaleMeta, messages: en } },
});

const viewer = { locale: "en" };
const workflow = {
  id: "wf-1", name: "Restock flow", description: "Approve and restock", status: "ACTIVE", version: 2,
  hasDraft: true, createdBy: "alice", reviewedBy: "bob",
  runContract: { className: "Order", statusOpen: ["open"], statusDone: ["done"] },
  steps: [
    { stepNo: 1, name: "Review", roleCode: "buyer", actionId: "act-1", caseScoped: true, actionType: "execute",
      actorPolicy: { mode: "rule", executionPrincipalId: "alice", parameters: { amount: 10 } } },
    { stepNo: 2, actionId: "act-2", invocationMode: "automatic", actorPolicy: { mode: "agent" } },
  ],
};
const draft = { id: "wf-2", name: "Draft flow", status: "DRAFT", steps: [] };
const grant = { roleCode: "buyer", capabilityId: "act-1", stepNo: 2, scope: { kind: "all" }, inForce: true, activatedByWorkflowVersion: "2" };
const subjects = [{ id: "alice", loginCode: "a", displayName: "Alice" }, { id: "bob", loginCode: "bob-login" }];
const actions = [{ id: "act-1", name: "Buy", status: "PUBLISHED" }, { id: "act-2", name: "Ship", status: "PENDING_REVIEW" }];
const grants = [
  { ...grant, workflowId: workflow.id },
  { ...grant, workflowId: workflow.id, capabilityId: "act-2", inForce: false },
  { ...grant, roleCode: "direct", workflowId: null, stepNo: null, activatedByWorkflowVersion: null },
  { ...grant, roleCode: "unrelated", capabilityId: "act-3", workflowId: null, stepNo: null, activatedByWorkflowVersion: null },
  { ...grant, workflowId: "other" },
];
const formFacts = { subjects, actions };
const recordFacts = { ...formFacts, grants };
const catalogueFacts = { ...recordFacts, workflows: [workflow, draft] };

function plan(method: string, params: Record<string, unknown> = {}, primaryKey?: string) {
  return prepareWorkflowPanelRead({ typeId: WORKFLOW, method, primaryKey }, params, viewer.locale)!;
}

it("projects list, query and record facts through the registered workflow plan", () => {
  const list = plan("list");
  const query = plan("query", { search: "FLOW", cursor: "1", size: 1 });
  const detail = plan("record", {}, workflow.id);
  expect([list.call.parameters, query.call.parameters]).toEqual([{}, {}]);
  expect(detail.call.parameters).toEqual({ primaryKey: workflow.id });

  const rows = list.present(catalogueFacts) as Array<Record<string, any>>;
  expect(rows[0]).toMatchObject({
    primaryKey: workflow.id, label: "Restock flow", subtitle: "Approve and restock",
    tones: { status: "success", statusBadges: "success" },
    fields: {
      status: "Active", statusBadges: ["Active", "Draft"], version: "v2", activeGrantVersion: "v2",
      createdBy: "Alice", reviewedBy: "bob-login", canActivate: true, canDeactivate: true,
      grantsSummary: "1 capabilities granted to 1 roles · 1 steps use per-case authorization",
    },
  });
  expect(rows[0].fields.stepsSummary).toContain("Review [Fixed logic · Rule (deterministic) · Alice (a) · Per-case authorization]");
  expect(rows[1]).toMatchObject({
    fields: { status: "Draft", statusBadges: ["Draft"], version: "v0", grantsSummary: "No grants", stepsSummary: "No steps defined" },
  });
  expect(query.present(catalogueFacts)).toMatchObject({ rows: [{ primaryKey: draft.id }], total: 2 });
  expect(detail.present({ ...recordFacts, workflow })).toMatchObject({ primaryKey: workflow.id, fields: { status: "Active" } });
  try {
    plan("query", { cursor: "bad" });
    expect.unreachable("invalid cursor must be rejected");
  } catch (error) {
    expect(error).toMatchObject({ code: "INVALID_CURSOR" });
  }

  const restricted = detail.present({ workflow, subjects: [], actions: [], grants: null });
  expect(restricted).toMatchObject({ fields: { createdBy: "Unspecified", grantsSummary: "Could not read grants" } });
});
