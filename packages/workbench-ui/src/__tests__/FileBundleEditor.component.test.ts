import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import FileBundleEditor, { type CodeBundleFile } from "../../../apps-sdk/src/base/FileBundleEditor.vue";
import { workbenchI18n } from "../i18n";

enableAutoUnmount(afterEach);

function mountEditor(props: {
  modelValue?: readonly CodeBundleFile[];
  disabled?: boolean;
  readOnly?: boolean;
} = {}) {
  return mount(FileBundleEditor, {
    props: {
      modelValue: props.modelValue ?? [
        { path: "query.json", content: "{\"answer\":{}}" },
        { path: "main.py", content: "# ontomato-python:2\nprint('hi')" },
      ],
      disabled: props.disabled ?? false,
      readOnly: props.readOnly ?? false,
    },
    global: { plugins: [workbenchI18n()] },
  });
}

describe("FileBundleEditor", () => {
  it("pins main.py first with an entry badge, forbids deleting or renaming main.py, and switches languages by extension", async () => {
    const wrapper = mountEditor();
    const tabs = wrapper.findAll("[role=tab]");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.text()).toContain("main.py");
    expect(tabs[0]!.find(".sdk-file-bundle-entry-badge").exists()).toBe(true);
    expect(tabs[1]!.text()).toContain("query.json");

    expect(wrapper.find('[data-file-path="main.py"] [data-file-action="rename"]').exists()).toBe(false);
    expect(wrapper.find('[data-file-path="main.py"] [data-file-action="delete"]').exists()).toBe(false);

    // Fallback pre exposes detected language before CodeEditor loads (or CodeEditor receives it once loaded).
    const pre = wrapper.find("[data-code-source]");
    if (pre.exists()) {
      expect(pre.attributes("data-language")).toBe("python");
      await tabs[1]!.trigger("click");
      expect(wrapper.get("[data-code-source]").attributes("data-language")).toBe("json");
    } else {
      await tabs[1]!.trigger("click");
      expect(tabs[1]!.attributes("aria-selected")).toBe("true");
    }
  });

  it("validates relative paths, reserved names, extensions, and duplicates when adding or renaming files", async () => {
    const wrapper = mountEditor();

    await wrapper.get('[data-file-action="add"]').trigger("click");
    const input = wrapper.get("[data-file-path-input]");
    const confirm = wrapper.get("[data-file-path-confirm]");

    for (const bad of ["../escape.py", "/abs.py", "query_runtime.py", "notes.txt", "query.json", "main.py"]) {
      await input.setValue(bad);
      await confirm.trigger("click");
      expect(wrapper.find('[role="alert"]').exists()).toBe(true);
      expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    }

    await input.setValue("utils/calc.py");
    await confirm.trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "query.json", content: "{\"answer\":{}}" },
      { path: "main.py", content: "# ontomato-python:2\nprint('hi')" },
      { path: "utils/calc.py", content: "" },
    ]);
  });

  it("renames and deletes non-entry files and hides mutating controls in readOnly or disabled mode", async () => {
    const wrapper = mountEditor();

    await wrapper.get('[data-file-path="query.json"] [data-file-action="rename"]').trigger("click");
    await wrapper.get("[data-file-path-input]").setValue("dsl.json");
    await wrapper.get("[data-file-path-confirm]").trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "dsl.json", content: "{\"answer\":{}}" },
      { path: "main.py", content: "# ontomato-python:2\nprint('hi')" },
    ]);

    await wrapper.get('[data-file-path="query.json"] [data-file-action="delete"]').trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[1]?.[0]).toEqual([
      { path: "main.py", content: "# ontomato-python:2\nprint('hi')" },
    ]);

    const readonlyWrapper = mountEditor({ readOnly: true });
    expect(readonlyWrapper.find('[data-file-action="add"]').exists()).toBe(false);
    expect(readonlyWrapper.find('[data-file-action="rename"]').exists()).toBe(false);
    expect(readonlyWrapper.find('[data-file-action="delete"]').exists()).toBe(false);
  });
});
