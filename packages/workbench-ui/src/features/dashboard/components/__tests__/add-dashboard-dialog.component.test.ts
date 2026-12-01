import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import ElementPlus from "element-plus";
import AddDatasetDialog from "../AddDatasetDialog.vue";
import AddChartFileDialog from "../AddChartFileDialog.vue";
import en from "../../../../locales/en";
import { ApiRequestError } from "../../../../utils/api";

const api = vi.hoisted(() => ({
  dashboards: [{ id: "board-1", name: "各学院在职教职工人数" }],
  groups: [{ id: "group-1", title: "按学院统计在职教职工人数" }],
  addDatasetError: null as unknown,
  createDashboardError: null as unknown,
  addChartFileError: null as unknown,
  addDatasetCalls: [] as unknown[],
  createDashboardCalls: [] as unknown[],
  holdAddDataset: null as null | (() => Promise<void>),
}));

vi.mock("../../api", () => ({
  fetchDashboardList: async () => api.dashboards,
  fetchDashboardGroups: async () => api.groups,
  addDatasetToDashboard: async (input: unknown) => {
    api.addDatasetCalls.push(input);
    if (api.holdAddDataset) await api.holdAddDataset();
    if (api.addDatasetError) throw api.addDatasetError;
    return { id: "board-1", cardIds: ["card-1"] };
  },
  createDashboardFromDataset: async (input: unknown) => {
    api.createDashboardCalls.push(input);
    if (api.createDashboardError) throw api.createDashboardError;
    return { id: "new-board", name: "New Board" };
  },
  addChartFileToDashboard: async () => {
    if (api.addChartFileError) throw api.addChartFileError;
    return { id: "board-1", name: "各学院在职教职工人数" };
  },
}));

const zhCN = {
  ...en,
  common: { ...en.common, cancel: "取消", confirmWorkbenchAction: "确认" },
  assistant: {
    ...en.assistant,
    addToDashboard: "加入仪表盘",
    dashboard: "仪表盘",
    newDashboard: "用这份数据新建仪表盘",
    newDashboardFromChart: "用这张图新建仪表盘",
    dashboardGroup: "分组",
    addedToDashboard: "已加入仪表盘",
    addingToDashboard: "正在加入仪表盘…",
    explainingAndSavingMetric: "正在解释代码并保存指标…",
    addingChartToDashboard: "正在把图表加入仪表盘。",
  },
  dashboard: {
    ...en.dashboard,
    cardErrors: {
      ...en.dashboard.cardErrors,
      METRIC_REQUERY_REQUIRED: "这张图需要的结果指标没有输出，请重新问数。",
      CREATE_FORBIDDEN: "你没有权限创建该仪表盘所需的指标，请联系管理员。",
      METRIC_SETTLEMENT_FAILED: "生成或沉淀指标失败，请稍后重试。",
      ADD_TO_DASHBOARD_FAILED: "加入仪表盘失败，请稍后重试。",
    },
  },
};

function makeI18n(locale: "zh-CN" | "en" = "zh-CN") {
  return createI18n({ legacy: false, locale, messages: { "zh-CN": zhCN, en } });
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  api.addDatasetError = null;
  api.createDashboardError = null;
  api.addChartFileError = null;
  api.addDatasetCalls = [];
  api.createDashboardCalls = [];
  api.holdAddDataset = null;
});

const dialogStub = {
  props: ["modelValue"],
  template: '<div v-if="modelValue"><slot /><slot name="footer" /></div>',
};

function mountDialog<T>(component: T, props: Record<string, unknown>, locale: "zh-CN" | "en" = "zh-CN") {
  return mount(component as any, {
    props,
    global: {
      plugins: [makeI18n(locale), ElementPlus],
      stubs: { ElDialog: dialogStub },
    },
  });
}

describe("Add-to-Dashboard dialog error localization", () => {
  it("never exposes raw English backend errors like filePaths in Chinese AddDatasetDialog", async () => {
    api.addDatasetError = new ApiRequestError(
      "filePaths must list files under outputs/",
      422,
      { code: "INVALID_RESULT_PATH", error: "filePaths must list files under outputs/" },
    );

    const wrapper = mountDialog(AddDatasetDialog, {
      modelValue: false,
      sessionId: "s1",
      artifactId: "a1",
      title: "按学院统计在职教职工人数",
    });
    await wrapper.setProps({ modelValue: true });
    await flushPromises();

    const confirmBtn = wrapper.findAll("button").find((btn) => btn.text().includes("确认"))!;
    await confirmBtn.trigger("click");
    await flushPromises();

    const alert = wrapper.find('[role="alert"]').text();
    expect(alert).toContain("生成或沉淀指标失败，请稍后重试。");
    expect(alert).not.toContain("filePaths");
    expect(alert).not.toContain("outputs/");
    wrapper.unmount();
  });

  it("shows a clear Chinese fallback for unknown raw English backend errors", async () => {
    api.addDatasetError = new ApiRequestError("Unexpected gateway timeout", 502, { error: "Unexpected gateway timeout" });

    const wrapper = mountDialog(AddDatasetDialog, {
      modelValue: false,
      sessionId: "s1",
      artifactId: "a1",
      title: "按学院统计在职教职工人数",
    });
    await wrapper.setProps({ modelValue: true });
    await flushPromises();

    const confirmBtn = wrapper.findAll("button").find((btn) => btn.text().includes("确认"))!;
    await confirmBtn.trigger("click");
    await flushPromises();

    const alert = wrapper.find('[role="alert"]').text();
    expect(alert).toContain("加入仪表盘失败，请稍后重试。");
    expect(alert).not.toContain("Unexpected gateway timeout");
    wrapper.unmount();
  });

  it("preserves localized Chinese detail alongside headline when server returns Chinese guidance", async () => {
    api.addChartFileError = new ApiRequestError(
      "当前结果缺少按月明细，请重新提问",
      422,
      { code: "METRIC_REQUERY_REQUIRED", error: "当前结果缺少按月明细，请重新提问" },
    );

    const wrapper = mountDialog(AddChartFileDialog, {
      modelValue: false,
      sessionId: "s1",
      runId: "r1",
      artifactId: "a1",
      title: "柱状图",
    });
    await wrapper.setProps({ modelValue: true });
    await flushPromises();

    const confirmBtn = wrapper.findAll("button").find((btn) => btn.text().includes("确认"))!;
    await confirmBtn.trigger("click");
    await flushPromises();

    const alert = wrapper.find('[role="alert"]').text();
    expect(alert).toContain("这张图需要的结果指标没有输出，请重新问数。");
    expect(alert).toContain("当前结果缺少按月明细，请重新提问");
    wrapper.unmount();
  });

  it("submits a single datasetArtifactId and switches busy copy to fallback explanation hint after 2 seconds", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    api.holdAddDataset = () => new Promise<void>((resolve) => { release = resolve; });

    const wrapper = mountDialog(AddDatasetDialog, {
      modelValue: false,
      sessionId: "s1",
      artifactId: "a1",
      title: "按学院统计在职教职工人数",
    });
    await wrapper.setProps({ modelValue: true });
    await flushPromises();

    const confirmBtn = wrapper.findAll("button").find((btn) => btn.text().includes("确认"))!;
    await confirmBtn.trigger("click");
    await flushPromises();

    expect(api.addDatasetCalls).toEqual([{
      sessionId: "s1",
      datasetArtifactId: "a1",
      dashboardId: "board-1",
      groupId: "group-1",
      name: "按学院统计在职教职工人数",
    }]);
    expect(wrapper.text()).toContain("正在加入仪表盘…");
    expect(wrapper.text()).not.toContain("可能需要一两分钟");

    vi.advanceTimersByTime(2100);
    await flushPromises();
    expect(wrapper.text()).toContain("正在解释代码并保存指标…");

    release();
    await flushPromises();
    wrapper.unmount();
  });
});
