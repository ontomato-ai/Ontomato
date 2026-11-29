import { createHash } from "node:crypto";
import type { RuntimeJsonObject, RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { expect, it, vi } from "vitest";
import { panelFormDescriptionSchema } from "@ontomato/contracts/panel-projection";
import { platformTaskRunSchema, platformTaskSchema, type PlatformTask, type PlatformTriggerTargets } from "@ontomato/contracts/platform-schedules";
import examples from "../../../contracts/examples/platform-schedules.json";
import { createScheduledTaskReads, createTriggerReadPresenter, presentTriggerForm } from "../panel-reads";

const action = platformTaskSchema.parse(examples.creates[0].response);
const app = platformTaskSchema.parse(examples.creates.find(item => item.name === "agents-instruction")!.response);
const actionRun = platformTaskRunSchema.parse(examples.runs[0].response);
const namedApp = { id: "agents", name: "Agents", icon: "bot", description: null, available: true, unavailableReason: null, taskCount: 1 };

const targetKindLabels = [
  { key: "application", label: "Application" }, { key: "action", label: "Action" }, { key: "workflow", label: "Workflow" },
];
const targets: PlatformTriggerTargets & { applications: typeof namedApp[] } = {
  actions: [{ id: "correct-status", name: "Update status", description: null }],
  workflows: [{ id: "daily-report", name: "Daily report", description: null }],
  applications: [namedApp],
};
const translate = (key: string) => key;

const frequencyValueSchema: RuntimeJsonObject = { anyOf: [
  { properties: { kind: { const: "interval" }, every: { minimum: 1, maximum: 1000 } } },
  { properties: { kind: { const: "weekly" }, weekday: { minimum: 1, maximum: 7 } } },
  { properties: { kind: { const: "monthly" }, day: { minimum: 1, maximum: 31 } } },
] };

// Match the cutover capture's canonical JSON for the entire declared body.
function bodySchemaDigest(schema: RuntimeJsonValue) {
  function normalize(value: RuntimeJsonValue): RuntimeJsonValue {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key]!)]));
    }
    return value;
  }
  return createHash("sha256").update(JSON.stringify(normalize(schema))).digest("hex");
}

function setup(tasks: PlatformTask[] = [app, action]) {
  const api = {
    task: vi.fn(async (id: string) => tasks.find(task => task.id === id)!),
    runs: vi.fn(async (_id: string, _cursor?: string | null) => ({ runs: [actionRun], nextCursor: "older" })),
    run: vi.fn(async (_id: string, _runId: string) => actionRun),
  };
  return { api, reads: createScheduledTaskReads(api, "en", translate) };
}

it("presents resolved application fields and passes through the owner's attention", () => {
  const [row] = createTriggerReadPresenter("en", translate).rows([{
    task: { ...app, targetName: "Warehouse assistant" },
    attention: { isRunning: false, needsIntervention: true, attentionGroup: "issues" },
  }], { applications: [namedApp], missingIds: [] });
  expect(row.fields).toMatchObject({ targetName: "Warehouse assistant", targetIcon: "bot", targetId: "agents", attentionGroup: "issues" });
  expect(row.outputs).toMatchObject({ definitionStatus: "PUBLISHED", targetKind: "application", needsIntervention: true });
});

it("projects typed native inputs, clears them when changing the target, and lets an author choose a pending draft", async () => {
  const readApplicationForm = vi.fn(async () => { throw new Error("Unexpected application form"); });
  const form = (task: PlatformTask | undefined, params: Parameters<typeof presentTriggerForm>[2]) =>
    presentTriggerForm(task, action.timeZone, params, targets, { targetKindLabels, frequencyValueSchema, frequencyErrors: [] }, readApplicationForm, translate);
  const edit = panelFormDescriptionSchema.parse(await form(action, {}));
  expect(edit.fields.find(field => field.path === "/task/capabilityContent/runStartParameters")?.control.kind).toBe("string-array");
  expect(edit.values.task).toMatchObject({ capabilityContent: action.content });
  expect(bodySchemaDigest(edit.save.bodySchema)).toBe("affb425c90e41b14371c9b9f5c58036a49d8fa48f68077e7584be1fdbc28f024");
  const changed = panelFormDescriptionSchema.parse(await form(action, {
    changedField: "/task/targetKind", values: { task: { targetKind: "workflow", capabilityContent: action.content } },
  }));
  expect(changed.values.task).toMatchObject({ targetId: "", capabilityContent: { inputs: {} } });
  expect(changed.fields.some(field => field.path.endsWith("runStartParameters"))).toBe(false);
  const create = panelFormDescriptionSchema.parse(await form(undefined, {
    values: { task: { title: "Nightly report", targetKind: "workflow", targetId: "daily-report", enabled: false } },
  }));
  expect(create.errors).toEqual([]);
  expect(create.save.path).toContain("enabled=false");
  expect(bodySchemaDigest(create.save.bodySchema)).toBe("b006ad6dd1f8d40f1bb9ed6375469d0ce7e34e73e1e3244db5b4c1e76479d698");
  expect(create.fields.find(field => field.path === "/task/coauthorIds")?.control).toMatchObject({ kind: "reference", multiple: true });
  expect(readApplicationForm).not.toHaveBeenCalled();
});

it("uses the viewer's history for the default drawer and never substitutes another run for an explicit id", async () => {
  const { api, reads } = setup([{ ...action, activeRunId: "another-member-run" }]);
  const workflowRun = {
    ...actionRun, snapshot: { ...actionRun.snapshot, targetKind: "workflow" as const, executorId: "member-k" },
    executionDetails: { workflowRunId: "praxis-run" }, result: "First paragraph\n\nSecond paragraph",
  };
  api.runs.mockResolvedValue({ runs: [workflowRun], nextCursor: "older" });
  const latest = await reads.runRecord(action.id);
  expect(api.run).not.toHaveBeenCalled();
  expect(latest.fields).toMatchObject({ status: "platformSchedules.runStatus.workflowStarted", executorId: "member-k", workflowRunId: "praxis-run" });
  expect(latest.primaryKey).toBe(actionRun.id);
  expect((await reads.runRecords(action.id)).nextCursor).toBe("older");
  api.run.mockRejectedValueOnce(new Error("read refused"));
  await expect(reads.runRecord(action.id, "another-member-run")).rejects.toThrow("read refused");
  expect(api.run).toHaveBeenCalledWith(action.id, "another-member-run");
});
