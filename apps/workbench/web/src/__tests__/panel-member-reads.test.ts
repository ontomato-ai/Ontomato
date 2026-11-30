import { afterEach, expect, it, vi } from "vitest";
import { effectScope, nextTick, type ComputedRef } from "vue";
import type { DirectPanelManifest } from "@ontomato/contracts/panel-manifest";
import type { DirectProjection } from "@ontomato/contracts/product-panels";
import { ACTION, BUSINESS_KNOWLEDGE, ONTOLOGY_TYPE, USER } from "@ontomato/contracts/platform-object-types";
import { createDirectPanelInstance, type MemberDataState, type MemberInputs } from "../../../../../packages/apps-sdk/src/panel/direct";
import { createPanelText } from "../../../../../packages/apps-sdk/src/panel/text";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import { noOperations } from "./panel-frame";
import type { PanelMemberReadRequest } from "../../../../../packages/apps-sdk/src/panel/direct";

/*
 * The member data the reads A registered for the first stage's other panels give components, in the platform's document: the ontology's objects of a chosen type, its graph, a reference's choices and held values,
 * and a type's create form. A datum whose owner requires a parameter (a type to list, a node to expand) waits, unread,
 * until the parameter has a value.
 *
 * What these rule out: a read sent for no type or no node (the owner refuses it, and the reader sees an error instead of
 */

const record = { domainId: "d", ownerId: "o", revision: 1, createdAt: "", updatedAt: "", editable: false, visibility: "domain" as const, description: "" };
const ontology = (data: DirectProjection["data"], inputs: DirectProjection["inputs"]): DirectProjection => ({
  ...record, id: "ontology", name: "Ontology", componentId: "@ontomato/sdk:ObjectList", inputs, outputs: {}, config: {}, data,
});
const typeObjects = ontology(
  { rows: { source: { type: { kind: "PlatformObjectType", id: ONTOLOGY_TYPE } }, read: "instances", params: { className: { input: "type" } } } },
  { type: { kind: "scalar", type: "string" } },
);
const graph: DirectProjection = { ...ontology(
  {
    counts: { source: { type: { kind: "PlatformObjectType", id: ONTOLOGY_TYPE } }, read: "counts", params: {} },
    start: { source: { type: { kind: "PlatformObjectType", id: ONTOLOGY_TYPE } }, read: "start", params: {} },
    neighbors: { source: { type: { kind: "PlatformObjectType", id: ONTOLOGY_TYPE } }, read: "neighbors", params: { node: { input: "node" } } },
  },
  { node: { kind: "object", objectType: USER } },
), componentId: "@ontomato/sdk:InstanceGraph" };
const rowsAnswer = () => ({ rows: [], total: 0 });
const user = { className: USER, primaryKey: "u-1", label: "Alice", layer: "governance" };

afterEach(() => {
  vi.resetModules();
});

it("reads nothing for a datum whose required parameter has no value, in the platform's document", async () => {
  const manifest: DirectPanelManifest = {
    state: { selectedType: { type: { kind: "scalar", type: "string" }, personal: false, deepLink: true, external: false } },
    members: { objects: { target: { projectionId: typeObjects.id }, inputs: { type: { state: "selectedType" } } } },
  };
  const reads: PanelMemberReadRequest[] = [];
  const instance = createDirectPanelInstance(manifest, {
    pageKey: "map", url: () => "/map", label: () => "Map", initial: {},
    text: createPanelText({}, { value: "en" } as never, "en"), ...noOperations,
    readProjection: async () => typeObjects,
    read: async (request) => {
      reads.push(request);
      return { status: "ready", value: rowsAnswer() as never };
    },
  });
  const scope = effectScope();
  let objects!: ComputedRef<MemberDataState>;
  scope.run(() => {
    objects = instance.memberData("objects", typeObjects, () => ({ type: instance.state.values.value.selectedType ?? null }) as MemberInputs).use("rows");
  });
  await nextTick();
  expect(objects.value).toEqual({ status: "awaiting" });
  expect(reads).toEqual([]);

  instance.state.set("selectedType", ACTION);
  await vi.waitFor(() => expect(objects.value.status).toBe("ready"));
  expect(reads).toEqual([{ memberPath: [{ member: "objects" }], dataName: "rows", inputs: { type: ACTION } }]);
  scope.stop();
});

it("reads nothing for a required parameter the projection leaves unmapped or the panel's state leaves empty", async () => {
  // The business knowledge tabs count by a field the owner requires; nothing gives it here, or the state given is empty.
  const counts = (params: DirectProjection["data"][string]["params"]): DirectProjection => ({
    ...record, id: "knowledge-tabs", name: "Tabs", componentId: "@ontomato/sdk:SegmentedControl",
    inputs: { by: { kind: "scalar", type: "string" } }, outputs: {}, config: {},
    data: { counts: { source: { type: { kind: "PlatformObjectType", id: BUSINESS_KNOWLEDGE } }, read: "counts", params } },
  });
  for (const projection of [counts({}), counts({ by: { input: "by" } })]) {
    const reads: unknown[] = [];
    const instance = createDirectPanelInstance(definePanel({
      state: { by: { type: { kind: "scalar", type: "string" } } },
      members: { tabs: { target: { projectionId: projection.id }, inputs: { by: { state: "by" } } } },
    }), {
      pageKey: "knowledge", url: () => "/knowledge", label: () => "Knowledge", initial: {},
      text: createPanelText({}, { value: "en" } as never, "en"), ...noOperations,
      readProjection: async () => projection,
      read: async (request) => {
        reads.push(request);
        return { status: "ready", value: [] as never };
      },
    });
    const scope = effectScope();
    let tabs!: ComputedRef<MemberDataState>;
    scope.run(() => { tabs = instance.memberData("tabs", projection, () => ({ by: instance.state.values.value.by ?? null }) as MemberInputs).use("counts"); });
    await nextTick();
    expect(tabs.value).toEqual({ status: "awaiting" });
    expect(reads).toEqual([]);
    scope.stop();
  }
});

it("clears stale ready data and declared read outputs immediately on target switch while keeping same-target refreshes ready", async () => {
  const headerProjection: DirectProjection = {
    ...record,
    id: "type-header",
    name: "Type header",
    componentId: "@ontomato/sdk:ObjectHeader",
    inputs: { target: { kind: "object", objectType: ONTOLOGY_TYPE } },
    outputs: {},
    config: {},
    data: {
      record: { source: { object: { input: "target" } }, read: "record", params: {} },
    },
    operations: {
      remove: {
        operation: { kind: "PlatformOperation", id: "agents.delete" },
        target: { input: "target" },
      },
    },
  };
  const objectsProjection: DirectProjection = {
    ...record,
    id: "type-objects",
    name: "Type objects",
    componentId: "@ontomato/sdk:ObjectList",
    inputs: { type: { kind: "scalar", type: "string" } },
    outputs: {},
    config: {},
    data: {
      rows: {
        source: { type: { kind: "PlatformObjectType", id: ONTOLOGY_TYPE } },
        read: "instances",
        params: { className: { input: "type" } },
      },
    },
  };
  const manifest: DirectPanelManifest = {
    state: {
      selectedTypeRef: { type: { kind: "object", objectType: ONTOLOGY_TYPE }, personal: false, deepLink: false, external: false },
      selectedType: { type: { kind: "scalar", type: "string" }, personal: false, deepLink: false, external: false },
    },
    members: {
      header: { target: { projectionId: headerProjection.id }, inputs: { target: { state: "selectedTypeRef" } } },
      objects: { target: { projectionId: objectsProjection.id }, inputs: { type: { state: "selectedType" } } },
    },
  };

  type Resolver = (response: import("@ontomato/contracts/panel-host").ProductPanelReadResponse) => void;
  const pendingRecords = new Map<string, Resolver[]>();
  const pendingOps = new Map<string, Resolver[]>();
  const pendingObjects = new Map<string, Resolver[]>();
  const enqueue = (map: Map<string, Resolver[]>, key: string) =>
    new Promise<import("@ontomato/contracts/panel-host").ProductPanelReadResponse>((resolve) => {
      const list = map.get(key) ?? [];
      list.push(resolve);
      map.set(key, list);
    });

  const instance = createDirectPanelInstance(manifest, {
    pageKey: "target-switch",
    url: () => "/target-switch",
    label: () => "Target switch",
    initial: {
      selectedTypeRef: { className: ONTOLOGY_TYPE, primaryKey: ACTION },
      selectedType: ACTION,
    },
    text: createPanelText({}, { value: "en" } as never, "en"),
    ...noOperations,
    readProjection: async (id) => (id === headerProjection.id ? headerProjection : objectsProjection),
    read: (request) => {
      if ("operations" in request) {
        const key = (request.inputs.target as { primaryKey?: string } | null)?.primaryKey ?? "none";
        return enqueue(pendingOps, key);
      }
      if (request.dataName === "record") {
        const key = (request.inputs.target as { primaryKey: string }).primaryKey;
        return enqueue(pendingRecords, key);
      }
      const type = String(request.inputs.type ?? "");
      const search = String((request.runtimeParams as Record<string, unknown> | undefined)?.search ?? "");
      return enqueue(pendingObjects, `${type}:${search}`);
    },
  });

  const scope = effectScope();
  let headerRecord!: ComputedRef<MemberDataState>;
  let headerOps!: ComputedRef<import("../../../../../packages/apps-sdk/src/panel/member-operations").MemberOperationsState>;
  let objectsData!: ComputedRef<MemberDataState>;
  scope.run(() => {
    const headerInputs = () => ({ target: instance.state.values.value.selectedTypeRef ?? null }) as MemberInputs;
    headerRecord = instance.memberData("header", headerProjection, headerInputs).use("record");
    headerOps = instance.memberOperations("header", headerProjection, headerInputs);
    objectsData = instance.memberData("objects", objectsProjection, () => ({ type: instance.state.values.value.selectedType ?? null }) as MemberInputs).use("rows");
  });

  // Resolve target A (`ACTION`) for record, operations, and objects.
  await vi.waitFor(() => {
    expect(pendingRecords.get(ACTION)?.length).toBe(1);
    expect(pendingOps.get(ACTION)?.length).toBe(1);
    expect(pendingObjects.get(`${ACTION}:`)?.length).toBe(1);
  });
  pendingRecords.get(ACTION)!.shift()!({
    status: "ready",
    value: {
      primaryKey: ACTION,
      label: "Action",
      fields: {},
      outputs: { directoryPath: "/ontology/assets/actions", directoryName: "Actions" },
    } as never,
  });
  pendingOps.get(ACTION)!.shift()!({
    status: "ready",
    value: {
      remove: {
        kind: "action",
        handlerRef: "agents.delete",
        label: "Delete",
        effect: "write",
        target: { source: "input", input: "target" },
        inputSchema: {},
        resultSchema: {},
        batch: false,
      },
    } as never,
  });
  pendingObjects.get(`${ACTION}:`)!.shift()!({
    status: "ready",
    value: rowsAnswer() as never,
  });

  await vi.waitFor(() => {
    expect(headerRecord.value.status).toBe("ready");
    expect(headerOps.value.status).toBe("ready");
    expect(objectsData.value.status).toBe("ready");
    expect(instance.outputs.header?.directoryPath).toBe("/ontology/assets/actions");
    expect(instance.outputs.header?.directoryName).toBe("Actions");
  });

  // Same-target refresh and non-target parameter change (search) keep ready state until the new answer arrives.
  instance.refresh({
    objects: [{ objectType: ONTOLOGY_TYPE, primaryKey: ACTION }],
    objectTypes: [ONTOLOGY_TYPE],
  });
  instance.memberParam("objects", "search").set("ref");
  await nextTick();
  expect(headerRecord.value.status).toBe("ready");
  expect(headerOps.value.status).toBe("ready");
  expect(objectsData.value.status).toBe("ready");
  expect(instance.outputs.header?.directoryPath).toBe("/ontology/assets/actions");

  // Resolve the same-target refresh before switching targets.
  pendingRecords.get(ACTION)!.shift()!({
    status: "ready",
    value: {
      primaryKey: ACTION,
      label: "Action v2",
      fields: {},
      outputs: { directoryPath: "/ontology/assets/actions", directoryName: "Actions" },
    } as never,
  });
  pendingOps.get(ACTION)!.shift()!({ status: "ready", value: {} as never });
  pendingObjects.get(`${ACTION}:ref`)!.shift()!({ status: "ready", value: rowsAnswer() as never });
  await nextTick();

  // Switch target from A (`ACTION`) to B (`USER`) while panel is active: stale ready state and outputs clear immediately.
  instance.state.set("selectedTypeRef", { className: ONTOLOGY_TYPE, primaryKey: USER });
  instance.state.set("selectedType", USER);

  expect(headerRecord.value.status).toBe("loading");
  expect(objectsData.value.status).toBe("loading");

  await vi.waitFor(() => {
    expect(instance.outputs.header?.directoryPath ?? null).toBeNull();
    expect(instance.outputs.header?.directoryName ?? null).toBeNull();
    expect(pendingRecords.get(USER)?.length).toBe(1);
    expect(pendingOps.get(USER)?.length).toBe(1);
    expect(pendingObjects.get(`${USER}:ref`)?.length).toBe(1);
  });

  // Resolving target B restores ready state and publishes B's outputs.
  pendingRecords.get(USER)!.shift()!({
    status: "ready",
    value: {
      primaryKey: USER,
      label: "User",
      fields: {},
      outputs: { directoryPath: "/settings/users", directoryName: "Users" },
    } as never,
  });
  pendingOps.get(USER)!.shift()!({ status: "ready", value: {} as never });
  pendingObjects.get(`${USER}:ref`)!.shift()!({ status: "ready", value: rowsAnswer() as never });

  await vi.waitFor(() => {
    expect(headerRecord.value.status).toBe("ready");
    expect(instance.outputs.header?.directoryPath).toBe("/settings/users");
    expect(instance.outputs.header?.directoryName).toBe("Users");
  });

  // Clearing target transitions immediately to awaiting and clears outputs.
  instance.state.set("selectedTypeRef", null);
  expect(headerRecord.value.status).toBe("awaiting");
  await vi.waitFor(() => {
    expect(instance.outputs.header?.directoryPath ?? null).toBeNull();
    expect(instance.outputs.header?.directoryName ?? null).toBeNull();
  });

  scope.stop();
});
