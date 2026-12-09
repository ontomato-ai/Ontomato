import { describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { execute as executeEcharts } from "../../../../skills/executable/visualization/echarts/scripts/index.mjs";
import { configureI18n } from "../../../i18n";
import { appTextEn } from "../../../i18n/app-text-en";
import { en, enLocaleMeta } from "../../../i18n/locales/en";
import { generateChartsFromCandidates, partialSourceNoticeHtml } from "../chart-generator";

configureI18n({
  defaultLocale: "en",
  languageSwitchEnabled: false,
  appTextLocale: "en",
  packs: { en: { messages: { ...en, ...appTextEn }, ...enLocaleMeta } },
});

vi.mock("../../../logging/model-agents", () => ({
  modelAgentName: () => "chartPlanner",
}));

const response = vi.hoisted(() => ({ empty: false, planOverrides: {} as Record<string, unknown> }));

vi.mock("../../../config/model-factory", () => ({
  createModel: () => ({
    invoke: async () => ({
      content: JSON.stringify(response.empty ? [] : [
        {
          title: "Sales By Department",
          chartType: "bar",
          sourceSubQuestion: "q1",
          skillId: "custom-bar-skill",
          xField: "dept",
          yField: "sales",
          ...response.planOverrides,
        },
      ]),
    }),
  }),
}));

vi.mock("../../../core/prompts/loader", () => ({
  renderPrompt: () => "prompt",
}));

vi.mock("../../../core/skills/discovery/loader", () => ({
  loadSkillContent: () => "skill instruction body",
}));

vi.mock("../../../core/skills/registry/manager", () => ({
  skillRegistryManager: {
    forDomain: async () => ({
      getSkills: () => [
        {
          id: "custom-bar-skill",
          path: "/fake/custom-bar-skill",
          manifest: {
            name: "custom-bar-skill",
            type: "executable",
            category: "visualization",
            title: "Custom Bar Skill",
            description: "Custom bar skill without chart type declaration",
            tags: [],
            version: "1.0.0",
            entries: ["index.js"],
          },
        },
      ],
    }),
  },
}));

vi.mock("../../../core/skills/execution/runtime", () => ({
  skillRuntime: {
    execute: async (_domainId: string, _skillId: string, input: Parameters<typeof executeEcharts>[0]) =>
      input.yFields
        ? executeEcharts(input)
        : {
            html: "<div id='chart'>rendered chart</div>",
            meta: { title: "Sales By Department", chartType: "bar" },
          },
  },
}));

describe("generateChartsFromCandidates", () => {
  it("returns no_viable_plan when the model supplies no plan", async () => {
    response.empty = true;
    try {
      const result = await generateChartsFromCandidates({ domainId: "domain-1", userQuestion: "q", scopeId: "scope-1",
        candidates: [{ sourceSubQuestion: "q1", data: [{ x: 1, y: 2 }] }], maxCharts: 1 });
      expect(result.charts).toEqual([]);
      expect(result.diagnostics).toMatchObject([{ scopeId: "scope-1", reason: "no_viable_plan" }]);
    } finally { response.empty = false; }
  });
  it("executes and produces chart for executable skill without chart type declaration", async () => {
    const result = await generateChartsFromCandidates({
      domainId: "domain-1",
      userQuestion: "Sales by department",
      scopeId: "scope-1",
      candidates: [
        {
          sourceSubQuestion: "q1",
          data: [
            { dept: "Engineering", sales: 100 },
            { dept: "Sales", sales: 200 },
          ],
        },
      ],
      maxCharts: 1,
    });

    expect(result.charts).toHaveLength(1);
    expect(result.charts[0].skillId).toBe("custom-bar-skill");
    expect(result.charts[0].chartType).toBe("bar");
    expect(result.charts[0].html).toBe("<div id='chart'>rendered chart</div>");
    expect(result.diagnostics).toEqual([]);
  });

  it.each(["line", "bar"])("renders one %s series per selected value column", async (chartType) => {
    const yFields = [
      { field: "sales", name: "Current sales" },
      { field: "prior", name: "Prior sales" },
    ];
    response.planOverrides = { chartType, yField: undefined, yFields, sortBy: "yField", sortOrder: "desc" };
    try {
      const result = await generateChartsFromCandidates({
        domainId: "domain-1",
        userQuestion: "Compare current and prior sales",
        scopeId: "scope-1",
        maxCharts: 1,
        candidates: [{ sourceSubQuestion: "q1", data: [
          { dept: "Engineering", sales: 100, prior: null },
          { dept: "Sales", sales: 200, prior: 150 },
        ] }],
      });
      expect(result.diagnostics).toEqual([]);
      const { html } = result.charts[0];
      const runtime = html.slice(html.indexOf("function wrapLabel"), html.indexOf("let themeRoot"));
      const rendered = runInNewContext(runtime + "\nrenderEcharts(data, config, theme)", {
        theme: { colors: ["#009900", "#990000"] },
      });
      expect(rendered.xAxis.data).toEqual(["Sales", "Engineering"]);
      expect(rendered.series).toMatchObject([
        { name: "Current sales", type: chartType, data: [200, 100] },
        { name: "Prior sales", type: chartType, data: [150, null] },
      ]);
    } finally {
      response.planOverrides = {};
    }
  });

  it("diagnoses invalid_plan with missing field and existing fields when yField does not exist in data", async () => {
    const result = await generateChartsFromCandidates({
      domainId: "domain-1",
      userQuestion: "Sales by department",
      scopeId: "scope-2",
      candidates: [
        {
          sourceSubQuestion: "q1",
          data: [
            { dept: "Engineering", count: 10 },
            { dept: "Sales", count: 20 },
          ],
        },
      ],
      maxCharts: 1,
    });

    expect(result.charts).toHaveLength(0);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      scopeId: "scope-2",
      reason: "invalid_plan",
    });
    expect(result.diagnostics[0].message).toContain("sales");
    expect(result.diagnostics[0].message).toContain("dept, count");
  });

  it("marks a chart drawn from a partial source and writes the source's notice into its html", async () => {
    const marker = {
      truncated: true as const,
      rowLimit: 100000,
      truncationHint: "Intermediate rows reached the processing cap.",
    };
    const partial = await generateChartsFromCandidates({
      domainId: "domain-1",
      userQuestion: "Sales by department",
      scopeId: "scope-3",
      candidates: [
        {
          sourceSubQuestion: "q1",
          data: [{ dept: "Engineering", sales: 100 }],
          truncation: marker,
        },
      ],
      maxCharts: 1,
    });

    expect(partial.charts[0]).toMatchObject(marker);
    expect(partial.charts[0].html).toBe(
      `${partialSourceNoticeHtml("q1", marker)}<div id='chart'>rendered chart</div>`
    );
    expect(partialSourceNoticeHtml("q1", marker)).toContain(
      "a 100000-row cap was reached, so this may not cover all matching data. Intermediate rows reached the processing cap."
    );

    const complete = await generateChartsFromCandidates({
      domainId: "domain-1",
      userQuestion: "Sales by department",
      scopeId: "scope-4",
      candidates: [{ sourceSubQuestion: "q1", data: [{ dept: "Engineering", sales: 100 }] }],
      maxCharts: 1,
    });
    expect(complete.charts[0]).not.toHaveProperty("truncated");
  });
});
