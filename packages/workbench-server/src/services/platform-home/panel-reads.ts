import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { FAVORITE } from "@ontomato/contracts/platform-object-types";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";
import type { ProductOwner } from "../product-governance/service-authentication";
import { localReadRegistration } from "../product-panels/registered-data-read";
import { isFavoriteTarget, readAllFavoriteState } from "./service";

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
