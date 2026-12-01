import type { z } from "zod";
import { localizedApplicationText } from "@ontomato/contracts/application-metadata";
import { dashboardCardPrimaryKey, type DashboardCardKind, type MetricReferenceEntry } from "@ontomato/contracts/dashboard";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { favoriteTargetGroupSchema, type FavoriteTargetGroup, type HomePinnedObject } from "@ontomato/contracts/platform-home";
import { applicationRootPath, isPanelApplication } from "@ontomato/contracts/platform-identity";
import { AGENT_DEFINITION, AGENT_SESSION, APPLICATION, DASHBOARD, DASHBOARD_CARD, FAVORITE, PRODUCT_PANEL } from "@ontomato/contracts/platform-object-types";
import { findCurrentProduct } from "../../infrastructure/product-current";
import { resolveLocale, tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import { assistantStore } from "../assistant/store";
import { getOwnedDashboard } from "../dashboard/access";
import { listDashboards } from "../dashboard/store";
import { customerObjectRecordCall, customerRecordFact } from "../ontology-model/customer-reads";
import type { ProductOwner } from "../product-governance/service-authentication";
import { definitionVisibleInRange, panelUseForbidden, type DefinitionVisibilityRange } from "../product-panels/access";
import { cleanSessionDisplayTitle, formatShortDateTime, sessionOpenPath } from "../product-panels/agent-session-panel";
import { APPLICATION_NAVIGATION_READ, applicationNavigationFactsSchema } from "../product-panels/application-catalogue";
import type { PanelReadRanges } from "../product-panels/java-panel-reads";
import {
  localReadRegistration,
  readyPayload,
  type RegisteredDataReadContext,
  type RegisteredDataReadPlan,
  type RegisteredDataReadRegistration,
} from "../product-panels/registered-data-read";
import { panelDefinition } from "../product-panels/render-definitions";
import { isFavoriteTarget, readAllFavoriteState, readHomePanel } from "./service";
import { platformHomeStore } from "./store";

export function favoriteFieldLabels(locale?: string) {
  return {
    className: tForLocale(locale, "panels.favorite.className"),
    primaryKey: tForLocale(locale, "panels.favorite.primaryKey"),
    title: tForLocale(locale, "panels.favorite.title"),
  };
}

type FavoriteStatusParams = {
  object?: { className: string; primaryKey: string };
  objectType?: string;
  primaryKey?: string;
};

export async function readFavoriteStatus(
  owner: ProductOwner, locale: string | undefined, params: FavoriteStatusParams,
): Promise<PanelRecord> {
  const objectType = params.object?.className ?? params.objectType;
  const primaryKey = params.object?.primaryKey ?? params.primaryKey;
  if (!objectType || !primaryKey) {
    throw new HttpError(400, "Favorite status requires object or objectType and primaryKey", "INVALID_REQUEST");
  }
  const [favorited, state] = await Promise.all([
    isFavoriteTarget(owner, objectType, primaryKey),
    readAllFavoriteState(owner),
  ]);
  const pinnedObj = !objectType.startsWith("platform:")
    ? state.pinnedObjects.find(item => item.className === objectType && item.primaryKey === primaryKey)
    : undefined;
  const title = pinnedObj?.title ?? "";
  return {
    className: objectType,
    primaryKey,
    label: title || primaryKey,
    fields: {
      className: objectType,
      primaryKey,
      title,
      status: "",
    },
    fieldLabels: favoriteFieldLabels(locale),
    outputs: {
      favorited,
      className: objectType,
      primaryKey,
      title,
    },
  };
}

export const favoriteStatusRead = localReadRegistration(FAVORITE, "status", {
  read: (owner, _ranges, _facts, credentials, _key, params) =>
    readFavoriteStatus(owner, credentials.locale, params as FavoriteStatusParams),
});

async function homePanelRecord(
  owner: ProductOwner, locale: string | undefined,
  readPanel: (id: string) => Promise<{ id: string; name: string; description: string } | null>,
): Promise<PanelRecord> {
  const panelWord = (key: string) => tForLocale(locale, `panels.productCatalog.panel.${key}`);
  const homePanelId = await platformHomeStore.homePanelId(owner);
  const defaultHome: PanelRecord = {
    primaryKey: "default",
    className: PRODUCT_PANEL,
    label: panelWord("defaultHome"),
    fields: {
      panelId: "",
      panelName: panelWord("defaultHome"),
      isCustomHome: false,
      unavailable: false,
      unavailableReason: "",
    },
    outputs: {
      isCustomHome: false,
      panelId: "",
      unavailable: false,
    },
  };
  if (!homePanelId) return defaultHome;
  try {
    const panel = await readPanel(homePanelId);
    if (!panel) return defaultHome;
    const label = panel.name || panel.id;
    return {
      primaryKey: panel.id,
      className: PRODUCT_PANEL,
      label,
      ...(panel.description ? { subtitle: panel.description } : {}),
      fields: {
        panelId: panel.id,
        panelName: label,
        isCustomHome: true,
        unavailable: false,
        unavailableReason: "",
      },
      outputs: {
        isCustomHome: true,
        panelId: panel.id,
        unavailable: false,
      },
    };
  } catch (error) {
    const reason = error instanceof Error && error.message
      ? error.message
      : panelWord("homeUnavailable");
    return {
      primaryKey: homePanelId,
      className: PRODUCT_PANEL,
      label: homePanelId,
      fields: {
        panelId: homePanelId,
        panelName: homePanelId,
        isCustomHome: true,
        unavailable: true,
        unavailableReason: reason,
      },
      outputs: {
        isCustomHome: true,
        panelId: homePanelId,
        unavailable: true,
      },
    };
  }
}

export function readHomePanelRecord(owner: ProductOwner, viewer: AssistantCredentials) {
  return homePanelRecord(owner, viewer.locale, () => readHomePanel(owner, viewer));
}

export function readRegisteredHomePanel(owner: ProductOwner, locale: string | undefined, range: DefinitionVisibilityRange) {
  return homePanelRecord(owner, locale, async id => {
    const row = await findCurrentProduct(owner.domainId, "panel", id);
    if (!row) throw new HttpError(404, "Current product definition not found", "PRODUCT_UNAVAILABLE");
    if (!definitionVisibleInRange(row, range, owner.domainId)) throw panelUseForbidden(locale);
    return panelDefinition(row, false);
  });
}

export const homePanelDataReadRegistrations: RegisteredDataReadRegistration[] = [
  localReadRegistration(PRODUCT_PANEL, "homePanel", {
    visibility: [{ kind: "PANEL", verbs: ["USE"] }],
    read: (owner, ranges, _facts, credentials) =>
      readRegisteredHomePanel(owner, credentials.locale, ranges!.PANEL.USE),
  }),
];

const GALLERY_EXCLUDED_APP_IDS = new Set(["home", "personal-workspace", "workplace", "application-gallery"]);

export function isExcludedFavoriteApplication(id: string): boolean {
  return GALLERY_EXCLUDED_APP_IDS.has(id);
}

const favoriteText = (locale: string | undefined, key: string) => tForLocale(locale, `panels.favorite.${key}`);

function resolveApplicationOpenPath(app: z.infer<typeof applicationNavigationFactsSchema>[number]): string {
  if (app.entry.path.startsWith("/__external/") || app.kind === "link") return app.entry.path;
  if (isPanelApplication(app) || app.kind === "connected") return applicationRootPath(app.id);
  return app.entry.home ?? app.entry.path;
}

function customerObjectOpenPath(className: string, primaryKey: string): string {
  return `/browser/views/${encodeURIComponent(className)}?key=${encodeURIComponent(primaryKey)}&from=workspace`;
}

function dashboardOpenPath(dashboardId: string, cardId?: string): string {
  return cardId
    ? `/dashboards?dashboardId=${encodeURIComponent(dashboardId)}&cardId=${encodeURIComponent(cardId)}`
    : `/dashboards?dashboardId=${encodeURIComponent(dashboardId)}`;
}

function shouldInclude(group: FavoriteTargetGroup, candidate: FavoriteTargetGroup): boolean {
  if (group === "all") return true;
  if (group === "apps") return candidate === "applications" || candidate === "agents";
  return group === candidate;
}

type FavoriteObjectTitle = { title: string; available: boolean };

function favoriteObjectTitle(primaryKey: string, savedTitle?: string, recordLabel?: string) {
  return recordLabel?.trim() || savedTitle?.trim() || primaryKey;
}

export function resolveFavoriteObjectTitle(primaryKey: string, savedTitle: string | undefined, result: ReturnType<typeof customerRecordFact>): FavoriteObjectTitle {
  if (!result.ok) {
    if (result.error.status === 403 || result.error.status === 404)
      return { title: favoriteObjectTitle(primaryKey, savedTitle), available: false };
    throw result.error;
  }
  return { title: favoriteObjectTitle(primaryKey, savedTitle, result.record.label), available: true };
}

function presentFavoriteObjectRows(
  objects: readonly HomePinnedObject[], titles: readonly FavoriteObjectTitle[], locale?: string,
): PanelRecord[] {
  const fieldLabels = favoriteFieldLabels(locale);
  const unavailableLabel = favoriteText(locale, "unavailable");
  return objects.map(({ className, primaryKey }, index) => {
    const { title, available } = titles[index];
    const label = available ? title : unavailableLabel;
    const canMoveUp = index > 0;
    const canMoveDown = index < objects.length - 1;
    return {
      className, primaryKey, label, subtitle: className,
      fields: {
        className, primaryKey, title: label, favorite: true,
        canMoveUp, canMoveDown, unavailable: !available,
      },
      fieldLabels,
      outputs: {
        openPath: available ? customerObjectOpenPath(className, primaryKey) : "",
        favorited: true, canMoveUp, canMoveDown, unavailable: !available,
      },
    };
  });
}

const DEFAULT_PREVIEW_METRICS_PER_BOARD = 3;
const DEFAULT_PREVIEW_CHARTS_PER_BOARD = 2;
const MAX_PREVIEW_METRICS = 6;
const MAX_PREVIEW_CHARTS = 4;

type SelectedPreviewEntry = {
  dashboardId: string;
  dashboardName: string;
  cardId: string;
  kind: DashboardCardKind;
  entry: MetricReferenceEntry;
};

async function selectFollowedDashboardCards(
  owner: ProductOwner, state: Awaited<ReturnType<typeof readAllFavoriteState>>,
) {
  const boardDetails = new Map<string, Awaited<ReturnType<typeof getOwnedDashboard>> | null>();
  await Promise.all(state.dashboardIds.map(async dashboardId => {
    try {
      boardDetails.set(dashboardId, await getOwnedDashboard(owner.userId, owner.domainId, dashboardId));
    } catch {
      boardDetails.set(dashboardId, null);
    }
  }));

  const metrics: SelectedPreviewEntry[] = [];
  const wideCards: SelectedPreviewEntry[] = [];
  let missingCount = 0;

  for (const dashboardId of state.dashboardIds) {
    const explicitIds = state.dashboardCards[dashboardId] ?? [];
    const detail = boardDetails.get(dashboardId);
    if (!detail) {
      missingCount += explicitIds.length;
      continue;
    }
    const allMetrics = detail.groups.flatMap(g => g.metrics);
    const allCharts = detail.groups.flatMap(g => g.charts);
    const allTables = detail.groups.flatMap(g => g.tables ?? []);
    const allWide = [...allCharts, ...allTables];
    const cardsById = new Map<string, { entry: MetricReferenceEntry; kind: DashboardCardKind }>([
      ...allMetrics.map(entry => [entry.id, { entry, kind: "metric" as const }] as const),
      ...allCharts.map(entry => [entry.id, { entry, kind: "chart" as const }] as const),
      ...allTables.map(entry => [entry.id, { entry, kind: "table" as const }] as const),
    ]);
    const chosenIds = explicitIds.length > 0
      ? explicitIds
      : [
          ...allMetrics.slice(0, DEFAULT_PREVIEW_METRICS_PER_BOARD).map(c => c.id),
          ...allWide.slice(0, DEFAULT_PREVIEW_CHARTS_PER_BOARD).map(c => c.id),
        ];
    for (const cardId of chosenIds) {
      const matched = cardsById.get(cardId);
      if (!matched) {
        if (explicitIds.length > 0) missingCount += 1;
        continue;
      }
      const { entry, kind } = matched;
      const item: SelectedPreviewEntry = {
        dashboardId,
        dashboardName: detail.name,
        cardId,
        kind,
        entry,
      };
      if (kind === "metric") {
        if (metrics.length < MAX_PREVIEW_METRICS) metrics.push(item);
      } else if (wideCards.length < MAX_PREVIEW_CHARTS) {
        wideCards.push(item);
      }
    }
  }

  return {
    items: [...metrics, ...wideCards],
    metricCount: metrics.length,
    chartCount: wideCards.length,
    missingCount,
  };
}

async function readFavoriteAgents(owner: ProductOwner, credentials: AssistantCredentials, visibility: PanelReadRanges | undefined) {
  const range = visibility?.AGENT?.USE;
  if (!range) throw new HttpError(502, "The panel read owner did not provide AGENT/USE visibility", "PANEL_READ_OWNER_RESPONSE_INVALID");
  const { listAssistantAgentsInRange } = await import("../assistant/agents");
  return (await listAssistantAgentsInRange(owner, credentials, range)).agents;
}

async function planFavoriteList({
  owner, credentials, params, cache,
}: RegisteredDataReadContext): Promise<RegisteredDataReadPlan> {
  const group = favoriteTargetGroupSchema.parse(params.targetGroup ?? "all");
  const needApps = shouldInclude(group, "applications");
  const needAgents = shouldInclude(group, "agents");
  const needDashboards = shouldInclude(group, "dashboards");
  const needDashboardCards = shouldInclude(group, "dashboardCards");
  const needSessions = shouldInclude(group, "sessions");
  const needObjects = shouldInclude(group, "objects");
  const initialState = needObjects
    ? await cache.read("favorite-state", () => readAllFavoriteState(owner)) as Awaited<ReturnType<typeof readAllFavoriteState>>
    : undefined;
  const objects = initialState?.pinnedObjects ?? [];

  return {
    reads: [
      {
        ...(needApps && { call: APPLICATION_NAVIGATION_READ }),
        ...(needAgents && { visibleKinds: [{ kind: "AGENT", verbs: ["USE"] }] }),
      },
      ...objects.map(({ className, primaryKey }) => ({ call: customerObjectRecordCall(className, primaryKey) })),
    ],
    async present(results): Promise<PanelRecord[]> {
      const { payload, visibility } = readyPayload(results[0]!);
      const state = await cache.read("favorite-state", () => readAllFavoriteState(owner)) as Awaited<ReturnType<typeof readAllFavoriteState>>;
      const titles = objects.map(({ primaryKey, title }, index) =>
        resolveFavoriteObjectTitle(primaryKey, title, customerRecordFact(results[index + 1]!)));

      const { locale } = credentials;
      const language = resolveLocale(locale);
      const unavailableLabel = favoriteText(locale, "unavailable");
      const untitledSession = tForLocale(locale, "panels.agentSession.untitled");
      const fieldLabels = favoriteFieldLabels(locale);
      const rows: PanelRecord[] = [];

      const [catalog, agents, dashboards, sessionsMap] = await Promise.all([
        needApps ? applicationNavigationFactsSchema.parse(payload) : [],
        needAgents ? readFavoriteAgents(owner, credentials, visibility) : [],
        needDashboards ? listDashboards(owner.userId, owner.domainId).catch(() => []) : Promise.resolve([]),
        needSessions && state.pinnedSessions.length > 0
          ? assistantStore.ownedSessionsByIds(owner, state.pinnedSessions).catch(() => new Map())
          : Promise.resolve(new Map()),
      ]);

      if (needApps || needAgents) {
        const appsById = new Map(catalog.map(app => [app.id, app]));
        const agentsById = new Map(agents.filter(a => a.enabled).map(a => [a.id, a]));
        const filtered = state.favorites.filter(item =>
          (item.kind === "application" && needApps) || (item.kind === "agent" && needAgents),
        );
        filtered.forEach((item, index) => {
          const canMoveUp = index > 0;
          const canMoveDown = index < filtered.length - 1;
          if (item.kind === "application") {
            const app = appsById.get(item.id);
            const available = Boolean(app && !isExcludedFavoriteApplication(app.id));
            const label = app ? (localizedApplicationText(app.names, language) ?? app.id) : item.id;
            const description = app ? localizedApplicationText(app.descriptions, language) : undefined;
            const openPath = app ? resolveApplicationOpenPath(app) : "";
            rows.push({
              className: APPLICATION,
              primaryKey: item.id,
              label: available ? label : unavailableLabel,
              ...(available && description ? { subtitle: description } : {}),
              fields: {
                className: APPLICATION,
                primaryKey: item.id,
                title: available ? label : unavailableLabel,
                icon: app?.icon ?? "app-window",
                category: app?.category ?? "",
                favorite: true,
                canMoveUp,
                canMoveDown,
                unavailable: !available,
              },
              fieldLabels,
              outputs: {
                openPath: available ? openPath : "",
                favorited: true,
                canMoveUp,
                canMoveDown,
                unavailable: !available,
              },
            });
          } else {
            const agent = agentsById.get(item.id);
            const available = Boolean(agent);
            const openPath = available ? `/agents/chat?agentId=${encodeURIComponent(item.id)}` : "";
            rows.push({
              className: AGENT_DEFINITION,
              primaryKey: item.id,
              label: available ? agent!.name : unavailableLabel,
              ...(available && agent!.description ? { subtitle: agent!.description } : {}),
              fields: {
                className: AGENT_DEFINITION,
                primaryKey: item.id,
                title: available ? agent!.name : unavailableLabel,
                icon: agent?.icon ?? "",
                favorite: true,
                canMoveUp,
                canMoveDown,
                unavailable: !available,
              },
              fieldLabels,
              outputs: {
                openPath,
                favorited: true,
                canMoveUp,
                canMoveDown,
                unavailable: !available,
              },
            });
          }
        });
      }

      if (needDashboards) {
        const boardsById = new Map(dashboards.map(board => [board.id, board]));
        state.dashboardIds.forEach((dashboardId, index) => {
          const board = boardsById.get(dashboardId);
          const available = Boolean(board);
          const selectedCardIds = state.dashboardCards[dashboardId] ?? [];
          rows.push({
            className: DASHBOARD,
            primaryKey: dashboardId,
            label: available ? board!.name : unavailableLabel,
            fields: {
              className: DASHBOARD,
              primaryKey: dashboardId,
              title: available ? board!.name : unavailableLabel,
              selectedCardIds: { kind: "json", value: selectedCardIds },
              favorite: true,
              canMoveUp: index > 0,
              canMoveDown: index < state.dashboardIds.length - 1,
              unavailable: !available,
            },
            fieldLabels,
            outputs: {
              openPath: available ? dashboardOpenPath(dashboardId) : "",
              favorited: true,
              canMoveUp: index > 0,
              canMoveDown: index < state.dashboardIds.length - 1,
              unavailable: !available,
            },
          });
        });
      }

      if (needDashboardCards) {
        const { items: selectedEntries } = await selectFollowedDashboardCards(owner, state);
        const total = selectedEntries.length;
        rows.push(...selectedEntries.map((item, index): PanelRecord => {
          const { dashboardId, dashboardName, cardId, kind, entry } = item;
          const pk = dashboardCardPrimaryKey({ dashboardId, cardId });
          const isWide = kind === "chart" || kind === "table";

          return {
            className: DASHBOARD_CARD,
            primaryKey: pk,
            label: entry.name,
            subtitle: dashboardName,
            fields: {
              className: DASHBOARD_CARD,
              primaryKey: pk,
              dashboardId,
              dashboardName,
              cardId,
              groupId: "preview",
              kind,
              cardKind: kind,
              colSpan: isWide ? 6 : 4,
              rowSpan: isWide ? 2 : 1,
              order: index,
              title: entry.name,
              ...("valueField" in entry ? { valueField: entry.valueField } : {}),
              ...("unit" in entry && entry.unit ? { unit: entry.unit } : {}),
              ...(!("chartFile" in entry) && entry.formats ? { formats: { kind: "json", value: entry.formats } } : {}),
              ...("chartFile" in entry ? { chartFile: { kind: "json", value: entry.chartFile } } : {}),
              favorite: true,
              canMoveUp: index > 0,
              canMoveDown: index < total - 1,
              unavailable: false,
            },
            fieldLabels,
            outputs: {
              openPath: dashboardOpenPath(dashboardId, cardId),
              favorited: true,
              canMoveUp: index > 0,
              canMoveDown: index < total - 1,
              unavailable: false,
            },
          };
        }));
      }

      if (needSessions) {
        state.pinnedSessions.forEach((sessionId, index) => {
          const session = sessionsMap.get(sessionId);
          const available = Boolean(session);
          const displayTitle = available ? cleanSessionDisplayTitle(session!.title, untitledSession) : unavailableLabel;
          const subtitle = available
            ? [session!.agentName, formatShortDateTime(session!.updatedAt, language)].filter(Boolean).join(" · ")
            : "";
          rows.push({
            className: AGENT_SESSION,
            primaryKey: sessionId,
            label: displayTitle,
            ...(subtitle ? { subtitle } : {}),
            fields: {
              className: AGENT_SESSION,
              primaryKey: sessionId,
              title: displayTitle,
              agentId: session?.agentId ?? "",
              agentName: session?.agentName ?? "",
              updatedAt: session?.updatedAt ?? "",
              favorite: true,
              canMoveUp: index > 0,
              canMoveDown: index < state.pinnedSessions.length - 1,
              unavailable: !available,
            },
            fieldLabels,
            outputs: {
              openPath: available ? sessionOpenPath(session!.agentId, sessionId) : "",
              favorited: true,
              canMoveUp: index > 0,
              canMoveDown: index < state.pinnedSessions.length - 1,
              unavailable: !available,
            },
          });
        });
      }

      if (needObjects) {
        rows.push(...presentFavoriteObjectRows(objects, titles, locale));
      }

      return rows;
    },
  };
}

async function readDashboardCardsStatus(owner: ProductOwner): Promise<PanelRecord> {
  const state = await readAllFavoriteState(owner);
  const { metricCount, chartCount, missingCount } = await selectFollowedDashboardCards(owner, state);
  return {
    className: FAVORITE,
    primaryKey: "dashboardCardsStatus",
    label: "dashboardCardsStatus",
    fields: {
      ...(missingCount > 0 ? { missingCount } : {}),
      metricCount,
      chartCount,
    },
    outputs: {
      missingCount,
      metricCount,
      chartCount,
    },
  };
}

export const favoriteDataReadRegistrations: RegisteredDataReadRegistration[] = [
  { typeId: FAVORITE, method: "list", plan: planFavoriteList },
  favoriteStatusRead,
  localReadRegistration(FAVORITE, "dashboardCardsStatus", { read: readDashboardCardsStatus }),
];
