import { expect, vi } from "vitest";
import { h } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { appsSdkComponentCatalogEntrySchema } from "@ontomato/contracts/apps-sdk";
import { panelAuthoringManifestSchema } from "@ontomato/contracts/panel-authoring";
import { expandPanelAuthoringMember } from "@ontomato/contracts/panel-authoring-expansion";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import { currentPanelRecordSchema, type ProductProjection } from "@ontomato/contracts/product-panels";
import { SERVICE_LOG, platformObjectTypes } from "@ontomato/contracts/platform-object-types";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import { components } from "../../../../../packages/apps-sdk/src/catalogue";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import PanelApplicationRoute from "../../../../../packages/platform-web/src/pages/PanelApplicationRoute.vue";
import registration from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/registration.json";
import source from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.json";
import html from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.html?raw";
import module from "../../../../../packages/platform-admin/resources/builtin-panels/ops-live-logs/panel.mjs?raw";
import { installPlatform, mountPlatformPage, nothingAt, panelAnswer, panelRecord, panelSnapshot, panelUse } from "./panel-frame";

export const applicationId = "operations";
const registeredPanel = registration.panels[0]!;
export const use = panelUse("ops-live-logs", "ops-live-logs", registeredPanel.id, "/ops/live-logs");

export function expandLogsPanel() {
  const { members: authored, ...manifest } = panelAuthoringManifestSchema.parse(source.manifest);
  const objectTypes = { [SERVICE_LOG]: platformTypeTableEntrySchema.parse(platformObjectTypes[SERVICE_LOG]) };
  const catalogue = components.filter(({ componentId }) => componentId === "ServiceLogColumn").map(component =>
    appsSdkComponentCatalogEntrySchema.parse({ ...component, ports: { props: [], events: [], slots: [] } }),
  );
  const projections: Record<string, ProductProjection> = {};
  const members = Object.fromEntries(Object.entries(authored).map(([slot, definition]) => {
    if (!("component" in definition)) throw new Error(`Expected an authored projection for ${slot}`);
    const id = definition.id!;
    const { projection, placement } = expandPanelAuthoringMember(slot, definition, {
      state: manifest.state, typeTable: { objectTypes }, components: catalogue,
    });
    projections[id] = {
      ...projection,
      id,
      name: slot,
      description: "",
      visibility: "platform",
      domainId: null,
      ownerId: null,
      editable: false,
      revision: 1,
      createdAt: "2026-11-25T00:00:00Z",
      updatedAt: "2026-11-25T00:00:00Z",
    };
    return [slot, { ...placement, target: { projectionId: id } }];
  }));
  return {
    panel: currentPanelRecordSchema.parse({
      ...panelRecord(registeredPanel.id, registeredPanel.input.name, definePanel({ ...manifest, members })),
      ...registeredPanel.input,
      visibility: "platform",
      domainId: null,
      ownerId: null,
      content: { ...source.content, html, module },
    }),
    projections,
  };
}

export async function mountLogsPanel<Transport>(installLiveTransport: () => Transport) {
  const { panel, projections } = expandLogsPanel();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: use.path, component: PanelApplicationRoute, props: { applicationId } }],
  });
  const application = {
    id: applicationId, kind: "native" as const, rail: "apps" as const, category: "admin" as const, sort: 30,
    names: { en: "Operations diagnosis" }, descriptions: {}, icon: "activity",
    entry: { path: "/ops", renderer: "operations" }, scheduleAdapter: null, releaseId: null,
    panelUses: [use],
  };
  installPlatform((request) => {
    if (request.path === "/api/data-query/platform/applications") {
      return Response.json({ data: [application] });
    }
    if (request.path === `/api/data-query/platform/applications/${applicationId}/panel-uses`) {
      return Response.json({ data: { applicationId, entry: application.entry, panelUses: [use] } });
    }
    if (request.path === `/api/product-panels/${panel.id}`) return panelAnswer(panel, request);
    if (request.path === `/api/product-panels/${panel.id}/snapshot`) return panelSnapshot(panel, projections, request);
    if (request.path.startsWith("/api/product-projections/")) {
      const projection = projections[decodeURIComponent(request.path.split("/").at(-1)!)];
      if (projection) return Response.json({ projection });
    }
    return nothingAt(request);
  }, router);
  const transport = installLiveTransport();
  useApplicationCatalog().applications.value = [application];
  await router.push(use.path);
  await router.isReady();
  const mounted = mountPlatformPage(() => h(RouterView), router);
  return {
    transport,
    unmount() {
      mounted.app.unmount();
      mounted.element.remove();
    },
  };
}

export async function logColumns() {
  await vi.waitFor(() => expect(document.querySelectorAll(".sdk-service-log-column")).toHaveLength(2), { timeout: 5000 });
  return [...document.querySelectorAll<HTMLElement>(".sdk-service-log-column")] as [HTMLElement, HTMLElement];
}
