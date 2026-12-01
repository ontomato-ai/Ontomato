import { z } from "zod";
import {
  runtimeIdSchema,
  runtimeJsonObjectSchema,
  runtimeTimestampSchema,
} from "./agent-runtime-values";
import { formFieldErrorSchema, formFieldSchema, formTimeValueSchema, formValuesSchema } from "./form-fields";

/** Gateway-relative resource. Definitions use object policies. Run details belong to the actual executor. */
export const platformSchedulesPath = "/api/data-query/platform/triggers";
export const PLATFORM_SCHEDULE_TITLE_MAX = 200;
export const PLATFORM_SCHEDULE_TEXT_MAX = 4000;
export const PLATFORM_SCHEDULE_FIELD_MAX = 100;
export const PLATFORM_SCHEDULE_FIELD_KEY_MAX = 256;
export const PLATFORM_SCHEDULE_CONTENT_MAX_BYTES = 64 * 1024;
export const PLATFORM_SCHEDULE_HANDLE_MAX_BYTES = 8 * 1024;

const nonempty = z.string().min(1);
const revision = z.number().int().positive().safe();
const title = z.string().trim().min(1).max(PLATFORM_SCHEDULE_TITLE_MAX);
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Open application IDs let new applications declare a form without changing the platform's target types. */
export const platformTaskAppSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const platformScheduleTimeZoneSchema = nonempty.refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "Expected a time zone recognized by the deployment");

export const platformTaskFrequencySchema = z.discriminatedUnion("kind", [
  /** Fixed cadence from the previous planned slot. A missed interval is admitted at most once. */
  z.object({
    kind: z.literal("interval"),
    every: z.number().int(),
    unit: z.enum(["minute", "hour", "day"]),
  }).strict(),
  z.object({ kind: z.literal("daily"), time: formTimeValueSchema }).strict(),
  /** 1 = Monday, 7 = Sunday. */
  z.object({ kind: z.literal("weekly"), weekday: z.number().int(), time: formTimeValueSchema }).strict(),
  /** A day past the end of the month uses that month's last day. */
  z.object({ kind: z.literal("monthly"), day: z.number().int(), time: formTimeValueSchema }).strict(),
  /** Spring's seconds-precision expression is validated by DataRAG, not a second browser parser. */
  z.object({ kind: z.literal("cron"), expression: z.string().trim().min(1) }).strict(),
]);

export const platformScheduleFieldKeySchema = z.string().min(1).max(PLATFORM_SCHEDULE_FIELD_KEY_MAX);
/** Values stay text on the wire. Each application owns parameter parsing and validation. */
export const platformScheduleContentSchema = formValuesSchema.superRefine((value, ctx) => {
  for (const [key, text] of Object.entries(value)) {
    if (key.length > PLATFORM_SCHEDULE_FIELD_KEY_MAX)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "The field key exceeds the platform's limit" });
    if (text.length > PLATFORM_SCHEDULE_TEXT_MAX)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: "The value exceeds the platform's limit" });
  }
  if (Object.keys(value).length > PLATFORM_SCHEDULE_FIELD_MAX)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Too many form fields" });
  if (byteLength(value) > PLATFORM_SCHEDULE_CONTENT_MAX_BYTES)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Form content exceeds 64 KiB of UTF-8 JSON" });
});

/** A field of an application's form: the shared field shape within the platform's limits. */
export const platformScheduleFormFieldSchema = formFieldSchema.superRefine((field, ctx) => {
  const tooLong = field.key.length > PLATFORM_SCHEDULE_FIELD_KEY_MAX
    || (field.defaultValue?.length ?? 0) > PLATFORM_SCHEDULE_TEXT_MAX
    || (field.type === "text"
      ? field.maxLength > PLATFORM_SCHEDULE_TEXT_MAX
      : field.options.some((option) => option.value.length > PLATFORM_SCHEDULE_TEXT_MAX));
  if (tooLong) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "The field exceeds the platform's limits" });
});
export const platformScheduleSummaryItemSchema = z.object({
  key: platformScheduleFieldKeySchema,
  label: nonempty,
  value: z.string(),
}).strict();
const summary = z.array(platformScheduleSummaryItemSchema).max(PLATFORM_SCHEDULE_FIELD_MAX);

export const platformScheduleFormRequestSchema = z.object({
  values: platformScheduleContentSchema,
  changedField: platformScheduleFieldKeySchema.nullable(),
  taskId: nonempty.nullable(),
  timeZone: platformScheduleTimeZoneSchema,
}).strict();
/** A complete replacement form. Removed fields and their values must never be merged back by a client. */
export const platformScheduleFormSchema = z.object({
  appId: platformTaskAppSchema,
  formRevision: nonempty,
  fields: z.array(platformScheduleFormFieldSchema).max(PLATFORM_SCHEDULE_FIELD_MAX),
  values: platformScheduleContentSchema,
  summary,
  errors: z.array(formFieldErrorSchema),
  submittable: z.boolean(),
}).strict().superRefine((form, ctx) => {
  const keys = form.fields.map((field) => field.key);
  if (new Set(keys).size !== keys.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Field keys must be unique" });
  if (keys.length !== Object.keys(form.values).length || keys.some((key) => !Object.hasOwn(form.values, key)))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Values must match the complete form exactly" });
  if (!form.submittable) return;
  if (form.errors.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "An invalid form cannot be submitted" });
  for (const field of form.fields) {
    const value = form.values[field.key];
    if (value === undefined) continue;
    if (field.required && !value.trim())
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["values", field.key], message: "A required value is missing" });
    if (field.type === "select" && value !== "" && !field.options.some((option) => option.value === value && !option.disabled))
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["values", field.key], message: "The selected option is unavailable" });
    if (field.type === "text" && value.length > field.maxLength)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["values", field.key], message: "The value exceeds the field's limit" });
  }
});

export const platformScheduleApplicationSchema = z.object({
  id: platformTaskAppSchema,
  /** The application's scheduling declaration supplies this sentence in the requested Accept-Language. */
  description: z.string().nullable(),
  available: z.boolean(),
  unavailableReason: nonempty.nullable(),
  taskCount: z.number().int().nonnegative().safe(),
}).strict().refine(
  (application) => application.available === (application.unavailableReason === null),
  "An unavailable application must explain why it is unavailable",
);
export const platformScheduleApplicationsSchema = z.object({
  applications: z.array(platformScheduleApplicationSchema),
  /** Counts include private tasks of applications that are no longer installed. */
  totalCount: z.number().int().nonnegative().safe(),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.applications.map((application) => application.id)).size !== value.applications.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Application IDs must be unique" });
  if (value.applications.reduce((count, application) => count + application.taskCount, 0) > value.totalCount)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Application counts exceed the total" });
});

export const platformSchedulePauseReasonSchema = z.enum([
  "credential_invalid", "creator_unavailable", "permission_denied", "target_unavailable", "definition_changed", "application_unavailable",
]);
export const platformSchedulePauseSchema = z.object({
  code: platformSchedulePauseReasonSchema,
  message: nonempty,
}).strict();
export const platformScheduleRunErrorCodeSchema = z.enum([
  ...platformSchedulePauseReasonSchema.options,
  "dependency_unavailable", "start_failed", "run_failed", "cancelled", "interrupted", "autotest_busy", "prior_run_active", "legacy_failure",
]);
export const platformScheduleRunErrorSchema = z.object({
  code: platformScheduleRunErrorCodeSchema,
  message: z.string().nullable(),
}).strict();

export const platformScheduleResultLinkSchema = z.object({
  appId: platformTaskAppSchema,
  /** Unprefixed same-origin path, resolved by the host's router. Never a service URL. */
  path: nonempty.refine((path) => {
    try {
      const decoded = decodeURIComponent(path);
      return path.startsWith("/") && decoded.startsWith("/") && !decoded.includes("//") && !decoded.includes("\\")
        && !Array.from(decoded).some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127);
    } catch {
      return false;
    }
  }, "Expected an unprefixed same-origin result path"),
  /** Structured result object when the provider result is a platform object, such as a conversation session. */
  object: z.object({
    className: nonempty,
    primaryKey: nonempty,
  }).strict().optional(),
}).strict();

export const platformTaskStatusSchema = z.enum(["PENDING_REVIEW", "PUBLISHED", "UNUSED"]);
const targetKind = z.enum(["application", "action", "workflow"]);
const capabilityTarget = z.object({ id: nonempty, name: z.string(), description: z.string().nullable() });
export const platformTriggerTargetsSchema = z.object({
  actions: z.array(capabilityTarget),
  workflows: z.array(capabilityTarget),
}).strict();
export type PlatformTriggerTargets = z.infer<typeof platformTriggerTargetsSchema>;

const notificationAddress = z.string().max(320).email().nullable();
const settings = {
  frequency: platformTaskFrequencySchema,
  timeZone: platformScheduleTimeZoneSchema,
  notifyEmail: notificationAddress,
};
const application = {
  title,
  appId: platformTaskAppSchema,
  content: platformScheduleContentSchema,
  formRevision: nonempty,
};
const capability = {
  title: z.string().trim().min(1).max(255),
  appId: z.null().optional(),
  formRevision: z.null().optional(),
  targetId: nonempty,
};
function triggerDefinition<T extends z.ZodRawShape>(fields: T) {
  return z.discriminatedUnion("targetKind", [
    z.object({ ...fields, ...application, targetKind: z.literal("application"), targetId: z.null().optional() }).strict(),
    z.object({ ...fields, ...capability, targetKind: z.literal("action"), content: z.object({
      parameters: runtimeJsonObjectSchema, runStartParameters: z.array(nonempty).optional(),
    }).strict() }).strict(),
    z.object({ ...fields, ...capability, targetKind: z.literal("workflow"), content: z.object({
      inputs: runtimeJsonObjectSchema, requester: z.string().nullish(), goalText: z.string().nullish(),
    }).strict() }).strict(),
  ]);
}
const input = {
  ...settings,
  timeZone: platformScheduleTimeZoneSchema.optional(),
  description: z.string().nullish(),
  executorId: nonempty.nullish(),
  coauthorIds: z.array(nonempty).optional(),
};
export const platformTaskInputSchema = triggerDefinition(input);
export const platformTaskUpdateSchema = triggerDefinition({ ...input, revision });
export const platformTaskStatusUpdateSchema = z.object({
  status: platformTaskStatusSchema, revision, enabled: z.boolean().optional(),
}).strict();
export const platformTaskEnabledSchema = z.object({ enabled: z.boolean(), revision }).strict();
export const platformTaskListQuerySchema = z.object({
  appId: platformTaskAppSchema.optional(),
  targetKind: targetKind.optional(),
  status: platformTaskStatusSchema.optional(),
  countOnly: z.enum(["true", "false"]).optional(),
  includeCredentialStatus: z.enum(["true", "false"]).optional(),
}).strict();
export const platformTaskCreateQuerySchema = z.object({ enabled: z.boolean().default(true) }).strict();
export const platformTaskRunPageQuerySchema = z.object({
  cursor: nonempty.optional(),
  limit: z.number().int().min(1).max(100).default(20),
}).strict();
export const platformScheduleIdempotencyKeySchema = runtimeIdSchema;
/** DELETE uses this quoted revision in If-Match; PUT carries the same revision as a number. */
export const platformTaskIfMatchSchema = z.string().regex(/^"[1-9]\d*"$/).refine(
  (value) => Number.isSafeInteger(Number(value.slice(1, -1))),
  "Expected a quoted positive revision",
);

export const platformTaskRunStatusSchema = z.enum(["running", "completed", "failed", "skipped"]);
const runSummary = z.object({
  id: runtimeIdSchema,
  taskId: nonempty,
  trigger: z.enum(["manual", "schedule", "unknown"]),
  status: platformTaskRunStatusSchema,
  scheduledAt: runtimeTimestampSchema.nullable(),
  startedAt: runtimeTimestampSchema,
  finishedAt: runtimeTimestampSchema.nullable(),
  error: platformScheduleRunErrorSchema.nullable(),
  resultSummary: z.string().nullable(),
  resultLink: platformScheduleResultLinkSchema.nullable(),
  spendTime: z.number().int().nonnegative().safe().nullable(),
}).strict();
function checkOutcome(value: {
  status: z.infer<typeof platformTaskRunStatusSchema>;
  error: z.infer<typeof platformScheduleRunErrorSchema> | null;
}, ctx: z.RefinementCtx) {
  if ((value.status === "failed" || value.status === "skipped") !== (value.error !== null))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Failed and skipped executions require a reason" });
  const skipped = value.error?.code === "autotest_busy" || value.error?.code === "prior_run_active";
  if ((value.status === "skipped") !== skipped)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A skip reason belongs to a skipped execution" });
}
function checkRun(value: z.infer<typeof runSummary>, ctx: z.RefinementCtx) {
  if (value.error !== null) checkOutcome(value, ctx);
  if ((value.status === "running") !== (value.finishedAt === null))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only a running execution has no finish time" });
}
export const platformTaskRunSummarySchema = runSummary.superRefine(checkRun);
export const platformTaskRunSnapshotSchema = z.object({
  ...settings,
  title: z.string(),
  domainId: nonempty,
  executorId: nonempty.nullable(),
  version: revision,
  description: z.string().nullable(),
  targetKind,
  targetId: nonempty.nullable(),
  appId: platformTaskAppSchema.nullable(),
  content: runtimeJsonObjectSchema,
  formRevision: nonempty.nullable(),
  creatorId: nonempty,
  summary,
  locale: nonempty,
  taskRevision: revision,
}).strict();
export const platformTaskRunSchema = runSummary.extend({
  snapshot: platformTaskRunSnapshotSchema,
  result: z.string().nullable(),
  /** Application-owned read-only JSON, such as the parameters resolved at the actual start time. */
  executionDetails: runtimeJsonObjectSchema.nullable(),
}).strict().superRefine((run, ctx) => {
  checkRun(run, ctx);
  if (run.snapshot.executorId !== null && run.error === null) checkOutcome(run, ctx);
});
export const platformTaskSchema = triggerDefinition({
  ...settings,
  id: nonempty,
  description: z.string().nullable(),
  targetName: z.string().nullable(),
  status: platformTaskStatusSchema,
  version: revision,
  reviewedBy: nonempty.nullable(),
  executorId: nonempty,
  /** Display label supplied by owner panel reads; plain task endpoints may omit it. */
  executorName: nonempty.optional(),
  coauthorIds: z.array(nonempty),
  lastFiredAt: runtimeTimestampSchema.nullable(),
  creatorId: nonempty,
  summary,
  enabled: z.boolean(),
  pause: platformSchedulePauseSchema.nullable(),
  nextRunAt: runtimeTimestampSchema.nullable(),
  revision,
  createdAt: runtimeTimestampSchema,
  updatedAt: runtimeTimestampSchema,
  activeRunId: runtimeIdSchema.nullable(),
  lastRun: platformTaskRunSummarySchema.nullable(),
  latestResult: z.object({ runId: runtimeIdSchema, link: platformScheduleResultLinkSchema }).strict().nullable(),
}).superRefine((task, ctx) => {
  if ((!task.enabled || task.pause !== null) && task.nextRunAt !== null)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Disabled or paused tasks have no next slot" });
  if (!task.enabled && task.pause !== null)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A user-disabled task has no system pause" });
  if (task.lastRun && task.lastRun.taskId !== task.id)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "The latest execution belongs to another task" });
  if (task.lastRun?.status === "running" && task.activeRunId !== task.lastRun.id)
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A running latest execution must be the active one" });
});
export const platformTaskListSchema = z.object({
  tasks: z.array(platformTaskSchema),
  timeZone: platformScheduleTimeZoneSchema,
  credentialStatus: z.enum(["no-remote-tasks", "valid", "renewal-required"]).optional(),
}).strict();
export const platformTaskRunPageSchema = z.object({ runs: z.array(platformTaskRunSchema), nextCursor: nonempty.nullable() }).strict();

export const platformScheduleHttpErrorCodeSchema = z.enum([
  "INVALID_REQUEST", "UNAUTHENTICATED", "PERMISSION_DENIED", "INTERACTIVE_LOGIN_REQUIRED", "TASK_NOT_FOUND", "APPLICATION_NOT_FOUND",
  "IDEMPOTENCY_CONFLICT", "REVISION_CONFLICT", "TASK_RUNNING", "TASK_LIMIT_REACHED", "FORM_CHANGED",
  "FIELD_VALIDATION_FAILED", "TARGET_UNAVAILABLE", "DEPENDENCY_UNAVAILABLE", "PREVIEW_WRITE_FORBIDDEN",
]);
export const platformScheduleErrorSchema = z.object({
  error: z.object({
    code: platformScheduleHttpErrorCodeSchema,
    message: nonempty,
    fields: z.array(formFieldErrorSchema).optional(),
    form: platformScheduleFormSchema.optional(),
    activeRunId: runtimeIdSchema.optional(),
  }).strict(),
  correlationId: nonempty,
}).strict().superRefine((value, ctx) => {
  if ((value.error.code === "FORM_CHANGED") !== (value.error.form !== undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only FORM_CHANGED carries a required replacement form" });
});

export const platformScheduleValidationRequestSchema = z.object({
  content: platformScheduleContentSchema,
  formRevision: nonempty,
  timeZone: platformScheduleTimeZoneSchema,
}).strict();
/** References are opaque application-owned JSON. The platform does not interpret function or action IDs. */
export const platformScheduleValidationSchema = platformScheduleValidationRequestSchema.extend({
  summary,
  references: runtimeJsonObjectSchema.nullable(),
}).strict();
export const platformScheduleExecutionRequestSchema = z.object({
  ...application,
  timeZone: platformScheduleTimeZoneSchema,
  taskId: nonempty,
  runId: runtimeIdSchema,
  locale: nonempty,
  trigger: z.enum(["manual", "schedule"]),
  scheduledAt: runtimeTimestampSchema.nullable(),
  admittedAt: runtimeTimestampSchema,
}).strict();
export const platformScheduleHandleSchema = runtimeJsonObjectSchema.refine(
  (value) => byteLength(value) <= PLATFORM_SCHEDULE_HANDLE_MAX_BYTES,
  "Execution handles must fit in 8 KiB of UTF-8 JSON",
);
export const platformScheduleExecutionStateSchema = z.object({
  status: platformTaskRunStatusSchema,
  handle: platformScheduleHandleSchema.nullable(),
  resultLink: platformScheduleResultLinkSchema.nullable(),
  resultSummary: z.string().nullable(),
  result: z.string().nullable(),
  spendTime: z.number().int().nonnegative().safe().nullable(),
  error: platformScheduleRunErrorSchema.nullable(),
  pause: platformSchedulePauseSchema.nullable(),
  executionDetails: runtimeJsonObjectSchema.nullable(),
}).strict().superRefine((state, ctx) => {
  checkOutcome(state, ctx);
  if (state.pause !== null && state.status !== "failed")
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only a failed execution can pause a task" });
});
/** Service-authenticated status reads verify the persisted owner and never admit or repair an execution. */
export const platformScheduleExecutionStatusRequestSchema = z.object({
  taskId: nonempty,
  runId: runtimeIdSchema,
  owner: z.object({ userId: nonempty, domainId: nonempty }).strict(),
  handle: platformScheduleHandleSchema.nullable(),
}).strict();

export type PlatformTaskApp = z.infer<typeof platformTaskAppSchema>;
export type PlatformTaskFrequency = z.infer<typeof platformTaskFrequencySchema>;
export type PlatformScheduleContent = z.infer<typeof platformScheduleContentSchema>;
export type PlatformScheduleSummaryItem = z.infer<typeof platformScheduleSummaryItemSchema>;
export type PlatformScheduleFormRequest = z.infer<typeof platformScheduleFormRequestSchema>;
export type PlatformScheduleForm = z.infer<typeof platformScheduleFormSchema>;
export type PlatformScheduleApplication = z.infer<typeof platformScheduleApplicationSchema>;
export type PlatformScheduleApplications = z.infer<typeof platformScheduleApplicationsSchema>;
export type PlatformSchedulePauseReason = z.infer<typeof platformSchedulePauseReasonSchema>;
export type PlatformSchedulePause = z.infer<typeof platformSchedulePauseSchema>;
export type PlatformScheduleRunErrorCode = z.infer<typeof platformScheduleRunErrorCodeSchema>;
export type PlatformScheduleRunError = z.infer<typeof platformScheduleRunErrorSchema>;
export type PlatformScheduleResultLink = z.infer<typeof platformScheduleResultLinkSchema>;
export type PlatformTaskInput = z.infer<typeof platformTaskInputSchema>;
export type PlatformTaskUpdate = z.infer<typeof platformTaskUpdateSchema>;
export type PlatformTaskEnabled = z.infer<typeof platformTaskEnabledSchema>;
export type PlatformTaskListQuery = z.infer<typeof platformTaskListQuerySchema>;
export type PlatformTaskCreateQuery = z.input<typeof platformTaskCreateQuerySchema>;
export type PlatformTaskRunPageQuery = z.input<typeof platformTaskRunPageQuerySchema>;
export type PlatformTaskRunStatus = z.infer<typeof platformTaskRunStatusSchema>;
export type PlatformTaskRunSummary = z.infer<typeof platformTaskRunSummarySchema>;
export type PlatformTaskRunSnapshot = z.infer<typeof platformTaskRunSnapshotSchema>;
export type PlatformTaskRun = z.infer<typeof platformTaskRunSchema>;
export type PlatformTask = z.infer<typeof platformTaskSchema>;
export type PlatformTaskList = z.infer<typeof platformTaskListSchema>;
export type PlatformTaskRunPage = z.infer<typeof platformTaskRunPageSchema>;
export type PlatformScheduleHttpErrorCode = z.infer<typeof platformScheduleHttpErrorCodeSchema>;
export type PlatformScheduleError = z.infer<typeof platformScheduleErrorSchema>;
export type PlatformScheduleValidationRequest = z.infer<typeof platformScheduleValidationRequestSchema>;
export type PlatformScheduleValidation = z.infer<typeof platformScheduleValidationSchema>;
export type PlatformScheduleExecutionRequest = z.infer<typeof platformScheduleExecutionRequestSchema>;
export type PlatformScheduleHandle = z.infer<typeof platformScheduleHandleSchema>;
export type PlatformScheduleExecutionState = z.infer<typeof platformScheduleExecutionStateSchema>;
export type PlatformScheduleExecutionStatusRequest = z.infer<typeof platformScheduleExecutionStatusRequestSchema>;
