import { afterEach, describe, expect, it, vi } from "vitest";
import { panelOperationDeclarationSchema } from "@ontomato/contracts/panel-operations";
import { panelRecordSchema } from "@ontomato/contracts/panel-projection";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { objectActionDeclaration } from "../object-actions";
import { createActionReadAdapter, readObjectActions } from "../panel-reads";

vi.mock("../../../config/application", () => ({ config: { dataQuery: { baseUrl: "http://owner.test/" } } }));
// The operation registry these describes come from also registers the agent operations, which these reads never load.
vi.mock("../../assistant/skills", () => ({
  readAssistantSkillView: vi.fn(), loadedSkillVersion: vi.fn(),
}));

configureI18n({
  defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false,
  packs: { en: { ...enLocaleMeta, messages: en } },
});

const owner = { domainId: "domain-a", userId: "reader" };
const viewer = { token: "reader-token", locale: "en" };
const approve = {
  id: "approve-order", name: "Approve order", description: "Approve a pending order", status: "PUBLISHED",
  statusLabel: "Published", origin: "USER", originLabel: "User", createdBy: "u1", createdByName: "Alice",
  reviewedBy: null, reviewedByName: null, function: { name: "approve_order", code: "# ontomato-python:2" },
  modifyTimestamp: Date.UTC(2026, 10, 20, 8, 30),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function ownerAnswering(answers: Record<string, (body: Record<string, unknown>) => Response>) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
    const headers = new Headers(init.headers);
    expect(headers.get("tk")).toBe(viewer.token);
    expect(headers.get("Accept-Language")).toBe(viewer.locale);
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push({ path, body });
    const answer = answers[path];
    if (init.method !== "POST" || !answer) throw new Error(`Unexpected owner request ${init.method} ${path}`);
    return answer(body);
  }));
  return sent;
}

const ok = (data: unknown) => () => Response.json({ success: true, data });

describe("action catalog reads", () => {
  it("reads persisted sandbox capability as the viewer without probing", async () => {
    const capability = {
      status: "unchecked", supported: true, canCreateAndDrop: false,
      reason: "Unprobed connection", probeNote: "Creates and drops a probe table",
    };
    const fetch = vi.fn(async () => Response.json({ success: true, data: { ...capability, details: {} } }));
    vi.stubGlobal("fetch", fetch);
    const record = panelRecordSchema.parse(await createActionReadAdapter(owner, viewer).sandboxCapability());
    expect(record.outputs).toEqual({
      sandboxStatus: capability.status,
      sandboxSupported: capability.supported,
      sandboxCanCreateAndDrop: capability.canCreateAndDrop,
      sandboxReason: capability.reason,
      sandboxProbeNote: capability.probeNote,
    });
    expect(record.fields.sandboxStatus).toBe("Not checked yet");
    expect(record.tones?.sandboxStatus).toBe("warning");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("http://owner.test/action/sandboxCapability",
      expect.objectContaining({ method: "GET" }));
  });

  it("counts through the same list URL without reading the list", async () => {
    const sent = ownerAnswering({ "/action/queryList": ok({ total: 3 }) });

    expect(await createActionReadAdapter(owner, viewer).count()).toEqual({ rows: [], total: 3 });
    expect(sent).toEqual([{ path: "/action/queryList", body: { countOnly: true } }]);
  });

  it("declares published targeted and targetless Actions for an author's type table, preserving affects and per-type filtering", async () => {
    const objectAction = (id: string, className: string) => ({
      ...approve, id, codeHash: `hash-${id}`, target: { className, keyParameter: "key" },
      function: { name: id, parameters: [{ name: "key", type: "TYPE_STRING" }, { name: "note", type: "TYPE_STRING" }] },
    });
    const approveOrder = objectAction("approve-order", "Order");
    const closeInvoice = objectAction("close-invoice", "Invoice");
    const importOrders = {
      ...objectAction("import-orders", "Order"),
      name: "Import orders",
      target: null,
      definition: { affects: ["Order", "Invoice", "Order"] },
    };
    const sent = ownerAnswering({
      "/action/queryList": ok([
        approveOrder,
        importOrders,
        { ...objectAction("broken-invoice", "Invoice"), function: { parameters: [{ name: null, type: "TYPE_STRING" }] } },
        { ...objectAction("unnamed-invoice", "Invoice"), name: "  " },
        { ...closeInvoice, name: "Close invoice" },
      ]),
    });
    const adapter = createActionReadAdapter(owner, viewer);

    const { actions, unavailableActions } = await adapter.objectActions();
    expect(actions).toEqual([
      { className: "Order", name: "Approve order", declaration: objectActionDeclaration(approveOrder) },
      { className: null, name: "Import orders", declaration: objectActionDeclaration(importOrders), affects: ["Order", "Invoice"] },
      { className: "Invoice", name: "Close invoice", declaration: objectActionDeclaration(closeInvoice) },
    ]);
    // An action a person and an agent could not call by name is unavailable, said item by item like any invalid one.
    expect(unavailableActions).toEqual([
      { id: "broken-invoice", objectType: "Invoice", reason: expect.stringContaining("function.parameters.0.name") },
      { id: "unnamed-invoice", objectType: "Invoice", reason: "Invalid stored action field 'name': The action has no name" },
    ]);
    for (const { declaration } of actions) expect(panelOperationDeclarationSchema.parse(declaration)).toEqual(declaration);
    // A skill package holds only the reader's credentials: the same catalog, read with them alone.
    const invoices = await readObjectActions(viewer, "Invoice");
    expect(invoices.actions.map(entry => entry.declaration.id)).toEqual(["close-invoice"]);
    expect(invoices.unavailableActions).toEqual(unavailableActions);
    expect(sent.map(request => request.body)).toEqual([{ purpose: "execute", status: "PUBLISHED" }, { purpose: "execute", status: "PUBLISHED" }]);
  });

  it("describes the delete from the catalog operations", async () => {
    const adapter = createActionReadAdapter(owner, viewer);

    const remove = await adapter["actions.delete.describe"]();

    expect(remove).toMatchObject({
      handlerRef: "actions.delete", label: "Delete", effect: "write", batch: false,
      target: { source: "input", input: "action" }, inspectImpact: { handlerRef: "actions.delete.inspect-impact" },
    });
  });
});
