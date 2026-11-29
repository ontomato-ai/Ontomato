import { nextTick } from "vue";
import { expect, it, vi } from "vitest";
import { PanelHost } from "@ontomato/platform-shell";
import NativeConversationPanel from "../pages/NativeConversationPanel.vue";
import { analyst, deferred, mountRegisteredConsumer, sales, sessionRow } from "../../../workbench-ui/src/features/workbench/__tests__/registered-consumer";

it("leaves the bound composer draft alone when an independent registered send succeeds", async () => {
  const session = sessionRow();
  const suite = await mountRegisteredConsumer({ query: { agentId: sales.id, sessionId: session.id }, sessions: [session] });
  await vi.waitFor(() => expect(suite.publicState()?.sessionId).toBe(session.id));
  const host = suite.app.getComponent(NativeConversationPanel);
  await suite.input().setValue("My unfinished question");
  await vi.waitFor(() => expect(suite.publicState()?.draft).toBe("My unfinished question"));
  await host.vm.invoke("chat.send", { message: "Adjust the scope for this dataset" });
  expect(suite.operations("send")).toHaveLength(1);
  expect(suite.input().element.value).toBe("My unfinished question");
  expect(suite.publicState()?.draft).toBe("My unfinished question");
});

it("restores the bound draft when the existing write immediately refuses a second submission", async () => {
  const session = sessionRow();
  const suite = await mountRegisteredConsumer({ query: { agentId: sales.id, sessionId: session.id }, sessions: [session] });
  await vi.waitFor(() => expect(suite.publicState()?.sessionId).toBe(session.id));
  const host = suite.app.getComponent(NativeConversationPanel);
  const mount = suite.app.getComponent(PanelHost).vm.direct!.mount;
  const dispatch = deferred<void>();
  const respond = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/dispatch")) await dispatch.promise;
    return respond(url, init);
  });
  const first = host.vm.invoke("chat.send", { message: "First submission" });
  try {
    await vi.waitFor(() => expect(suite.operations("send")).toHaveLength(1));
    const text = "Keep the second question";
    await suite.input().setValue(text);
    expect(mount.publicState().draft).toBe(text);
    const attempt = host.vm.invoke("chat.send", { message: text });
    expect(mount.publicState().draft).toBe("");
    await expect(attempt).resolves.toMatchObject({ response: { kind: "not-dispatched", code: "OPERATION_IN_FLIGHT" } });
    expect(mount.publicState().draft).toBe(text);
    await vi.waitFor(() => expect(suite.input().element.value).toBe(text));
    expect(suite.operations("send")).toHaveLength(1);
  } finally {
    dispatch.resolve();
    await first;
  }
});

it("moves from an inadmissible agent to a different admitted target without reporting the last refusal after the update", async () => {
  const suite = await mountRegisteredConsumer({ query: { agentId: sales.id } });
  await vi.waitFor(() => expect(suite.selectedAgent()).toBe(sales.id));
  const host = suite.app.getComponent(NativeConversationPanel);
  host.vm.applyState({ requestedAgentId: "unavailable-agent" });
  await vi.waitFor(() => expect(suite.publicState()?.status).toBe("forbidden"));
  host.vm.applyState({ requestedAgentId: analyst.id });
  await nextTick();
  expect(suite.publicState()).toMatchObject({ requestedAgentId: analyst.id });
  expect(suite.publicState()?.status).not.toBe("forbidden");
  await vi.waitFor(() => {
    expect(suite.selectedAgent()).toBe(analyst.id);
    expect(suite.publicState()?.status).toBe("ready");
  });
});

it.each([false, true])("restores only the submitted text on refusal with carried file context (edited=%s)", async edited => {
  const session = sessionRow();
  const suite = await mountRegisteredConsumer({ query: { agentId: sales.id, sessionId: session.id }, sessions: [session] });
  await vi.waitFor(() => expect(suite.publicState()?.sessionId).toBe(session.id));
  const host = suite.app.getComponent(NativeConversationPanel);
  const dispatch = deferred<void>();
  const respond = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (!path.endsWith("/dispatch")) return respond(url, init);
    await dispatch.promise;
    return Response.json({ kind: "dispatched", intentId: path.split("/").at(-2), outcome: {
      kind: "refusal", code: "REFUSED", message: "Cannot send this question",
    } });
  });
  const raw = "Compare these figures\nwith the last report. ";
  const message = raw + "\n\nCurrent file: Report (outputs/report.md)";
  await suite.input().setValue(raw);
  const attempt = host.vm.invoke("chat.send", { message });
  try {
    await vi.waitFor(() => expect(suite.operations("send")).toMatchObject([{ call: { input: { message } } }]));
    expect(suite.input().element.value).toBe("");
    if (edited) await suite.input().setValue("New question");
  } finally {
    dispatch.resolve();
  }
  await expect(attempt).resolves.toMatchObject({ response: { outcome: { kind: "refusal" } } });
  const expected = edited ? "New question" : raw;
  await vi.waitFor(() => expect(suite.publicState()?.draft).toBe(expected));
  expect(suite.input().element.value).toBe(expected);
});

it("keeps the admitted agent target through a new candidate read", async () => {
  const suite = await mountRegisteredConsumer({ query: { agentId: sales.id } });
  await vi.waitFor(() => expect(suite.selectedAgent()).toBe(sales.id));
  const host = suite.app.getComponent(NativeConversationPanel);
  host.vm.applyState({ requestedAgentId: analyst.id });
  await vi.waitFor(() => expect(suite.publicState()).toMatchObject({ status: "ready", agentTarget: { primaryKey: analyst.id } }));
  const states = () => host.emitted<[{ agentTarget?: { primaryKey: string } }]>("state") ?? [];
  const start = states().length;
  const candidateReads = suite.reads("candidates").length;
  suite.app.getComponent(PanelHost).vm.refresh(null);
  await vi.waitFor(() => expect(suite.reads("candidates").length).toBeGreaterThan(candidateReads));
  await vi.waitFor(() => expect(suite.publicState()?.status).toBe("ready"));
  expect(suite.selectedAgent()).toBe(analyst.id);
  for (const [state] of states().slice(start)) expect(state.agentTarget?.primaryKey).toBe(analyst.id);
  expect(suite.operations("createSession")).toHaveLength(0);
});

it.each(["cancel", "refusal"])("keeps newer composer edits when an independent send ends in %s", async outcome => {
  const session = sessionRow();
  const suite = await mountRegisteredConsumer({ query: { agentId: sales.id, sessionId: session.id }, sessions: [session] });
  await vi.waitFor(() => expect(suite.publicState()?.sessionId).toBe(session.id));
  const host = suite.app.getComponent(NativeConversationPanel);
  const finish = deferred<void>();
  const respond = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path.endsWith("/dispatch") && outcome === "refusal") {
      await finish.promise;
      return Response.json({ kind: "dispatched", intentId: path.split("/").at(-2), outcome: {
        kind: "refusal", code: "REFUSED", message: "Scope change refused",
      } });
    }
    const response = await respond(url, init);
    if (outcome === "cancel" && (path === "/api/panel-operations/intents" || path.startsWith("/api/panel-operation-intents/"))) {
      return Response.json({ ...await response.json(), confirmation: { kind: "impact", impact: {
        summary: "Apply the new scope?", total: 1, objects: [{ label: session.title,
          target: { objectType: "platform:AgentSession", primaryKey: session.id } }],
      } } });
    }
    return response;
  });
  const input = suite.input();
  await input.setValue("Original unfinished question");
  const attempt = host.vm.invoke("chat.send", { message: "Use last quarter for the dataset" });
  await vi.waitFor(() => expect(suite.operations("send")).toHaveLength(1));
  expect.soft(input.element.value).toBe("Original unfinished question");
  await input.setValue("Edited while the scope change was pending");
  if (outcome === "cancel") {
    const decline = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(".el-message-box__btns button:not(.el-button--danger)");
      expect(button).not.toBeNull();
      return button!;
    });
    decline.click();
    await expect(attempt).resolves.toMatchObject({ decision: "cancel" });
  } else {
    finish.resolve();
    await expect(attempt).resolves.toMatchObject({ response: { outcome: { kind: "refusal" } } });
  }
  expect(suite.publicState()?.draft).toBe("Edited while the scope change was pending");
  expect(input.element.value).toBe("Edited while the scope change was pending");
});
