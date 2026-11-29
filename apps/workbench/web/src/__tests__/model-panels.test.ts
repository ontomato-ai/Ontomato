import { afterEach, describe, expect, it, vi } from "vitest";
import { h } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { appsSdkComponentCatalogEntrySchema } from "@ontomato/contracts/apps-sdk";
import { expandPanelAuthoringMember } from "@ontomato/contracts/panel-authoring-expansion";
import { panelAuthoringManifestSchema } from "@ontomato/contracts/panel-authoring";
import { definePanel } from "@ontomato/contracts/panel-manifest";
import type { ProductPanelReadRequest } from "@ontomato/contracts/panel-host";
import { currentPanelRecordSchema, type ProductProjection } from "@ontomato/contracts/product-panels";
import {
  ADD_MODEL_ENTRY,
  DELETE_MODEL_CONNECTION,
  DELETE_MODEL_ENTRY,
  DISCOVER_MODEL_CONNECTION,
  MODEL_CONNECTION,
  MODEL_ENTRY,
  MODEL_USAGE,
  PAUSE_VECTOR_REBUILD,
  REBUILD_VECTORS,
  TEST_MODEL_CONNECTION,
  platformObjectTypes,
} from "@ontomato/contracts/platform-object-types";
import { platformTypeTableEntrySchema } from "@ontomato/contracts/platform-type-table";
import { components } from "../../../../../packages/apps-sdk/src/catalogue";
import { useApplicationCatalog } from "../../../../../packages/platform-web/src/catalog";
import PanelApplicationRoute from "../../../../../packages/platform-web/src/pages/PanelApplicationRoute.vue";
import connectionsSource from "../../../../../packages/platform-admin/resources/builtin-panels/model-connections/panel.json";
import connectionsHtml from "../../../../../packages/platform-admin/resources/builtin-panels/model-connections/panel.html?raw";
import connectionsModule from "../../../../../packages/platform-admin/resources/builtin-panels/model-connections/panel.mjs?raw";
import usageSource from "../../../../../packages/platform-admin/resources/builtin-panels/model-usage/panel.json";
import usageHtml from "../../../../../packages/platform-admin/resources/builtin-panels/model-usage/panel.html?raw";
import usageModule from "../../../../../packages/platform-admin/resources/builtin-panels/model-usage/panel.mjs?raw";
import {
  installPlatform,
  leaveFrame,
  mountPlatformPage,
  nothingAt,
  panelAnswer,
  panelRecord,
  panelSnapshot,
  panelUse,
  type Sent,
} from "./panel-frame";

const appId = "settings";
const connectionsUse = panelUse(
  "model-connections",
  "model-connections",
  "builtin-product-model-connections",
  "/settings/model-config/providers",
);
const usageUse = {
  ...panelUse(
    "model-usage",
    "model-usage",
    "builtin-product-model-usage",
    "/settings/model-config/usage",
  ),
  inputs: {
    domain: { literal: { className: MODEL_USAGE, primaryKey: "domain" } },
  },
};

const READ_OPS = new Set([DISCOVER_MODEL_CONNECTION, TEST_MODEL_CONNECTION]);
const FORM_SAVE_OPS = new Set([`${MODEL_CONNECTION}.save`, ADD_MODEL_ENTRY, `${MODEL_ENTRY}.save`, `${MODEL_USAGE}.save`]);

const objectTypes = Object.fromEntries(
  Object.entries(platformObjectTypes).map(([type, entry]) => [
    type,
    platformTypeTableEntrySchema.parse({
      ...entry,
      operations: entry.operations?.map((id) => {
        const readOnly = READ_OPS.has(id);
        const form = FORM_SAVE_OPS.has(id);
        return {
          id,
          kind: form ? "form.save" : "action",
          effect: readOnly ? "read" : "write",
          batch: false,
          inputSchema: {},
          target: readOnly ? { source: "none" } : form ? { source: "draft" } : { source: "input", input: "target" },
        };
      }),
    }),
  ]),
);

const catalogue = components.map((component) =>
  appsSdkComponentCatalogEntrySchema.parse({
    ...component,
    ...(component.componentId === "OperationButton" ? { config: [{ name: "operation", type: "string", required: true, description: "Operation" }] } : {}),
    ports: { props: [], events: [], slots: [] },
  }),
);

function buildPanel(
  panelId: string,
  name: string,
  source: typeof connectionsSource | typeof usageSource,
  html: string,
  module: string,
) {
  const { members: authoring, ...manifest } = panelAuthoringManifestSchema.parse(source.manifest);
  const projections = new Map<string, ProductProjection>();
  const members = Object.fromEntries(
    Object.entries(authoring).map(([memberName, definition]) => {
      if (!("component" in definition)) throw new Error(`Expected authored projection for ${memberName}`);
      const { projection, placement } = expandPanelAuthoringMember(memberName, definition, {
        state: manifest.state,
        typeTable: { objectTypes },
        components: catalogue,
      });
      projections.set(definition.id!, {
        ...projection,
        id: definition.id!,
        name: memberName,
        description: memberName,
        visibility: "platform",
        domainId: null,
        ownerId: null,
        editable: false,
        revision: 1,
        createdAt: "2026-11-23T00:00:00Z",
        updatedAt: "2026-11-23T00:00:00Z",
      });
      return [memberName, { ...placement, target: { projectionId: definition.id! } }];
    }),
  );
  return {
    panel: currentPanelRecordSchema.parse({
      ...panelRecord(panelId, name, definePanel({ ...manifest, members })),
      visibility: "platform" as const,
      domainId: null,
      ownerId: null,
      editable: false,
      content: { ...source.content, html, module },
    }),
    projections,
  };
}

const builtConnections = buildPanel(
  connectionsUse.panelId,
  "Providers & models",
  connectionsSource,
  connectionsHtml,
  connectionsModule,
);
const builtUsage = buildPanel(
  usageUse.panelId,
  "Model usage",
  usageSource,
  usageHtml,
  usageModule,
);

let unmount = () => {};
afterEach(async () => {
  unmount();
  unmount = () => {};
  useApplicationCatalog().applications.value = [];
  await leaveFrame();
  vi.restoreAllMocks();
});

async function openBuiltPanel(
  use: typeof connectionsUse | typeof usageUse,
  built: ReturnType<typeof buildPanel>,
  handlers: {
    read: (request: ProductPanelReadRequest) => Response;
    readOperation?: (body: Record<string, unknown>) => Response;
  },
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/",
        component: { render: () => h(RouterView) },
        children: [
          { path: "/settings/model-config/providers", component: PanelApplicationRoute, props: { applicationId: appId } },
          { path: "/settings/model-config/usage", component: PanelApplicationRoute, props: { applicationId: appId } },
        ],
      },
    ],
  });

  installPlatform(async (sent: Sent) => {
    const { path } = sent;
    if (path === "/api/data-query/platform/applications") {
      return Response.json({
        data: [{
          id: appId,
          kind: "native",
          rail: "bottom",
          category: "admin",
          sort: 20,
          entry: { path: "/settings", renderer: "settings" },
          names: { en: "System settings" },
          descriptions: {},
          icon: "settings",
          panelUses: [connectionsUse, usageUse],
        }],
      });
    }
    if (path === "/api/product-panels/application-entry") {
      return Response.json({
        applicationId: appId,
        use,
        allowStandalone: false,
        frame: null,
        content: null,
        menu: { singleEntry: false, groups: [], panelUses: [connectionsUse, usageUse] },
      });
    }
    if (path === `/api/data-query/platform/applications/${appId}/panel-uses`) {
      return Response.json({
        data: { applicationId: appId, entry: { path: "/settings", renderer: "settings" }, panelUses: [connectionsUse, usageUse] },
      });
    }
    if (path === `/api/product-panels/${use.panelId}`) {
      return panelAnswer(built.panel, sent);
    }
    if (path === `/api/product-panels/${use.panelId}/snapshot`) {
      return panelSnapshot(built.panel, Object.fromEntries(built.projections), sent);
    }
    if (path.startsWith("/api/product-projections/")) {
      const id = decodeURIComponent(path.slice("/api/product-projections/".length));
      const projection = built.projections.get(id);
      if (projection) return Response.json({ projection });
    }
    if (path === "/api/product-panels/read") {
      return handlers.read(sent.body as ProductPanelReadRequest);
    }
    if (path === "/api/panel-operations/read" && handlers.readOperation) {
      return handlers.readOperation(sent.body as Record<string, unknown>);
    }
    if (path === "/api/product-panels/page-skill") {
      return Response.json({ pageKey: use.pageKey, applicationId: appId, useId: use.id, panelId: use.panelId, skills: [] });
    }
    return nothingAt(sent);
  }, router);

  useApplicationCatalog().applications.value = [{
    id: appId,
    kind: "native",
    rail: "bottom",
    category: "admin",
    sort: 20,
    entry: { path: "/settings", renderer: "settings" },
    scheduleAdapter: null,
    releaseId: null,
    names: { en: "System settings" },
    descriptions: {},
    icon: "settings",
    panelUses: [connectionsUse, usageUse],
  }];
  await router.push(use.path);
  await router.isReady();
  const mounted = mountPlatformPage(() => h(RouterView), router);
  unmount = () => {
    mounted.app.unmount();
    mounted.element.remove();
  };
  return { router };
}

describe("built-in model panels", () => {
  it("mounts the model connections panel with a blank password input, tests a model row, and discovers models", async () => {
    const readOps: Record<string, unknown>[] = [];
    await openBuiltPanel(connectionsUse, builtConnections, {
      read(request) {
        const slot = request.memberPath.at(-1)!.member;
        if ("operations" in request && request.operations) {
          if (slot === "connectionForm") {
            return Response.json({
              status: "ready",
              value: {
                save: {
                  kind: "form.save",
                  handlerRef: `${MODEL_CONNECTION}.save`,
                  label: "Save connection",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          if (slot === "deleteConnection") {
            return Response.json({
              status: "ready",
              value: {
                delete: {
                  kind: "action",
                  handlerRef: DELETE_MODEL_CONNECTION,
                  label: "Delete connection",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          if (slot === "discoverModels") {
            return Response.json({
              status: "ready",
              value: {
                discover: {
                  kind: "action",
                  handlerRef: DISCOVER_MODEL_CONNECTION,
                  label: "Fetch model list",
                  effect: "read",
                  target: { source: "none" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          if (slot === "modelsList") {
            return Response.json({
              status: "ready",
              value: {
                testModel: {
                  kind: "action",
                  handlerRef: TEST_MODEL_CONNECTION,
                  label: "Test",
                  effect: "read",
                  target: { source: "none" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
                deleteModel: {
                  kind: "action",
                  handlerRef: DELETE_MODEL_ENTRY,
                  label: "Delete",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          if (slot === "createModelForm") {
            return Response.json({
              status: "ready",
              value: {
                save: {
                  kind: "form.save",
                  handlerRef: ADD_MODEL_ENTRY,
                  label: "Add model",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          return Response.json({ status: "ready", value: {} });
        }
        if (slot === "connections") {
          return Response.json({
            status: "ready",
            value: [{
              primaryKey: "openai-main",
              label: "openai-main",
              subtitle: "OpenAI / OpenAI Compatible (Responses) · 1 models",
              fields: { provider: "openai", providerLabel: "OpenAI", apiBase: "https://api.openai.com/v1", modelCount: "1" },
            }],
          });
        }
        if (slot === "connectionHeader") {
          return Response.json({
            status: "ready",
            value: {
              primaryKey: "openai-main",
              label: "openai-main",
              subtitle: "OpenAI · 1 models",
              fields: {},
              outputs: { provider: "openai", supportsEmbeddings: true, modelCount: 1 },
            },
          });
        }
        if (slot === "connectionForm") {
          return Response.json({
            status: "ready",
            value: {
              values: { name: "openai-main", provider: "openai", apiBase: "https://api.openai.com/v1", apiKey: "" },
              fields: [
                { path: "/name", label: "Connection name", required: true, readOnly: true, valueSchema: { type: "string" }, control: { kind: "text" } },
                { path: "/apiKey", label: "API key", required: false, readOnly: false, valueSchema: { type: "string" }, control: { kind: "text", secret: true } },
              ],
              errors: [],
              save: { method: "POST", path: "/api/data-query/model-settings/save", bodySchema: {} },
            },
          });
        }
        if (slot === "modelsList") {
          return Response.json({
            status: "ready",
            value: [{
              primaryKey: "gpt-4o",
              className: MODEL_ENTRY,
              label: "gpt-4o",
              fields: {
                nameParts: ["gpt-4o", "Default chat"],
                upstreamModel: "gpt-4o",
                type: "chat",
                typeLabel: "Chat",
                specs: { kind: "json", value: { text: "256K", capabilities: [{ icon: "◉", label: "Image input" }] } },
                defaultTag: "Default chat",
              },
            }],
            rowOperations: {
              [`${MODEL_ENTRY}:gpt-4o`]: {
                testModel: { available: true },
                deleteModel: { available: true },
              },
            },
          });
        }
        if (slot === "usagesList") {
          return Response.json({ status: "empty" });
        }
        if (slot === "createModelForm") {
          const restored = request.runtimeParams?.changedField === "/capabilities";
          return Response.json({
            status: "ready",
            value: {
              values: {
                name: "", model: "", contextWindow: null, capabilities: restored ? ["reasoning"] : ["vision"],
                directoryOverrides: restored ? [] : ["capabilities"],
              },
              sections: [{ key: "capabilities", title: "Capabilities" }, { key: "parameters", title: "Parameters" },
                { key: "request", title: "Headers and request body" }],
              fields: [
                { path: "/name", label: "Public name", required: true, readOnly: false, valueSchema: { type: "string" }, control: { kind: "text" } },
                { path: "/model", label: "Upstream model ID", required: true, readOnly: false, valueSchema: { type: "string" }, control: { kind: "text" } },
                { path: "/capabilities", label: "Capabilities", section: "capabilities", required: false, readOnly: false,
                  valueSchema: { type: ["array", "null"] }, refreshOnChange: true,
                  control: { kind: "select", multiple: true, options: [
                    { value: "vision", label: "Image input", description: null, disabled: false, disabledReason: null },
                    { value: "reasoning", label: "Reasoning", description: null, disabled: false, disabledReason: null },
                  ] } },
                { path: "/contextWindow", label: "Context window", section: "parameters", required: false, readOnly: false,
                  valueSchema: { type: ["number", "null"] }, control: { kind: "number", presentation: "stepper", placeholder: "262144" } },
              ],
              errors: [],
              save: { method: "POST", path: "/api/data-query/model-settings/add-model", bodySchema: {} },
            },
          });
        }
        return Response.json({ status: "empty" });
      },
      readOperation(body) {
        readOps.push(body);
        if (String(body.operationId).endsWith(".testModel")) {
          return Response.json({ kind: "json", value: { type: "chat", content: "pong" } });
        }
        return Response.json({ kind: "json", value: { models: [{ id: "gpt-4o" }, { id: "gpt-4.1" }] } });
      },
    });

    await vi.waitFor(() => {
      const apiKeyInput = document.querySelector<HTMLInputElement>('[data-field="/apiKey"] input');
      expect(apiKeyInput?.type).toBe("password");
      expect(apiKeyInput?.value).toBe("");
    }, { timeout: 3000 });

    const testBtn = await vi.waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-operation="testModel"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    testBtn.click();

    await vi.waitFor(() => {
      expect(document.querySelector(".mc-test-status")?.textContent).toContain("pong");
    });
    expect(readOps.some((entry) => String(entry.operationId).endsWith(".testModel"))).toBe(true);

    const discoverBtn = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Fetch model list")!;
    discoverBtn.click();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("gpt-4.1");
    });
    expect(readOps.some((entry) => String(entry.operationId).endsWith(".discover"))).toBe(true);

    const addManuallyBtn = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Add manually");
    expect(addManuallyBtn).toBeDefined();
    addManuallyBtn!.click();

    const cancelBtn = await vi.waitFor(() => {
      const actions = document.querySelector(".sdk-owner-form-actions");
      expect(actions).not.toBeNull();
      const buttons = [...actions!.querySelectorAll<HTMLButtonElement>("button")];
      expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Cancel", "Add model"]);
      return buttons[0]!;
    }, { timeout: 3000 });
    cancelBtn.click();

    await vi.waitFor(() => {
      expect(document.querySelector(".sdk-owner-form-actions")).toBeNull();
    });
    const addModel = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Add model");
    expect(addModel).toBeDefined();
    addModel!.click();

    const parameterTab = await vi.waitFor(() => {
      const tab = [...document.querySelectorAll<HTMLButtonElement>(".mc-model-form-tabs [role=tab]")]
        .find((item) => item.textContent?.trim() === "Parameters");
      expect(tab).toBeDefined();
      return tab!;
    }, { timeout: 3000 });
    parameterTab.click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-field="/model"] input')).not.toBeNull();
      expect(document.querySelector('[data-field="/contextWindow"] input')?.getAttribute("placeholder")).toBe("262144");
    });
    const preset = [...document.querySelectorAll<HTMLButtonElement>(".mc-model-form-presets button")]
      .find((item) => item.textContent?.trim() === "128K")!;
    preset.click();
    await vi.waitFor(() =>
      expect(document.querySelector<HTMLInputElement>('[data-field="/contextWindow"] input')?.value).toBe("131072"));

    const capabilityTab = [...document.querySelectorAll<HTMLButtonElement>(".mc-model-form-tabs [role=tab]")]
      .find(button => button.textContent?.trim() === "Capabilities")!;
    capabilityTab.click();
    const restoreDirectory = () => [...document.querySelectorAll<HTMLButtonElement>('[data-field="/capabilities"] button')]
      .find(button => button.textContent?.trim() === "Follow directory");
    const restoreButton = await vi.waitFor(() => {
      expect(document.querySelector('[data-field="/capabilities"]')?.textContent).toContain("Image input");
      expect(restoreDirectory()).toBeDefined();
      return restoreDirectory()!;
    });
    restoreButton.click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-field="/capabilities"]')?.textContent).toContain("Reasoning");
      expect(restoreDirectory()).toBeUndefined();
    });
  });

  it("mounts model-usage panel, shows domain defaults, vector rebuild banner/button from owner outputs, and agent usages", async () => {
    await openBuiltPanel(usageUse, builtUsage, {
      read(request) {
        const slot = request.memberPath.at(-1)!.member;
        if ("operations" in request && request.operations) {
          if (slot === "usageForm") {
            return Response.json({
              status: "ready",
              value: {
                save: {
                  kind: "form.save",
                  handlerRef: `${MODEL_USAGE}.save`,
                  label: "Save model usage",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          if (slot === "rebuildVectors") {
            return Response.json({
              status: "ready",
              value: {
                rebuildVectors: {
                  kind: "action",
                  handlerRef: REBUILD_VECTORS,
                  label: "Rebuild vectors",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          if (slot === "pauseVectorRebuild") {
            return Response.json({
              status: "ready",
              value: {
                pauseVectorRebuild: {
                  kind: "action",
                  handlerRef: PAUSE_VECTOR_REBUILD,
                  label: "Pause rebuild",
                  effect: "write",
                  target: { source: "input", input: "target" },
                  inputSchema: {},
                  resultSchema: {},
                  batch: false,
                },
              },
            });
          }
          return Response.json({ status: "ready", value: {} });
        }
        if (slot === "usageForm") {
          return Response.json({
            status: "ready",
            value: {
              values: { defaultModel: "gpt-4o", defaultReasoningLevel: "low", embeddingModel: "embed-3" },
              sections: [{ key: "defaults", title: "Domain defaults" }],
              fields: [
                {
                  path: "/defaultModel",
                  section: "defaults",
                  label: "Domain default chat model",
                  required: false,
                  readOnly: false,
                  valueSchema: { type: "string" },
                  control: {
                    kind: "select",
                    options: [
                      { value: "@none", label: "No default", description: null, disabled: false, disabledReason: null },
                      { value: "gpt-4o", label: "gpt-4o", description: null, disabled: false, disabledReason: null },
                    ],
                  },
                },
                {
                  path: "/defaultReasoningLevel",
                  section: "defaults",
                  label: "Reasoning level",
                  required: false,
                  readOnly: false,
                  valueSchema: { type: "string" },
                  control: {
                    kind: "select",
                    options: [
                      { value: "default", label: "Default (omit)", description: null, disabled: false, disabledReason: null },
                      { value: "low", label: "Low", description: null, disabled: false, disabledReason: null },
                    ],
                  },
                },
                {
                  path: "/embeddingModel",
                  section: "defaults",
                  label: "Domain embedding model",
                  required: false,
                  readOnly: false,
                  valueSchema: { type: "string" },
                  control: {
                    kind: "select",
                    options: [
                      { value: "@none", label: "No embedding", description: null, disabled: false, disabledReason: null },
                      { value: "embed-3", label: "embed-3 · 1536 dim", description: null, disabled: false, disabledReason: null },
                    ],
                  },
                },
              ],
              errors: [],
              save: { method: "POST", path: "/api/data-query/model-settings/save", bodySchema: {} },
            },
          });
        }
        if (slot === "vectorStatus") {
          return Response.json({
            status: "ready",
            value: {
              primaryKey: "domain",
              label: "Rebuild needed",
              fields: {
                stateLabel: "Rebuild needed",
                progress: "0 / 10",
                message: "Embedding configuration changed; rebuild vectors (0/10).",
                tone: "warning",
              },
              outputs: {
                configured: true,
                state: "PENDING",
                tone: "warning",
                alive: false,
                canRebuild: true,
                canResume: false,
                canPause: false,
              },
            },
          });
        }
        return Response.json({ status: "empty" });
      },
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Embedding configuration changed; rebuild vectors (0/10).");
      const form = document.querySelector(".mu-form-wrap");
      expect(form?.querySelector('[data-field="/defaultModel"]'), form?.textContent?.trim()).toBeTruthy();
      expect(form?.querySelector('[data-field="/defaultReasoningLevel"]')).toBeTruthy();
    }, { timeout: 3000 });
    const rebuildBtn = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Rebuild vectors");
    expect(rebuildBtn).toBeDefined();
  });
});
