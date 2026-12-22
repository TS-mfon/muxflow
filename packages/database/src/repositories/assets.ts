import type { Queryable } from "../pool.js";
import type { AssetRow } from "../types.js";

export interface UpsertAssetInput {
  networkId: string;
  code: string;
  issuer: string | null;
  contractId: string;
  decimals: number;
  sep0011Asset: string;
  enabled?: boolean;
}

export async function getAssetByContract(
  db: Queryable,
  networkId: string,
  contractId: string,
): Promise<AssetRow | null> {
  const result = await db.query<AssetRow>(
    "SELECT * FROM assets WHERE network_id = $1 AND contract_id = $2",
    [networkId, contractId],
  );
  return result.rows[0] ?? null;
}

export async function getAssetById(db: Queryable, assetId: string): Promise<AssetRow | null> {
  const result = await db.query<AssetRow>("SELECT * FROM assets WHERE id = $1", [assetId]);
  return result.rows[0] ?? null;
}

export async function upsertAsset(db: Queryable, input: UpsertAssetInput): Promise<AssetRow> {
  const result = await db.query<AssetRow>(
    `INSERT INTO assets (
       network_id, code, issuer, contract_id, decimals, sep0011_asset, enabled, verified_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (network_id, contract_id) DO UPDATE SET
       code = EXCLUDED.code,
       issuer = EXCLUDED.issuer,
       decimals = EXCLUDED.decimals,
       sep0011_asset = EXCLUDED.sep0011_asset,
       enabled = EXCLUDED.enabled,
       verified_at = now(),
       updated_at = now()
     RETURNING *`,
    [
      input.networkId,
      input.code,
      input.issuer,
      input.contractId,
      input.decimals,
      input.sep0011Asset,
      input.enabled ?? true,
    ],
  );
  return result.rows[0]!;
}

export async function listAssets(db: Queryable, networkId?: string): Promise<AssetRow[]> {
  if (networkId) {
    const result = await db.query<AssetRow>(
      "SELECT * FROM assets WHERE network_id = $1 ORDER BY code, contract_id",
      [networkId],
    );
    return result.rows;
  }
  const result = await db.query<AssetRow>("SELECT * FROM assets ORDER BY network_id, code");
  return result.rows;
}
