import { beforeEach, expect, it, vi } from "vitest";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import type { HomeDashboardCards, HomeItemRef, HomePinnedObject } from "@ontomato/contracts/platform-home";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import {
  ADD_FAVORITE,
  AGENT_SESSION,
  DASHBOARD,
  FAVORITE,
  MOVE_FAVORITE,
  REMOVE_FAVORITE,
} from "@ontomato/contracts/platform-object-types";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { HttpError } from "../../../utils/errors";
import type { PanelOperationHost, PanelRecordTarget } from "../server-operations";

const state = vi.hoisted(() => ({
  favorites: [] as HomeItemRef[],
  dashboardIds: [] as string[],
  dashboardCards: {} as HomeDashboardCards,
  pinnedSessions: [] as string[],
  pinnedObjects: [] as HomePinnedObject[],
  dashboardsById: {} as Record<string, unknown>,
  metricDescribe: vi.fn(),
  metricExecute: vi.fn(),
}));

vi.mock("../../platform-home/store", () => ({
  platformHomeStore: {
    preferences: vi.fn(async () => ({ favorites: [...state.favorites], dashboardIds: [...state.dashboardIds] })),
    saveFavorites: vi.fn(async (_owner, items: HomeItemRef[]) => { state.favorites = [...items]; }),
    saveDashboards: vi.fn(async (_owner, ids: string[]) => { state.dashboardIds = [...ids]; }),
    dashboardCards: vi.fn(async () => ({ ...state.dashboardCards })),
    saveDashboardCards: vi.fn(async (_owner, cards: HomeDashboardCards) => { state.dashboardCards = { ...cards }; }),
    pinnedSessions: vi.fn(async () => [...state.pinnedSessions]),
    savePinnedSessions: vi.fn(async (_owner, ids: string[]) => { state.pinnedSessions = [...ids]; }),
    pinnedObjects: vi.fn(async () => [...state.pinnedObjects]),
    savePinnedObjects: vi.fn(async (_owner, items: HomePinnedObject[]) => { state.pinnedObjects = [...items]; }),
    allFavoriteState: vi.fn(async () => ({
      favorites: [...state.favorites],
      dashboardIds: [...state.dashboardIds],
      dashboardCards: { ...state.dashboardCards },
      pinnedSessions: [...state.pinnedSessions],
      pinnedObjects: [...state.pinnedObjects],
    })),
  },
}));

vi.mock("../java-panel-reads", () => ({ readViaJava: vi.fn() }));

vi.mock("../../dashboard/access", () => ({
  getOwnedDashboard: vi.fn(async (_u, _d, id: string) => {
    const dashboard = state.dashboardsById[id];
    if (dashboard instanceof HttpError) throw dashboard;
    return dashboard ?? { id, name: "Board " + id, groups: [] };
  }),
}));

vi.mock("../../dashboard/metric-client", () => ({
  DashboardMetricClient: class {
    describe(metricId: string) {
      return state.metricDescribe(metricId);
    }
    execute(query: unknown, revision: number) {
      return state.metricExecute(query, revision);
    }
  },
}));

vi.mock("../../dashboard/store", () => ({
  listDashboards: vi.fn(async () => [
    { id: "dash-1", name: "Board dash-1", createdAt: new Date(), updatedAt: new Date() },
    { id: "dash-2", name: "Board dash-2", createdAt: new Date(), updatedAt: new Date() },
  ]),
}));

vi.mock("../../assistant/store", () => ({
  assistantStore: {
    session: vi.fn(async (id: string) => ({
      id,
      agent_id: "11111111-1111-4111-8111-111111111111",
      title: `Session ${id}`,
      updated_at: new Date("2026-11-25T00:00:00Z"),
    })),
    ownedSessionsByIds: vi.fn(async (_owner, ids: readonly string[]) => new Map(
      ids.map(id => [id, {
        sessionId: id,
        agentId: "11111111-1111-4111-8111-111111111111",
        agentName: "Assistant",
        title: `Session ${id}`,
        updatedAt: "2026-11-25T00:00:00.000Z",
      }]),
    )),
  },
}));

import { favoriteDataReadRegistrations, readFavoriteStatus } from "../../platform-home/panel-reads";
import { readViaJava, type JavaPanelReadResult } from "../java-panel-reads";
import { favoriteServerOperations } from "../favorite-panel";
import { PanelReadBatchCache } from "../member-path";

configureI18n({
  defaultLocale: "en",
  appTextLocale: "en",
  languageSwitchEnabled: false,
  packs: { en: { ...enLocaleMeta, messages: en } },
});

const owner = { domainId: "domain-1", userId: "user-1" };
const credentials = { token: "tok", locale: "en" };
const actor = { owner, credentials };
const host: PanelOperationHost = {
  initiator: { owner: { domainId: "domain-1", userId: "initiator" }, credentials: { token: "other-token" } },
  executor: actor,
  request: vi.fn(),
  requestWorkbench: vi.fn(),
  locale: "en",
};
async function presentFavoriteRead(method: string, params: Record<string, unknown>, facts: JavaPanelReadResult[] = []) {
  const registration = favoriteDataReadRegistrations.find(read => read.method === method)!;
  const context = {
    owner, credentials, params, inputs: {}, rowOperations: [], projection: {} as ProductProjection,
    selection: { kind: "platform" as const, typeId: FAVORITE, method },
    cache: new PanelReadBatchCache(owner, credentials),
  };
  const plan = await registration.plan(context);
  return plan.present([{ status: "ready", payload: null }, ...facts], context);
}

async function listFavorites(targetGroup: "objects" | "sessions" | "dashboardCards"): Promise<PanelRecord[]> {
  const facts: JavaPanelReadResult[] = targetGroup === "objects"
    ? state.pinnedObjects.map(({ className, primaryKey }) => ({
      status: "ready",
      payload: {
        attributes: [
          { className, name: "id", showName: "ID", type: "varchar", attrDesc: "", enable: true, primaryKey: true, businessKey: false },
          { className, name: "name", showName: "Name", type: "varchar", attrDesc: "", enable: true, primaryKey: false, businessKey: true },
        ],
        answer: { success: true, data: { data: { id: primaryKey, name: `${className} #${primaryKey}` } } },
      },
    }))
    : [];
  return await presentFavoriteRead("list", { targetGroup }, facts) as PanelRecord[];
}
const [addOp, removeOp, moveOp] = favoriteServerOperations;

beforeEach(() => {
  state.favorites = [];
  state.dashboardIds = [];
  state.dashboardCards = {};
  state.pinnedSessions = [];
  state.pinnedObjects = [];
  state.dashboardsById = {};
  state.metricDescribe.mockReset();
  state.metricExecute.mockReset();
});

it("lists real object identities, checks status, and adds/removes/reorders across target types", async () => {
  expect(addOp.handlerRef).toBe(ADD_FAVORITE);
  expect(removeOp.handlerRef).toBe(REMOVE_FAVORITE);
  expect(moveOp.handlerRef).toBe(MOVE_FAVORITE);

  const orderTarget: PanelRecordTarget = { kind: "object", objectType: "Order", primaryKey: "ord-1" };
  const sessionA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const sessionB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  expect(await listFavorites("objects")).toEqual([]);
  expect((await readFavoriteStatus(owner, credentials.locale, { object: { className: "Order", primaryKey: "ord-1" } })).outputs).toMatchObject({
    favorited: false,
    className: "Order",
    primaryKey: "ord-1",
  });

  vi.mocked(readViaJava).mockResolvedValueOnce({ viewer: owner, results: [{
    status: "ready", payload: {
      attributes: [{ className: "Order", name: "id", showName: "ID", type: "varchar", attrDesc: "", enable: true, primaryKey: true, businessKey: false }],
      answer: { success: true, data: { data: {} } },
    },
  }] });
  const added = await addOp.execute(host, orderTarget as never, { title: "Order #1" }, "intent-1");
  expect(readViaJava).toHaveBeenCalledWith(host.executor.owner, [{
    source: { kind: "direct" }, call: { type: "customer:ObjectType", name: "record", parameters: { className: "Order", primaryKey: "ord-1" } },
  }], host.executor.credentials);
  expect(added).toMatchObject({
    kind: "success",
    data: { favorited: true },
    affected: {
      objectTypes: [FAVORITE, "Order"],
      objects: [{ objectType: "Order", primaryKey: "ord-1" }],
    },
  });

  expect((await readFavoriteStatus(owner, credentials.locale, { objectType: "Order", primaryKey: "ord-1" })).outputs).toMatchObject({
    favorited: true,
    className: "Order",
    primaryKey: "ord-1",
    title: "Order #1",
  });

  const objectRows = await listFavorites("objects");
  expect(objectRows).toMatchObject([
    {
      className: "Order",
      primaryKey: "ord-1",
      label: "Order #ord-1",
      outputs: {
        favorited: true,
        openPath: "/browser/views/Order?key=ord-1&from=workspace",
        canMoveUp: false,
        canMoveDown: false,
        unavailable: false,
      },
    },
  ]);

  // Add and reorder sessions
  await addOp.execute(host, { kind: "object", objectType: AGENT_SESSION, primaryKey: sessionA } as never, {}, "intent-2");
  await addOp.execute(host, { kind: "object", objectType: AGENT_SESSION, primaryKey: sessionB } as never, {}, "intent-3");
  await moveOp.execute(host, { kind: "object", objectType: AGENT_SESSION, primaryKey: sessionB } as never, { direction: "up" }, "intent-4");
  const sessionRows = await listFavorites("sessions");
  expect(sessionRows.map(row => row.primaryKey)).toEqual([sessionB, sessionA]);
  expect(sessionRows[0]?.className).toBe(AGENT_SESSION);
  expect(sessionRows[0]?.outputs).toMatchObject({ canMoveUp: false, canMoveDown: true });

  // Add and remove dashboard (pruning cards)
  await addOp.execute(host, { kind: "object", objectType: DASHBOARD, primaryKey: "dash-1" } as never, {}, "intent-5");
  state.dashboardCards = { "dash-1": ["card-1"] };
  await removeOp.execute(host, { kind: "object", objectType: DASHBOARD, primaryKey: "dash-1" } as never, {}, "intent-6");
  expect(state.dashboardIds).toEqual([]);
  expect(state.dashboardCards).toEqual({});

  // Remove object
  const removed = await removeOp.execute(host, orderTarget as never, {}, "intent-7");
  expect(removed).toMatchObject({
    kind: "success",
    data: { favorited: false },
    affected: { objectTypes: [FAVORITE, "Order"] },
  });
  expect((await readFavoriteStatus(owner, credentials.locale, { object: { className: "Order", primaryKey: "ord-1" } })).outputs).toMatchObject({
    favorited: false,
  });
  expect(await listFavorites("objects")).toEqual([]);
});

it("lists dashboard card placements without querying metrics, preserving order, caps and missing selections", async () => {
  const makeMetric = (id: string, metricId: string, unit = "USD") => ({
    id,
    name: `Metric ${id}`,
    valueField: "total",
    unit,
    formats: { total: { kind: "number", decimals: 1 } },
    query: { metricId, parameters: {} },
  });
  const makeChart = (id: string, metricId: string) => ({
    id,
    name: `Chart ${id}`,
    query: { metricId, parameters: {} },
    chartFile: {
      name: `${id}.chart.json`,
      content: {
        dataset: [{ id: "metric", dimensions: ["day", "total"], source: [] }],
        series: [{ id: "main", type: "bar", datasetId: "metric", encode: { x: "day", y: "total" } }],
        ontomato: {},
      },
    },
  });

  state.dashboardIds = ["dash-live"];
  state.dashboardsById["dash-live"] = {
    id: "dash-live",
    name: "Revenue Board",
    groups: [
      {
        id: "g1",
        title: "Overview",
        metrics: ["m1", "m2", "m3", "m4", "m5", "m6", "m7"].map(id => makeMetric(id, "metric")),
        charts: ["c1", "c2", "c3", "c4", "c5"].map(id => makeChart(id, "metric-chart")),
      },
    ],
  };

  const rows = await listFavorites("dashboardCards");
  expect(rows.map(row => row.fields.cardId)).toEqual(["m1", "m2", "m3", "c1", "c2"]);
  expect(rows[0]).toMatchObject({
    label: "Metric m1", subtitle: "Revenue Board",
    fields: { cardKind: "metric", order: 0, colSpan: 4, rowSpan: 1, unit: "USD" },
    outputs: { openPath: "/dashboards?dashboardId=dash-live&cardId=m1", unavailable: false },
  });
  expect(rows[3]?.fields).toMatchObject({
    cardKind: "chart", groupId: "preview", order: 3, colSpan: 6, rowSpan: 2, chartFile: { kind: "json" },
  });
  for (const row of rows) {
    for (const field of ["value", "output", "error", "partial"]) expect(row.fields).not.toHaveProperty(field);
  }

  state.dashboardIds.push("inaccessible");
  state.dashboardsById.inaccessible = new HttpError(404, "Dashboard not found");
  state.dashboardCards = {
    "dash-live": ["c3", "m7", "m6", "deleted-1", "c2", "m5", "m4", "c1", "m3", "m2", "m1", "c4", "c5", "deleted-2"],
    inaccessible: ["private-card"],
  };
  const selectedRows = await listFavorites("dashboardCards");
  expect(selectedRows.map(row => row.fields.cardId)).toEqual(["m7", "m6", "m5", "m4", "m3", "m2", "c3", "c2", "c1", "c4"]);
  expect((await presentFavoriteRead("dashboardCardsStatus", {}) as PanelRecord).outputs)
    .toEqual({ missingCount: 3, metricCount: 6, chartCount: 4 });
  expect(state.metricDescribe).not.toHaveBeenCalled();
  expect(state.metricExecute).not.toHaveBeenCalled();
});

it("stops a favorite write when the record owner fails", async () => {
  const target = { kind: "object", objectType: "Order", primaryKey: "ord-1" } as const;
  vi.mocked(readViaJava).mockResolvedValueOnce({ viewer: owner, results: [{ status: "error", error: "Record owner failed" }] });
  await expect(addOp.execute(host, target as never, {}, "intent")).rejects.toMatchObject({ status: 502 });
  expect(state.pinnedObjects).toEqual([]);
});
