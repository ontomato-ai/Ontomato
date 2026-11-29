import { randomUUID } from "node:crypto";
import { flushPromises } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import { analyst, deferred, directoryValue, mountRegisteredConsumer, retired, sales, sessionRow } from "./registered-consumer";

const eventually = vi.waitFor;
function spent(query: Record<string, unknown>) {
  for (const key of ["prompt", "prefill", "agentId", "agentKind"]) expect(query).not.toHaveProperty(key);
}

it("selects the linked agent over the remembered one without sending", async () => {
  localStorage.setItem("ontomato.workbench.agent", sales.id);
  const member = await mountRegisteredConsumer({ query: { agentId: analyst.id } });
  await eventually(() => expect(member.selectedAgent()).toBe(analyst.id));
  spent(member.router.currentRoute.value.query);
  expect(member.publicState()?.sessionId ?? null).toBeNull();
  expect(member.operations("createSession")).toEqual([]);
  expect(member.operations("send")).toEqual([]);
});

it("sends the linked prompt once to the newly admitted session and consumes the URL", async () => {
  const prompt = "How did sales do?";
  const member = await mountRegisteredConsumer({ query: { agentId: sales.id, prompt } });
  await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
  expect(member.operations("createSession")).toMatchObject([{ call: { target: { primaryKey: sales.id } } }]);
  expect(member.operations("send")).toMatchObject([{ call: { target: { primaryKey: member.created[0]!.id }, input: { message: prompt } } }]);
  spent(member.router.currentRoute.value.query);
  await flushPromises();
  expect(member.operations("send"), member.trace()).toHaveLength(1);
});

it.each([false, true])("keeps body hidden until history authorizes a bookmark (explicit agent=%s)", async explicit => {
  const session = sessionRow(analyst.id, "A conversation not on the loaded page");
  const pending = deferred<void>();
  const member = await mountRegisteredConsumer({
    query: { sessionId: session.id, ...(explicit && { agentId: analyst.id }) },
    sessions: [session], visibleRows: [], historyWait: new Map([[session.id, pending.promise]]),
  });
  try {
    await eventually(() => expect(member.reads("history").some(read =>
      (read.inputs?.sessionTarget as { primaryKey?: string } | undefined)?.primaryKey === session.id)).toBe(true));
    expect(member.center().text()).not.toContain(session.title);
    expect(member.operations("send")).toEqual([]);
  } finally {
    pending.resolve();
  }
  await eventually(() => expect(member.center().text()).toContain(session.title));
  expect(member.selectedAgent()).toBe(analyst.id);
  expect(member.operations("send")).toEqual([]);
});

it("refuses another application's session before showing its body or opening its task read", async () => {
  const foreign = sessionRow(analyst.id, "Private other application body", "operations");
  const member = await mountRegisteredConsumer({ query: { sessionId: foreign.id }, sessions: [foreign], visibleRows: [] });
  await eventually(() => expect(document.body.textContent).toMatch(/another application/i));
  expect(member.center().text()).not.toContain(foreign.title);
  expect(member.operations("send")).toEqual([]);
  expect(member.reads("taskSnapshot").some(read =>
    (read.inputs?.sessionTarget as { primaryKey?: string } | undefined)?.primaryKey === foreign.id)).toBe(false);
});

it.each(["initial", "same route"] as const)("selects by kind and prefills without sending (%s)", async variant => {
  const query = { agentKind: "test-agent", prefill: "Inspect slow query" };
  const member = await mountRegisteredConsumer({ query: variant === "initial" ? query : { agentId: sales.id } });
  if (variant === "same route") {
    await eventually(() => expect(member.selectedAgent()).toBe(sales.id));
    await member.arrive(query);
  }
  await eventually(() => expect(member.input().element.value).toBe(query.prefill));
  expect(member.selectedAgent()).toBe(analyst.id);
  expect(member.operations("send")).toEqual([]);
  spent(member.router.currentRoute.value.query);
});

it.each([
  { label: "disabled ID", query: { agentId: retired.id, prompt: "Anyone there?" }, available: [sales, retired], text: "Anyone there?" },
  { label: "deleted ID", query: { agentId: randomUUID(), prompt: "Anyone there?" }, available: [sales], text: "Anyone there?" },
  { label: "missing kind", query: { agentKind: "test-agent", prefill: "Draft preserved" }, available: [sales], text: "Draft preserved" },
  { label: "disabled kind", query: { agentKind: "test-agent", prefill: "Draft preserved" }, available: [sales, { ...analyst, enabled: false }], text: "Draft preserved" },
])("retains the draft and selection when the $label is unavailable", async ({ query, available, text }) => {
  localStorage.setItem("ontomato.workbench.agent", sales.id);
  const pending = deferred<ProductPanelReadResponse>();
  const member = await mountRegisteredConsumer({ query, directory: () => pending.promise });
  await eventually(() => expect(member.directoryReads()).toBeGreaterThan(0));
  expect(document.body.textContent).not.toMatch(/agent.*unavailable/i);
  expect(member.operations("send")).toEqual([]);
  pending.resolve(directoryValue(available));
  await eventually(() => expect(member.publicState()?.draft, member.trace()).toBe(text));
  expect(member.selectedAgent()).toBe(sales.id);
  expect(member.operations("createSession")).toEqual([]);
  expect(member.operations("send")).toEqual([]);
  spent(member.router.currentRoute.value.query);
});

it.each(["prefill", "prompt"] as const)("waits for the registered directory before placing a %s", async kind => {
  const pending = deferred<ProductPanelReadResponse>();
  const text = "Inspect slow query";
  const member = await mountRegisteredConsumer({
    query: kind === "prefill" ? { agentKind: "test-agent", prefill: text } : { agentId: analyst.id, prompt: text },
    directory: () => pending.promise,
  });
  await eventually(() => expect(member.directoryReads()).toBeGreaterThan(0));
  expect(member.operations("send")).toEqual([]);
  expect(document.body.textContent).not.toMatch(/agent.*unavailable/i);
  expect((member.app.element as Element).querySelector<HTMLTextAreaElement>(".native-conversation-panel textarea")?.value ?? "").toBe("");
  pending.resolve(directoryValue([sales, analyst]));
  if (kind === "prefill") {
    await eventually(() => expect(member.input().element.value).toBe(text));
    expect(member.operations("send")).toEqual([]);
  } else {
    await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
    expect(member.operations("send")[0]?.call.input.message).toBe(text);
  }
  expect(member.selectedAgent()).toBe(analyst.id);
  spent(member.router.currentRoute.value.query);
});

it("applies only the latest link while the registered directory is still loading", async () => {
  const pending = deferred<ProductPanelReadResponse>();
  const member = await mountRegisteredConsumer({ directory: () => pending.promise });
  await member.arrive({ agentKind: "test-agent", prefill: "First link" });
  await member.arrive({ agentId: sales.id, prompt: "Second link" });
  await eventually(() => expect(member.directoryReads()).toBeGreaterThan(0));
  expect(member.operations("send")).toEqual([]);
  pending.resolve(directoryValue([sales, analyst]));
  await eventually(() => expect(member.operations("send"), member.trace()).toHaveLength(1));
  expect(member.operations("send")[0]?.call.input.message).toBe("Second link");
  expect(member.input().element.value).not.toBe("First link");
});

it("reports the directory owner's reason, retains the draft and retries on a later link", async () => {
  let result: ProductPanelReadResponse = { status: "error", message: "Agent directory unavailable (503)" };
  const member = await mountRegisteredConsumer({
    query: { agentKind: "test-agent", prefill: "Keep my draft" },
    directory: () => result,
  });
  await eventually(() => expect(document.body.textContent).toContain("Agent directory unavailable (503)"));
  await eventually(() => expect(member.publicState()?.draft, member.trace()).toBe("Keep my draft"));
  expect(member.operations("send")).toEqual([]);
  const before = member.directoryReads();
  result = directoryValue([sales, analyst]);
  await member.arrive({ agentKind: "test-agent", prefill: "Recovered link" });
  await eventually(() => expect(member.publicState()?.draft, member.trace()).toBe("Recovered link"));
  expect(member.directoryReads()).toBeGreaterThan(before);
  expect(member.selectedAgent()).toBe(analyst.id);
  expect(member.operations("send")).toEqual([]);
});
