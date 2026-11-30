import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { ElOption } from "element-plus/es/components/select/index";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { PanelFormField, PanelFormValues } from "@ontomato/contracts/panel-projection";
import FormFieldControl from "../../../apps-sdk/src/base/FormFieldControl.vue";
import { formControlsKey, type FormControls } from "../../../apps-sdk/src/base/form-controls";
import { withValueAt, withoutValueAt } from "../../../apps-sdk/src/panel/form-values";
import { t, workbenchI18n } from "../i18n";

enableAutoUnmount(afterEach);

const open = { value: 1, label: "Read", description: "Inspect reports", disabled: false, disabledReason: null };
const locked = { ...open, value: 2, label: "Write", disabled: true, disabledReason: "Managed centrally" };
const audit = { ...open, value: "audit-trail", label: "Audit", description: "Inspect events", badge: "GET" };

function draw(control: PanelFormField["control"], initial: RuntimeJsonValue) {
  const values = ref<PanelFormValues>({ field: initial });
  const field = { path: "/field", label: "Field", required: false, readOnly: false, valueSchema: {}, control };
  const controls: FormControls = {
    formSlot: "form", values, prunedValues: values, errors: ref({}), changed: ref(new Set()),
    busy: ref(false), layout: ref("stacked"), hasDefaults: ref(false), sharedReadOnlyReasons: ref(new Set()),
    isTopLevel: () => true, hasInvalid: () => false, invalidText: () => undefined,
    set: (path, next) => { values.value = withValueAt(values.value, path, next); },
    remove: (path) => { values.value = withoutValueAt(values.value, path); },
    reorder: () => { throw new Error("Unexpected reorder"); },
    invalid: () => { throw new Error("Unexpected invalid text"); },
    resolveFieldSlot: () => undefined,
  };
  const wrapper = mount(FormFieldControl, {
    props: { field, path: field.path },
    attachTo: document.body,
    global: { plugins: [workbenchI18n()], provide: { [formControlsKey as symbol]: controls } },
  });
  return { wrapper, values };
}

const button = (wrapper: VueWrapper, label: string) => wrapper.findAll("button").find(item => item.text() === label)!;
const removeButton = (wrapper: VueWrapper, label: string) =>
  wrapper.findAll("button[aria-label]").find(item => item.attributes("aria-label") === t("platform.formRemoveChoice", { label }))!;

describe("owner form choice controls", () => {
  it("searches checklist metadata, scopes bulk edits to matches, and retains unavailable choices through presets", async () => {
    const { wrapper, values } = draw({
      kind: "select", multiple: true, presentation: "checklist", options: [open, locked, audit],
      presets: [{ label: "Reader preset", values: [1, 2] }],
    }, [1, 2, "legacy"]);
    expect(wrapper.text()).toContain(locked.disabledReason);
    const search = wrapper.get("input[type=text]");
    for (const query of ["Audit", "events", "GET", "audit-trail"]) {
      await search.setValue(query);
      expect(wrapper.findAll("input[type=checkbox]")).toHaveLength(1);
      expect(wrapper.get("input[type=checkbox]").element.closest("label")?.textContent).toContain(audit.label);
    }
    await button(wrapper, t("platform.formSelectFiltered")).trigger("click");
    expect(values.value.field).toEqual([1, 2, "legacy", audit.value]);
    await button(wrapper, t("platform.formClearFiltered")).trigger("click");
    expect(values.value.field).toEqual([1, 2, "legacy"]);
    await removeButton(wrapper, "legacy").trigger("click");
    await search.setValue("");
    const blockedChoice = wrapper.findAll("label").find(label => label.text().includes(locked.label))!;
    await blockedChoice.get("input").setValue(false);
    expect(values.value.field).toEqual([1]);
    expect(blockedChoice.get("input").element.disabled).toBe(true);
    await button(wrapper, "Reader preset").trigger("click");
    expect(values.value.field).toEqual([1]);
  });

  it("shows nested groups open and toggles only each group's available leaves", async () => {
    const { wrapper, values } = draw({
      kind: "select", multiple: true, presentation: "tree",
      options: [
        { ...open, groupPath: ["API", "Reports"] }, { ...locked, groupPath: ["API", "Reports"] },
        { ...audit, groupPath: ["API"] },
      ],
      presets: [{ label: "Audit preset", values: [audit.value] }],
    }, [1, 2, 99]);
    const parent = wrapper.get<HTMLInputElement>('input[aria-label="API"]');
    expect(wrapper.findAll("details").map(item => item.element.open)).toEqual([true, true]);
    expect(parent.element.indeterminate).toBe(true);
    await parent.setValue(true);
    expect(values.value.field).toEqual([1, 2, 99, audit.value]);
    expect(parent.element.indeterminate).toBe(false);
    await parent.setValue(false);
    expect(values.value.field).toEqual([2, 99]);
    await button(wrapper, "Audit preset").trigger("click");
    expect(values.value.field).toEqual([2, 99, audit.value]);
    await removeButton(wrapper, "99").trigger("click");
    expect(values.value.field).toEqual([2, audit.value]);
  });

  it.each(["checklist", "tree"] as const)("admits a custom %s choice only when creation is enabled", async (presentation) => {
    const control = { kind: "select" as const, presentation, multiple: true, options: [open, { ...locked, value: "locked" }] };
    const closed = draw(control, []);
    const label = t("platform.formCreateOption");
    expect(closed.wrapper.findAll("input").some(input => input.attributes("aria-label") === label)).toBe(false);
    const { wrapper, values } = draw({ ...control, allowCreate: true }, []);
    const field = wrapper.get(`input[aria-label="${label}"]`);
    await field.setValue("locked");
    expect(button(wrapper, t("platform.formAdd")).element.disabled).toBe(true);
    await field.setValue("custom");
    await button(wrapper, t("platform.formAdd")).trigger("click");
    expect(values.value.field).toEqual(["custom"]);
  });

  it.each(["obsolete", 99, { id: "obsolete" }])("preserves an unavailable dropdown choice %j when adding one, and removes it explicitly", async (held) => {
    const option = typeof held === "object" ? { ...open, value: { id: "active" } } : open;
    const { wrapper, values } = draw({ kind: "select", multiple: true, options: [option] }, [held]);
    const label = typeof held === "object" ? JSON.stringify(held) : String(held);
    expect(wrapper.text()).toContain(t("platform.formOptionNoLonger"));
    await wrapper.getComponent(ElOption).trigger("click");
    expect(values.value.field).toEqual([held, option.value]);
    await removeButton(wrapper, label).trigger("click");
    expect(values.value.field).toEqual([option.value]);
  });

  it("clears an unavailable scalar single selection on request", async () => {
    const { wrapper, values } = draw({ kind: "select", options: [open] }, "obsolete");
    await removeButton(wrapper, "obsolete").trigger("click");
    expect(values.value).not.toHaveProperty("field");
  });

  it("sets one matrix row or all editable rows while preserving disabled and historical rows", async () => {
    const row = { key: "reports", label: "Reports", badge: "API", description: "Report access", disabled: false, disabledReason: null };
    const { wrapper, values } = draw({
      kind: "choice-matrix", options: [open, locked, audit],
      rows: [row, { ...row, key: "other", label: "Other" }, { ...row, key: "managed", label: "Managed", disabled: true, disabledReason: "Managed row" }],
    }, { managed: 2, retired: 1 });
    expect(wrapper.get("fieldset[disabled]").text()).toContain("Managed row");
    expect(button(wrapper, t("platform.formMatrixSetAll", { label: locked.label })).element.disabled).toBe(true);
    await wrapper.get("fieldset").get('input[type=radio]').setValue(true);
    expect(values.value.field).toEqual({ reports: 1, managed: 2, retired: 1 });
    await button(wrapper, t("platform.formMatrixSetAll", { label: audit.label })).trigger("click");
    expect(values.value.field).toEqual({ reports: audit.value, other: audit.value, managed: 2, retired: 1 });
    await removeButton(wrapper, "retired: 1").trigger("click");
    expect(values.value.field).toEqual({ reports: audit.value, other: audit.value, managed: 2 });
  });
});

describe("owner form text variables", () => {
  it.each([false, true])("replaces the focused selection, restores the caret and appends when unfocused (multiline=%s)", async (multiline) => {
    const token = "{{actor}}";
    const { wrapper, values } = draw({
      kind: "text", multiline, variables: [
        { label: "Context", items: [{ label: "Actor", value: token, badge: "Single" }] },
        { label: "Inputs", emptyHint: "Add an input first", items: [] },
      ],
    }, "say NAME now");
    const editor = wrapper.get<HTMLInputElement | HTMLTextAreaElement>(multiline ? "textarea" : "input");
    const insert = wrapper.get<HTMLButtonElement>("fieldset button");
    expect(wrapper.text()).toContain("Add an input first");
    expect(insert.get("code").text()).toBe(token);
    editor.element.focus();
    editor.element.setSelectionRange(4, 8);
    await insert.trigger("mousedown");
    await insert.trigger("click");
    await nextTick();
    expect(values.value.field).toBe(`say ${token} now`);
    expect(document.activeElement).toBe(editor.element);
    expect(editor.element.selectionStart).toBe(4 + token.length);
    expect(editor.element.selectionEnd).toBe(4 + token.length);
    editor.element.blur();
    await insert.trigger("click");
    expect(values.value.field).toBe(`say ${token} now${token}`);
    await wrapper.setProps({ disabled: true });
    expect(insert.element.disabled).toBe(true);
  });

  it("supports collapsible toggle (collapsed by default) and three-column row layout", async () => {
    const token = "${user.loginCode}";
    const { wrapper, values } = draw({
      kind: "text",
      multiline: true,
      variablesCollapsible: true,
      variablesPresentation: "rows",
      variables: [
        { label: "Account fields", items: [{ label: "Login code", value: token, badge: "string" }] },
      ],
    }, "dept = ");
    const toggle = wrapper.get<HTMLButtonElement>(".sdk-form-variables-toggle");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(wrapper.find(".sdk-form-variable-row").exists()).toBe(false);
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    const row = wrapper.get<HTMLButtonElement>(".sdk-form-variable-row");
    expect(row.text()).toContain("Login code");
    expect(row.text()).toContain("string");
    expect(row.get("code").text()).toBe(token);
    await row.trigger("click");
    expect(values.value.field).toBe(`dept = ${token}`);
  });
});

describe("group E pack 1 form control enhancements", () => {
  it("renders checkbox presentation for lightweight multi-select and passes filterable/clearable/collapseTags on dropdown", async () => {
    const { wrapper, values } = draw({
      kind: "select",
      multiple: true,
      presentation: "checkbox",
      options: [open, audit, locked],
    }, [2]);
    expect(wrapper.find(".sdk-form-select-checkbox-group").exists()).toBe(true);
    expect(wrapper.find(".sdk-form-select-checkbox-help").exists()).toBe(true);
    const checkboxes = wrapper.findAll('input[type="checkbox"]');
    await checkboxes[0]!.setValue(true);
    expect(values.value.field).toEqual([2, 1]);

    const dropdown = draw({
      kind: "select",
      multiple: true,
      filterable: true,
      clearable: true,
      collapseTags: true,
      options: [open, audit],
    }, [1, "audit-trail"]);
    const selectCmp = dropdown.wrapper.findComponent({ name: "ElSelect" });
    expect(selectCmp.props("filterable")).toBe(true);
    expect(selectCmp.props("clearable")).toBe(true);
    expect(selectCmp.props("collapseTags")).toBe(true);
    expect(selectCmp.props("collapseTagsTooltip")).toBe(true);
  });

  it("distinguishes select-all from select-filtered and renders method pills and tree code tags", async () => {
    const { wrapper, values } = draw({
      kind: "select",
      multiple: true,
      presentation: "checklist",
      options: [open, audit],
    }, []);
    expect(wrapper.find(".sdk-form-select-tree.is-root-box").exists()).toBe(true);
    expect(wrapper.get(".sdk-form-option-method-pill").text()).toBe("GET");
    await button(wrapper, t("platform.formSelectAll")).trigger("click");
    expect(values.value.field).toEqual([1, "audit-trail"]);
    await button(wrapper, t("platform.formClearAll")).trigger("click");
    expect(values.value.field).toEqual([]);

    const tree = draw({
      kind: "select",
      multiple: true,
      presentation: "tree",
      options: [{ ...audit, groupPath: ["System"] }],
    }, []);
    expect(tree.wrapper.get(".sdk-form-option-code-tag").text()).toBe("GET");
  });

  it("renders choice-matrix table presentation with radio buttons and indented child rows", async () => {
    const { wrapper, values } = draw({
      kind: "choice-matrix",
      presentation: "table",
      rowHeader: "Column",
      choiceHeader: "Access",
      options: [open, audit],
      rows: [
        { key: "sales", label: "Sales", disabled: false, disabledReason: null },
        { key: "sales.sum", label: "Metric · Sum", indent: true, disabled: false, disabledReason: null },
      ],
    }, { sales: 1 });
    expect(wrapper.find(".sdk-form-matrix-table").exists()).toBe(true);
    expect(wrapper.findAll("thead th").map(th => th.text())).toEqual(["Column", "Access"]);
    expect(wrapper.get('tr[data-row-key="sales.sum"]').classes()).toContain("is-indented");
    const radioButtons = wrapper.get('tr[data-row-key="sales.sum"]').findAll('input[type="radio"]');
    await radioButtons[1]!.setValue(true);
    expect(values.value.field).toEqual({ sales: 1, "sales.sum": "audit-trail" });
  });

  it("renders numbered multi-column object-array cards and shaded multi-column object panels", () => {
    const { wrapper } = draw({
      kind: "object-array",
      columns: 4,
      numbered: true,
      reorderable: false,
      itemFields: [
        { path: "/name", label: "Name", required: false, readOnly: false, valueSchema: {}, control: { kind: "text" } },
        {
          path: "/policy", label: "Policy", required: false, readOnly: false, valueSchema: {}, fullWidth: true,
          control: {
            kind: "object",
            columns: 3,
            presentation: "panel",
            fields: [
              { path: "/mode", label: "Mode", required: false, readOnly: false, valueSchema: {}, control: { kind: "text" } },
            ],
          },
        },
      ],
    }, [{ name: "Step A", policy: { mode: "manual" } }]);
    expect(wrapper.get(".sdk-form-row-index").text()).toBe("#1");
    expect(wrapper.get(".sdk-form-row-fields").classes()).toContain("is-multi-col");
    expect(wrapper.get(".sdk-form-object").classes()).toContain("is-panel");
    expect(wrapper.get(".sdk-form-object").classes()).toContain("is-multi-col");
  });

  it("wraps multi-column inline object-arrays cleanly without squeezing select columns, keeps 2-column inline rows single-line, and keeps plain single-select options single-line", () => {
    const plainTypeOptions = [
      { value: "TYPE_STRING", label: "字符串", description: null, disabled: false, disabledReason: null },
      { value: "TYPE_STRING_ARRAY", label: "字符串数组", description: null, disabled: false, disabledReason: null },
      { value: "TYPE_FILE", label: "文件", description: null, disabled: false, disabledReason: null },
    ];
    const { wrapper } = draw({
      kind: "object-array",
      presentation: "inline",
      itemFields: [
        { path: "/name", label: "Name", required: false, readOnly: false, valueSchema: {}, control: { kind: "text" } },
        { path: "/type", label: "Type", required: false, readOnly: false, valueSchema: {}, control: { kind: "select", options: plainTypeOptions } },
        { path: "/description", label: "Description", required: false, readOnly: false, valueSchema: {}, control: { kind: "text" } },
        { path: "/sample", label: "Sample", required: false, readOnly: false, valueSchema: {}, control: { kind: "text" } },
        { path: "/classNames", label: "Classes", required: false, readOnly: false, valueSchema: {}, control: { kind: "string-array" } },
      ],
    }, [{ name: "doc", type: "TYPE_FILE", description: "", sample: "", classNames: [] }]);

    const row = wrapper.get(".sdk-form-inline-row");
    expect(row.classes()).toContain("is-multi-col");
    expect(row.classes()).toContain("has-remove");
    expect(row.attributes("style")).toContain(
      "--sdk-inline-template: minmax(0, 1fr) minmax(120px, 1.15fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)",
    );
    expect(row.find(".sdk-form-inline-row-fields").exists()).toBe(true);
    expect(row.get('[data-field="/field/0/classNames"]').classes()).toContain("is-inline-wide");
    expect(row.get('[data-field="/field/0/name"]').classes()).not.toContain("is-inline-wide");

    const pair = draw({
      kind: "object-array",
      presentation: "inline",
      itemFields: [
        { path: "/name", label: "Header", required: true, readOnly: false, valueSchema: {}, control: { kind: "text" } },
        { path: "/value", label: "Value", required: false, readOnly: false, valueSchema: {}, control: { kind: "text" } },
      ],
    }, [{ name: "Authorization", value: "Bearer x" }]);
    const pairRow = pair.wrapper.get(".sdk-form-inline-row");
    expect(pairRow.classes()).not.toContain("is-multi-col");
    expect(pairRow.classes()).toContain("has-remove");

    const selectCmp = wrapper.getComponent({ name: "ElSelect" });
    expect(selectCmp.props("fitInputWidth")).toBe(false);
    const options = wrapper.findAllComponents(ElOption);
    expect(options).toHaveLength(3);
    for (const option of options) {
      expect(option.classes()).toContain("sdk-form-select-option-single");
      expect(option.classes()).not.toContain("sdk-form-select-option-wrap");
      expect(option.find(".sdk-form-select-option-single-label").exists()).toBe(true);
    }

    const multi = draw({ kind: "select", multiple: true, options: plainTypeOptions }, ["TYPE_STRING"]);
    expect(multi.wrapper.getComponent({ name: "ElSelect" }).props("fitInputWidth")).toBe(true);
    for (const option of multi.wrapper.findAllComponents(ElOption)) {
      expect(option.classes()).toContain("sdk-form-select-option-wrap");
      expect(option.find(".sdk-form-select-option-label").exists()).toBe(true);
    }
  });
});

describe("owner form number placeholder", () => {
  it.each(["input", "stepper"] as const)("renders placeholder and keeps cleared draft null for %s number control", async (presentation) => {
    const placeholder = "262144 (default)";
    const { wrapper, values } = draw({ kind: "number", presentation, placeholder }, 1024);
    const input = wrapper.get<HTMLInputElement>("input");
    expect(input.attributes("placeholder")).toBe(placeholder);
    await input.setValue("");
    await input.trigger("change");
    expect(values.value.field).toBeNull();
    expect(input.attributes("placeholder")).toBe(placeholder);
  });
});

describe("owner form code-files control", () => {
  it("renders FileBundleEditor with entry file pinned first and writes file additions to the form", async () => {
    const { wrapper, values } = draw({ kind: "code-files" }, [
      { path: "query.json", content: "{\"answer\":{}}" },
      { path: "main.py", content: "# ontomato-python:2\nprint(1)" },
    ]);
    const tabs = wrapper.findAll("[role=tab]");
    expect(tabs.map((tab) => tab.text())).toEqual([
      expect.stringContaining("main.py"),
      expect.stringContaining("query.json"),
    ]);
    expect(wrapper.find('[data-file-path="main.py"] [data-file-action="delete"]').exists()).toBe(false);
    expect(wrapper.find('[data-file-path="query.json"] [data-file-action="delete"]').exists()).toBe(true);

    await wrapper.get('[data-file-action="add"]').trigger("click");
    await wrapper.get("[data-file-path-input]").setValue("helpers.py");
    await wrapper.get("[data-file-path-confirm]").trigger("click");
    expect(values.value.field).toEqual([
      { path: "query.json", content: "{\"answer\":{}}" },
      { path: "main.py", content: "# ontomato-python:2\nprint(1)" },
      { path: "helpers.py", content: "" },
    ]);
  });
});
