import { flushPromises } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import { analyst, dashboard, deferred, directoryValue, mountRegisteredConsumer, otherBoard, remember, sales, sessionRow } from "./registered-consumer";

// The original pre-cut comparison is available at Git revision 375370906.
// These assertions use the real admitted entry and observe the registered operations.
const prompt = "Only say received";
const eventually = vi.waitFor;
const entry = (agentId = sales.id, page = dashboard) => ({ agentId, prompt, page });

it("sends the first prompt once when no session exists and no source page carries it", async () => {
  const operationsWait = deferred<void>();
  const member = await mountRegisteredConsumer({ sessions: [], operationsWait: operationsWait.promise });
  await member.arrive({ agentId: sales.id, prompt });
  await eventually(() => expect(member.selectedAgent(), member.trace()).toBe(sales.id));
  await flushPromises();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(member.operations("createSession")).toEqual([]);
  operationsWait.resolve();
  await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
  expect(member.operations("createSession")).toMatchObject([{ call: { target: { primaryKey: sales.id } } }]);
  expect(member.created).toHaveLength(1);
  expect(member.operations("send")[0]?.call.target.primaryKey).toBe(member.created[0]!.id);
  expect(member.operations("send")[0]?.call.input.message).toContain(prompt);
  expect(member.router.currentRoute.value.query.prompt).toBeUndefined();
  expect(member.input().element.value).toBe("");
});

it("continues the held session for this page once, without closing or remounting the board", async () => {
  const session = sessionRow();
  remember(session);
  const member = await mountRegisteredConsumer({ sessions: [session], fromDashboard: true });
  const pages: unknown[] = [];
  member.router.afterEach((to) => { if (to.path === "/agents/chat") pages.push(to.query.page); });
  await member.arrive(entry());
  await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
  expect(member.operations("send")[0]?.call.target.primaryKey).toBe(session.id);
  expect(member.operations("send")[0]?.call.input.message).toContain(prompt);
  expect(member.operations("createSession")).toEqual([]);
  expect(member.router.currentRoute.value.query.page).toBe(dashboard);
  expect(member.router.currentRoute.value.query.prompt).toBeUndefined();
  expect(pages.length).toBeGreaterThan(0);
  expect(pages.every(page => page === dashboard)).toBe(true);
  expect(member.pageMounts).toEqual([dashboard]);
  expect(member.pageUnmounts).toEqual([]);
  expect(member.app.get(".page-pane.side [data-paired-dashboard]").attributes("data-paired-dashboard")).toBe(dashboard);
});

it.each(["empty", "other agent", "not listed"] as const)(
  "starts exactly one new session while keeping the source page beside it (%s)",
  async reason => {
    const previous = sessionRow();
    if (reason !== "empty") remember(previous);
    const agentId = reason === "other agent" ? analyst.id : sales.id;
    const member = await mountRegisteredConsumer({
      fromDashboard: true,
      sessions: reason === "empty" ? [] : [previous],
      visibleRows: reason === "other agent" ? [previous] : [],
    });
    await member.arrive(entry(agentId));
    await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
    expect(member.operations("createSession")).toMatchObject([{ call: { target: { primaryKey: agentId } } }]);
    expect(member.created).toHaveLength(1);
    expect(member.operations("send")[0]?.call.target.primaryKey).toBe(member.created[0]!.id);
    expect(member.operations("send")[0]?.call.input.message).toContain(prompt);
    expect(member.router.currentRoute.value.query.page).toBe(dashboard);
    expect(member.router.currentRoute.value.query.prompt).toBeUndefined();
    expect(member.pageMounts).toEqual([dashboard]);
    expect(member.pageUnmounts).toEqual([]);
  },
);

it.each(["while reading", "page address changes", "same address re-entered"] as const)(
  "issues one registered send while the held-session list is outstanding (%s)",
  async noise => {
    const held = sessionRow();
    remember(held);
    const waiting = deferred<void>();
    const member = await mountRegisteredConsumer({ fromDashboard: true, sessions: [held], listWait: waiting.promise });
    try {
      await member.arrive(entry());
      await eventually(() => expect(member.sent.some(req => req.path === "/api/assistant/sessions")).toBe(true));
      expect(member.operations("send")).toEqual([]);
      if (noise === "page address changes") await member.arrive(entry(sales.id, otherBoard));
      if (noise === "same address re-entered") {
        await Promise.all([member.arrive(entry()), member.arrive(entry())]);
      }
    } finally {
      waiting.resolve();
    }
    await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
    await flushPromises();
    expect(member.operations("send"), member.trace()).toHaveLength(1);
    expect(member.operations("send")[0]?.call.target.primaryKey).toBe(held.id);
    expect(member.operations("send")[0]?.call.input.message).toContain(prompt);
    expect(member.operations("createSession")).toEqual([]);
    expect(member.router.currentRoute.value.query.prompt).toBeUndefined();
    expect(member.router.currentRoute.value.query.page).toBe(noise === "page address changes" ? otherBoard : dashboard);
  },
);

it("retains the page prompt as a draft if its registered directory fails", async () => {
  const pending = deferred<ProductPanelReadResponse>();
  let result: ProductPanelReadResponse | null = null;
  const member = await mountRegisteredConsumer({ fromDashboard: true, directory: () => result ?? pending.promise });
  await member.arrive(entry());
  try {
    await eventually(() => expect(member.directoryReads()).toBeGreaterThan(0));
    expect(member.operations("createSession")).toEqual([]);
    expect(member.operations("send")).toEqual([]);
  } finally {
    pending.resolve({ status: "error", message: "The page's agent directory could not be loaded" });
  }
  await eventually(() => expect(member.publicState()?.draft, member.trace()).toBe(prompt));
  expect(member.router.currentRoute.value.query.prompt).toBeUndefined();
  expect(member.operations("send")).toEqual([]);
  expect(member.operations("createSession")).toEqual([]);

  const readsBeforeRecovery = member.directoryReads();
  result = directoryValue([sales, analyst]);
  await member.arrive({ agentKind: analyst.kind, prefill: "Draft from a later page link" });
  await eventually(() => {
    expect(member.directoryReads(), member.trace()).toBeGreaterThan(readsBeforeRecovery);
    expect(member.input().element.value).toBe("Draft from a later page link");
  });
  expect(member.operations("send")).toEqual([]);
  expect(member.operations("createSession")).toEqual([]);
});
