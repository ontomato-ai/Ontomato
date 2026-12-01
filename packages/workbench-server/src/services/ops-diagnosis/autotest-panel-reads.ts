import path from "node:path";
import { z } from "zod";
import type { RunCaseResult, RunEvent, RunMeta, RunSummary } from "@ontomato/contracts/autotest";
import type { FormFieldError } from "@ontomato/contracts/form-fields";
import type { WorkspaceManifest } from "@ontomato/contracts/observe";
import type {
  PanelFormDescription,
  PanelFormField,
  PanelFormRequest,
  PanelFormValues,
  PanelLogEntry,
  PanelRecord,
} from "@ontomato/contracts/panel-projection";
import { AUTOTEST_CASE_ARTIFACT, AUTOTEST_RUN, START_AUTOTEST_RUN } from "@ontomato/contracts/platform-object-types";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import { assertManagement } from "../../identity/management";
import { tForLocale } from "../../i18n";
import { autotestConfig } from "../../platform/diagnosis/autotest/config";
import { listCaseSets } from "../../platform/diagnosis/autotest/cases/repository";
import { loadEvaluationProtocol } from "../../platform/diagnosis/autotest/evaluation/conclusion-parser";
import {
  computeSummary,
  listRuns,
  loadCaseResults,
  loadRunMeta,
  loadRunMetaForDomain,
  settleStaleRunMeta,
} from "../../platform/diagnosis/autotest/results/store";
import { getCaseVerdict, getCaseVerdictReason } from "../../platform/diagnosis/autotest/results/verdict";
import {
  getActiveRun,
  getActiveRunProgress,
  subscribeRunEvents,
  subscribeRunProgress,
  type SequencedRunEvent,
} from "../../platform/diagnosis/autotest/runner/run-controller";
import { getArtifactRetentionSnapshot } from "../../platform/diagnosis/observe/artifact-retention/store";
import { hasArtifactRetention } from "../../platform/diagnosis/observe/artifact-retention/types";
import {
  buildArtifactFileTree,
  loadManifestAtArtifactDir,
  readPhysicalFilePreview,
  resolveArtifactFilePath,
  resolveCaseArtifactDir,
} from "../../platform/diagnosis/observe/workspaces/artifact-file";
import { HttpError } from "../../utils/errors";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";
import type { ProductOwner } from "../product-governance/service-authentication";
import {
  continuousErrorResponse,
  formParams,
  localReadRegistration,
  managedRegisteredOpsRead,
  type RegisteredContinuousReadSink,
  type RegisteredDataReadContext,
  type RegisteredDataReadRegistration,
} from "../product-panels/registered-data-read";
import { withReadDirective } from "../product-panels/read-directive";
import {
  artifactEvidenceGaps,
  artifactEvidenceRuns,
  artifactFileRecords,
  assertValidRelativeFilePath,
  formatJsonPreview,
  localizedStatusLabel,
  statusTone,
} from "./diagnosis-panel-presentation";

const CASE_ARTIFACT_KEY_SEPARATOR = "::";

export function encodeAutotestCaseArtifactKey(runId: string, caseId: string): string {
  return `${runId}${CASE_ARTIFACT_KEY_SEPARATOR}${caseId}`;
}

export function parseAutotestCaseArtifactKey(primaryKey: string): { runId: string; caseId: string } {
  const index = primaryKey.indexOf(CASE_ARTIFACT_KEY_SEPARATOR);
  if (index <= 0 || index >= primaryKey.length - CASE_ARTIFACT_KEY_SEPARATOR.length) {
    throw new HttpError(400, "Invalid case artifact key");
  }
  const runId = primaryKey.slice(0, index);
  const caseId = primaryKey.slice(index + CASE_ARTIFACT_KEY_SEPARATOR.length);
  if (!runId || !caseId || runId.includes("/") || caseId.includes("/") || runId.includes("..") || caseId.includes("..")) {
    throw new HttpError(400, "Invalid case artifact key");
  }
  return { runId, caseId };
}

function formatDurationText(ms?: number): string {
  if (!ms || ms <= 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function localizedVerdictLabel(verdict: "correct" | "wrong" | "abnormal", locale?: string): string {
  switch (verdict) {
    case "correct": return tForLocale(locale, "panels.ops.verdict.correct");
    case "wrong": return tForLocale(locale, "panels.ops.verdict.wrong");
    case "abnormal": return tForLocale(locale, "panels.ops.verdict.abnormal");
  }
}

function verdictTone(verdict: "correct" | "wrong" | "abnormal"): "success" | "danger" | "warning" {
  if (verdict === "correct") return "success";
  if (verdict === "wrong") return "danger";
  return "warning";
}

function summarizeRun(meta: RunMeta, results: readonly RunCaseResult[], locale?: string) {
  const effectiveResults = results.length > 0 ? results : [];
  const total = effectiveResults.length || meta.summary.total;
  let correct = 0;
  let wrong = 0;
  let abnormal = 0;
  let durationTotal = 0;
  let durationCount = 0;
  if (effectiveResults.length > 0) {
    for (const row of effectiveResults) {
      const verdict = getCaseVerdict(row);
      if (verdict === "correct") correct++;
      else if (verdict === "wrong") wrong++;
      else abnormal++;
      if (row.durationMs && row.durationMs > 0) {
        durationTotal += row.durationMs;
        durationCount++;
      }
    }
  } else {
    correct = meta.summary.correct ?? 0;
    wrong = meta.summary.wrong ?? 0;
    abnormal = meta.summary.abnormal ?? 0;
  }
  const evaluated = correct + wrong;
  const accuracyRate = evaluated > 0 ? `${((correct / evaluated) * 100).toFixed(1)}%` : "-";
  const avgMs = durationCount > 0 ? durationTotal / durationCount : 0;
  const avgDuration = formatDurationText(avgMs);
  const summaryLine = total > 0
    ? tForLocale(locale, "panels.ops.autotest.summaryLine", { total, rate: accuracyRate, avg: avgDuration })
    : tForLocale(locale, "panels.ops.autotest.emptySummary");
  return { total, correct, wrong, abnormal, accuracyRate, avgDuration, summaryLine };
}

const autotestRunReadDirective = { rereadAfterMs: 5000 };

export type AutotestRunDraftMode = "caseset" | "temporary";

export interface NormalizedAutotestRunDraft {
  mode: AutotestRunDraftMode;
  concurrency: number;
  rounds: number;
  caseTimeoutSeconds: number;
  caseSetId: string;
  question: string;
  expectedAnswer: string;
  judgment: string;
  expectedLogic: string;
  repeatCount: number;
}

const createFormBodySchema = z.object({
  mode: z.enum(["caseset", "temporary"]),
  concurrency: z.number().int().min(1).max(20),
  rounds: z.number().int().min(1).max(20),
  caseTimeoutSeconds: z.number().int().min(1),
  caseSetId: z.string().optional(),
  question: z.string().optional(),
  expectedAnswer: z.string().optional(),
  judgment: z.string().optional(),
  expectedLogic: z.string().optional(),
  repeatCount: z.number().int().min(1).max(20).optional(),
}).strict();

const createFormJavaFactsSchema = z.object({
  operation: z.literal(workbenchManagement.opsRunsRead.id),
  canReadCaseSets: z.boolean(),
}).strict();

export function defaultAutotestJudgment(locale?: string): string {
  try {
    return loadEvaluationProtocol().defaultJudgment;
  } catch {
    return tForLocale(locale, "panels.ops.caseSets.defaultJudgment");
  }
}

function defaultCaseTimeoutSeconds(): number {
  return Math.max(1, Math.round(autotestConfig.caseTimeoutMs / 1000));
}

function parseIntField(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

export function validateAutotestRunDraft(
  raw: Record<string, unknown>,
  locale: string | undefined,
  options: { requireRequiredInputs: boolean },
): { draft: NormalizedAutotestRunDraft; errors: FormFieldError[] } {
  const errors: FormFieldError[] = [];
  const mode: AutotestRunDraftMode = raw.mode === "temporary" ? "temporary" : "caseset";
  const defaultTimeout = defaultCaseTimeoutSeconds();
  const fallbackJudgment = defaultAutotestJudgment(locale);

  const concurrency = parseIntField(raw.concurrency, autotestConfig.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) {
    errors.push({
      field: "/concurrency",
      code: "invalid_number",
      message: tForLocale(locale, "panels.ops.testRun.errors.invalidRange", { min: 1, max: 20 }),
    });
  }

  const rounds = parseIntField(raw.rounds, 1);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
    errors.push({
      field: "/rounds",
      code: "invalid_number",
      message: tForLocale(locale, "panels.ops.testRun.errors.invalidRange", { min: 1, max: 20 }),
    });
  }

  const caseTimeoutSeconds = parseIntField(raw.caseTimeoutSeconds, defaultTimeout);
  if (!Number.isFinite(caseTimeoutSeconds) || caseTimeoutSeconds < 1) {
    errors.push({
      field: "/caseTimeoutSeconds",
      code: "invalid_number",
      message: tForLocale(locale, "panels.ops.testRun.errors.invalidTimeout"),
    });
  }

  const caseSetId = typeof raw.caseSetId === "string" ? raw.caseSetId.trim() : "";
  const question = typeof raw.question === "string" ? raw.question.trim() : "";
  const expectedAnswer = typeof raw.expectedAnswer === "string" ? raw.expectedAnswer : "";
  const judgment = typeof raw.judgment === "string" && raw.judgment.trim()
    ? raw.judgment
    : fallbackJudgment;
  const expectedLogic = typeof raw.expectedLogic === "string" ? raw.expectedLogic : "";
  const repeatCount = parseIntField(raw.repeatCount, 1);

  if (mode === "caseset") {
    if (options.requireRequiredInputs && !caseSetId) {
      errors.push({
        field: "/caseSetId",
        code: "required",
        message: tForLocale(locale, "panels.ops.testRun.errors.caseSetRequired"),
      });
    }
  } else {
    if (options.requireRequiredInputs && !question) {
      errors.push({
        field: "/question",
        code: "required",
        message: tForLocale(locale, "panels.ops.testRun.errors.questionRequired"),
      });
    }
    if (!Number.isInteger(repeatCount) || repeatCount < 1 || repeatCount > 20) {
      errors.push({
        field: "/repeatCount",
        code: "invalid_number",
        message: tForLocale(locale, "panels.ops.testRun.errors.invalidRange", { min: 1, max: 20 }),
      });
    }
  }

  return {
    draft: {
      mode,
      concurrency,
      rounds,
      caseTimeoutSeconds,
      caseSetId,
      question,
      expectedAnswer,
      judgment,
      expectedLogic,
      repeatCount,
    },
    errors,
  };
}

function buildAutotestRunCreateForm(
  domainId: string,
  canReadCaseSets: boolean,
  inputs: Partial<Pick<PanelFormRequest, "values" | "changedField">>,
  locale?: string,
): PanelFormDescription {
  const caseSets = canReadCaseSets ? listCaseSets(domainId) : [];
  const fallbackJudgment = defaultAutotestJudgment(locale);
  const defaults: PanelFormValues = {
    concurrency: autotestConfig.concurrency,
    rounds: 1,
    caseTimeoutSeconds: defaultCaseTimeoutSeconds(),
    mode: "caseset",
    caseSetId: caseSets[0]?.id ?? "",
    question: "",
    expectedAnswer: "",
    judgment: fallbackJudgment,
    expectedLogic: "",
    repeatCount: 1,
  };
  const merged: PanelFormValues = inputs.values ? { ...defaults, ...inputs.values } : defaults;
  const mode: AutotestRunDraftMode = merged.mode === "temporary" ? "temporary" : "caseset";
  if (mode === "caseset") {
    const selected = typeof merged.caseSetId === "string" ? merged.caseSetId : "";
    if (!selected || !caseSets.some((cs) => cs.id === selected)) {
      merged.caseSetId = caseSets[0]?.id ?? "";
    }
  }
  merged.mode = mode;

  const shouldCheckRequired = Boolean(inputs.values && inputs.changedField !== "/mode" && inputs.changedField !== null);
  const evaluated = inputs.values
    ? validateAutotestRunDraft(merged, locale, { requireRequiredInputs: shouldCheckRequired })
    : null;

  const commonFields: PanelFormField[] = [
    {
      path: "/concurrency",
      label: tForLocale(locale, "panels.ops.testRun.fields.concurrency"),
      required: true,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().min(1).max(20)),
      control: { kind: "number", min: 1, max: 20, step: 1, precision: 0, presentation: "stepper" },
    },
    {
      path: "/rounds",
      label: tForLocale(locale, "panels.ops.testRun.fields.rounds"),
      required: true,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().min(1).max(20)),
      control: { kind: "number", min: 1, max: 20, step: 1, precision: 0, presentation: "stepper" },
    },
    {
      path: "/caseTimeoutSeconds",
      label: tForLocale(locale, "panels.ops.testRun.fields.caseTimeoutSeconds"),
      required: true,
      readOnly: false,
      valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().min(1)),
      control: { kind: "number", min: 1, step: 60, precision: 0, presentation: "stepper" },
    },
    {
      path: "/mode",
      label: tForLocale(locale, "panels.ops.testRun.fields.mode"),
      required: true,
      readOnly: false,
      refreshOnChange: true,
      valueSchema: cachedZodToRuntimeJsonSchema(z.enum(["caseset", "temporary"])),
      control: {
        kind: "select",
        presentation: "radio",
        options: [
          {
            value: "caseset",
            label: tForLocale(locale, "panels.ops.testRun.modes.caseset"),
            description: null,
            disabled: false,
            disabledReason: null,
          },
          {
            value: "temporary",
            label: tForLocale(locale, "panels.ops.testRun.modes.temporary"),
            description: null,
            disabled: false,
            disabledReason: null,
          },
        ],
      },
    },
  ];

  const modeFields: PanelFormField[] = mode === "caseset"
    ? [
        {
          path: "/caseSetId",
          label: tForLocale(locale, "panels.ops.testRun.fields.caseSetId"),
          required: true,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.string().min(1)),
          control: {
            kind: "select",
            presentation: "dropdown",
            placeholder: tForLocale(locale, "panels.ops.testRun.fields.caseSetPlaceholder"),
            options: caseSets.map((cs) => ({
              value: cs.id,
              label: `${cs.name} (${cs.caseCount})`,
              description: null,
              disabled: false,
              disabledReason: null,
            })),
          },
        },
      ]
    : [
        {
          path: "/question",
          label: tForLocale(locale, "panels.ops.testRun.fields.question"),
          required: true,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.string().trim().min(1)),
          control: {
            kind: "text",
            multiline: true,
            rows: 3,
            placeholder: tForLocale(locale, "panels.ops.testRun.fields.questionPlaceholder"),
          },
        },
        {
          path: "/expectedAnswer",
          label: tForLocale(locale, "panels.ops.testRun.fields.expectedAnswer"),
          required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
          control: {
            kind: "text",
            multiline: true,
            rows: 2,
            placeholder: tForLocale(locale, "panels.ops.testRun.fields.expectedAnswerPlaceholder"),
          },
        },
        {
          path: "/judgment",
          label: tForLocale(locale, "panels.ops.testRun.fields.judgment"),
          required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
          control: {
            kind: "text",
            multiline: true,
            rows: 2,
            placeholder: tForLocale(locale, "panels.ops.testRun.fields.judgmentPlaceholder", {
              defaultJudgment: fallbackJudgment,
            }),
          },
        },
        {
          path: "/expectedLogic",
          label: tForLocale(locale, "panels.ops.testRun.fields.expectedLogic"),
          required: false,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.string()),
          control: {
            kind: "text",
            multiline: true,
            rows: 3,
            placeholder: tForLocale(locale, "panels.ops.testRun.fields.expectedLogicPlaceholder"),
          },
        },
        {
          path: "/repeatCount",
          label: tForLocale(locale, "panels.ops.testRun.fields.repeatCount"),
          required: true,
          readOnly: false,
          valueSchema: cachedZodToRuntimeJsonSchema(z.number().int().min(1).max(20)),
          control: { kind: "number", min: 1, max: 20, step: 1, precision: 0, presentation: "stepper" },
        },
      ];

  return {
    submitOn: "manual",
    fields: [...commonFields, ...modeFields],
    values: merged,
    errors: evaluated ? evaluated.errors : [],
    save: {
      operation: START_AUTOTEST_RUN,
      method: "POST",
      path: "/api/observe/autotest/runs",
      bodySchema: cachedZodToRuntimeJsonSchema(createFormBodySchema),
    },
  };
}

function buildActiveRunRecord(domainId: string, locale?: string): PanelRecord {
  const active = getActiveRun();
  if (active && active.domainId === domainId && (active.status === "running" || active.status === "stopping")) {
    return {
      className: AUTOTEST_RUN,
      primaryKey: active.runId,
      label: active.caseSetName || active.runId,
      fields: {
        runId: active.runId,
        status: active.status,
        statusLabel: localizedStatusLabel(active.status, locale),
        active: true,
      },
      tones: { statusLabel: statusTone(active.status) },
      outputs: { runId: active.runId, active: true },
    };
  }
  return {
    className: AUTOTEST_RUN,
    primaryKey: "idle",
    label: "",
    fields: { active: false },
    outputs: { runId: null, active: false },
  };
}

function computeProgressAccuracyPercent(summary: RunSummary): string {
  if (summary.total <= 0) return "0.0";
  return (((summary.correct ?? 0) / summary.total) * 100).toFixed(1);
}

/**
 * Owner-computed live execution progress record for `platform:AutotestRun.progress`.
 * Accuracy uses ALL cases (`summary.total`) as denominator, matching automated test capability rules.
 */
export function buildAutotestRunProgressRecord(
  meta: RunMeta,
  completedCount: number,
  nextRunId: string | null,
  locale?: string,
): PanelRecord {
  const total = Math.max(0, meta.summary.total ?? 0);
  const correct = meta.summary.correct ?? 0;
  const wrong = meta.summary.wrong ?? 0;
  const abnormal = meta.summary.abnormal ?? 0;
  const completed = total > 0 ? Math.min(total, Math.max(0, completedCount)) : 0;
  const progressPercent = total === 0
    ? 0
    : meta.status === "completed"
      ? 100
      : Math.min(100, Math.round((completed / total) * 100));
  const accuracyPercent = computeProgressAccuracyPercent({ total, correct, wrong, abnormal });
  const statusLabel = localizedStatusLabel(meta.status, locale);
  const active = meta.status === "running" || meta.status === "stopping";
  const running = meta.status === "running";

  return {
    className: AUTOTEST_RUN,
    primaryKey: meta.runId,
    label: meta.caseSetName || meta.runId,
    subtitle: meta.runId,
    fields: {
      runId: meta.runId,
      status: meta.status,
      statusLabel,
      active,
      running,
      completed,
      total,
      correct,
      wrong,
      abnormal,
      progressPercent,
      percentText: `${progressPercent}%`,
      completedFraction: `${completed}/${total}`,
      correctText: tForLocale(locale, "panels.ops.testRun.progress.countCorrect", { count: correct }),
      wrongText: tForLocale(locale, "panels.ops.testRun.progress.countWrong", { count: wrong }),
      abnormalText: tForLocale(locale, "panels.ops.testRun.progress.countAbnormal", { count: abnormal }),
      accuracyText: tForLocale(locale, "panels.ops.testRun.progress.accuracyText", { rate: accuracyPercent }),
      ...(nextRunId ? { nextRunId } : {}),
    },
    fieldLabels: {
      completedFraction: tForLocale(locale, "panels.ops.testRun.progress.completed"),
      correctText: tForLocale(locale, "panels.ops.testRun.progress.correct"),
      wrongText: tForLocale(locale, "panels.ops.testRun.progress.wrong"),
      abnormalText: tForLocale(locale, "panels.ops.testRun.progress.abnormal"),
      accuracyText: tForLocale(locale, "panels.ops.testRun.progress.accuracy"),
    },
    tones: {
      statusLabel: statusTone(meta.status),
      correctText: "success",
      wrongText: "warning",
      abnormalText: "danger",
    },
    outputs: {
      status: meta.status,
      statusLabel,
      active,
      running,
      progressPercent,
      nextRunId,
    },
  };
}

function truncateQuestion(question: string): string {
  const compact = question.replace(/\s+/g, " ").trim();
  return compact.length > 60 ? `${compact.slice(0, 60)}...` : compact;
}

export function formatAutotestRunEventToLogEntry(event: RunEvent, locale?: string): PanelLogEntry | null {
  switch (event.type) {
    case "status_change": {
      const status = event.data.status;
      if (status === "running") {
        return { timestamp: event.timestamp, level: "info", message: tForLocale(locale, "panels.ops.testRun.log.runStarted") };
      }
      if (status === "stopping") {
        return { timestamp: event.timestamp, level: "warn", message: tForLocale(locale, "panels.ops.testRun.log.runStopping") };
      }
      if (status === "completed") {
        return { timestamp: event.timestamp, level: "info", message: tForLocale(locale, "panels.ops.testRun.log.runCompleted") };
      }
      if (status === "cancelled") {
        return { timestamp: event.timestamp, level: "warn", message: tForLocale(locale, "panels.ops.testRun.log.runCancelled") };
      }
      if (status === "failed") {
        return { timestamp: event.timestamp, level: "error", message: tForLocale(locale, "panels.ops.testRun.log.runFailed") };
      }
      return null;
    }
    case "case_start":
      return {
        timestamp: event.timestamp,
        level: "info",
        message: tForLocale(locale, "panels.ops.testRun.log.caseStart", {
          caseId: event.data.caseId,
          question: truncateQuestion(event.data.question || ""),
        }),
      };
    case "case_log":
      return {
        timestamp: event.timestamp,
        level: "debug",
        message: `[${event.data.caseId}] ${event.data.label}`,
      };
    case "case_end": {
      const seconds = event.data.durationMs ? (event.data.durationMs / 1000).toFixed(1) : "?";
      if (event.data.verdict === "correct") {
        return {
          timestamp: event.timestamp,
          level: "info",
          message: tForLocale(locale, "panels.ops.testRun.log.caseCorrect", { caseId: event.data.caseId, seconds }),
        };
      }
      if (event.data.verdict === "wrong") {
        return {
          timestamp: event.timestamp,
          level: "warn",
          message: tForLocale(locale, "panels.ops.testRun.log.caseWrong", {
            caseId: event.data.caseId,
            seconds,
            reason: event.data.verdictReason || "",
          }),
        };
      }
      if (event.data.status === "cancelled") {
        return {
          timestamp: event.timestamp,
          level: "warn",
          message: tForLocale(locale, "panels.ops.testRun.log.caseCancelled", { caseId: event.data.caseId }),
        };
      }
      return {
        timestamp: event.timestamp,
        level: "error",
        message: tForLocale(locale, "panels.ops.testRun.log.caseAbnormal", {
          caseId: event.data.caseId,
          seconds,
          reason: event.data.error || event.data.verdictReason || "",
        }),
      };
    }
    case "progress":
      return null;
    case "run_complete": {
      const { summary, error } = event.data;
      const params = {
        correct: summary.correct ?? 0,
        total: summary.total ?? 0,
        wrong: summary.wrong ?? 0,
        abnormal: summary.abnormal ?? 0,
      };
      const message = error
        ? tForLocale(locale, "panels.ops.testRun.log.runSummaryError", { ...params, error })
        : tForLocale(locale, "panels.ops.testRun.log.runSummary", params);
      return {
        timestamp: event.timestamp,
        level: error ? "error" : "info",
        message,
        terminal: true,
      };
    }
  }
}

function loadOwnedRunForLiveRead(runId: string, domainId: string): RunMeta {
  const active = getActiveRun();
  if (active && active.runId === runId) {
    if (active.domainId !== domainId) throw new HttpError(404, "Test run not found");
    return active;
  }
  let meta: RunMeta | null;
  try {
    meta = loadRunMetaForDomain(runId, domainId);
  } catch {
    throw new HttpError(400, "Invalid runId");
  }
  if (!meta) throw new HttpError(404, "Test run not found");
  return meta.status === "running" || meta.status === "stopping" ? settleStaleRunMeta(meta) : meta;
}

async function admitAutotestRunLiveRead(context: RegisteredDataReadContext): Promise<void> {
  await assertManagement(workbenchManagement.opsRunsRead, context.owner, context.credentials);
  const runId = context.selection.primaryKey;
  if (!runId) throw new HttpError(400, "runId is required");
  loadOwnedRunForLiveRead(runId, context.owner.domainId);
}

function readSettledRunProgress(runId: string, domainId: string, locale?: string): PanelRecord {
  const activeSnap = getActiveRunProgress(runId);
  if (activeSnap) {
    if (activeSnap.meta.domainId !== domainId) throw new HttpError(404, "Test run not found");
    return buildAutotestRunProgressRecord(activeSnap.meta, activeSnap.completedCount, activeSnap.nextRunId, locale);
  }
  const meta = loadOwnedRunForLiveRead(runId, domainId);
  const results = loadCaseResults(runId);
  const summary = computeSummary(results, meta.summary.total || results.length);
  return buildAutotestRunProgressRecord({ ...meta, summary }, results.length, null, locale);
}

async function openAutotestRunProgress(
  context: RegisteredDataReadContext,
  _position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
): Promise<() => void> {
  try {
    await admitAutotestRunLiveRead(context);
  } catch (error) {
    sink.end(continuousErrorResponse(error));
    return () => {};
  }

  const runId = context.selection.primaryKey!;
  const locale = context.credentials.locale;
  const activeSnap = getActiveRunProgress(runId);

  if (activeSnap && activeSnap.meta.domainId === context.owner.domainId) {
    let closed = false;
    let seq = 1;
    sink.value({
      status: "ready",
      value: buildAutotestRunProgressRecord(activeSnap.meta, activeSnap.completedCount, activeSnap.nextRunId, locale),
    }, seq++);

    const unsubscribe = subscribeRunProgress(runId, (nextSnap) => {
      if (closed) return;
      const record = buildAutotestRunProgressRecord(nextSnap.meta, nextSnap.completedCount, nextSnap.nextRunId, locale);
      if (nextSnap.terminal) {
        closed = true;
        unsubscribe?.();
        sink.end({ status: "ready", value: record });
      } else {
        sink.value({ status: "ready", value: record }, seq++);
      }
    });

    if (unsubscribe) {
      return () => {
        closed = true;
        unsubscribe();
      };
    }
  }

  try {
    const finalRecord = readSettledRunProgress(runId, context.owner.domainId, locale);
    sink.end({ status: "ready", value: finalRecord });
  } catch (error) {
    sink.end(continuousErrorResponse(error));
  }
  return () => {};
}

function parseAppendSeqPosition(position: string | number | undefined): number {
  if (typeof position === "number" && Number.isFinite(position) && position > 0) return Math.floor(position);
  if (typeof position === "string" && /^\d+$/.test(position.trim())) {
    const parsed = Number(position.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

async function openAutotestRunEvents(
  context: RegisteredDataReadContext,
  position: string | number | undefined,
  sink: RegisteredContinuousReadSink,
): Promise<() => void> {
  try {
    await admitAutotestRunLiveRead(context);
  } catch (error) {
    sink.end(continuousErrorResponse(error));
    return () => {};
  }

  const runId = context.selection.primaryKey!;
  const locale = context.credentials.locale;
  const sinceSeq = parseAppendSeqPosition(position);

  let closed = false;
  const handleEntry = (entry: SequencedRunEvent) => {
    if (closed) return;
    const formatted = formatAutotestRunEventToLogEntry(entry.event, locale);
    if (!formatted) return;
    sink.append([formatted], entry.seq);
  };

  const unsubscribe = subscribeRunEvents(runId, handleEntry, {
    sinceSeq,
    onReplay: ({ entries, gap }) => {
      if (closed) return;
      const items: PanelLogEntry[] = [];
      let lastSeq = sinceSeq;
      if (gap) {
        items.push({
          timestamp: Date.now(),
          level: "warn",
          message: tForLocale(locale, "panels.ops.testRun.log.gapNotice"),
        });
      }
      for (const entry of entries) {
        lastSeq = entry.seq;
        const formatted = formatAutotestRunEventToLogEntry(entry.event, locale);
        if (formatted) items.push(formatted);
      }
      if (items.length > 0) {
        sink.append(items, Math.max(lastSeq, 1), gap || undefined);
      }
    },
  });

  if (unsubscribe) {
    return () => {
      closed = true;
      unsubscribe();
    };
  }

  try {
    const meta = loadOwnedRunForLiveRead(runId, context.owner.domainId);
    const results = loadCaseResults(runId);
    const summary = computeSummary(results, meta.summary.total || results.length);
    const ts = meta.completedAt ? Date.parse(meta.completedAt) : Date.now();
    const terminalEntry: PanelLogEntry = {
      timestamp: Number.isFinite(ts) && ts >= 0 ? Math.trunc(ts) : Date.now(),
      level: meta.status === "failed" ? "error" : meta.status === "cancelled" ? "warn" : "info",
      message: tForLocale(locale, "panels.ops.testRun.log.settledSummary", {
        status: localizedStatusLabel(meta.status, locale),
        correct: summary.correct ?? 0,
        total: summary.total ?? 0,
        wrong: summary.wrong ?? 0,
        abnormal: summary.abnormal ?? 0,
      }),
      terminal: true,
    };
    sink.append([terminalEntry], Math.max(sinceSeq + 1, 1));
  } catch (error) {
    sink.end(continuousErrorResponse(error));
  }
  return () => {};
}

function autotestRunReads(owner: ProductOwner, locale: string | undefined, requireAccess: () => Promise<void> | void) {
  async function requireRun(runId: string): Promise<{ domainId: string; meta: RunMeta; active: boolean }> {
    await requireAccess();
    const domainId = owner.domainId;
    let meta: RunMeta | null;
    try {
      meta = loadRunMetaForDomain(runId, domainId);
    } catch {
      throw new HttpError(400, "Invalid runId");
    }
    if (!meta) {
      throw new HttpError(404, "Test run not found");
    }
    const activeRun = getActiveRun();
    const isRunningHere = activeRun?.runId === runId;
    if (!isRunningHere && (meta.status === "running" || meta.status === "stopping")) {
      meta = settleStaleRunMeta(meta);
    }
    const active = meta.status === "running" || meta.status === "stopping";
    return { domainId, meta, active };
  }

  return {
    async list() {
      await requireAccess();
      const domainId = owner.domainId;
      const activeRun = getActiveRun();
      const keptKeys = await getArtifactRetentionSnapshot();
      const runs = listRuns({ activeRunId: activeRun?.runId, domainId })
        .map((run) => ({
          run,
          kept: hasArtifactRetention(keptKeys, "autotest-run", run.runId),
        }))
        .sort((a, b) => {
          const keptDiff = Number(b.kept) - Number(a.kept);
          if (keptDiff !== 0) return keptDiff;
          return (b.run.createdAt || "").localeCompare(a.run.createdAt || "");
        });

      const records = runs.map<PanelRecord>(({ run, kept }) => {
        const active = run.status === "running" || run.status === "stopping";
        const stats = summarizeRun(run, loadCaseResults(run.runId), locale);
        return {
          className: AUTOTEST_RUN,
          primaryKey: run.runId,
          label: run.caseSetName || run.runId.slice(0, 8),
          subtitle: run.runId,
          fields: {
            runId: run.runId,
            caseSetName: run.caseSetName || run.runId.slice(0, 8),
            status: run.status,
            statusLabel: localizedStatusLabel(run.status, locale),
            active,
            kept,
            keptLabel: kept ? tForLocale(locale, "panels.ops.kept") : "",
            startedAt: run.createdAt ?? "",
            summaryLine: stats.summaryLine,
            total: stats.total,
            accuracyRate: stats.accuracyRate,
          },
          fieldLabels: {
            caseSetName: tForLocale(locale, "panels.ops.fields.caseSet"),
            statusLabel: tForLocale(locale, "panels.ops.fields.status"),
            keptLabel: tForLocale(locale, "panels.ops.fields.retention"),
            startedAt: tForLocale(locale, "panels.ops.fields.startedAt"),
            summaryLine: tForLocale(locale, "panels.ops.fields.summary"),
          },
          tones: {
            statusLabel: statusTone(run.status),
            ...(kept ? { keptLabel: "info" as const } : {}),
          },
        };
      });
      return records.some(record => record.fields.active) ? withReadDirective(records, autotestRunReadDirective) : records;
    },

    async record(runId: string) {
      const { meta, active } = await requireRun(runId);
      const keptKeys = await getArtifactRetentionSnapshot();
      const kept = hasArtifactRetention(keptKeys, "autotest-run", runId);
      const results = loadCaseResults(runId);
      const stats = summarizeRun(meta, results, locale);
      const record: PanelRecord = {
        className: AUTOTEST_RUN,
        primaryKey: meta.runId,
        label: meta.caseSetName || meta.runId,
        subtitle: meta.runId,
        fields: {
          runId: meta.runId,
          caseSetName: meta.caseSetName || meta.runId,
          status: meta.status,
          statusLabel: localizedStatusLabel(meta.status, locale),
          active,
          kept,
          keptLabel: kept ? tForLocale(locale, "panels.ops.kept") : "",
          startedAt: meta.createdAt ?? "",
          finishedAt: meta.completedAt ?? "",
          total: stats.total,
          correct: stats.correct,
          wrong: stats.wrong,
          abnormal: stats.abnormal,
          accuracyRate: stats.accuracyRate,
          avgDuration: stats.avgDuration,
          summaryLine: stats.summaryLine,
        },
        fieldLabels: {
          runId: tForLocale(locale, "panels.ops.fields.runId"),
          statusLabel: tForLocale(locale, "panels.ops.fields.status"),
          keptLabel: tForLocale(locale, "panels.ops.fields.retention"),
          startedAt: tForLocale(locale, "panels.ops.fields.startedAt"),
          summaryLine: tForLocale(locale, "panels.ops.fields.summary"),
        },
        tones: {
          statusLabel: statusTone(meta.status),
          ...(kept ? { keptLabel: "info" as const } : {}),
        },
        outputs: { status: meta.status, active, kept },
      };
      return active ? withReadDirective(record, autotestRunReadDirective) : record;
    },

    async results(runId: string, params: { verdict?: "all" | "correct" | "wrong" | "abnormal" } = {}) {
      const { active } = await requireRun(runId);
      const results = loadCaseResults(runId);
      const filter = params.verdict ?? "all";
      const rows = results
        .map((row) => ({ row, verdict: getCaseVerdict(row) }))
        .filter(({ verdict }) => filter === "all" || verdict === filter);

      const records = rows.map<PanelRecord>(({ row, verdict }) => ({
        className: AUTOTEST_CASE_ARTIFACT,
        primaryKey: encodeAutotestCaseArtifactKey(runId, row.caseId),
        label: row.caseId,
        subtitle: row.question,
        fields: {
          runId,
          caseId: row.caseId,
          question: row.question ?? "",
          status: row.status,
          statusLabel: localizedStatusLabel(row.status, locale),
          verdict,
          verdictLabel: localizedVerdictLabel(verdict, locale),
          reason: getCaseVerdictReason(row),
          durationText: formatDurationText(row.durationMs),
        },
        fieldLabels: {
          caseId: tForLocale(locale, "panels.ops.fields.caseId"),
          question: tForLocale(locale, "panels.ops.fields.question"),
          statusLabel: tForLocale(locale, "panels.ops.fields.executionStatus"),
          verdictLabel: tForLocale(locale, "panels.ops.fields.evalConclusion"),
          reason: tForLocale(locale, "panels.ops.fields.errorReason"),
          durationText: tForLocale(locale, "panels.ops.fields.duration"),
        },
        tones: {
          statusLabel: statusTone(row.status),
          verdictLabel: verdictTone(verdict),
          ...(verdict === "wrong"
            ? { verdict: "danger" as const }
            : verdict === "abnormal"
              ? { verdict: "warning" as const }
              : {}),
        },
      }));
      return active ? withReadDirective(records, autotestRunReadDirective) : records;
    },
  };
}

export function createRegisteredAutotestRunReadAdapter(owner: ProductOwner, locale: string | undefined, javaFacts: unknown) {
  return autotestRunReads(owner, locale, () => {
    z.literal(workbenchManagement.opsRunsRead.id).parse(javaFacts);
  });
}

function autotestCaseArtifactReads(owner: ProductOwner, locale: string | undefined, requireAccess: () => Promise<void> | void) {
  async function requireCaseArtifact(primaryKey: string): Promise<{
    runId: string;
    caseId: string;
    artifactDir: string;
    manifest: WorkspaceManifest;
  }> {
    await requireAccess();
    const domainId = owner.domainId;
    const { runId, caseId } = parseAutotestCaseArtifactKey(primaryKey);
    let meta: RunMeta | null;
    try {
      meta = loadRunMeta(runId);
    } catch {
      throw new HttpError(400, "Invalid runId");
    }
    if (!meta || meta.domainId !== domainId) {
      throw new HttpError(404, "Test run not found");
    }
    const artifactDir = resolveCaseArtifactDir(autotestConfig.dataDir, runId, caseId);
    if (!artifactDir) {
      throw new HttpError(404, "Case artifacts not found");
    }
    const manifest = loadManifestAtArtifactDir(artifactDir, "");
    if (!manifest) {
      throw new HttpError(404, "Case manifest not found");
    }
    return { runId, caseId, artifactDir, manifest };
  }

  return {
    async record(primaryKey: string): Promise<PanelRecord> {
      const { runId, caseId, manifest } = await requireCaseArtifact(primaryKey);
      const hasEvidence = Boolean(manifest.evidence);
      const caseResult = loadCaseResults(runId).find((item) => item.caseId === caseId);
      const question = manifest.question?.trim() || caseResult?.question?.trim() || "";
      const verdict = caseResult ? getCaseVerdict(caseResult) : null;
      return {
        className: AUTOTEST_CASE_ARTIFACT,
        primaryKey,
        label: tForLocale(locale, "panels.ops.autotest.caseTitle", { caseId }),
        subtitle: question || tForLocale(locale, "panels.ops.autotest.runBadge", { runId }),
        fields: {
          runId,
          caseId,
          question,
          hasEvidence,
          evidenceHint: hasEvidence
            ? tForLocale(locale, "panels.ops.evidence.referenceHint")
            : tForLocale(locale, "panels.ops.evidence.legacyHint"),
          evidenceJson: manifest.evidence ? JSON.stringify(manifest.evidence, null, 2) : "",
          runCount: manifest.evidence?.runs.length ?? 0,
          gapCount: manifest.evidence?.gaps.length ?? 0,
          ...(verdict ? { verdictLabel: localizedVerdictLabel(verdict, locale) } : {}),
        },
        fieldLabels: {
          runId: tForLocale(locale, "panels.ops.fields.runId"),
          caseId: tForLocale(locale, "panels.ops.fields.caseId"),
          question: tForLocale(locale, "panels.ops.fields.question"),
          evidenceHint: tForLocale(locale, "panels.ops.fields.evidenceNote"),
          ...(verdict ? { verdictLabel: tForLocale(locale, "panels.ops.fields.evalConclusion") } : {}),
        },
        tones: {
          hasEvidence: hasEvidence ? "info" : "warning",
          ...(verdict ? { verdictLabel: verdictTone(verdict) } : {}),
        },
        outputs: { runId, caseId, hasEvidence },
      };
    },

    async evidenceRuns(primaryKey: string): Promise<PanelRecord[]> {
      const { manifest } = await requireCaseArtifact(primaryKey);
      return artifactEvidenceRuns(AUTOTEST_CASE_ARTIFACT, manifest, locale);
    },

    async evidenceGaps(primaryKey: string): Promise<PanelRecord[]> {
      const { manifest } = await requireCaseArtifact(primaryKey);
      return artifactEvidenceGaps(AUTOTEST_CASE_ARTIFACT, manifest, locale);
    },

    async files(primaryKey: string): Promise<PanelRecord[]> {
      const { artifactDir } = await requireCaseArtifact(primaryKey);
      const tree = buildArtifactFileTree(artifactDir);
      return artifactFileRecords(AUTOTEST_CASE_ARTIFACT, tree, locale);
    },

    async file(primaryKey: string, filePath: string): Promise<PanelRecord> {
      const { artifactDir } = await requireCaseArtifact(primaryKey);
      const safePath = assertValidRelativeFilePath(filePath);
      const fullPath = resolveArtifactFilePath(artifactDir, safePath);
      if (!fullPath) throw new HttpError(400, "Invalid file path");
      const preview = await readPhysicalFilePreview(fullPath);
      if (!preview) throw new HttpError(404, "Artifact file not found");
      const name = path.posix.basename(safePath);
      return {
        className: AUTOTEST_CASE_ARTIFACT,
        primaryKey: safePath,
        label: name,
        subtitle: safePath,
        fields: {
          path: safePath,
          name,
          content: formatJsonPreview(preview.content, safePath),
          truncated: preview.truncated,
          size: preview.size,
          loadedBytes: preview.loadedBytes,
        },
        fieldLabels: {
          path: tForLocale(locale, "panels.ops.fields.path"),
          size: tForLocale(locale, "panels.ops.fields.size"),
        },
      };
    },
  };
}

export function createRegisteredAutotestCaseArtifactReadAdapter(owner: ProductOwner, locale: string | undefined, javaFacts: unknown) {
  return autotestCaseArtifactReads(owner, locale, () => {
    z.literal(workbenchManagement.opsRunsRead.id).parse(javaFacts);
  });
}


export const autotestRunDataReadRegistrations: RegisteredDataReadRegistration[] = [
  localReadRegistration(AUTOTEST_RUN, "list",
    managedRegisteredOpsRead(createRegisteredAutotestRunReadAdapter, reads => reads.list())),
  localReadRegistration(AUTOTEST_RUN, "createForm", {
    readJavaFacts: true,
    read: (owner, _ranges, facts, credentials, _primaryKey, params) => {
      const { canReadCaseSets } = createFormJavaFactsSchema.parse(facts);
      return buildAutotestRunCreateForm(owner.domainId, canReadCaseSets, formParams(params), credentials.locale);
    },
  }),
  localReadRegistration(AUTOTEST_RUN, "active", {
    readJavaFacts: true,
    read: (owner, _ranges, facts, credentials) => {
      z.literal(workbenchManagement.opsRunsRead.id).parse(facts);
      return buildActiveRunRecord(owner.domainId, credentials.locale);
    },
  }),
  localReadRegistration(AUTOTEST_RUN, "record",
    managedRegisteredOpsRead(createRegisteredAutotestRunReadAdapter, (reads, key) => reads.record(key))),
  {
    ...localReadRegistration(AUTOTEST_RUN, "progress", {
      read: async (owner, _ranges, _facts, credentials, primaryKey) => {
        await assertManagement(workbenchManagement.opsRunsRead, owner, credentials);
        return readSettledRunProgress(primaryKey!, owner.domainId, credentials.locale);
      },
    }),
    continuous: {
      delivery: "value",
      admit: admitAutotestRunLiveRead,
      open: openAutotestRunProgress,
    },
  },
  {
    ...localReadRegistration(AUTOTEST_RUN, "events", {
      read: () => {
        throw new Error("Autotest run events are delivered only as an append read");
      },
    }),
    continuous: {
      delivery: "append",
      admit: admitAutotestRunLiveRead,
      open: openAutotestRunEvents,
    },
  },
  localReadRegistration(AUTOTEST_RUN, "results",
    managedRegisteredOpsRead(createRegisteredAutotestRunReadAdapter, (reads, key, params) =>
      reads.results(key, params as Parameters<typeof reads.results>[1]))),
];

export const autotestCaseArtifactDataReadRegistrations: RegisteredDataReadRegistration[] = [
  localReadRegistration(AUTOTEST_CASE_ARTIFACT, "record",
    managedRegisteredOpsRead(createRegisteredAutotestCaseArtifactReadAdapter, (reads, key) => reads.record(key))),
  localReadRegistration(AUTOTEST_CASE_ARTIFACT, "evidenceRuns",
    managedRegisteredOpsRead(createRegisteredAutotestCaseArtifactReadAdapter, (reads, key) => reads.evidenceRuns(key))),
  localReadRegistration(AUTOTEST_CASE_ARTIFACT, "evidenceGaps",
    managedRegisteredOpsRead(createRegisteredAutotestCaseArtifactReadAdapter, (reads, key) => reads.evidenceGaps(key))),
  localReadRegistration(AUTOTEST_CASE_ARTIFACT, "files",
    managedRegisteredOpsRead(createRegisteredAutotestCaseArtifactReadAdapter, (reads, key) => reads.files(key))),
  localReadRegistration(AUTOTEST_CASE_ARTIFACT, "file",
    managedRegisteredOpsRead(createRegisteredAutotestCaseArtifactReadAdapter, (reads, key, params) =>
      reads.file(key, params.path as string))),
];
