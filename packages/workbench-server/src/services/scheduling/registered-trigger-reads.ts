import { z } from "zod";
import { APPLICATION, TRIGGER } from "@ontomato/contracts/platform-object-types";
import { runtimeJsonObjectSchema, type RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import { panelReadParameterSchemas, type PanelRecord } from "@ontomato/contracts/panel-projection";
import {
  platformScheduleFormRequestSchema, platformTaskListSchema, platformTaskRunPageSchema, platformTaskRunSchema,
  platformTaskSchema, platformTaskStatusSchema, platformTriggerTargetsSchema,
} from "@ontomato/contracts/platform-schedules";
import { createTriggerReadPresenter, presentTriggerForm, scheduledTaskDraftFrequency } from "@ontomato/platform-schedules/panel-reads";
import { resolveLocale, tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../utils/assistant-credentials";
import { HttpError } from "../../utils/errors";
import type { JavaPanelReadResult, PreparedOwnerReadFacts } from "../product-panels/java-panel-reads";
import { formParams, type PanelReadSelection } from "../product-panels/registered-data-read";
import { ownerFactsRegistration, type RegisteredDataReadContext, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { withReadDirective } from "../product-panels/read-directive";
import {
  describeTriggerTargets, presentTriggerApplications, readTriggerApplicationForm, triggerApplicationDirectorySchema,
} from "./applications";
import { SCHEDULE_LIST_REREAD_MS, SCHEDULE_RUN_REREAD_MS, searchTriggerRows } from "./panel-reads";

const decision = z.object({ allowed: z.boolean(), reason: z.string().nullish() });
const applicationAccess = z.object({ inspection: decision, caseSets: decision });
const runRecordFacts = z.union([
  z.object({ run: platformTaskRunSchema }),
  z.object({ task: platformTaskSchema, history: platformTaskRunPageSchema }),
]);
const draftForm = platformTaskListSchema.pick({ timeZone: true }).extend({
  targetKindLabels: z.array(z.object({ key: z.string(), label: z.string() })),
  frequencyValueSchema: runtimeJsonObjectSchema,
  frequencyErrors: z.array(z.string()),
});
const storedForm = draftForm.omit({ timeZone: true }).extend({ task: platformTaskSchema, edit: decision });
const triggerRowFacts = z.object({
  task: platformTaskSchema,
  attention: z.object({ isRunning: z.boolean(), needsIntervention: z.boolean(), attentionGroup: z.string() }),
});
const triggerRowsFacts = z.array(triggerRowFacts);
const applicationFacts: PreparedOwnerReadFacts["facts"] = [
  { call: { type: APPLICATION, name: "scheduleTargets", parameters: {} } },
  { call: { type: TRIGGER, name: "applicationLabelAccess", parameters: {} },
    visibleKinds: [{ kind: "AGENT", verbs: ["USE"] }] },
];

function triggerFact(result: JavaPanelReadResult): unknown {
  if (result.status === "ready") return result.payload;
  if (result.status === "forbidden") throw new HttpError(403, result.error);
  if (result.status === "error") throw new HttpError(502, result.error, result.code ?? undefined);
  throw new HttpError(502, "Missing trigger owner facts", "PANEL_READ_OWNER_RESPONSE_INVALID");
}

function readApplicationFacts(directory: JavaPanelReadResult, result: JavaPanelReadResult) {
  const permissions = applicationAccess.parse(triggerFact(result));
  const range = result.status === "ready" ? result.visibility?.AGENT?.USE : undefined;
  if (!range) throw new HttpError(502, "Missing trigger application AGENT/USE facts", "PANEL_READ_OWNER_RESPONSE_INVALID");
  return {
    entries: triggerApplicationDirectorySchema.parse(triggerFact(directory)),
    access: { ...permissions, agentUse: range },
  };
}

function prepareTriggerForm(
  { selection, params, credentials }: RegisteredDataReadContext, draft: boolean,
): PreparedOwnerReadFacts {
  const locale = resolveLocale(credentials.locale);
  const changes = {
    ...formParams(params),
    ...(draft && {
      defaultAppId: panelReadParameterSchemas.keyword.optional().parse(params.defaultAppId),
      defaultAgentId: panelReadParameterSchemas.keyword.optional().parse(params.defaultAgentId),
    }),
  };
  const frequency = scheduledTaskDraftFrequency(changes.values);
  return {
    facts: [
      { call: { type: TRIGGER, name: draft ? "createForm" : "form", parameters: {
        ...(!draft && { primaryKey: selection.primaryKey! }),
        ...(frequency !== undefined && { frequency }),
      } } },
      { call: { type: TRIGGER, name: "targets", parameters: {} } },
      ...applicationFacts,
    ],
    async present(owner, [form, targets, directory, permissions]) {
      const payload = triggerFact(form);
      const state = draft ? draftForm.parse(payload) : storedForm.parse(payload);
      const current = "task" in state ? state : undefined;
      const timeZone = "timeZone" in state ? state.timeZone : state.task.timeZone;
      const context = { owner, credentials: { ...credentials, locale } };
      const { entries, access } = readApplicationFacts(directory, permissions);
      const options = platformTriggerTargetsSchema.parse(triggerFact(targets));
      const { applications } = await presentTriggerApplications(entries, context, access);
      return presentTriggerForm(current?.task, timeZone, changes, { ...options, applications }, state, (appId, input) => {
        if (input.taskId !== null && !current!.edit.allowed)
          throw new HttpError(403, current!.edit.reason!, "PERMISSION_DENIED");
        const app = entries.find(entry => entry.id === appId)!;
        return readTriggerApplicationForm(app, platformScheduleFormRequestSchema.parse(input), context, access);
      }, (key, values) => tForLocale(locale, key, values));
    },
  };
}

function prepareTriggerRows(
  { credentials }: RegisteredDataReadContext, name: string, parameters: Record<string, RuntimeJsonValue>,
  parse: (payload: unknown) => z.infer<typeof triggerRowsFacts>, select: (rows: PanelRecord[]) => unknown,
): PreparedOwnerReadFacts {
  return {
    facts: [{ call: { type: TRIGGER, name, parameters } }, ...applicationFacts],
    async present(owner, [result, directoryResult, accessResult]) {
      const payload = triggerFact(result);
      const rows = parse(payload);
      const locale = resolveLocale(credentials.locale);
      const context = { owner, credentials: { ...credentials, locale } };
      const presenter = createTriggerReadPresenter(locale, (key, values) => tForLocale(locale, key, values));
      if (!rows.some(({ task }) => task.targetKind === "application")) return select(presenter.rows(rows));
      const { entries, access } = readApplicationFacts(directoryResult, accessResult);
      const directory = await presentTriggerApplications(entries, context, access);
      const tasks = await describeTriggerTargets(rows.map(row => row.task), directory, context, access);
      return select(presenter.rows(rows.map((row, index) => ({ ...row, task: tasks[index]! })), directory));
    },
  };
}

function prepareTriggerList(context: RegisteredDataReadContext) {
  return prepareTriggerRows(context, "list", {}, triggerRowsFacts.parse, listWithReread);
}

function prepareTriggerCatalogue(context: RegisteredDataReadContext) {
  const { scope, search, status, workspace, selectedTask, workspaceAgent } = context.params;
  const scopeValue = panelReadParameterSchemas.keyword.optional().parse(scope)?.trim();
  const searchValue = panelReadParameterSchemas.keyword.optional().parse(search);
  const statusValue = platformTaskStatusSchema.optional().parse(status === "" ? undefined : status);
  const workspaceValue = panelReadParameterSchemas.keyword.optional().parse(workspace);
  const selected = panelReadParameterSchemas.triggerRef.nullish().parse(selectedTask);
  const agent = panelReadParameterSchemas.keyword.optional().parse(workspaceAgent);
  return prepareTriggerRows(context, "catalogue", {
    ...(scopeValue !== undefined && { scope: scopeValue }),
    ...(statusValue !== undefined && { status: statusValue }),
    ...(workspaceValue !== undefined && { workspace: workspaceValue }),
    ...(selected != null && { selectedTask: selected.primaryKey }),
    ...(agent !== undefined && { workspaceAgent: agent }),
  }, triggerRowsFacts.parse, rows => listWithReread(searchTriggerRows(rows, searchValue)));
}

function listWithReread(rows: PanelRecord[]) {
  return rows.some(row => row.outputs?.isRunning === true)
    ? withReadDirective(rows, { rereadAfterMs: SCHEDULE_LIST_REREAD_MS }) : rows;
}

function prepareTriggerRecord(context: RegisteredDataReadContext) {
  return prepareTriggerRows(context, "panelRecord", { primaryKey: context.selection.primaryKey! }, payload => [triggerRowFacts.parse(payload)], ([record]) =>
    record!.outputs?.isRunning === true ? withReadDirective(record!, { rereadAfterMs: SCHEDULE_RUN_REREAD_MS }) : record!);
}

export function prepareRegisteredTriggerRead(
  selection: PanelReadSelection, params: Record<string, unknown>, credentials: AssistantCredentials,
): PreparedOwnerReadFacts | undefined {
  if (selection.typeId !== TRIGGER) return;
  const locale = resolveLocale(credentials.locale);
  const presenter = createTriggerReadPresenter(locale, (key, values) => tForLocale(locale, key, values));
  const read = (
    name: string, parameters: Record<string, RuntimeJsonValue>, present: (payload: unknown) => unknown,
  ): PreparedOwnerReadFacts => ({
    facts: [{ call: { type: TRIGGER, name, parameters } }],
    present: (_owner, [result]) => present(triggerFact(result)),
  });
  switch (selection.method) {
    case "runRecords": {
      const cursor = panelReadParameterSchemas.cursor.optional().parse(params.cursor);
      return read("runs", { primaryKey: selection.primaryKey!, ...(cursor !== undefined && { cursor }) }, payload => {
        const page = platformTaskRunPageSchema.parse(payload);
        const records = presenter.runRecords(page);
        return records.rows.some(row => row.outputs?.isRunning === true)
          ? withReadDirective(records, { rereadAfterMs: SCHEDULE_RUN_REREAD_MS }) : records;
      });
    }
    case "runRecord": {
      const runId = panelReadParameterSchemas.scheduledRunId.optional().parse(params.runId);
      const id = selection.primaryKey!;
      return read("runRecord", { primaryKey: id, ...(runId !== undefined && { runId }) }, payload => {
        const facts = runRecordFacts.parse(payload);
        const record = "run" in facts ? presenter.runRecord(id, facts.run)
          : presenter.runRecord(id, facts.history.runs[0], facts.task);
        return record.outputs?.isRunning === true ? withReadDirective(record, { rereadAfterMs: SCHEDULE_RUN_REREAD_MS }) : record;
      });
    }
  }
}

function prepareRegisteredTriggerEntry(context: RegisteredDataReadContext) {
  return prepareRegisteredTriggerRead(context.selection, context.params, context.credentials);
}

export const triggerDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ownerFactsRegistration(TRIGGER, "form", context => prepareTriggerForm(context, false)),
  ownerFactsRegistration(TRIGGER, "createForm", context => prepareTriggerForm(context, true)),
  ownerFactsRegistration(TRIGGER, "list", prepareTriggerList),
  ownerFactsRegistration(TRIGGER, "catalogue", prepareTriggerCatalogue),
  ownerFactsRegistration(TRIGGER, "record", prepareTriggerRecord, { messageOnlyCodes: ["TASK_NOT_FOUND"] }),
  ...(["runRecords", "runRecord"] as const).map(method => ownerFactsRegistration(TRIGGER, method, prepareRegisteredTriggerEntry)),
];
