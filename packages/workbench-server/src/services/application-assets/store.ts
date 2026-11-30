import type { PoolClient } from "pg";
import {
  applicationAssetManifestSchema,
  type ApplicationAssetManifest,
  type ApplicationAssetMime,
} from "@ontomato/contracts/application-assets";
import { getPostgresPool as db, qualifiedTable as t } from "../../infrastructure/postgres";
import { transaction } from "../../infrastructure/postgres-transaction";

export interface ApplicationAssetRecord {
  path: string;
  digest: string;
  mime: ApplicationAssetMime;
  size: number;
  bytes: Buffer;
}

type QueryClient = Pick<PoolClient, "query">;
const queryable = (client?: QueryClient) => client ?? db();

export const applicationAssetsStore = {
  /** Lists current asset metadata (without loading binary bytes) for an application. */
  async listManifest(domainId: string, appId: string, client?: QueryClient): Promise<ApplicationAssetManifest> {
    const { rows } = await queryable(client).query<{
      path: string;
      digest: string;
      mime: ApplicationAssetMime;
      size: number;
    }>(
      `SELECT path, digest, mime, size
       FROM ${t("application_assets")}
       WHERE domain_id = $1 AND app_id = $2
       ORDER BY path ASC`,
      [domainId, appId],
    );
    const manifest: Record<string, { digest: string; mime: ApplicationAssetMime; size: number }> = {};
    for (const row of rows) {
      manifest[row.path] = { digest: row.digest, mime: row.mime, size: Number(row.size) };
    }
    return applicationAssetManifestSchema.parse(manifest);
  },

  /** Lists full current asset records including binary bytes for an application. */
  async listAll(domainId: string, appId: string, client?: QueryClient): Promise<ApplicationAssetRecord[]> {
    const { rows } = await queryable(client).query<{
      path: string;
      digest: string;
      mime: ApplicationAssetMime;
      size: number;
      bytes: Buffer;
    }>(
      `SELECT path, digest, mime, size, bytes
       FROM ${t("application_assets")}
       WHERE domain_id = $1 AND app_id = $2
       ORDER BY path ASC`,
      [domainId, appId],
    );
    return rows.map(row => ({
      path: row.path,
      digest: row.digest,
      mime: row.mime,
      size: Number(row.size),
      bytes: Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes),
    }));
  },

  /** Reads one current asset only when its exact digest and path are present in the application's current set. */
  async findByDigestAndPath(
    domainId: string,
    appId: string,
    digest: string,
    assetPath: string,
    client?: QueryClient,
  ): Promise<ApplicationAssetRecord | null> {
    const { rows } = await queryable(client).query<{
      path: string;
      digest: string;
      mime: ApplicationAssetMime;
      size: number;
      bytes: Buffer;
    }>(
      `SELECT path, digest, mime, size, bytes
       FROM ${t("application_assets")}
       WHERE domain_id = $1 AND app_id = $2 AND digest = $3 AND path = $4`,
      [domainId, appId, digest, assetPath],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      path: row.path,
      digest: row.digest,
      mime: row.mime,
      size: Number(row.size),
      bytes: Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes),
    };
  },

  /** Atomically replaces the entire current asset set of an application. */
  async replaceAll(
    domainId: string,
    appId: string,
    assets: readonly ApplicationAssetRecord[],
    client?: PoolClient,
  ): Promise<void> {
    const apply = async (tx: PoolClient) => {
      await tx.query(
        `DELETE FROM ${t("application_assets")} WHERE domain_id = $1 AND app_id = $2`,
        [domainId, appId],
      );
      for (const asset of assets) {
        await tx.query(
          `INSERT INTO ${t("application_assets")} (domain_id, app_id, path, digest, mime, size, bytes)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [domainId, appId, asset.path, asset.digest, asset.mime, asset.size, asset.bytes],
        );
      }
    };
    if (client) await apply(client);
    else await transaction(apply);
  },

  async deleteAll(domainId: string, appId: string, client?: QueryClient): Promise<void> {
    await queryable(client).query(
      `DELETE FROM ${t("application_assets")} WHERE domain_id = $1 AND app_id = $2`,
      [domainId, appId],
    );
  },
};
