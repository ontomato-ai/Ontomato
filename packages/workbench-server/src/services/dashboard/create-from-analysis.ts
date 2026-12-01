import { randomUUID } from "node:crypto";
import { metricReferenceTableSchema, type DashboardGroup, type MetricReferenceTableEntry } from "@ontomato/contracts/dashboard";
import type { DashboardCreateFromDataset } from "@ontomato/contracts/dashboard-artifacts";
import { assistantService } from "../assistant/service";
import { assistantStore, type AssistantOwner } from "../assistant/store";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { createDashboard } from "./store";
import { DashboardMetricClient } from "./metric-client";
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
      datasetKey: id, title: payload.title, subQuestion: payload.question, receiptId: payload.execution?.receiptId,
      data: payload.rows, columns: payload.columns,
      recipe: payload.recipe, source: { sessionId, artifactId: id }, ...(payload.truncation ?? {}),
    });
  }
  return { datasets };
}

/** Directly settle one conversation dataset into a single table card without model planning. */
export async function settleDatasetTableCard(
  dataset: DashboardDatasetInput,
  client: Pick<DashboardMetricClient, "settleDirect">,
  requestedName?: string,
): Promise<{ card: MetricReferenceTableEntry; metricName: string; settlementPath?: string }> {
  const settled = await client.settleDirect({
    title: dataset.title,
    question: dataset.subQuestion,
    recipe: dataset.recipe,
    receiptId: dataset.receiptId,
  });
  const name = (requestedName?.trim() || dataset.title?.trim() || settled.name || dataset.subQuestion).slice(0, 120);
  const colSpan = dataset.columns.length > 4 ? 24 : 12;
  const card = metricReferenceTableSchema.parse({
    id: randomUUID(),
    name,
    query: { kind: "metric", metricId: settled.metricId, parameters: settled.parameters },
    source: { ...dataset.source, datasetKey: dataset.datasetKey, subQuestion: dataset.subQuestion },
    layout: { colSpan, rowSpan: 1 },
  });
  return { card, metricName: settled.name, settlementPath: settled.settlementPath };
}

export async function createDashboardFromDataset(
  ownerId: string, domainId: string, body: DashboardCreateFromDataset, credentials: AssistantCredentials,
) {
  const { sessionId, datasetArtifactId, name: requestedName } = body;
  const { datasets } = await resolveDashboardDatasets(sessionId, [datasetArtifactId], { userId: ownerId, domainId });
  const dataset = datasets[0]!;
  const client = new DashboardMetricClient(domainId, credentials);
  const { card, metricName, settlementPath } = await settleDatasetTableCard(dataset, client, requestedName);
  const boardName = requestedName?.trim() || dataset.title?.trim() || metricName;
  const group: DashboardGroup = {
    id: randomUUID(),
    title: boardName,
    charts: [],
    metrics: [],
    tables: [card],
  };
  await validatePersonalDashboardMetrics([group], client);
  const detail = await createDashboard({
    ownerId, domainId, name: boardName, source: { sessionId, artifactId: datasetArtifactId }, groups: [group],
  });
  return {
    id: detail.id,
    name: detail.name,
    groupId: group.id,
    cardIds: [card.id],
    ...(settlementPath ? { settlementPath } : {}),
  };
}
