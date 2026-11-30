import { expect, it } from "vitest";
import { PLATFORM_CONVERSATION_PANEL_ID } from "@ontomato/contracts/product-panels";
import { withPanelReadRegistration } from "../application-use";

it("prepares frame conversation registration facts for the platform conversation host", () => {
  const entry = {
    applicationId: "operations",
    use: {
      id: "ops-diagnosis",
      pageKey: "ops-diagnosis",
      kind: "frame-conversation" as const,
      path: "/ops/diagnosis",
      names: { en: "New chat" },
      defaultAgent: { kind: "preset" as const, agentKind: "ops-diagnosis" },
    },
    menu: { singleEntry: false, groups: [], panelUses: [] },
  };

  expect(withPanelReadRegistration(entry).registration).toEqual({
    panelId: PLATFORM_CONVERSATION_PANEL_ID,
    framePanelId: null,
    inputs: { sessionApplicationId: { literal: "operations" } },
  });
});

it("keeps ordinary panel registration facts unchanged", () => {
  const inputs = { term: { literal: "x" } };
  const entry = {
    applicationId: "app",
    framePanelId: "frame",
    use: {
      id: "page",
      pageKey: "page",
      panelId: "panel",
      path: "/page",
      names: { en: "Page" },
      inputs,
    },
    menu: { singleEntry: false, groups: [], panelUses: [] },
  };

  expect(withPanelReadRegistration(entry).registration).toEqual({ panelId: "panel", framePanelId: "frame", inputs });
});
