import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeArtifact } from "@ontomato/contracts/agent-runtime-artifacts";
import type { MessageActionContext } from "@ontomato/agent-shell-ui";
import AgentResultActions from "../../../apps-sdk/src/chat/AgentResultActions.vue";
import { replyResultFiles, replyResultPaths } from "../../../apps-sdk/src/chat/result-actions";
import { panelContextKey } from "../../../apps-sdk/src/panel/context";
import en from "../../../workbench-ui/src/locales/en";

const scope: MessageActionContext = { sessionId: "s", runId: "r", messageId: "m", text: "[Report](outputs/reports/first.md)", workspaceCommit: null };
const file = (path: string, runId = "r", seq = 1): RuntimeArtifact => ({
  id: path, sessionId: "s", runId, path, seq, toolCallId: null, sha256: "a".repeat(64),
  size: 100, mediaType: "text/markdown", createdAt: "2026-12-01T00:00:00Z",
});
const artifacts = [file("outputs/reports/first.md"), file("outputs/reports/other.md", "newer", 9), file("outputs/reports/draft.md", "r", 8)];
function setup(request = vi.fn().mockResolvedValue(undefined)) {
  const wrapper = mount(AgentResultActions, {
    props: { scope, artifacts, busy: false, pdfOperation: true, dashboardOperation: true, request },
    global: {
      plugins: [createI18n({ legacy: false, locale: "en", messages: { en } })],
      provide: { [panelContextKey as symbol]: { navigate: vi.fn() } },
      stubs: { OperationButton: { name: "OperationButton", props: ["operation", "parameters", "label", "disabled"], template: '<button :disabled="disabled">{{label}}</button>' } },
    },
  });
  return { wrapper, request };
}

describe("reply delivery actions", () => {
  it("uses the referenced report from this session and turn, excluding unpublished drafts and newer answers", () => {
    expect(replyResultFiles(scope, artifacts).report?.id).toBe("outputs/reports/first.md");
    expect(replyResultFiles({ ...scope, sessionId: "other" }, artifacts).report).toBeNull();
    expect(replyResultFiles({ ...scope, text: "Hello" }, artifacts)).toEqual({ report: null, hasData: false });
  });
  it("decodes file links without treating plain text paths or other sessions as result files", () => {
    const encoded = { ...scope, text: "[Report](outputs/report%20summary.md) outputs/draft.md" };
    expect(replyResultPaths(encoded.text)).toEqual(["outputs/report summary.md"]);
    expect(replyResultFiles(encoded, [file("outputs/report summary.md"), file("outputs/draft.md")]).report?.path)
      .toBe("outputs/report summary.md");
  });
  it("passes the original report to PDF/dashboard operations and to the PPT request", async () => {
    const { wrapper, request } = setup();
    const operations = wrapper.findAllComponents({ name: "OperationButton" });
    expect(operations.map(button => button.props("parameters"))).toEqual([
      { artifactId: "outputs/reports/first.md", name: "Analysis dashboard" }, { artifactId: "outputs/reports/first.md" },
    ]);
    await wrapper.findAll("button").find(button => button.text() === en.conversationResults.ppt)!.trigger("click");
    expect(request).toHaveBeenCalledWith(expect.stringContaining("outputs/reports/first.md"));
    expect(request.mock.calls[0][0]).not.toContain("other.md");
    wrapper.unmount();
  });
  it("loads file metadata for historical replies and ignores a read that finishes after changing sessions", async () => {
    const { wrapper } = setup();
    let resolve!: (files: RuntimeArtifact[]) => void;
    await wrapper.setProps({ artifacts: [], loadArtifacts: vi.fn(() => new Promise(done => { resolve = done; })) });
    expect(wrapper.findAllComponents({ name: "OperationButton" })).toHaveLength(0);
    resolve(artifacts);
    await flushPromises();
    expect(wrapper.find(".sdk-result-actions").exists()).toBe(true);
    await wrapper.setProps({ scope: { ...scope, sessionId: "other" } });
    resolve(artifacts);
    await flushPromises();
    expect(wrapper.findAllComponents({ name: "OperationButton" })).toHaveLength(0);
    wrapper.unmount();
  });
  it("offers all three delivery buttons for a plain answer without requiring a report link", async () => {
    const { wrapper, request } = setup();
    await wrapper.setProps({ scope: { ...scope, text: "There are 42 records in this result." }, artifacts: [] });
    expect(wrapper.get('[role="group"]').isVisible()).toBe(true);
    await wrapper.findAll("button")[2]!.trigger("click");
    expect(request).toHaveBeenCalledWith(expect.stringContaining("42 records"));
    expect(wrapper.findAllComponents({ name: "OperationButton" })).toHaveLength(0);
    await wrapper.setProps({ scope: { ...scope, text: "" } });
    expect(wrapper.find(".sdk-result-actions").exists()).toBe(false);
    wrapper.unmount();
  });
  it("keeps resolved historical files when the streaming shell recreates an unchanged message context", async () => {
    const { wrapper } = setup();
    const loadArtifacts = vi.fn().mockResolvedValue(artifacts);
    await wrapper.setProps({ artifacts: [], loadArtifacts });
    await flushPromises();
    await wrapper.setProps({ scope: { ...scope } });
    await flushPromises();
    expect(loadArtifacts).toHaveBeenCalledTimes(1);
    expect(wrapper.findAllComponents({ name: "OperationButton" })).toHaveLength(2);
    wrapper.unmount();
  });
  it("prevents duplicate requests and restores the action after a failed submission", async () => {
    let reject!: (reason: Error) => void;
    const { wrapper, request } = setup(vi.fn(() => new Promise((_, fail) => { reject = fail; })));
    const button = wrapper.findAll("button").find(button => button.text() === en.conversationResults.ppt)!;
    await button.trigger("click");
    expect(wrapper.findAll("button").every(button => button.attributes("disabled") !== undefined)).toBe(true);
    reject(new Error("private server detail"));
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[role="alert"]').text()).toBe(en.conversationResults.requestFailed);
    expect(button.attributes("disabled")).toBeUndefined();
    await wrapper.setProps({ busy: true });
    expect(button.attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
});
