import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { compileStyle, parse } from "vue/compiler-sfc";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { h } from "vue";
import PageHeader from "../../../apps-sdk/src/base/PageHeader.vue";
import { panelContextKey } from "../../../apps-sdk/src/panel/context";
import { workbenchI18n } from "../i18n";

enableAutoUnmount(afterEach);

let componentStyleEl: HTMLStyleElement | null = null;

beforeAll(() => {
  const filename = resolve(__dirname, "../../../apps-sdk/src/base/PageHeader.vue");
  const source = readFileSync(filename, "utf8");
  const { descriptor } = parse(source, { filename });
  const scopeId = (PageHeader as { __scopeId?: string }).__scopeId ?? "";
  const css = descriptor.styles
    .map(block => compileStyle({
      source: block.content,
      filename,
      id: scopeId,
      scoped: Boolean(block.scoped && scopeId),
    }).code)
    .join("\n");
  componentStyleEl = document.createElement("style");
  componentStyleEl.textContent = css;
  document.head.appendChild(componentStyleEl);
});

afterAll(() => {
  componentStyleEl?.remove();
  componentStyleEl = null;
});

function header(nested: boolean, slots: Record<string, () => ReturnType<typeof h>> = {}, attachTo?: HTMLElement) {
  return mount(PageHeader, {
    props: { title: "Record", description: "Details", backLabel: "Back", density: "bar" },
    slots: { leading: () => h("span", { "data-test": "leading" }), ...slots },
    global: { plugins: [workbenchI18n()], provide: { [panelContextKey]: { instance: { nested } } } },
    ...(attachTo ? { attachTo } : {}),
  });
}

it("keeps the full heading and back action for the entry panel", async () => {
  const page = header(false);
  expect(page.find("h1").exists()).toBe(true);
  expect(page.find("p").exists()).toBe(true);
  expect(page.find('[data-test="leading"]').exists()).toBe(true);
  await page.get("button").trigger("click");
  expect(page.emitted("back")).toBeDefined();
});

it("hides a nested header with no actions so it takes no space", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    const page = header(true, {}, host);
    expect(page.classes()).toContain("nested");
    expect(getComputedStyle(page.element as HTMLElement).display).toBe("none");
    expect(getComputedStyle(page.get(".sdk-page-header-text").element as HTMLElement).display).toBe("none");
  } finally {
    host.remove();
  }
});

it.each(["actions", "default", "draft"])("renders the nested %s slot while hiding the page heading", slot => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    const page = header(true, { [slot]: () => h("button", { "data-test": "action" }) }, host);
    expect(page.find('[data-test="action"]').exists()).toBe(true);
    expect(getComputedStyle(page.element as HTMLElement).display).not.toBe("none");
    expect(getComputedStyle(page.get(".sdk-page-header-text").element as HTMLElement).display).toBe("none");
  } finally {
    host.remove();
  }
});

it("keeps nested #title slot content mounted while hidden by default", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    const page = header(
      true,
      { title: () => h("span", { "data-test": "projected-title" }, "Agent Alpha") },
      host,
    );
    expect(page.find('[data-test="projected-title"]').exists()).toBe(true);
    expect(page.get('[data-test="projected-title"]').text()).toBe("Agent Alpha");
    expect(getComputedStyle(page.element as HTMLElement).display).toBe("none");
    expect(getComputedStyle(page.get(".sdk-page-header-text").element as HTMLElement).display).toBe("none");
  } finally {
    host.remove();
  }
});

it("reveals a nested heading and #title when the panel placing PageHeader styles the published parts", async () => {
  const host = document.createElement("div");
  host.className = "nested-panel-root";
  const style = document.createElement("style");
  style.textContent = `
    .nested-panel-root .sdk-page-header.nested,
    .nested-panel-root .sdk-page-header.nested .sdk-page-header-text {
      display: flex;
    }
  `;
  document.head.appendChild(style);
  document.body.appendChild(host);
  try {
    const page = header(
      true,
      { title: () => h("span", { "data-test": "projected-title" }, "Agent Alpha") },
      host,
    );
    expect(getComputedStyle(page.element as HTMLElement).display).toBe("flex");
    expect(getComputedStyle(page.get(".sdk-page-header-text").element as HTMLElement).display).toBe("flex");
    await page.get(".sdk-page-header-back").trigger("click");
    expect(page.emitted("back")).toBeDefined();
  } finally {
    style.remove();
    host.remove();
  }
});
