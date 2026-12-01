import type { DashboardSource } from "@ontomato/contracts/dashboard-artifacts";
import { assistantService } from "../assistant/service";
import { assistantStore, type AssistantOwner } from "../assistant/store";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { createDashboard } from "./store";
import { DashboardMetricClient } from "./metric-client";
import { planReferenceDashboard } from "./reference-planning";
import type { DashboardDatasetInput } from "./types";
import { validatePersonalDashboardMetrics } from "./validation";

function requireSettleableRecipe(recipe: unknown) {
  if (!recipe || typeof recipe !== "object" || !("kind" in recipe))
    throw new HttpError(400, "Ask again before adding this dataset", "UNSUPPORTED_DATASET_RECIPE");
  const candidate = recipe as Record<string, unknown>;
  if (candidate.kind === "files") {
    const files = candidate.files;
    if (!Array.isArray(files) || files.length === 0 || files.some(file =>
      !file || typeof file !== "object" || typeof (file as Record<string, unknown>).path !== "string"
      || !(file as Record<string, unknown>).path || typeof (file as Record<string, unknown>).content !== "string"))
      throw new HttpError(400, "Ask again before adding this dataset", "UNSUPPORTED_DATASET_RECIPE");
    return;
  }
  if (candidate.kind === "python") {
    if (typeof candidate.code !== "string" || !candidate.code.trim())
      throw new HttpError(400, "Ask again before adding this dataset", "UNSUPPORTED_DATASET_RECIPE");
    return;
  }
  if (candidate.kind === "metric") {
    if (typeof candidate.metricId !== "string" || !candidate.metricId.trim()
      || typeof candidate.revision !== "string" || !candidate.revision.trim()
      || !candidate.parameters || typeof candidate.parameters !== "object" || Array.isArray(candidate.parameters))
      throw new HttpError(400, "Ask again before adding this dataset", "UNSUPPORTED_DATASET_RECIPE");
    return;
  }
  throw new HttpError(400, "Ask again before adding this historical dataset", "UNSUPPORTED_DATASET_RECIPE");
}

export async function resolveDashboardDatasets(
  sessionId: string, artifactIds: string[], owner: AssistantOwner,
): Promise<{ datasets: DashboardDatasetInput[] }> {
  const datasets: DashboardDatasetInput[] = [];
  await assistantStore.session(sessionId, owner);
  for (const id of new Set(artifactIds)) {
    const { payload } = await assistantService.dataset(sessionId, id, owner);
    requireSettleableRecipe(payload.recipe);
    datasets.push({
      datasetKey: id, subQuestion: payload.question, data: payload.rows, columns: payload.columns,
      recipe: payload.recipe, source: { sessionId, artifactId: id }, ...(payload.truncation ?? {}),
    });
  }
  return { datasets };
}

export async function createDashboardFromAnalysis(
  ownerId: string, domainId: string, body: DashboardSource, credentials: AssistantCredentials,
) {
  const { sessionId, datasetArtifactIds } = body;
  const { datasets } = await resolveDashboardDatasets(sessionId, datasetArtifactIds, { userId: ownerId, domainId });
  const client = new DashboardMetricClient(domainId, credentials);
  const planned = await planReferenceDashboard(datasets, client);
  await validatePersonalDashboardMetrics(planned.groups, client);
  const detail = await createDashboard({
    ownerId, domainId, name: planned.name, source: { sessionId }, groups: planned.groups,
  });
  return { id: detail.id, name: detail.name };
}
