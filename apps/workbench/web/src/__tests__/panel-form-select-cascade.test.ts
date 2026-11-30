import { afterEach, expect, it, vi } from "vitest";
import { createApp, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import ElementPlus from "element-plus";
import publicEn from "@ontomato/workbench-ui/locales/en";
import type { DirectPanelManifest } from "@ontomato/contracts/panel-manifest";
import type { DirectProjection } from "@ontomato/contracts/product-panels";
import type { ProductPanelReadResponse } from "@ontomato/contracts/panel-host";
import type { PanelFormField } from "@ontomato/contracts/panel-projection";
import { AGENT_DEFINITION } from "@ontomato/contracts/panel-client-requests";
import { mountDirectPanel } from "../../../../../packages/apps-sdk/src/panel/direct-mount";
import { directRun, noOperations } from "./panel-frame";

/*
 * A single select drawn as a cascade (the model and reasoning level of an agent or a task, 2026-11-30, after t3code's
 * model picker): the closed field reads "group · option"; pointing at a group shows its options beside it; choosing a
 * group keeps the list open on its options; a held value its owner marks unavailable stays shown as it is.
 */

const record = { domainId: "d", ownerId: "o", revision: 1, createdAt: "", updatedAt: "", editable: false, visibility: "domain" as const, description: "" };
const form: DirectProjection = {
  ...record, id: "agent-form", name: "Agent", componentId: "@ontomato/sdk:ObjectForm",
  inputs: { agent: { kind: "object", objectType: AGENT_DEFINITION }, values: { kind: "json" }, changedField: { kind: "scalar", type: "string" } },
  outputs: {}, config: {},
  data: { form: { source: { object: { input: "agent" } }, read: "form", params: { values: { input: "values" }, changedField: { input: "changedField" } } } },
  operations: { save: { operation: { kind: "PlatformOperation", id: `${AGENT_DEFINITION}.save` }, target: { input: "agent" } } },
};
const manifest: DirectPanelManifest = {
  state: { agent: { type: { kind: "object", objectType: AGENT_DEFINITION }, personal: false, deepLink: true, external: false } },
  members: { form: { target: { projectionId: form.id }, inputs: { agent: { state: "agent" } } } },
};
const choice = (value: { modelId: string | null; reasoningLevel?: string }, label: string, group?: string, disabledReason: string | null = null) => ({
  value, label, description: null, disabled: disabledReason !== null, disabledReason, ...(group && { groupPath: [group] }),
});
const options = [
  choice({ modelId: null }, "Default (omit)", "Follow domain default · flash"),
  choice({ modelId: null, reasoningLevel: "low" }, "Low", "Follow domain default · flash"),
  choice({ modelId: "flash" }, "Default (omit)", "flash"),
  choice({ modelId: "flash", reasoningLevel: "low" }, "Low", "flash"),
  choice({ modelId: "pro" }, "Default (omit)", "pro"),
  choice({ modelId: "pro", reasoningLevel: "high" }, "High", "pro"),
  choice({ modelId: "pro", reasoningLevel: "max" }, "Maximum", "pro"),
  choice({ modelId: "solo", reasoningLevel: "none" }, "Off", "solo"),
  choice({ modelId: "plain" }, "plain"),
  choice({ modelId: "gone" }, "gone (unavailable)", undefined, "This model is no longer configured."),
];
const field: PanelFormField = {
  path: "/modelSelection", label: "Model", required: false, readOnly: false, valueSchema: { type: "object" },
  control: { kind: "select", presentation: "cascade", options },
};
const save = { kind: "form.save", handlerRef: `${AGENT_DEFINITION}.save`, label: "Save", effect: "write", target: { source: "input", input: "agent" }, inputSchema: {}, resultSchema: {}, batch: false };

afterEach(() => {
  document.body.innerHTML = "";
});

function open(held: object) {
  const mount = mountDirectPanel({
    manifest,
    run: directRun({ pageKey: "agents", url: () => "/agents", label: () => "Agents", initial: { agent: { className: AGENT_DEFINITION, primaryKey: "a-1" } } }),
    messages: {}, locale: ref("en"), defaultLocale: "en",
    requests: { request: async () => Response.json({ projection: form }) },
    use: { applicationId: "app", useId: "agents" },
    expandPageComposer: noOperations.expandPageComposer, navigate: noOperations.navigate, nested: noOperations.nested,
    confirmOperation: noOperations.confirmOperation,
    read: async (request): Promise<ProductPanelReadResponse> => {
      if ("operations" in request) return { status: "ready", value: { save } as never };
      return { status: "ready", value: { fields: [field], values: { modelSelection: held }, errors: [], revision: 1,
        save: { method: "PUT", path: "/agents/:id", bodySchema: {} } } as never };
    },
  });
  const element = document.createElement("div");
  document.body.append(element);
  const app = createApp({ render: () => [mount.member("form")] });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: publicEn } })).use(ElementPlus).mount(element);
  return { mount, app, element };
}

const shown = (element: HTMLElement) => element.querySelector('[data-field="/modelSelection"] .sdk-form-cascade-value')?.textContent?.trim();
const trigger = (element: HTMLElement) => element.querySelector<HTMLButtonElement>('[data-field="/modelSelection"] .sdk-form-cascade-trigger')!;
const menu = () => [...document.querySelectorAll<HTMLElement>(".sdk-form-cascade-menu")].at(-1);
const column = (index: number) => menu()?.querySelectorAll<HTMLElement>(".sdk-form-cascade-column")[index];
const item = (index: number, label: string) => [...(column(index)?.querySelectorAll<HTMLButtonElement>(".sdk-form-cascade-item") ?? [])]
  .find(button => button.querySelector(".sdk-form-cascade-label")?.textContent?.trim() === label);
// The list is only drawn while open.
const popperShown = () => {
  const popper = menu()?.closest<HTMLElement>(".el-popper");
  return popper !== undefined && popper !== null && popper.style.display !== "none" && popper.getAttribute("aria-hidden") !== "true";
};

it("shows the held choice as group · option, opens on its group, and keeps the list open on a chosen group's options", async () => {
  const { mount, app, element } = open({ modelId: "flash", reasoningLevel: "low" });
  await vi.waitFor(() => expect(shown(element)).toBe("flash · Low"));

  trigger(element).click();
  // The held group is open first, with its held option marked.
  await vi.waitFor(() => expect(item(1, "Low")?.getAttribute("aria-selected")).toBe("true"));
  expect([...column(0)!.querySelectorAll(".sdk-form-cascade-label")].map(label => label.textContent?.trim()))
    .toEqual(["Follow domain default · flash", "flash", "pro", "solo", "plain", "gone (unavailable)"]);
  expect([...column(1)!.querySelectorAll(".sdk-form-cascade-label")].map(label => label.textContent?.trim())).toEqual(["Default (omit)", "Low"]);
  expect(item(0, "gone (unavailable)")!.disabled).toBe(true);

  // Pointing at a group shows only that group's own options.
  item(0, "pro")!.dispatchEvent(new MouseEvent("mouseenter"));
  await nextTick();
  expect([...column(1)!.querySelectorAll(".sdk-form-cascade-label")].map(label => label.textContent?.trim()))
    .toEqual(["Default (omit)", "High", "Maximum"]);

  // Choosing a group writes nothing yet, keeps the list open, and moves to its options.
  item(0, "pro")!.click();
  await vi.waitFor(() => expect(column(1)!.contains(document.activeElement)).toBe(true));
  expect(popperShown()).toBe(true);
  expect(shown(element)).toBe("flash · Low");

  item(1, "Maximum")!.click();
  await vi.waitFor(() => expect(shown(element)).toBe("pro · Maximum"));
  await vi.waitFor(() => expect(popperShown()).toBe(false));
  app.unmount();
  mount.dispose();
});

it("chooses a group with a single option, and an ungrouped option, at once", async () => {
  const { mount, app, element } = open({ modelId: null });
  await vi.waitFor(() => expect(shown(element)).toBe("Follow domain default · flash · Default (omit)"));
  trigger(element).click();
  await vi.waitFor(() => expect(item(0, "solo")).toBeDefined());
  item(0, "solo")!.click();
  await vi.waitFor(() => expect(shown(element)).toBe("solo · Off"));

  trigger(element).click();
  await vi.waitFor(() => expect(item(0, "plain")).toBeDefined());
  item(0, "plain")!.click();
  await vi.waitFor(() => expect(shown(element)).toBe("plain"));
  app.unmount();
  mount.dispose();
});

it("keeps showing a held value its owner lists as unavailable", async () => {
  const { mount, app, element } = open({ modelId: "gone" });
  await vi.waitFor(() => expect(shown(element)).toBe("gone (unavailable)"));
  expect(trigger(element).title).toBe("This model is no longer configured.");
  expect(element.querySelector('[data-field="/modelSelection"] .sdk-form-cascade-value')!.classList.contains("is-unavailable")).toBe(true);
  app.unmount();
  mount.dispose();
});
