import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DELETE_ROLE, ROLE } from "@ontomato/contracts/platform-object-types";
import { installContentLayout } from "../../../content/layout";
import { configureI18n } from "../../../i18n";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import type { JavaPanelRead, JavaPanelReadResult } from "../java-panel-reads";
import type { RegisteredDataRead } from "../registered-read-plan";
import type { PanelServerOperation } from "../server-operations";

/* The role list and the independent role delete check use the owner's same conclusion, carried beside the generic item. */

const mocks = vi.hoisted(() => ({ locate: vi.fn(), read: vi.fn(), resolve: vi.fn(), prepare: vi.fn() }));
vi.mock("../java-panel-reads", async original => ({
  ...await original<typeof import("../java-panel-reads")>(), locateViaJava: mocks.locate, readViaJava: mocks.read,
}));
vi.mock("../data-reads", async original => ({
  ...await original<typeof import("../data-reads")>(), resolveReadMember: mocks.resolve, prepareProjectionDataRead: mocks.prepare,
}));

let plan: typeof import("../registered-read-plan");
let readRegisteredProjectionOperations: typeof import("./registered-operations-fixture").readRegisteredProjectionOperations;
let serverOperations: typeof import("../server-operations");

beforeAll(async () => {
  installContentLayout({ runtimeRoot: process.cwd(), publicSkillsRoot: process.cwd(), prompts: [], knowledgeRoot: process.cwd(), runtimeResources: [] });
  configureI18n({ defaultLocale: "en", appTextLocale: "en", languageSwitchEnabled: false, packs: { en: { ...enLocaleMeta, messages: en } } });
  plan = await import("../registered-read-plan");
  ({ readRegisteredProjectionOperations } = await import("./registered-operations-fixture"));
  serverOperations = await import("../server-operations");
});

const viewer = { domainId: "tenant", userId: "reader" };
const credentials = { token: "reader-token", locale: "en" };
const source = { kind: "registered", applicationId: "app", useId: "roles" } as const;
const entry = {
  applicationId: source.applicationId, framePanelId: "frame",
  use: { id: source.useId, names: { en: "Roles" }, pageKey: "roles", path: "/applications/app/roles", panelId: "roles-panel" },
};
const frozen = { reason: "Frozen roles cannot be deleted" };
const binding = { kind: "PlatformOperation", id: DELETE_ROLE } as const;
const port = { kind: "object", objectType: ROLE } as const;
const detail = {
  panel: { manifest: { state: { role: { type: port } }, members: {} } },
  member: { inputs: { role: { state: "role" } } },
  projection: { inputs: { role: port }, data: {}, operations: { delete: { operation: binding, target: { input: "role" } } } },
  inputs: { role: { className: ROLE, primaryKey: "frozen" } },
};
const rows = [{ primaryKey: "frozen", label: "Frozen", fields: {} }, { primaryKey: "open", label: "Open", fields: {} }];
const operationsRead: RegisteredDataRead = { source, memberPath: [{ member: "header" }], operations: true, inputs: {} };
const dataRead: RegisteredDataRead = { source, memberPath: [{ member: "list" }], dataName: "rows", inputs: {} };
const fakeA = "test.aRowOperation";
const fakeZ = "test.zRowOperation";

function list(read: string, operations: Record<string, unknown> = {
  delete: { operation: binding, target: { row: true } },
}) {
  return {
    panel: { manifest: { state: {}, members: {} } }, member: {}, inputs: {},
    projection: {
      inputs: {}, data: { rows: { source: { type: { kind: "PlatformObjectType", id: ROLE } }, read } }, operations,
    },
  };
}

function conclusions(refs: readonly string[]) {
  return { [ROLE]: Object.fromEntries(rows.map(row => [row.primaryKey, Object.fromEntries(refs.map(ref => [ref,
    row.primaryKey === "frozen" ? { available: false, unavailable: frozen } : { available: true },
  ]))])) };
}

beforeEach(() => {
  vi.restoreAllMocks();
  mocks.locate.mockReset().mockResolvedValue({ viewer, entries: [{ kind: "ready", entry }] });
  mocks.read.mockReset().mockImplementation(async (_viewer, reads: JavaPanelRead[]) => ({ viewer, results: reads.map(({ call }) => {
    if (call?.name === "query") return { status: "ready", payload: { rows, total: rows.length }, rowOperations: conclusions(call.rowOperations ?? []) };
    if (call?.name === "deleteRefusal")
      return { status: "ready", payload: { reason: call.parameters.primaryKey === "frozen" ? frozen.reason : null } };
    return { status: "ready", payload: { reason: null } };
  }) satisfies JavaPanelReadResult[] }));
  const base = serverOperations.registeredPanelOperation(DELETE_ROLE)!;
  const owned = (id: string) => {
    const handler = {
      ...base.handler, handlerRef: id, binding: { kind: "PlatformOperation", id },
    } as PanelServerOperation;
    return { handler, declaration: serverOperations.operationDeclaration(handler), targetType: handler.targetType };
  };
  vi.spyOn(serverOperations, "registeredPanelOperation").mockImplementation(id =>
    id === DELETE_ROLE || id === fakeA || id === fakeZ ? owned(id) : undefined);
});

function prepareRoleQuery(read = "query") {
  mocks.prepare.mockResolvedValueOnce({
    declaration: { result: "panelRecordQuery" }, params: {}, inputs: {}, selection: { kind: "platform", typeId: ROLE, method: read },
  });
}

it("uses the same owner conclusion in the formal detail, the formal list rows and outside the formal read", async () => {
  mocks.resolve.mockResolvedValueOnce(detail).mockResolvedValueOnce(list("query"));
  prepareRoleQuery();
  const formal = await plan.runPreparedDataReads(credentials, await plan.prepareRegisteredDataReads(credentials, [operationsRead, dataRead]));
  expect(formal).toMatchObject([
    { status: "ready", value: { delete: { unavailable: frozen } } },
    { status: "ready", rowOperations: {
      [`${ROLE}:frozen`]: { delete: { available: false, unavailable: frozen } },
      [`${ROLE}:open`]: { delete: { available: true } },
    } },
  ]);
  expect(mocks.read.mock.lastCall![1].map(({ call }: JavaPanelRead) => call)).toEqual([
    { type: ROLE, name: "deleteRefusal", parameters: { primaryKey: "frozen" } },
    { type: ROLE, name: "query", parameters: {}, rowOperations: [DELETE_ROLE] },
  ]);

  const outside = await readRegisteredProjectionOperations({ owner: viewer, credentials }, { ...detail, slot: "header" } as never, detail.inputs);
  expect(outside.delete?.unavailable).toEqual(frozen);
  expect(mocks.read.mock.lastCall![1]).toEqual([
    { source: { kind: "direct" }, call: { type: ROLE, name: "deleteRefusal", parameters: { primaryKey: "frozen" } } },
  ]);
});

it("deduplicates and sorts requested handler references and maps every local alias back to its row", async () => {
  mocks.resolve.mockResolvedValueOnce(list("query", {
    zRow: { operation: { kind: "PlatformOperation", id: fakeZ }, target: { row: true } },
    delete: { operation: binding, target: { row: true } },
    aRow: { operation: { kind: "PlatformOperation", id: fakeA }, target: { row: true } },
    deleteAgain: { operation: binding, target: { row: true } },
  }));
  prepareRoleQuery();
  const [answer] = await plan.runPreparedDataReads(credentials, await plan.prepareRegisteredDataReads(credentials, [dataRead]));
  const call = mocks.read.mock.lastCall![1][0].call;
  expect(call.rowOperations).toEqual([DELETE_ROLE, fakeA, fakeZ]);
  expect(answer).toMatchObject({ status: "ready", rowOperations: {
    [`${ROLE}:frozen`]: {
      zRow: { available: false, unavailable: frozen }, delete: { available: false, unavailable: frozen },
      aRow: { available: false, unavailable: frozen }, deleteAgain: { available: false, unavailable: frozen },
    },
    [`${ROLE}:open`]: {
      zRow: { available: true }, delete: { available: true }, aRow: { available: true }, deleteAgain: { available: true },
    },
  } });
});

it("refuses a list whose owner cannot answer the requested row operation", async () => {
  mocks.resolve.mockResolvedValueOnce(list("list"));
  prepareRoleQuery("list");
  mocks.read.mockImplementationOnce(async () => ({ viewer, results: [
    { status: "error", code: "PANEL_OPERATION_READ_UNAVAILABLE", error: "The owner read does not carry row operations" },
  ] }));
  const [refused] = await plan.runPreparedDataReads(credentials, await plan.prepareRegisteredDataReads(credentials, [dataRead]));
  expect(refused).toMatchObject({ status: "error", code: "PANEL_OPERATION_READ_UNAVAILABLE" });
  expect(refused).not.toHaveProperty("rowOperations");
});

it("does not substitute a missing owner conclusion", async () => {
  mocks.resolve.mockResolvedValueOnce(list("query"));
  prepareRoleQuery();
  mocks.read.mockImplementationOnce(async () => ({ viewer, results: [{ status: "ready", payload: { rows, total: rows.length } }] }));
  const [answer] = await plan.runPreparedDataReads(credentials, await plan.prepareRegisteredDataReads(credentials, [dataRead]));
  expect(answer).toMatchObject({ status: "error", code: "PANEL_READ_OWNER_RESPONSE_INVALID" });
});
