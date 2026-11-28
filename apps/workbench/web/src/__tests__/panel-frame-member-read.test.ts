import { afterEach, expect, it, vi } from "vitest";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import { BUSINESS_KNOWLEDGE, TRIGGER, SKILL } from "@ontomato/contracts/platform-object-types";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import { frameMemberData } from "../../../../../packages/apps-sdk/src/panel/frame-member";
import { createPanelInstance } from "../../../../../packages/apps-sdk/src/panel/instance";
import { readPanelData } from "../../../../../packages/apps-sdk/src/panel/platform-requests";
import { noOperations, triggerRecord } from "./panel-frame";
import type { PanelMemberReadRequest } from "../../../../../packages/apps-sdk/src/panel/direct";

/*
 * Frame member reads use the same owner-registered read entry as direct panels.
 * The frame supplies the member, datum and values. The host supplies the source.
 */

const record = { domainId: "d", ownerId: "o", revision: 1, createdAt: "", updatedAt: "", editable: false, visibility: "domain" as const, description: "" };
const knowledge: ProductProjection = {
  ...record, id: "knowledge-list", name: "Knowledge", componentId: "@ontomato/sdk:ObjectList",
  inputs: { status: { kind: "scalar", type: "string" } }, outputs: {}, config: {},
  data: { rows: { source: { type: { kind: "PlatformObjectType", id: BUSINESS_KNOWLEDGE } }, read: "query", params: { status: { input: "status" } } } },
};
const tasks: ProductProjection = {
  ...record, id: "tasks", name: "Tasks", componentId: "@ontomato/sdk:ObjectList", inputs: {}, outputs: {}, config: {},
  data: { rows: { source: { type: { kind: "PlatformObjectType", id: TRIGGER } }, read: "list", params: {} } },
};
const skills: ProductProjection = {
  ...record, id: "skills", name: "Skills", componentId: "@ontomato/sdk:ReferencePicker",
  inputs: { agentTarget: { kind: "scalar", type: "string" } }, outputs: {}, config: {},
  data: {
    selected: {
      source: { type: { kind: "PlatformObjectType", id: SKILL } }, read: "resolve",
      params: { agentTarget: { input: "agentTarget" } },
    },
  },
};
const panel = definePanel({
  state: {
    status: { type: { kind: "scalar", type: "string" } },
    agentTarget: { type: { kind: "scalar", type: "string" } },
  },
  members: {
    list: { target: { projectionId: knowledge.id }, inputs: { status: { state: "status" } } },
    tasks: { target: { projectionId: tasks.id } },
    skills: { target: { projectionId: skills.id }, inputs: { agentTarget: { state: "agentTarget" } } },
  },
});
const instance = () => createPanelInstance(panel, {
  text: (key) => key, pageKey: "knowledge", url: () => "/knowledge", label: () => "Knowledge", initial: { status: "pending" }, ...noOperations, readProjection: async () => { throw new Error("unused"); },
});

afterEach(() => {
  vi.resetModules();
});

it("sends the named knowledge read and its inputs over the frame request path", async () => {
  const sent: { path: string; service: string; body: unknown }[] = [];
  const requests = {
    async request(path: string, init: { body?: unknown }, service: "" | "/data-query") {
      sent.push({ path, service, body: JSON.parse(String(init.body)) });
      return Response.json({ status: "ready", value: { rows: [{ primaryKey: "k-1", label: "Night cutoff", fields: {} }], total: 1 } });
    },
  };
  const read = (request: PanelMemberReadRequest) => readPanelData(requests, request);
  const data = frameMemberData(knowledge, "list", instance(), () => ({ status: "pending" }), read);

  expect(await data.read("rows", { cursor: "c-2", size: 20 })).toEqual({
    status: "ready", value: { rows: [{ primaryKey: "k-1", label: "Night cutoff", fields: {} }], total: 1 },
  });
  // The member, the datum, the author's input and the component's own page; no source, which the host gives.
  expect(sent).toEqual([{
    path: "/product-panels/read", service: "",
    body: { memberPath: [{ member: "list" }], dataName: "rows", inputs: { status: "pending" }, runtimeParams: { cursor: "c-2", size: 20 } },
  }]);
});

it("reads the trigger list through the frame member port", async () => {
  const read = vi.fn(async (_request: PanelMemberReadRequest) => ({
    status: "ready" as const, value: [triggerRecord],
  }));
  const data = frameMemberData(tasks, "tasks", instance(), () => ({}), read);
  expect(await data.read("rows", {})).toEqual({ status: "ready", value: [triggerRecord] });
  expect(read.mock.calls).toEqual([[{ memberPath: [{ member: "tasks" }], dataName: "rows", inputs: {} }]]);
});

it("resolves held skills in order through the owner using the bound agent target", async () => {
  const agentTarget = "ad4c9a59-bab6-4373-bfcf-198d3230e851";
  const active = { name: "active", namespace: { kind: "provider", provider: "workbench" } };
  const removed = { ...active, name: "removed" };
  const unavailable = { primaryKey: "removed", value: removed, label: "Removed", unavailable: { reason: "Unavailable skill" } };
  const available = { primaryKey: "active", value: active, label: "Active skill" };
  const values = [removed, active, removed];
  const read = vi.fn(async (_request: PanelMemberReadRequest) => ({
    status: "ready" as const, value: { options: [unavailable, available, unavailable] },
  }));
  const data = frameMemberData(skills, "skills", instance(), () => ({ agentTarget }), read);
  const resolved = await data.read("selected", { values });
  expect(resolved).toEqual({ status: "ready", value: { options: [unavailable, available, unavailable] } });
  expect(read.mock.calls).toEqual([[{
    memberPath: [{ member: "skills" }], dataName: "selected", inputs: { agentTarget }, runtimeParams: { values },
  }]]);
});
