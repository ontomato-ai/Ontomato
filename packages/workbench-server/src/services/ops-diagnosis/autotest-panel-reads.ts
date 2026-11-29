import path from "node:path";
import { z } from "zod";
import type { RunCaseResult, RunMeta } from "@ontomato/contracts/autotest";
import type { WorkspaceManifest } from "@ontomato/contracts/observe";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { AUTOTEST_CASE_ARTIFACT, AUTOTEST_RUN } from "@ontomato/contracts/platform-object-types";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import { tForLocale } from "../../i18n";
import { autotestConfig } from "../../platform/diagnosis/autotest/config";
import {
  listRuns,
  loadCaseResults,
  loadRunMeta,
  loadRunMetaForDomain,
  settleStaleRunMeta,
} from "../../platform/diagnosis/autotest/results/store";
import { getCaseVerdict, getCaseVerdictReason } from "../../platform/diagnosis/autotest/results/verdict";
import { getActiveRun } from "../../platform/diagnosis/autotest/runner/run-controller";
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
import type { ProductOwner } from "../product-governance/service-authentication";
import { localReadRegistration, managedRegisteredOpsRead, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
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
  localReadRegistration(AUTOTEST_RUN, "record",
    managedRegisteredOpsRead(createRegisteredAutotestRunReadAdapter, (reads, key) => reads.record(key))),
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
