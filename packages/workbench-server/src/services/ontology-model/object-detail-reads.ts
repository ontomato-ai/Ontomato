import { z } from "zod";
import { saveObjectDetailValuesSchema } from "@ontomato/contracts/object-detail";
import type { PanelFormDescription, PanelFormValues, PanelRecord } from "@ontomato/contracts/panel-projection";
import { OBJECT_TYPE, PRODUCT_PANEL, SAVE_OBJECT_DETAIL_PANEL } from "@ontomato/contracts/platform-object-types";
import { tForLocale } from "../../i18n";
import { findCurrentProduct } from "../../infrastructure/product-current";
import { cachedZodToRuntimeJsonSchema } from "../../utils/zod-json-schema";
import type { ProductOwner } from "../product-governance/service-authentication";
import { definitionVisibleInRange, type DefinitionVisibilityRange } from "../product-panels/access";
import { findDetailPanel, findObjectDetailPanelId } from "../product-panels/object-detail";
import { stableJson } from "../product-panels/java-panel-reads";
import { localReadPlan, type RegisteredDataReadRegistration, type RegisteredLocalDataRead } from "../product-panels/registered-data-read";

export const objectDetailText = (locale: string | undefined, key: string) =>
  tForLocale(locale, `panels.objectDetail.${key}`);

export function createObjectDetailReadAdapter(
  owner: ProductOwner, locale: string | undefined, canConfigure: boolean, panelUse: DefinitionVisibilityRange,
) {
  const text = (key: string) => objectDetailText(locale, key);
  const canUsePanel = (panel: Parameters<typeof definitionVisibleInRange>[0]) =>
    definitionVisibleInRange(panel, panelUse, owner.domainId);

  return {
    async record(className: string): Promise<PanelRecord> {
      const id = await findObjectDetailPanelId(owner.domainId, className);
      let panelStatus = "unconfigured";
      let panelId = "";
      let panelName = "";
      let unavailableReason = "";
      if (id !== null) {
        const detail = await findDetailPanel(owner.domainId, id);
        if (detail.status !== "available") {
          panelStatus = "unavailable";
          unavailableReason = text(detail.status);
          if (canConfigure) panelId = id;
        } else if (!canUsePanel(detail.panel)) {
          panelStatus = "forbidden";
          unavailableReason = text("forbidden");
          if (canConfigure) panelId = id;
        } else {
          panelStatus = "configured";
          panelId = id;
          panelName = detail.panel.name;
        }
      }
      return {
        className: OBJECT_TYPE, primaryKey: className, label: text("panelName"),
        outputs: { configured: id !== null, panelId, panelStatus, canConfigure },
        fields: { panelId, panelName, status: text(panelStatus), unavailableReason },
        fieldLabels: {
          panelId: text("panelId"), panelName: text("panelName"),
          status: text("status"), unavailableReason: text("unavailableReason"),
        },
      };
    },

    async form(className: string, values?: PanelFormValues): Promise<PanelFormDescription> {
      const id = await findObjectDetailPanelId(owner.domainId, className);
      const mapped = !canConfigure && id !== null ? await findCurrentProduct(owner.domainId, "panel", id) : undefined;
      const panelId = canConfigure || (mapped && canUsePanel(mapped)) ? id : null;
      return {
        fields: [{
          path: "/panelId", label: text("panelName"), help: text("formHelp"), required: false,
          valueSchema: cachedZodToRuntimeJsonSchema(saveObjectDetailValuesSchema.shape.panelId),
          control: { kind: "reference", objectType: PRODUCT_PANEL, multiple: false },
          readOnly: !canConfigure,
          ...(!canConfigure && { readOnlyReason: text("configureForbidden") }),
        }],
        values: { panelId: values && Object.hasOwn(values, "panelId") ? values.panelId : panelId },
        errors: [],
        save: {
          operation: SAVE_OBJECT_DETAIL_PANEL, method: "PUT", path: `/api/object-details/${encodeURIComponent(className)}`,
          bodySchema: cachedZodToRuntimeJsonSchema(saveObjectDetailValuesSchema),
        },
      };
    },
  };
}

function objectDetailRead(
  read: (adapter: ReturnType<typeof createObjectDetailReadAdapter>, className: string, params: Record<string, unknown>) => Promise<unknown>,
): RegisteredLocalDataRead {
  return {
    visibility: [{ kind: "PANEL", verbs: ["USE"] }],
    readJavaFacts: true,
    read(owner, ranges, facts, credentials, primaryKey, params) {
      const adapter = createObjectDetailReadAdapter(owner, credentials.locale, z.boolean().parse(facts), ranges!.PANEL.USE);
      return read(adapter, primaryKey!, params);
    },
  };
}

function registerObjectDetail(method: string, local: RegisteredLocalDataRead): RegisteredDataReadRegistration {
  return {
    typeId: OBJECT_TYPE, method,
    plan(context) {
      const plan = localReadPlan(context, local, { type: OBJECT_TYPE, name: "detailPanel", parameters: {} });
      return {
        ...plan,
        present: (results, presentContext) => context.cache.read(
          stableJson([OBJECT_TYPE, method, context.selection.primaryKey ?? null, context.params, results[0]]),
          async () => plan.present(results, presentContext),
        ),
      };
    },
  };
}

export const objectDetailDataReadRegistrations = [
  registerObjectDetail("detailPanel", objectDetailRead((adapter, key) => adapter.record(key))),
  registerObjectDetail("detailPanelForm", objectDetailRead((adapter, key, params) =>
    adapter.form(key, params.values as PanelFormValues | undefined))),
];
