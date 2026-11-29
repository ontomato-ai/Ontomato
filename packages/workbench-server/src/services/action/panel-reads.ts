import { presentedRegisteredDataRead, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { z } from "zod";
import { sandboxCapabilitySchema } from "@ontomato/contracts/data-adapters";
import { ACTION, DELETE_ACTION, TRIAL_ACTION } from "@ontomato/contracts/panel-client-requests";
import type { UnavailableObjectAction } from "@ontomato/contracts/platform-type-table";
import type { PanelOperationDeclaration } from "@ontomato/contracts/panel-operations";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { config } from "../../config/application";
import { createLogger } from "../../logging/logger";
import { tForLocale } from "../../i18n";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";
import { backendGet, backendPost, buildBackendHeaders } from "../../utils/backend-client";
import { ownerEnvelopeSchema } from "../product-panels/data-query-operations";
import type { ProductOwner } from "../product-governance/service-authentication";
import { objectActionDeclaration, readRefusal, storedObjectActionSchema } from "./object-actions";
import { sandboxPermissionPresentation } from "../product-panels/sandbox-permission";
import { describeServerOperation, panelServerOperation } from "../product-panels/server-operations";

const actionCountSchema = z.object({ total: z.number().int().nonnegative() }).strict();

const logger = createLogger("action-panel-reads");
const listedActionSchema = storedObjectActionSchema.pick({ id: true }).extend({
  target: z.unknown(),
  function: z.unknown(),
});
const listedTargetSchema = storedObjectActionSchema.shape.target.unwrap().pick({ className: true });

/** One published Action for an author's type table: its target object type (or null when targetless), name, and declaration. */
export interface ObjectActionEntry {
  className: string | null;
  name: string;
  declaration: PanelOperationDeclaration;
  /** Customer object types declared in `definition.affects`, when present. */
  affects?: string[];
}

/** Reads the action owner's payload as the viewer, or raises its refusal. */
function actionOwner(viewer: AssistantCredentials) {
  const options = { headers: buildBackendHeaders(viewer.token, undefined, viewer.locale, viewer.apiKey, viewer.headers) };
  const base = config.dataQuery.baseUrl.replace(/\/$/, "");
  return async function owner(name: string, path: string, body: unknown): Promise<unknown> {
    const response = body === undefined
      ? await backendGet(name, base + path, options)
      : await backendPost(name, base + path, body, options);
    const envelope = ownerEnvelopeSchema.parse(JSON.parse(response.text));
    if (!envelope.success) throw readRefusal(envelope, "ACTION_READ_FAILED", "The owner could not read the actions");
    return envelope.data;
  };
}

/** The object Actions an author's type table declares, and the published ones it cannot, each with the reason. */
export interface ObjectActionCatalog {
  actions: ObjectActionEntry[];
  unavailableActions: UnavailableObjectAction[];
}

/**
 * The published Actions of the viewer's domain that run on an object, each with the object type its stored target
 * names, its stored name and its static declaration; with an object type, only that type's. One owner read serves a
 * whole type table. It needs only the viewer's verified credentials: the owner reads the domain and judges the grants.
 */
export async function readObjectActions(viewer: AssistantCredentials, objectType?: string): Promise<ObjectActionCatalog> {
  const owner = actionOwner(viewer);
  return presentObjectActionCatalog(
    await owner("action-object-catalog", "/action/queryList", { purpose: "execute", status: "PUBLISHED" }),
    objectType,
  );
}

export function presentObjectActionCatalog(payload: unknown, objectType?: string): ObjectActionCatalog {
  const published = z.array(z.unknown()).parse(payload);
  const actions: ObjectActionEntry[] = [];
  const unavailableActions: UnavailableObjectAction[] = [];
  for (const raw of published) {
    const listed = listedActionSchema.safeParse(raw);
    if (!listed.success) {
      logger.warn("The action owner returned a published record without a usable ID");
      continue;
    }
    const { id, target, function: storedFunction } = listed.data;
    const classified = listedTargetSchema.safeParse(target);
    const actualType = classified.success ? classified.data.className : undefined;
    if (objectType !== undefined && objectType !== actualType) continue;
    const identity = { id, ...(actualType === undefined ? {} : { objectType: actualType }) };

    if (storedFunction == null) {
      unavailableActions.push({ ...identity, reason: "The stored function definition is missing." });
      continue;
    }
    const stored = storedObjectActionSchema.safeParse(raw);
    if (!stored.success) {
      const issue = stored.error.issues[0]!;
      const field = issue.path.length ? `field '${issue.path.join(".")}'` : "definition";
      unavailableActions.push({ ...identity, reason: `Invalid stored action ${field}: ${issue.message}` });
      continue;
    }
    const action = stored.data;
    const affects = [...new Set(action.definition?.affects ?? [])];
    actions.push({
      className: action.target?.className ?? null,
      name: action.name,
      declaration: objectActionDeclaration(action),
      ...(affects.length > 0 && { affects }),
    });
  }
  return { actions, unavailableActions };
}

/** Presents successful action payloads without reading the owner again. */
export function createActionPanelReadPresenter(locale?: string) {
  const translate = (key: string) => tForLocale(locale, key);
  return {
    sandboxCapability(payload: unknown): PanelRecord {
      const { status, supported, canCreateAndDrop, reason, probeNote } = sandboxCapabilitySchema.parse(payload);
      const sandbox = sandboxPermissionPresentation({ status, reason }, locale);
      return {
        primaryKey: "domain",
        label: translate("panels.dataAdapters.sandbox.title"),
        fields: { sandboxStatus: sandbox.status, sandboxDetail: sandbox.detail },
        fieldLabels: {
          sandboxStatus: translate("panels.dataAdapters.sandbox.status"),
          sandboxDetail: translate("panels.dataAdapters.sandbox.detail"),
        },
        tones: { sandboxStatus: sandbox.tone },
        outputs: {
          sandboxStatus: status,
          sandboxSupported: supported,
          sandboxCanCreateAndDrop: canCreateAndDrop,
          sandboxReason: reason,
          sandboxProbeNote: probeNote,
        },
      };
    },
  };
}

export function createActionReadAdapter(_reader: ProductOwner, viewer: AssistantCredentials, _callerUserName?: string) {
  const owner = actionOwner(viewer);
  const present = createActionPanelReadPresenter(viewer.locale);
  return {
    async sandboxCapability() {
      return present.sandboxCapability(await owner("action-sandbox-capability", "/action/sandboxCapability", undefined));
    },
    async count() {
      const { total } = actionCountSchema.parse(await owner("action-count", "/action/queryList", { countOnly: true }));
      return { rows: [], total };
    },
    /** The published object Actions for an author's type table: `readObjectActions` as this viewer. */
    objectActions: (objectType?: string) => readObjectActions(viewer, objectType),
    [`${TRIAL_ACTION}.describe`]() {
      return describeServerOperation(panelServerOperation(TRIAL_ACTION), viewer.locale);
    },
    [`${DELETE_ACTION}.describe`]() {
      return describeServerOperation(panelServerOperation(DELETE_ACTION), viewer.locale);
    },
  };
}

const actionPresenterMethods = [
  "sandboxCapability",
] as const;

export const actionDataReadRegistrations: RegisteredDataReadRegistration[] = actionPresenterMethods.map(method =>
  presentedRegisteredDataRead(ACTION, method, createActionPanelReadPresenter));
