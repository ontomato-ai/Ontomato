import { tApp, tForLocale } from "../../../../i18n";
import { HttpError } from "../../../../utils/errors";
import { autotestConfig } from "../config";
import { importCaseSet } from "../cases/repository";
import type { RunConfig } from "../types";
import { isRunActive, startRun } from "./run-controller";
import type { RunMeta } from "@ontomato/contracts/autotest";

export interface LaunchAutotestRunInput {
  domainId: string;
  userId?: string;
  token?: string;
  apiKey?: string;
  locale?: string;
  caseSetId?: string;
  temporaryCases?: unknown;
  concurrency?: number;
  rounds?: number;
  caseTimeoutSeconds?: number;
  /** Invoked before importing temporary cases into the domain store. */
  assertImportAccess?: () => Promise<void>;
}

/**
 * Shared execution boundary for starting an automated test run from either the
 * panel `autotestRun.start` operation or `POST /api/observe/autotest/runs`.
 */
export async function launchAutotestRun(input: LaunchAutotestRunInput): Promise<RunMeta> {
  if (isRunActive()) {
    throw new HttpError(
      409,
      input.locale ? tForLocale(input.locale, "panels.ops.testRun.errors.runAlreadyActive") : "A run is already active",
      "RUN_ALREADY_ACTIVE",
    );
  }

  if (
    input.caseTimeoutSeconds !== undefined &&
    (typeof input.caseTimeoutSeconds !== "number" ||
      !Number.isFinite(input.caseTimeoutSeconds) ||
      input.caseTimeoutSeconds <= 0)
  ) {
    throw new HttpError(400, "caseTimeoutSeconds must be greater than 0", "INVALID_CASE_TIMEOUT");
  }

  let resolvedCaseSetId = input.caseSetId?.trim() || undefined;

  if (!resolvedCaseSetId && Array.isArray(input.temporaryCases) && input.temporaryCases.length > 0) {
    await input.assertImportAccess?.();
    const tempName = input.locale
      ? tForLocale(input.locale, "panels.ops.testRun.tempCaseSetName", { ts: Date.now() })
      : tApp("diag.autotest.routes.0", { p0: Date.now() });
    const { caseSet } = importCaseSet(tempName, input.temporaryCases, input.domainId);
    resolvedCaseSetId = caseSet.id;
  }

  if (!resolvedCaseSetId) {
    throw new HttpError(400, "caseSetId or temporaryCases is required", "CASE_SET_REQUIRED");
  }

  const runConfig: RunConfig = {
    domainId: input.domainId,
    caseSetId: resolvedCaseSetId,
    concurrency: input.concurrency,
    rounds: input.rounds,
    caseTimeoutMs:
      input.caseTimeoutSeconds === undefined ? autotestConfig.caseTimeoutMs : input.caseTimeoutSeconds * 1000,
    userId: input.userId,
    tk: input.token,
    apiKey: input.apiKey,
  };

  return await startRun(runConfig);
}
