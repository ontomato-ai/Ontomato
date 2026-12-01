import { expect, it, vi } from "vitest";
import { PLATFORM_CONVERSATION_PANEL_ID } from "@ontomato/contracts/product-panels";

const mocks = vi.hoisted(() => ({ backendGet: vi.fn() }));
vi.mock("../../../utils/backend-client", () => ({ backendGet: mocks.backendGet, buildBackendHeaders: vi.fn(() => ({})) }));

const { requirePanelUseEntry } = await import("../application-use");

it("admits a frame conversation as the platform conversation panel use", async () => {
  mocks.backendGet.mockResolvedValue({
    text: JSON.stringify({
      success: true,
      data: {
        applicationId: "operations",
        use: {
          id: "ops-diagnosis",
          pageKey: "ops-diagnosis",
          kind: "frame-conversation",
          path: "/ops/diagnosis",
          names: { en: "New chat" },
          defaultAgent: { kind: "preset", agentKind: "ops-diagnosis" },
        },
        menu: { singleEntry: false, groups: [], panelUses: [] },
      },
    }),
  });

  const entry = await requirePanelUseEntry(
    { token: "token", locale: "en" } as never,
    { applicationId: "operations", useId: "ops-diagnosis" },
  );

  expect(entry.use).toMatchObject({
    id: "ops-diagnosis",
    panelId: PLATFORM_CONVERSATION_PANEL_ID,
    inputs: { sessionApplicationId: { literal: "operations" } },
    defaultAgent: { kind: "preset", agentKind: "ops-diagnosis" },
  });
});
