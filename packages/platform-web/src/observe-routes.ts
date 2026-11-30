import { platformRoutes as routes } from "@ontomato/platform-shell/routes";
import type { RouteMeta, RouteRecordRaw } from "vue-router";

export interface ObserveRouteOptions {
  meta?: RouteMeta;
  props?: Record<string, unknown>;
}

/**
 * Legacy parameterised detail redirects (`/ops/turn/:turnKey`, `/ops/autotest/runs/:runId/cases/:caseId`) and the
 * `/ops` root redirect to the frame-conversation entry (`/ops/diagnosis`).
 * Every operations diagnosis page renders through the dedicated operations application frame (`builtin-product-ops-frame`).
 */
export function observePageRoutes(_options: ObserveRouteOptions = {}): RouteRecordRaw[] {
  return [
    {
      ...routes.turnDetail,
      redirect: (to) => {
        const turnKey = typeof to.params.turnKey === "string" ? to.params.turnKey : "";
        return turnKey
          ? { path: routes.turn.path, query: { ...to.query, selected: turnKey } }
          : { path: routes.turn.path };
      },
    },
    {
      ...routes.caseDetail,
      redirect: (to) => {
        const runId = typeof to.params.runId === "string" ? to.params.runId : "";
        const caseId = typeof to.params.caseId === "string" ? to.params.caseId : "";
        return runId && caseId
          ? { path: "/ops/autotest/case", query: { ...to.query, selected: `${runId}::${caseId}` } }
          : { path: routes.results.path };
      },
    },
  ];
}

export const observeRoutes = {
  root: {
    ...routes.ops,
    redirect: routes.diagnosis.path,
  },
};
