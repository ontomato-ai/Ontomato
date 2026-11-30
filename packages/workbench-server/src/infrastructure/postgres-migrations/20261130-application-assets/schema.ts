import { qualifiedTable as t } from "../../postgres";
import type { QueryableClient } from "../helpers";

/**
 * Current published static asset bytes and metadata per domain application.
 * Replaced atomically on each application publish or rollback; historical versions live in the
 * application's git workspace commits.
 */
export async function ensureApplicationAssetsSchema(client: QueryableClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${t("application_assets")} (
      domain_id text NOT NULL,
      app_id text NOT NULL,
      path text NOT NULL,
      digest text NOT NULL,
      mime text NOT NULL,
      size integer NOT NULL,
      bytes bytea NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (domain_id, app_id, path)
    );
    CREATE INDEX IF NOT EXISTS application_assets_digest_idx
      ON ${t("application_assets")} (domain_id, app_id, digest, path);
  `);
}
