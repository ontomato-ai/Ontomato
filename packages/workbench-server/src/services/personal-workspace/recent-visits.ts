import { localizedApplicationText } from "@ontomato/contracts/application-metadata";
import { panelReadParameterSchemas, type PanelRecord } from "@ontomato/contracts/panel-projection";
import { RECENT_VISIT } from "@ontomato/contracts/platform-object-types";
import { resolveLocale, tForLocale } from "../../i18n";
import { APPLICATION_NAVIGATION_READ, applicationNavigationFactsSchema } from "../product-panels/application-catalogue";
import { formatShortDateTime } from "../product-panels/agent-session-panel";
import { ownerReadRegistration, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { personalWorkspaceStore } from "./store";

const recentText = (locale: string | undefined, key: string) => tForLocale(locale, `panels.recentVisit.${key}`);

function extractVisitContext(rawPath: string): string {
  const url = new URL(rawPath, "https://workspace.invalid");
  const objectKey = url.searchParams.get("key") ?? url.searchParams.get("primaryKey");
  if (objectKey?.trim()) return objectKey.trim();
  const sessionId = url.searchParams.get("sessionId");
  if (sessionId?.trim()) return sessionId.trim().slice(0, 8);
  return "";
}

export const recentVisitDataReadRegistrations: RegisteredDataReadRegistration[] = [
  ownerReadRegistration(RECENT_VISIT, "list", ({ owner, credentials, params }) => {
    const limit = Math.min(20, panelReadParameterSchemas.limit.optional().parse(params.limit) ?? 8);
    return {
      call: APPLICATION_NAVIGATION_READ,
      async present(facts): Promise<PanelRecord[]> {
        const catalog = applicationNavigationFactsSchema.parse(facts);
        const visits = await personalWorkspaceStore.recent(owner);
        const language = resolveLocale(credentials.locale);
        const fieldLabels = {
          title: recentText(credentials.locale, "title"),
          appName: recentText(credentials.locale, "appName"),
          context: recentText(credentials.locale, "context"),
          visitedAt: recentText(credentials.locale, "visitedAt"),
        };

        const appsById = new Map(catalog.map(app => [app.id, app]));
        const visible = catalog.length > 0
          ? visits.filter(item => appsById.has(item.appId))
          : visits;

        return visible.slice(0, limit).map(item => {
          const app = appsById.get(item.appId);
          const appName = app ? (localizedApplicationText(app.names, language) ?? app.id) : item.appId;
          const context = extractVisitContext(item.path);
          const formattedVisitedAt = formatShortDateTime(item.visitedAt, language);
          const subtitle = [
            appName && appName !== item.title ? appName : "",
            context && context !== item.title ? context : "",
            formattedVisitedAt,
          ].filter(Boolean).join(" · ");
          return {
            className: RECENT_VISIT,
            primaryKey: item.path,
            label: item.title,
            ...(subtitle ? { subtitle } : {}),
            fields: {
              appId: item.appId,
              appName,
              icon: app?.icon ?? "",
              title: item.title,
              context,
              path: item.path,
              visitedAt: item.visitedAt,
            },
            fieldLabels,
            outputs: {
              openPath: item.path,
            },
          };
        });
      },
    };
  }),
];
