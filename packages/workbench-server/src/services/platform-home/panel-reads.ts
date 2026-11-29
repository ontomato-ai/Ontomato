import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { FAVORITE, PRODUCT_PANEL } from "@ontomato/contracts/platform-object-types";
import { findCurrentProduct } from "../../infrastructure/product-current";
import { tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { HttpError } from "../../utils/errors";
import type { ProductOwner } from "../product-governance/service-authentication";
import { definitionVisibleInRange, panelUseForbidden, type DefinitionVisibilityRange } from "../product-panels/access";
import { localReadRegistration, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { panelDefinition } from "../product-panels/render-definitions";
import { isFavoriteTarget, readAllFavoriteState, readHomePanel } from "./service";
import { platformHomeStore } from "./store";

export function favoriteFieldLabels(locale?: string) {
  return {
    className: tForLocale(locale, "panels.favorite.className"),
    primaryKey: tForLocale(locale, "panels.favorite.primaryKey"),
    title: tForLocale(locale, "panels.favorite.title"),
  };
}

type FavoriteStatusParams = {
  object?: { className: string; primaryKey: string };
  objectType?: string;
  primaryKey?: string;
};

export async function readFavoriteStatus(
  owner: ProductOwner, locale: string | undefined, params: FavoriteStatusParams,
): Promise<PanelRecord> {
  const objectType = params.object?.className ?? params.objectType;
  const primaryKey = params.object?.primaryKey ?? params.primaryKey;
  if (!objectType || !primaryKey) {
    throw new HttpError(400, "Favorite status requires object or objectType and primaryKey", "INVALID_REQUEST");
  }
  const [favorited, state] = await Promise.all([
    isFavoriteTarget(owner, objectType, primaryKey),
    readAllFavoriteState(owner),
  ]);
  const pinnedObj = !objectType.startsWith("platform:")
    ? state.pinnedObjects.find(item => item.className === objectType && item.primaryKey === primaryKey)
    : undefined;
  const title = pinnedObj?.title ?? "";
  return {
    className: objectType,
    primaryKey,
    label: title || primaryKey,
    fields: {
      className: objectType,
      primaryKey,
      title,
      status: "",
    },
    fieldLabels: favoriteFieldLabels(locale),
    outputs: {
      favorited,
      className: objectType,
      primaryKey,
      title,
    },
  };
}

export const favoriteStatusRead = localReadRegistration(FAVORITE, "status", {
  read: (owner, _ranges, _facts, credentials, _key, params) =>
    readFavoriteStatus(owner, credentials.locale, params as FavoriteStatusParams),
});

async function homePanelRecord(
  owner: ProductOwner, locale: string | undefined,
  readPanel: (id: string) => Promise<{ id: string; name: string; description: string } | null>,
): Promise<PanelRecord> {
  const panelWord = (key: string) => tForLocale(locale, `panels.productCatalog.panel.${key}`);
  const homePanelId = await platformHomeStore.homePanelId(owner);
  const defaultHome: PanelRecord = {
    primaryKey: "default",
    className: PRODUCT_PANEL,
    label: panelWord("defaultHome"),
    fields: {
      panelId: "",
      panelName: panelWord("defaultHome"),
      isCustomHome: false,
      unavailable: false,
      unavailableReason: "",
    },
    outputs: {
      isCustomHome: false,
      panelId: "",
      unavailable: false,
    },
  };
  if (!homePanelId) return defaultHome;
  try {
    const panel = await readPanel(homePanelId);
    if (!panel) return defaultHome;
    const label = panel.name || panel.id;
    return {
      primaryKey: panel.id,
      className: PRODUCT_PANEL,
      label,
      ...(panel.description ? { subtitle: panel.description } : {}),
      fields: {
        panelId: panel.id,
        panelName: label,
        isCustomHome: true,
        unavailable: false,
        unavailableReason: "",
      },
      outputs: {
        isCustomHome: true,
        panelId: panel.id,
        unavailable: false,
      },
    };
  } catch (error) {
    const reason = error instanceof Error && error.message
      ? error.message
      : panelWord("homeUnavailable");
    return {
      primaryKey: homePanelId,
      className: PRODUCT_PANEL,
      label: homePanelId,
      fields: {
        panelId: homePanelId,
        panelName: homePanelId,
        isCustomHome: true,
        unavailable: true,
        unavailableReason: reason,
      },
      outputs: {
        isCustomHome: true,
        panelId: homePanelId,
        unavailable: true,
      },
    };
  }
}

export function readHomePanelRecord(owner: ProductOwner, viewer: AssistantCredentials) {
  return homePanelRecord(owner, viewer.locale, () => readHomePanel(owner, viewer));
}

export function readRegisteredHomePanel(owner: ProductOwner, locale: string | undefined, range: DefinitionVisibilityRange) {
  return homePanelRecord(owner, locale, async id => {
    const row = await findCurrentProduct(owner.domainId, "panel", id);
    if (!row) throw new HttpError(404, "Current product definition not found", "PRODUCT_UNAVAILABLE");
    if (!definitionVisibleInRange(row, range, owner.domainId)) throw panelUseForbidden(locale);
    return panelDefinition(row, false);
  });
}

export const homePanelDataReadRegistrations: RegisteredDataReadRegistration[] = [
  localReadRegistration(PRODUCT_PANEL, "homePanel", {
    visibility: [{ kind: "PANEL", verbs: ["USE"] }],
    read: (owner, ranges, _facts, credentials) =>
      readRegisteredHomePanel(owner, credentials.locale, ranges!.PANEL.USE),
  }),
];
