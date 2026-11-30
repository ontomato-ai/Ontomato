import { ORG_UNIT, PERMISSION_POLICY, ROLE, USER } from "@ontomato/contracts/platform-object-types";
import {
  defaultReadRegistration, readyPayload, renderReadPayload, type RegisteredDataReadContext,
  type RegisteredDataReadRegistration, type RegisteredJavaCall,
} from "../product-panels/registered-data-read";
import { presentPolicyForm } from "./panel-reads";
import { loadPolicyWorkbenchCatalog } from "./policy-catalog";

function withPrimaryKey(selection: RegisteredDataReadContext["selection"], parameters: Record<string, unknown>) {
  return { ...parameters, ...(selection.primaryKey !== undefined && { primaryKey: selection.primaryKey }) };
}

async function effectiveAccessCall({ selection, params, owner, credentials, cache }: RegisteredDataReadContext) {
  const category = params.category as string | undefined;
  return {
    type: selection.typeId, name: selection.method,
    parameters: withPrimaryKey(selection, {
      ...(category && { category }),
      workbenchCatalog: await cache.read("governance-workbench-catalog",
        () => loadPolicyWorkbenchCatalog(owner.domainId, credentials.locale)),
    }),
  };
}

function customJavaRead(
  typeId: string, method: string,
  call: (context: RegisteredDataReadContext) => Promise<RegisteredJavaCall>,
): RegisteredDataReadRegistration {
  return {
    typeId, method,
    plan: async context => ({
      reads: [{ call: await call(context) }],
      present: results => readyPayload(results[0]).payload,
    }),
  };
}

export const governanceDataReadRegistrations: RegisteredDataReadRegistration[] = [
  defaultReadRegistration(ROLE, "query"),
  defaultReadRegistration(PERMISSION_POLICY, "query"),
  defaultReadRegistration(ORG_UNIT, "members"),
  defaultReadRegistration(ORG_UNIT, "positions"),
  defaultReadRegistration(USER, "query"),
  customJavaRead(USER, "effectiveAccess", effectiveAccessCall),
  customJavaRead(ROLE, "effectiveAccess", effectiveAccessCall),
  defaultReadRegistration(ROLE, "options"),
  defaultReadRegistration(ROLE, "resolve"),
  customJavaRead(PERMISSION_POLICY, "objectGrantCandidates", async ({ selection, params, owner, credentials }) => ({
    type: PERMISSION_POLICY, name: "objectGrantCandidates",
    parameters: withPrimaryKey(selection, {
      ...params,
      workbenchCatalog: await loadPolicyWorkbenchCatalog(owner.domainId, credentials.locale),
    }),
  })),
  {
    typeId: PERMISSION_POLICY, method: "form",
    plan: async context => {
      const { selection, params, owner, credentials, cache } = context;
      return {
        reads: [{
          call: {
            type: PERMISSION_POLICY, name: "form",
            parameters: withPrimaryKey(selection, {
              ...params,
              workbenchCatalog: await cache.read("governance-workbench-catalog",
                () => loadPolicyWorkbenchCatalog(owner.domainId, credentials.locale)),
            }),
          },
        }],
        present: results => renderReadPayload(readyPayload(results[0]).payload,
          value => presentPolicyForm(value, owner.domainId)),
      };
    },
  },
];
