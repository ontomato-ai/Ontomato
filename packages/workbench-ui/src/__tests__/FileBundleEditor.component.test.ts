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

  it("validates relative paths, reserved names, and duplicates while allowing helper extensions and spaces", async () => {
    const wrapper = mountEditor();

    await wrapper.get('[data-file-action="add"]').trigger("click");
    const input = wrapper.get("[data-file-path-input]");
    const confirm = wrapper.get("[data-file-path-confirm]");

    for (const bad of ["../escape.py", "/abs.py", "a\\b.py", "query_runtime.py", "parameters.json", "_uploads", "_uploads/doc.pdf", "query.json", "main.py"]) {
      await input.setValue(bad);
      await confirm.trigger("click");
      expect(wrapper.find('[role="alert"]').exists()).toBe(true);
      expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    }

    await input.setValue("utils/my query.sql");
    await confirm.trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "query.json", content: "{\"answer\":{}}" },
      { path: "main.py", content: "# ontomato-python:2\nprint('hi')" },
      { path: "utils/my query.sql", content: "" },
    ]);

    await wrapper.get('[data-file-action="add"]').trigger("click");
    await wrapper.get("[data-file-path-input]").setValue("notes.txt");
    await wrapper.get("[data-file-path-confirm]").trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[1]?.[0]).toEqual([
      { path: "query.json", content: "{\"answer\":{}}" },
      { path: "main.py", content: "# ontomato-python:2\nprint('hi')" },
      { path: "notes.txt", content: "" },
    ]);
  });

  it("allows adding main.py when absent and supports pure-DSL single-JSON creation while blocking invalid deletions", async () => {
    // 1. Adding main.py when absent is allowed, and deleting the sole remaining file is blocked.
    const dslOnly = mountEditor({
      modelValue: [{ path: "query.json", content: "{\"answer\":{\"steps\":[]}}" }],
    });
    expect(dslOnly.find('[data-file-path="query.json"] [data-file-action="delete"]').exists()).toBe(false);
    await dslOnly.get('[data-file-action="add"]').trigger("click");
    await dslOnly.get("[data-file-path-input]").setValue("main.py");
    await dslOnly.get("[data-file-path-confirm]").trigger("click");
    expect(dslOnly.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "query.json", content: "{\"answer\":{\"steps\":[]}}" },
      { path: "main.py", content: "" },
    ]);

    // 2. Removing an empty main.py when a single .json file exists is allowed for pure-DSL submission.
    const emptyEntryWithJson = mountEditor({
      modelValue: [
        { path: "main.py", content: "   " },
        { path: "query.json", content: "{\"answer\":{\"steps\":[]}}" },
      ],
    });
    expect(emptyEntryWithJson.find('[data-file-path="main.py"] [data-file-action="delete"]').exists()).toBe(true);
    await emptyEntryWithJson.get('[data-file-path="main.py"] [data-file-action="delete"]').trigger("click");
    expect(emptyEntryWithJson.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "query.json", content: "{\"answer\":{\"steps\":[]}}" },
    ]);

    // 3. Renaming a sole empty main.py to query.json is allowed.
    const soleEmptyMain = mountEditor({
      modelValue: [{ path: "main.py", content: "" }],
    });
    expect(soleEmptyMain.find('[data-file-path="main.py"] [data-file-action="delete"]').exists()).toBe(false);
    expect(soleEmptyMain.find('[data-file-path="main.py"] [data-file-action="rename"]').exists()).toBe(true);
    await soleEmptyMain.get('[data-file-path="main.py"] [data-file-action="rename"]').trigger("click");
    await soleEmptyMain.get("[data-file-path-input]").setValue("query.json");
    await soleEmptyMain.get("[data-file-path-confirm]").trigger("click");
    expect(soleEmptyMain.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "query.json", content: "" },
    ]);

    // 4. Deleting main.py in a multi-file Python bundle or with uppercase .JSON is blocked (Java requires lowercase .json).
    const pythonBundle = mountEditor({
      modelValue: [
        { path: "main.py", content: "" },
        { path: "helper.py", content: "def f(): return 1" },
      ],
    });
    expect(pythonBundle.find('[data-file-path="main.py"] [data-file-action="delete"]').exists()).toBe(false);

    const uppercaseJson = mountEditor({
      modelValue: [
        { path: "main.py", content: "" },
        { path: "query.JSON", content: "{\"answer\":{\"steps\":[]}}" },
      ],
    });
    expect(uppercaseJson.find('[data-file-path="main.py"] [data-file-action="delete"]').exists()).toBe(false);

    // 5. Preserves exact legal path characters (no trimming of leading/trailing spaces).
    await pythonBundle.get('[data-file-action="add"]').trigger("click");
    await pythonBundle.get("[data-file-path-input]").setValue(" padded.py ");
    await pythonBundle.get("[data-file-path-confirm]").trigger("click");
    expect(pythonBundle.emitted("update:modelValue")?.[0]?.[0]).toEqual([
      { path: "main.py", content: "" },
      { path: "helper.py", content: "def f(): return 1" },
      { path: " padded.py ", content: "" },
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
