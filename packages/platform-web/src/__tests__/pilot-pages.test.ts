import { describe, expect, it, vi } from "vitest";

const catalog = vi.hoisted(() => ({
  owner: null as { id: string; prefix: string; panelUses?: unknown[] } | null,
  entry: null as string | null,
}));

vi.mock("../catalog", () => ({
  builtinApplicationForPath: (path: string) =>
    catalog.owner && (path === catalog.owner.prefix || path.startsWith(`${catalog.owner.prefix}/`)) ? catalog.owner : null,
  panelEntryApplication: () => catalog.entry,
}));
vi.mock("../pages/PanelApplicationRoute.vue", () => ({ default: { render: () => null } }));

import { pilotPageResolver } from "../pilot-pages";

describe("pages opened without the platform catalog", () => {
  it("opens a saved dashboard through the owning built-in application when only navigation summaries are loaded", () => {
    catalog.owner = { id: "dashboards", prefix: "/dashboards", panelUses: undefined };
    catalog.entry = null;
    const navigate = vi.fn();
    const address = "/dashboards?dashboardId=saved-board";
    const page = pilotPageResolver(navigate)(address);
    expect(page).toMatchObject({
      id: "panel-application",
      instance: "/dashboards",
      props: { applicationId: "dashboards", address, navigate },
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(pilotPageResolver(navigate)("/dashboards-unregistered")).toBeNull();
  });

  it("prefers the loaded panel entry over the owning address space", () => {
    catalog.owner = { id: "dashboards", prefix: "/dashboards", panelUses: undefined };
    catalog.entry = "dashboards";
    const page = pilotPageResolver(vi.fn())("/dashboards");
    expect(page?.props).toMatchObject({ applicationId: "dashboards" });
  });

  it("does not resolve a built-in panel address before any catalog entry is loaded", () => {
    catalog.owner = null;
    catalog.entry = null;
    expect(pilotPageResolver(vi.fn())("/dashboards?dashboardId=saved-board")).toBeNull();
    expect(pilotPageResolver(vi.fn())("/schedules")).toBeNull();
  });
});
