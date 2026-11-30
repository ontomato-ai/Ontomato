import express from "express";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DomainComponentInput } from "@ontomato/contracts/domain-components";

const mocks = vi.hoisted(() => ({
  registerDomainComponent: vi.fn(),
  updateDomainComponent: vi.fn(),
}));

vi.mock("../../../services/domain-components/catalog", () => ({
  listDomainComponents: vi.fn(),
  readDomainComponent: vi.fn(),
  domainComponentUsedBy: vi.fn(),
  deleteDomainComponent: vi.fn(),
  registerDomainComponent: mocks.registerDomainComponent,
  updateDomainComponent: mocks.updateDomainComponent,
}));
vi.mock("../../../identity/installed", () => ({
  workbenchIdentity: () => ({ requireDomainId: (identity: { domainId?: string | null }) => identity.domainId ?? "school" }),
}));

import { domainComponentsRouter } from "../domain-components";

const COMPONENT_ID = "domain-component:00000000-0000-0000-0000-000000000001";

function validComponentBody(): DomainComponentInput {
  return {
    name: "OrderBadge",
    declaration: {
      componentId: COMPONENT_ID,
      role: "presentation",
      meaning: "Shows order status",
      data: {},
      config: [],
      inputs: {},
      outputs: {},
      readOnlyOutputs: {},
      operations: [],
      ports: { props: [], events: [], slots: [] },
    },
    source: {
      template: "<sdk-button>{{ label }}</sdk-button>",
      module: 'import { SdkButton } from "@ontomato/sdk/ui"; export default { components: { SdkButton } };',
    },
  };
}

let server: ReturnType<typeof createServer>;
let base: string;

beforeEach(async () => {
  vi.clearAllMocks();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { userId: "author", domainId: "school", token: "caller", apiKey: "", locale: "en" });
    next();
  });
  app.use("/api/domain-components", domainComponentsRouter);
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/domain-components`;
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function send(method: "POST" | "PUT", path: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

it("accepts empty data, inputs, outputs, and readOnlyOutputs declaration tables on register and update", async () => {
  const input = validComponentBody();
  const record = {
    ...input,
    domainId: "school",
    ownerId: "author",
    revision: 1,
    editable: true,
    createdAt: "2026-11-30T00:00:00Z",
    updatedAt: "2026-11-30T00:00:00Z",
  };
  mocks.registerDomainComponent.mockResolvedValueOnce(record);
  mocks.updateDomainComponent.mockResolvedValueOnce({ ...record, revision: 2 });

  const created = await send("POST", "/", { ...input, publicationAccess: { kind: "domain" } });
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ component: record });

  const updated = await send("PUT", `/${COMPONENT_ID}`, { ...input, revision: 1 });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toEqual({ component: { ...record, revision: 2 } });
});

it("reports exact field paths and reasons on 400 domain component validation errors", async () => {
  const baseInput = validComponentBody();

  const withDescription = await send("POST", "/", { ...baseInput, publicationAccess: { kind: "domain" }, description: "not allowed" });
  expect(withDescription.status).toBe(400);
  expect(await withDescription.json()).toMatchObject({
    error: { code: "INVALID_REQUEST", message: "Component, field 'description' is not allowed" },
  });

  const withVisibility = await send("POST", "/", {
    ...baseInput,
    publicationAccess: { kind: "domain" },
    declaration: { ...baseInput.declaration, visibility: "domain" },
  });
  expect(withVisibility.status).toBe(400);
  expect(await withVisibility.json()).toMatchObject({
    error: { code: "INVALID_REQUEST", message: "Component, field 'declaration.visibility' is not allowed" },
  });

  const withObjectConfig = await send("POST", "/", {
    ...baseInput,
    publicationAccess: { kind: "domain" },
    declaration: { ...baseInput.declaration, config: {} },
  });
  expect(withObjectConfig.status).toBe(400);
  expect((await withObjectConfig.json()).error).toMatchObject({
    code: "INVALID_REQUEST",
    message: expect.stringContaining("field 'declaration.config'"),
  });

  const { props: _omitted, ...portsWithoutProps } = baseInput.declaration.ports;
  const withoutProps = await send("POST", "/", {
    ...baseInput,
    publicationAccess: { kind: "domain" },
    declaration: { ...baseInput.declaration, ports: portsWithoutProps },
  });
  expect(withoutProps.status).toBe(400);
  expect(await withoutProps.json()).toMatchObject({
    error: { code: "INVALID_REQUEST", message: "Component, field 'declaration.ports.props' is required" },
  });

  const missingRevision = await send("PUT", `/${COMPONENT_ID}`, baseInput);
  expect(missingRevision.status).toBe(400);
  expect(await missingRevision.json()).toMatchObject({
    error: { code: "INVALID_REQUEST", message: `Component '${COMPONENT_ID}', field 'revision' is required` },
  });

  expect(mocks.registerDomainComponent).not.toHaveBeenCalled();
  expect(mocks.updateDomainComponent).not.toHaveBeenCalled();
});
