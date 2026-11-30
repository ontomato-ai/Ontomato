import { computed, nextTick, shallowRef } from "vue";
import { afterEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import type { AnnotatedCode as AnnotatedCodePayload } from "@ontomato/contracts/annotated-code";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { DirectProjection } from "@ontomato/contracts/product-panels";
import AnnotatedCode from "../../../apps-sdk/src/base/AnnotatedCode.vue";
import { panelContextKey, type PanelContext } from "../../../apps-sdk/src/panel/context";
import type { MemberDataState } from "../../../apps-sdk/src/panel/direct";
import { panelMemberKey, type PanelMemberContext } from "../../../apps-sdk/src/panel/member";
import { workbenchI18n } from "../i18n";

enableAutoUnmount(afterEach);

function mountAnnotatedCode(options: {
  datum: AnnotatedCodePayload;
  inputs?: Record<string, RuntimeJsonValue>;
  props?: Record<string, unknown>;
}) {
  const activeSegmentRef = shallowRef<RuntimeJsonValue | null>(null);
  const inputsRef = shallowRef<Record<string, RuntimeJsonValue>>(options.inputs ?? {});
  const dataState = shallowRef<MemberDataState>({
    status: "ready",
    value: options.datum as unknown as RuntimeJsonValue,
  });

  const projection = {
    id: "proj-annotated",
    componentId: "@ontomato/sdk:AnnotatedCode",
    data: {
      content: {
        source: { type: { kind: "PlatformObjectType", id: "platform:Function" } },
        read: "annotatedExplanation",
        params: {},
      },
    },
    inputs: {},
    outputs: { activeSegmentId: { kind: "scalar", type: "string" } },
    operations: {},
  } as unknown as DirectProjection;

  const memberContext: PanelMemberContext = {
    key: "explanation",
    projection,
    inputs: computed(() => inputsRef.value),
    data: {
      use(name: string) {
        if (name !== "content") throw new Error(`Unexpected datum '${name}'`);
        return computed(() => dataState.value);
      },
      observe: () => { throw new Error("Unexpected observe"); },
      async read() { return dataState.value; },
    },
    operations: computed(() => ({}) as unknown as PanelMemberContext["operations"]["value"]),
    param(name: string) {
      if (name === "activeSegmentId") {
        return {
          value: computed(() => activeSegmentRef.value),
          set(value: RuntimeJsonValue | null) {
            activeSegmentRef.value = value;
            return true as const;
          },
        };
      }
      const local = shallowRef<RuntimeJsonValue | null>(null);
      return {
        value: computed(() => local.value),
        set(value: RuntimeJsonValue | null) {
          local.value = value;
          return true as const;
        },
      };
    },
  };

  const panelContext = {
    t: (key: string) => key,
    instance: {
      setMemberOutput: () => {},
      clearMemberOutput: () => {},
    },
  } as unknown as PanelContext;

  const wrapper = mount(AnnotatedCode, {
    props: options.props,
    global: {
      plugins: [workbenchI18n()],
      provide: {
        [panelContextKey as symbol]: panelContext,
        [panelMemberKey as symbol]: () => memberContext,
      },
    },
  });

  return { wrapper, activeSegmentRef, inputsRef };
}

describe("AnnotatedCode", () => {
  it("keeps single-file mode free of file switcher tabs and file badges", () => {
    const { wrapper } = mountAnnotatedCode({
      datum: {
        language: "python",
        code: "# ontomato-python:2\nprint(1)",
        files: [{ path: "main.py", content: "# ontomato-python:2\nprint(1)", language: "python" }],
        segments: [
          {
            id: "s1",
            file: "main.py",
            kind: "COMPUTE",
            kindLabel: "Compute",
            title: "Print value",
            lineRange: { start: 1, end: 2 },
          },
        ],
      },
    });

    expect(wrapper.find(".sdk-annotated-code-code-pane").exists()).toBe(false);
    expect(wrapper.find(".sdk-annotated-code-body > .sdk-annotated-code-lines").exists()).toBe(true);
    expect(wrapper.find(".sdk-annotated-code-file-tabs").exists()).toBe(false);
    expect(wrapper.find(".sdk-annotated-code-seg-file").exists()).toBe(false);
    expect(wrapper.find("[data-output-columns]").exists()).toBe(false);
    expect(wrapper.findAll(".sdk-annotated-code-line")).toHaveLength(2);
  });

  it("switches files on multi-file segment click, compares currentFiles for staleness, and renders outputColumns", async () => {
    const files = [
      { path: "main.py", content: "# ontomato-python:2\nprint(query())", language: "python" },
      { path: "query.json", content: "{\n  \"answer\": {}\n}", language: "json" },
    ];
    const { wrapper, inputsRef } = mountAnnotatedCode({
      datum: {
        language: "python",
        files,
        segments: [
          {
            id: "seg-main",
            file: "main.py",
            kind: "COMPUTE",
            kindLabel: "Compute",
            title: "Run query entry",
            lineRange: { start: 1, end: 2 },
          },
          {
            id: "seg-query",
            file: "query.json",
            kind: "QUERY",
            kindLabel: "Query",
            title: "Query person count",
            lineRange: { start: 2, end: 2 },
          },
        ],
        outputColumns: [
          {
            key: "unit_category",
            label: "Unit category",
            transform: "org.dept_sort_name",
            sources: [{ className: "org", attrName: "dept_sort_name", use: "group" }],
          },
          {
            key: "headcount",
            label: "Headcount",
            transform: "COUNT(DISTINCT person.id)",
            sources: [{ className: "person", attrName: "id", use: "aggregate" }],
          },
        ],
      },
      inputs: {
        currentFiles: [
          { path: "query.json", content: "{\n  \"answer\": {}\n}" },
          { path: "main.py", content: "# ontomato-python:2\nprint(query())" },
        ],
      },
    });

    // Multi-file wraps code + tabs inside .sdk-annotated-code-code-pane with main.py first and segment counts.
    expect(wrapper.find(".sdk-annotated-code-body > .sdk-annotated-code-code-pane").exists()).toBe(true);
    const fileTabs = wrapper.findAll("[data-file-tab]");
    expect(fileTabs.map((tab) => tab.attributes("data-file-tab"))).toEqual(["main.py", "query.json"]);
    expect(fileTabs[0]!.attributes("aria-selected")).toBe("true");
    expect(wrapper.find(".sdk-annotated-code-stale-badge").exists()).toBe(false);

    // Clicking the segment belonging to query.json automatically switches to query.json and highlights line 2.
    await wrapper.get('[data-segment-id="seg-query"]').trigger("click");
    await nextTick();
    expect(wrapper.get('[data-file-tab="query.json"]').attributes("aria-selected")).toBe("true");
    expect(wrapper.get('[data-line="2"]').attributes("data-hit")).toBe("true");
    expect(wrapper.get('[data-line="2"] .sdk-annotated-code-line-text').attributes("data-language")).toBe("json");

    // Modifying currentFiles triggers stale warning.
    inputsRef.value = {
      currentFiles: [
        { path: "main.py", content: "# ontomato-python:2\nprint('changed')" },
        { path: "query.json", content: "{\n  \"answer\": {}\n}" },
      ],
    };
    await nextTick();
    expect(wrapper.find(".sdk-annotated-code-stale-badge").exists()).toBe(true);

    // Output columns table renders column labels, sources, semantic uses, and transforms.
    expect(wrapper.find("[data-output-columns]").exists()).toBe(true);
    const headcountRow = wrapper.get('[data-output-column="headcount"]');
    expect(headcountRow.text()).toContain("Headcount");
    expect(headcountRow.text()).toContain("person.id");
    expect(headcountRow.text()).toContain("COUNT(DISTINCT person.id)");
    expect(headcountRow.find('[data-use="aggregate"]').exists()).toBe(true);
  });
});
