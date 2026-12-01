import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import type { ApplicationEntryMenu, FrameConversationEntry } from "@ontomato/contracts/product-panels";
import FrameConversationApplicationHost from "../FrameConversationApplicationHost.vue";

/*
 * The host's composers ask what the conversation entry's own description says (#636): the host hands the entry's
 * localized description to the shell, whose page composers otherwise keep the platform's generic line.
 */
const businessWorkbenchProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("@ontomato/workbench-ui/features/workbench", () => ({
  BusinessWorkbench: defineComponent({
    props: ["composerPlaceholder"],
    setup(props) {
      businessWorkbenchProps.current = props as Record<string, unknown>;
      return () => h("div");
    },
  }),
}));
vi.mock("../pages/NativeConversationPanel.vue", () => ({ default: { template: "<div />" } }));

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  businessWorkbenchProps.current = null;
});

const menu: ApplicationEntryMenu = {
  names: { en: "Operations" },
  groups: [],
  singleEntry: false,
  panelUses: [],
};

const defaultAgent = { kind: "preset", agentKind: "ops-diagnosis" } as const;

function mountHost(conversationEntry: FrameConversationEntry) {
  const wrapper = mount(FrameConversationApplicationHost, {
    props: { applicationId: "operations", menu, conversationEntry },
  });
  wrappers.push(wrapper);
  return wrapper;
}

describe("FrameConversationApplicationHost composer placeholder", () => {
  it("hands the conversation entry's localized description to the shell's composers", () => {
    mountHost({
      kind: "frame-conversation", id: "chat", pageKey: "chat", path: "/chat",
      names: { en: "Chat" },
      descriptions: { en: "Describe symptoms, or paste a Turn Key…", "zh-CN": "描述现象，或贴上 Turn Key…" },
      defaultAgent,
    });
    expect(businessWorkbenchProps.current?.composerPlaceholder).toBe("Describe symptoms, or paste a Turn Key…");
  });

  it("passes no override for an entry without descriptions, keeping the shell's generic line", () => {
    mountHost({
      kind: "frame-conversation", id: "chat", pageKey: "chat", path: "/chat",
      names: { en: "Chat" },
      defaultAgent,
    });
    expect(businessWorkbenchProps.current?.composerPlaceholder).toBeUndefined();
  });
});
