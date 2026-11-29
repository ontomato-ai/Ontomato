import { effectScope, ref } from "vue";
import { expect, it, vi } from "vitest";
import { definePanel, type DirectPanelManifest } from "@ontomato/contracts/panel-manifest";
import { TRIGGER } from "@ontomato/contracts/platform-object-types";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import type { DirectProjection } from "@ontomato/contracts/product-panels";
import { createDirectPanelInstance, type PanelObserveHandlers } from "../../../../../packages/apps-sdk/src/panel/direct";
import { frameMemberData } from "../../../../../packages/apps-sdk/src/panel/frame-member";
import { createPanelInstance } from "../../../../../packages/apps-sdk/src/panel/instance";
import { createPanelText } from "../../../../../packages/apps-sdk/src/panel/text";
import { noOperations } from "./panel-frame";

vi.mock("@ontomato/contracts/panel-projection", async () => {
  const actual = await vi.importActual<object>("@ontomato/contracts/panel-projection");
  const owner = {
    source: "type" as const,
    parameterMode: "fixed" as const,
    params: {},
    delivery: "value" as const,
    result: { id: "test:LiveValue", schema: { parse: (value: unknown) => value }, meaning: "test value" },
  };
  return {
    ...actual,
    directOwnerRead: () => owner,
    directReadDeclaration: () => ({ ...owner, result: "test:LiveValue" }),
  };
});

/*
 * Continuous value replacement reaches the datum interface components already use: useMemberData. A value frame is a
 * whole owner answer, not an append batch; it replaces the shown value in both direct members and frame members, and a
 * terminal refusal clears that value in place.
 */

const meta = {
  domainId: "d", ownerId: "o", revision: 1, createdAt: "", updatedAt: "", editable: false,
  visibility: "domain" as const, description: "",
};
const projection: DirectProjection = {
  ...meta,
  id: "live-value",
  name: "Live value",
  componentId: "@ontomato/sdk:ObjectCount",
  inputs: {},
  outputs: {},
  config: {},
  data: {
    value: { source: { type: { kind: "PlatformObjectType", id: TRIGGER } }, read: "liveValue", params: {} },
  },
};
const manifest: DirectPanelManifest = {
  state: {},
  members: { metric: { target: { projectionId: projection.id } } },
};

function observed() {
  let handlers: PanelObserveHandlers | undefined;
  let stopped = false;
  const observe = vi.fn((_request: unknown, next: PanelObserveHandlers) => {
    handlers = next;
    return () => { stopped = true; };
  });
  return {
    observe,
    send: (response: ProductPanelReadResponse) => handlers?.value?.(response),
    end: (response: ProductPanelReadResponse) => handlers?.end(response),
    get stopped() { return stopped; },
  };
}

it("replaces a direct member datum with whole continuous value frames and clears it on terminal refusal", async () => {
  const port = observed();
  const instance = createDirectPanelInstance(manifest, {
    readComponentPackage: noOperations.readComponentPackage,
    pageKey: "metrics",
    url: () => "/metrics",
    label: () => "Metrics",
    initial: {},
    text: createPanelText({}, ref("en"), "en"),
    operations: noOperations.operations,
    expandPageComposer: noOperations.expandPageComposer,
    navigate: noOperations.navigate,
    nested: noOperations.nested,
    confirmOperation: async () => ({ decision: "cancel" }),
    readProjection: async () => projection,
    read: async () => ({ status: "ready", value: { count: 1 } }),
    observe: port.observe,
  });
  const placed = await instance.placing("metric");
  if (placed.kind !== "projection") throw new Error("expected projection placement");
  const scope = effectScope();
  const state = scope.run(() => placed.context.data.use("value"))!;

  await vi.waitFor(() => expect(state.value).toEqual({ status: "ready", value: { count: 1 } }));
  expect(port.observe).toHaveBeenCalledOnce();

  port.send({ status: "ready", value: { count: 2 } });
  await vi.waitFor(() => expect(state.value).toEqual({ status: "ready", value: { count: 2 } }));

  port.end({ status: "forbidden", reason: "Metric access revoked" });
  await vi.waitFor(() => expect(state.value).toEqual({ status: "forbidden", reason: "Metric access revoked" }));
  scope.stop();
});

it("gives a frame member datum the same continuous value replacement semantics", async () => {
  const port = observed();
  const panel = definePanel({
    state: {},
    members: { metric: { target: { projectionId: projection.id } } },
  });
  const instance = createPanelInstance(panel, {
    text: key => key,
    pageKey: "metrics",
    url: () => "/metrics",
    label: () => "Metrics",
    initial: {},
    ...noOperations,
    readProjection: async () => { throw new Error("unused"); },
  });
  const read = vi.fn(async () => ({ status: "ready" as const, value: { count: 1 } }));
  const scope = effectScope();
  const data = scope.run(() => frameMemberData(projection, "metric", instance, () => ({}), read, port.observe))!;
  const state = scope.run(() => data.use("value"))!;

  await vi.waitFor(() => expect(state.value).toEqual({ status: "ready", value: { count: 1 } }));
  expect(port.observe).toHaveBeenCalledOnce();

  port.send({ status: "ready", value: { count: 3 } });
  await vi.waitFor(() => expect(state.value).toEqual({ status: "ready", value: { count: 3 } }));

  port.end({ status: "forbidden", reason: "Metric access revoked" });
  await vi.waitFor(() => expect(state.value).toEqual({ status: "forbidden", reason: "Metric access revoked" }));
  scope.stop();
});
