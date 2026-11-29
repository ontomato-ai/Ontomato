import { platformReadResultShapes } from "@ontomato/contracts/platform-object-types";
import { qualifiedTable as t } from "../../postgres";
import type { QueryableClient } from "../helpers";

export const DOMAIN_COMPONENT_RESULT_SHAPES_VERSION =
  "20261129_domain_component_result_shapes_v1";
export const DOMAIN_COMPONENT_RESULT_SHAPES_NAME =
  "domain component owner result shape migration";

interface ComponentRow {
  domain_id: string;
  id: string;
  definition: {
    declaration?: {
      data?: Record<string, { results?: unknown }>;
    };
  };
}

const replacements = new Map<string, string>(
  [...platformReadResultShapes.values()].flatMap(shape =>
    (shape.replaces ?? []).map(retired => [retired, shape.id] as const),
  ),
);

/**
 * Owner result shapes replaced several centrally named 5.0 contracts. Persisted domain components were authored
 * against the old names; migrate their declarations before validation so existing applications keep opening.
 */
export async function migrateDomainComponentResultShapes(client: QueryableClient) {
  const rows = (await client.query(
    `SELECT domain_id,id,definition FROM ${t("domain_components")}`,
  )).rows as ComponentRow[];
  let componentsUpdated = 0;
  let referencesUpdated = 0;

  for (const row of rows) {
    const definition = structuredClone(row.definition);
    let changed = false;
    for (const datum of Object.values(definition.declaration?.data ?? {})) {
      if (!Array.isArray(datum.results)) continue;
      datum.results = datum.results.map(result => {
        const replacement = typeof result === "string" ? replacements.get(result) : undefined;
        if (!replacement) return result;
        changed = true;
        referencesUpdated++;
        return replacement;
      });
    }
    if (!changed) continue;
    await client.query(
      `UPDATE ${t("domain_components")}
          SET definition=$3::jsonb,revision=revision+1,updated_at=now()
        WHERE domain_id=$1 AND id=$2`,
      [row.domain_id, row.id, JSON.stringify(definition)],
    );
    componentsUpdated++;
  }

  return { componentsUpdated, referencesUpdated };
}
