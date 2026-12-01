import { isDeepStrictEqual } from "node:util";
import type { MetricReferenceChartEntry, DashboardAuthoringForm, DashboardDetail, DashboardGroup } from "@ontomato/contracts/dashboard";
import { prepareChartImport } from "../charts/import";
import { validateDashboardChartDrawing, validatePersonalDashboardMetrics } from "./validation";
import { randomUUID } from "node:crypto";

import type { DashboardAddChartFile, DashboardAddDataset } from "@ontomato/contracts/dashboard-artifacts";
import { HttpError } from "../../utils/errors";
import { transaction } from "../../infrastructure/postgres-transaction";
import {
  ensureDashboard,
  parseDashboardInput,
  findGroup,
  requireDashboardId,
  requireGroupId,
} from "./access";
import { resolveDashboardDatasets, settleDatasetTableCard } from "./create-from-analysis";
import { DashboardMetricClient } from "./metric-client";
import { dashboardChartFileSchema, dashboardReplaceLayoutSchema } from "@ontomato/contracts/dashboard";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import {
  createDashboard,
  deleteDashboard,
  getDashboard,
  saveDashboard,
} from "./store";
import { requireUnusedChartSources } from "./projection-references";

function chartIds(groups: DashboardGroup[]) {
  return groups.flatMap(group => group.charts.map(card => card.id));
}

async function saveLayout(ownerId: string, domainId: string, id: string,
  nextGroups: (detail: DashboardDetail) => DashboardGroup[] | Promise<DashboardGroup[]>,
  nextName?: string) {
  await transaction(async client => {
    const detail = ensureDashboard(ownerId, await getDashboard(ownerId, domainId, id, client));
    const groups = await nextGroups(detail);
    const retained = new Set(chartIds(groups));
    await requireUnusedChartSources(client, domainId, id, chartIds(detail.groups).filter(cardId => !retained.has(cardId)));
    detail.groups = groups;
    if (nextName !== undefined) detail.name = nextName;
    await saveDashboard(ownerId, domainId, detail, client);
  });
}

export async function createEmptyDashboard(
  ownerId: string,
  domainId: string,
  body: any,
) {
  const name = String(body?.name || "").trim();
  if (!name) throw new HttpError(400, "name is required");
  const detail = await createDashboard({ ownerId, domainId, name, groups: [] });
  return { id: detail.id, name: detail.name };
}
export async function createDashboardDimension(
  ownerId: string,
  domainId: string,
  body: any,
) {
  const id = requireDashboardId(body?.id);
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, id),
  );
  const groupTitle = String(body?.dimensionName || "").trim();
  if (!groupTitle) throw new HttpError(400, "dimensionName is required");
  const group: DashboardGroup = {
    id: randomUUID(),
    title: groupTitle,
    charts: [],
    metrics: [],
    tables: [],
  };
  const insertIndex = typeof body?.insertIndex === "number" && Number.isInteger(body.insertIndex)
    ? Math.max(0, Math.min(body.insertIndex, detail.groups.length))
    : detail.groups.length;
  detail.groups.splice(insertIndex, 0, group);
  await saveDashboard(ownerId, domainId, detail);
  return { id: group.id, title: group.title };
}
export async function addDashboardDataset(
  ownerId: string, domainId: string, body: DashboardAddDataset, credentials: AssistantCredentials,
) {
  const { dashboardId, groupId, sessionId, datasetArtifactId, name } = body;
  const detail = ensureDashboard(ownerId, await getDashboard(ownerId, domainId, dashboardId));
  const group = findGroup(detail, groupId);
  const { datasets } = await resolveDashboardDatasets(sessionId, [datasetArtifactId], { userId: ownerId, domainId });
  const client = new DashboardMetricClient(domainId, credentials);
  const { card, settlementPath } = await settleDatasetTableCard(datasets[0]!, client, name);
  await validatePersonalDashboardMetrics([{ ...group, charts: [], metrics: [], tables: [card] }], client);
  group.tables = [...(group.tables ?? []), card];
  await saveDashboard(ownerId, domainId, detail);
  return {
    id: detail.id,
    name: detail.name,
    groupId: group.id,
    cardIds: [card.id],
    ...(settlementPath ? { settlementPath } : {}),
  };
}

export async function renameDashboard(
  ownerId: string,
  domainId: string,
  body: DashboardAuthoringForm<"dashboard.rename">,
) {
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, requireDashboardId(body?.id)),
  );
  const name = String(body?.name || "").trim();
  if (!name) throw new HttpError(400, "name is required");
  detail.name = name;
  await saveDashboard(ownerId, domainId, detail);
}
export async function deleteDashboardById(
  ownerId: string,
  domainId: string,
  body: any,
) {
  const id = requireDashboardId(body?.id);
  await transaction(async client => {
    const detail = await getDashboard(ownerId, domainId, id, client);
    if (!detail) return;
    await requireUnusedChartSources(client, domainId, id, chartIds(detail.groups));
    await deleteDashboard(ownerId, domainId, id, client);
  });
}
export async function renameDashboardDimension(
  ownerId: string,
  domainId: string,
  body: DashboardAuthoringForm<"dashboard.group.rename">,
) {
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, requireDashboardId(body?.id)),
  );
  const group = findGroup(detail, requireGroupId(body?.groupId));
  group.title = String(body?.dimensionName || "").trim();
  await saveDashboard(ownerId, domainId, detail);
}
export async function deleteDashboardDimension(
  ownerId: string,
  domainId: string,
  body: any,
) {
  const groupId = requireGroupId(body?.groupId);
  await saveLayout(ownerId, domainId, requireDashboardId(body?.id),
    detail => detail.groups.filter(group => group.id !== groupId));
}
export async function renameDashboardChart(
  ownerId: string,
  domainId: string,
  body: DashboardAuthoringForm<"dashboard.chart.rename">,
) {
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, requireDashboardId(body?.id)),
  );
  const chartId = String(body?.chartId || "").trim();
  const name = String(body?.resultSetName || "").trim();
  let found = false;
  for (const group of detail.groups) {
    const chart = group.charts.find((item) => item.id === chartId);
    if (chart) {
      chart.name = name;
      found = true;
      break;
    }
  }
  if (!found) throw new HttpError(404, "Card not found", "NOT_FOUND");
  await saveDashboard(ownerId, domainId, detail);
}
export async function deleteDashboardChart(
  ownerId: string,
  domainId: string,
  body: any,
) {
  const chartId = String(body?.chartId || "").trim();
  await saveLayout(ownerId, domainId, requireDashboardId(body?.id),
    detail => detail.groups.map(group => ({ ...group, charts: group.charts.filter(card => card.id !== chartId) })));
}
export interface DashboardDraftPatch {
  name?: string;
  groupRenames?: Readonly<Record<string, string>>;
  itemRenames?: Readonly<Record<string, string>>;
  itemOverrides?: Readonly<Record<string, { title?: string; fileOverride?: unknown }>>;
}

function normalizeDraftChartFile(override: unknown, currentFile: { name: string; content: unknown }, cardId: string) {
  if (!override || typeof override !== "object" || Array.isArray(override)) return undefined;
  const candidate = override as { name?: unknown; content?: unknown };
  const raw =
    typeof candidate.name === "string"
    && candidate.name.endsWith(".chart.json")
    && candidate.content
    && typeof candidate.content === "object"
      ? { name: candidate.name, content: candidate.content }
      : {
          name: currentFile?.name?.endsWith(".chart.json") ? currentFile.name : `${cardId}.chart.json`,
          content: override,
        };
  return parseDashboardInput(dashboardChartFileSchema, raw);
}

export async function applyDashboardDraftPatch(
  ownerId: string,
  domainId: string,
  dashboardId: string,
  patch: DashboardDraftPatch,
  credentials: AssistantCredentials,
) {
  const trimmedName = patch.name !== undefined ? patch.name.trim() : undefined;
  if (trimmedName !== undefined && !trimmedName) throw new HttpError(400, "name is required", "INVALID_REQUEST");
  const groupRenames = patch.groupRenames ?? {};
  const itemRenames = patch.itemRenames ?? {};
  const itemOverrides = patch.itemOverrides ?? {};
  const client = new DashboardMetricClient(domainId, credentials);
  const lookupKey = <T,>(map: Readonly<Record<string, T>>, cardId: string): T | undefined => {
    const pk = `${encodeURIComponent(dashboardId)}/${encodeURIComponent(cardId)}`;
    return map[pk] ?? map[`${dashboardId}/${cardId}`] ?? map[cardId];
  };
  await saveLayout(ownerId, domainId, dashboardId, (detail) =>
    Promise.all(detail.groups.map(async (group) => ({
      id: group.id,
      title: typeof groupRenames[group.id] === "string" ? groupRenames[group.id]! : group.title,
      charts: await Promise.all(group.charts.map(async (card) => {
        const override = lookupKey(itemOverrides, card.id);
        const nextName = lookupKey(itemRenames, card.id) ?? override?.title;
        const chartFile = override?.fileOverride !== undefined
          ? normalizeDraftChartFile(override.fileOverride, card.chartFile, card.id)
          : undefined;
        if (chartFile && !isDeepStrictEqual(chartFile, card.chartFile)) {
          await validateDashboardChartDrawing(card, chartFile.content, client);
        }
        return {
          ...card,
          ...(typeof nextName === "string" && nextName.trim() ? { name: nextName.trim() } : {}),
          ...(chartFile ? { chartFile } : {}),
        };
      })),
      metrics: group.metrics.map((card) => {
        const override = lookupKey(itemOverrides, card.id);
        const nextName = lookupKey(itemRenames, card.id) ?? override?.title;
        return {
          ...card,
          ...(typeof nextName === "string" && nextName.trim() ? { name: nextName.trim() } : {}),
        };
      }),
      tables: (group.tables ?? []).map((card) => {
        const override = lookupKey(itemOverrides, card.id);
        const nextName = lookupKey(itemRenames, card.id) ?? override?.title;
        return {
          ...card,
          ...(typeof nextName === "string" && nextName.trim() ? { name: nextName.trim() } : {}),
        };
      }),
    }))), trimmedName);
}

export async function replaceDashboardLayout(
  ownerId: string,
  domainId: string,
  input: unknown,
  credentials: AssistantCredentials,
  nextName?: string,
) {
  const body = parseDashboardInput(dashboardReplaceLayoutSchema, input);
  const trimmedName = nextName !== undefined ? nextName.trim() : undefined;
  if (trimmedName !== undefined && !trimmedName) throw new HttpError(400, "name is required", "INVALID_REQUEST");
  const client = new DashboardMetricClient(domainId, credentials);
  await saveLayout(ownerId, domainId, body.id, detail => {
    const charts = new Map(detail.groups.flatMap(group => group.charts).map(card => [card.id, card]));
    const metrics = new Map(detail.groups.flatMap(group => group.metrics).map(card => [card.id, card]));
    const tables = new Map(detail.groups.flatMap(group => group.tables ?? []).map(card => [card.id, card]));
    return Promise.all(body.groups.map(async group => ({
      id: group.id, title: group.title,
      charts: await Promise.all(group.charts.map(async patch => {
        const card = charts.get(patch.id);
        if (!card) throw new HttpError(400, "Layout can only contain saved cards", "INVALID_REQUEST");
        if (patch.chartFile && !isDeepStrictEqual(patch.chartFile, card.chartFile))
          await validateDashboardChartDrawing(card, patch.chartFile.content, client);
        return { ...card, ...patch };
      })),
      metrics: group.metrics.map(patch => {
        const card = metrics.get(patch.id);
        if (!card) throw new HttpError(400, "Layout can only contain saved cards", "INVALID_REQUEST");
        return { ...card, ...patch };
      }),
      tables: (group.tables ?? []).map(patch => {
        const card = tables.get(patch.id);
        if (!card) throw new HttpError(400, "Layout can only contain saved cards", "INVALID_REQUEST");
        return { ...card, ...patch };
      }),
    })));
  }, trimmedName);
}
export async function renameDashboardMetric(
  ownerId: string,
  domainId: string,
  body: DashboardAuthoringForm<"dashboard.metric.rename">,
) {
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, requireDashboardId(body?.id)),
  );
  const metricId = String(body?.metricId || "").trim();
  const metricName = String(body?.metricName || "").trim();
  let found = false;
  for (const group of detail.groups) {
    const metric = group.metrics.find((item) => item.id === metricId);
    if (metric) {
      metric.name = metricName;
      found = true;
      break;
    }
  }
  if (!found) throw new HttpError(404, "Card not found", "NOT_FOUND");
  await saveDashboard(ownerId, domainId, detail);
}
export async function deleteDashboardMetric(
  ownerId: string,
  domainId: string,
  body: any,
) {
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, requireDashboardId(body?.id)),
  );
  const metricId = String(body?.metricId || "").trim();
  for (const group of detail.groups) {
    group.metrics = group.metrics.filter((item) => item.id !== metricId);
  }
  await saveDashboard(ownerId, domainId, detail);
}

/** Rename either a chart card or a metric card on an owned dashboard by its unified card ID. */
export async function renameDashboardCard(
  ownerId: string,
  domainId: string,
  input: { dashboardId: string; cardId: string; name: string },
) {
  const detail = ensureDashboard(
    ownerId,
    await getDashboard(ownerId, domainId, requireDashboardId(input.dashboardId)),
  );
  const cardId = String(input.cardId || "").trim();
  const name = String(input.name || "").trim();
  if (!name) throw new HttpError(400, "name is required", "INVALID_REQUEST");
  let found = false;
  for (const group of detail.groups) {
    const card = group.charts.find(item => item.id === cardId)
      ?? group.metrics.find(item => item.id === cardId)
      ?? (group.tables ?? []).find(item => item.id === cardId);
    if (card) {
      card.name = name;
      found = true;
      break;
    }
  }
  if (!found) throw new HttpError(404, "Card not found", "NOT_FOUND");
  await saveDashboard(ownerId, domainId, detail);
}

/** Delete a chart, metric, or table card on an owned dashboard, enforcing chart-source reference protection. */
export async function deleteDashboardCard(
  ownerId: string,
  domainId: string,
  input: { dashboardId: string; cardId: string },
) {
  const cardId = String(input.cardId || "").trim();
  await saveLayout(ownerId, domainId, requireDashboardId(input.dashboardId), detail => {
    const exists = detail.groups.some(group =>
      group.charts.some(card => card.id === cardId)
      || group.metrics.some(card => card.id === cardId)
      || (group.tables ?? []).some(card => card.id === cardId),
    );
    if (!exists) throw new HttpError(404, "Card not found", "NOT_FOUND");
    return detail.groups.map(group => ({
      ...group,
      charts: group.charts.filter(card => card.id !== cardId),
      metrics: group.metrics.filter(card => card.id !== cardId),
      tables: (group.tables ?? []).filter(card => card.id !== cardId),
    }));
  });
}

/** A file import keeps its drawing and stores only the target card's metric reference. */
export async function addDashboardChartFile(ownerId:string,domainId:string,body:DashboardAddChartFile,credentials:AssistantCredentials){
  let detail, group;
  if("dashboardId" in body.target){
    detail=await getDashboard(ownerId,domainId,body.target.dashboardId);
    detail=ensureDashboard(ownerId,detail);
    group=findGroup(detail,body.target.groupId);
  }
  const prepared=await prepareChartImport({userId:ownerId,domainId},credentials,body.source);
  const name=body.title??prepared.file.name.replace(/\.chart\.json$/,"");
  const card:MetricReferenceChartEntry={id:randomUUID(),name,query:prepared.query,chartFile:prepared.file,layout:{colSpan:12,rowSpan:1},source:prepared.source};
  if(!detail){
    group={id:randomUUID(),title:prepared.metric.name,charts:[card],metrics:[],tables:[]};
    await validatePersonalDashboardMetrics([group],new DashboardMetricClient(domainId,credentials));
    detail=await createDashboard({ownerId,domainId,name:(body.target as {name:string}).name,groups:[group]});
  }else{
    group!.charts.push(card);
    await saveDashboard(ownerId,domainId,detail);
  }
  return {id:detail.id,name:detail.name,groupId:group!.id,cardIds:[card.id]};
}
