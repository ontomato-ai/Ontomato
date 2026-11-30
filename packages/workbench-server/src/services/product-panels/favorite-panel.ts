import { z } from "zod";
import { localizedApplicationText } from "@ontomato/contracts/application-metadata";
import { parseDashboardCardPrimaryKey } from "@ontomato/contracts/dashboard";
import type { PanelOperationTargetTypes } from "@ontomato/contracts/panel-operations";
import { favoriteMoveDirectionSchema } from "@ontomato/contracts/platform-home";
import {
  ADD_FAVORITE,
  AGENT_DEFINITION,
  AGENT_SESSION,
  APPLICATION,
  DASHBOARD,
  DASHBOARD_CARD,
  FAVORITE,
  MOVE_FAVORITE,
  REMOVE_FAVORITE,
} from "@ontomato/contracts/platform-object-types";
import { resolveLocale, tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";
import { assistantStore } from "../assistant/store";
import { getOwnedDashboard } from "../dashboard/access";
import { readCustomerRecord } from "../ontology-model/customer-reads";
import { isExcludedFavoriteApplication, resolveFavoriteObjectTitle } from "../platform-home/panel-reads";
import { addFavoriteTarget, moveFavoriteTarget, removeFavoriteTarget } from "../platform-home/service";
import { cleanSessionDisplayTitle } from "./agent-session-panel";
import { applicationCatalogueClient } from "./application-catalogue";
import type { PanelOperationHost, PanelWriteServerOperation, SinglePanelOperationOutcome } from "./server-operations";

export const FAVORITE_TARGET_TYPES: PanelOperationTargetTypes = {
  platformTypes: [APPLICATION, AGENT_DEFINITION, DASHBOARD, DASHBOARD_CARD, AGENT_SESSION],
  customerObjects: true,
};

const favoriteTargetSchema = z.object({
  kind: z.literal("object"),
  objectType: z.string().min(1).max(200),
  primaryKey: z.string().min(1).max(1000),
}).strict().refine(
  ({ objectType }) => !objectType.startsWith("platform:") || FAVORITE_TARGET_TYPES.platformTypes!.includes(objectType),
  "Unsupported favorite target type",
);

const addInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
}).strict();

const emptyInputSchema = z.object({}).strict();

const moveInputSchema = z.object({
  direction: favoriteMoveDirectionSchema,
}).strict();

const addResultSchema = z.object({ favorited: z.literal(true) }).strict();
const removeResultSchema = z.object({ favorited: z.literal(false) }).strict();
const moveResultSchema = z.object({ moved: z.literal(true) }).strict();

function favoriteAffected(objectType: string, primaryKey: string) {
  return {
    objectTypes: objectType === AGENT_DEFINITION
      ? [FAVORITE, objectType, APPLICATION]
      : [FAVORITE, objectType],
    objects: [
      { objectType, primaryKey },
    ],
  };
}

async function resolveTargetNameAndVerify(
  host: PanelOperationHost,
  objectType: string,
  primaryKey: string,
  suppliedTitle?: string,
): Promise<string> {
  const { owner, credentials } = host.executor;
  const language = resolveLocale(host.locale ?? credentials.locale);
  if (objectType === APPLICATION) {
    if (isExcludedFavoriteApplication(primaryKey)) {
      throw new HttpError(400, tForLocale(language, "panels.productCatalog.favoriteNotAllowed"), "FAVORITE_NOT_ALLOWED");
    }
    const apps = await applicationCatalogueClient(credentials).navigation();
    const app = apps.find(entry => entry.id === primaryKey);
    if (!app) {
      throw new HttpError(404, tForLocale(language, "panels.productCatalog.applicationNotFound"), "NOT_FOUND");
    }
    return localizedApplicationText(app.names, language) ?? app.id;
  }
  if (objectType === AGENT_DEFINITION) {
    const { assistantService } = await import("../assistant/service");
    const { agents } = await assistantService.agents(owner, credentials);
    const agent = agents.find(entry => entry.id === primaryKey && entry.enabled);
    if (!agent) {
      throw new HttpError(404, tForLocale(language, "panels.agentDefinition.notFound"), "NOT_FOUND");
    }
    return agent.name;
  }
  if (objectType === DASHBOARD) {
    const detail = await getOwnedDashboard(owner.userId, owner.domainId, primaryKey);
    return detail.name;
  }
  if (objectType === DASHBOARD_CARD) {
    const { dashboardId, cardId } = parseDashboardCardPrimaryKey(primaryKey);
    const detail = await getOwnedDashboard(owner.userId, owner.domainId, dashboardId);
    for (const group of detail.groups) {
      const match = group.metrics.find(c => c.id === cardId) ?? group.charts.find(c => c.id === cardId);
      if (match) return match.name;
    }
    throw new HttpError(404, "Dashboard card not found", "NOT_FOUND");
  }
  if (objectType === AGENT_SESSION) {
    const session = await assistantStore.session(primaryKey, owner);
    return cleanSessionDisplayTitle(session.title, tForLocale(language, "panels.agentSession.untitled"));
  }
  if (objectType.startsWith("platform:")) {
    throw new HttpError(400, `Type '${objectType}' cannot be favorited`, "FAVORITE_TYPE_UNSUPPORTED");
  }
  const record = await readCustomerRecord(owner, credentials, objectType, primaryKey);
  const resolved = resolveFavoriteObjectTitle(primaryKey, suppliedTitle, record);
  if (!resolved.available) {
    throw new HttpError(404, "Object not found or unavailable", "NOT_FOUND");
  }
  return suppliedTitle?.trim() || resolved.title;
}

async function resolveFavoriteDisplayLabel(host: PanelOperationHost, objectType: string, primaryKey: string): Promise<string> {
  try {
    return await resolveTargetNameAndVerify(host, objectType, primaryKey);
  } catch {
    return primaryKey;
  }
}

export const favoriteServerOperations: readonly PanelWriteServerOperation[] = [
  {
    handlerRef: ADD_FAVORITE,
    labelKey: "panels.favorite.add",
    kind: "action",
    binding: { kind: "PlatformOperation", id: ADD_FAVORITE },
    effect: "write",
    batch: false,
    targetTypes: FAVORITE_TARGET_TYPES,
    targetInput: "target",
    targetSchema: favoriteTargetSchema,
    inputSchema: addInputSchema,
    resultSchema: addResultSchema,
    async targetLabel(host, { objectType, primaryKey }) {
      return resolveFavoriteDisplayLabel(host, objectType, primaryKey);
    },
    done(host, name) {
      return tForLocale(host.locale, "panels.favorite.added", { name });
    },
    async execute(host: PanelOperationHost, target, input): Promise<SinglePanelOperationOutcome> {
      const { objectType, primaryKey } = favoriteTargetSchema.parse(target);
      const parsed = addInputSchema.parse(input);
      try {
        const title = await resolveTargetNameAndVerify(host, objectType, primaryKey, parsed.title);
        await addFavoriteTarget(host.executor.owner, { objectType, primaryKey, title });
        return {
          kind: "success",
          data: { favorited: true },
          affected: favoriteAffected(objectType, primaryKey),
        };
      } catch (error) {
        if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
        return { kind: "refusal", code: error.code ?? "FAVORITE_REFUSED", message: error.message };
      }
    },
  },
  {
    handlerRef: REMOVE_FAVORITE,
    labelKey: "panels.favorite.remove",
    kind: "action",
    binding: { kind: "PlatformOperation", id: REMOVE_FAVORITE },
    effect: "write",
    batch: false,
    targetTypes: FAVORITE_TARGET_TYPES,
    targetInput: "target",
    targetSchema: favoriteTargetSchema,
    inputSchema: emptyInputSchema,
    resultSchema: removeResultSchema,
    async targetLabel(host, { objectType, primaryKey }) {
      return resolveFavoriteDisplayLabel(host, objectType, primaryKey);
    },
    done(host, name) {
      return tForLocale(host.locale, "panels.favorite.removed", { name });
    },
    async execute(host: PanelOperationHost, target): Promise<SinglePanelOperationOutcome> {
      const { objectType, primaryKey } = favoriteTargetSchema.parse(target);
      await removeFavoriteTarget(host.executor.owner, { objectType, primaryKey });
      return {
        kind: "success",
        data: { favorited: false },
        affected: favoriteAffected(objectType, primaryKey),
      };
    },
  },
  {
    handlerRef: MOVE_FAVORITE,
    labelKey: "panels.favorite.move",
    kind: "action",
    binding: { kind: "PlatformOperation", id: MOVE_FAVORITE },
    effect: "write",
    batch: false,
    targetTypes: FAVORITE_TARGET_TYPES,
    targetInput: "target",
    targetSchema: favoriteTargetSchema,
    inputSchema: moveInputSchema,
    resultSchema: moveResultSchema,
    async targetLabel(host, { objectType, primaryKey }) {
      return resolveFavoriteDisplayLabel(host, objectType, primaryKey);
    },
    async execute(host: PanelOperationHost, target, input): Promise<SinglePanelOperationOutcome> {
      const { objectType, primaryKey } = favoriteTargetSchema.parse(target);
      const { direction } = moveInputSchema.parse(input);
      await moveFavoriteTarget(host.executor.owner, { objectType, primaryKey }, direction);
      return {
        kind: "success",
        data: { moved: true },
        affected: favoriteAffected(objectType, primaryKey),
      };
    },
  },
];
