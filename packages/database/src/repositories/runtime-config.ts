import type { Queryable } from "../pool.js";
import type { RuntimeConfigRow } from "../types.js";

export interface UpsertRuntimeConfigInput {
  tenantId: string;
  networkId: string;
  assetId: string;
  destinationContractId: string;
  indexerStartLedger?: number | null;
}

export async function getRuntimeConfig(
  db: Queryable,
  tenantId: string,
): Promise<RuntimeConfigRow | null> {
  const result = await db.query<RuntimeConfigRow>(
    "SELECT * FROM runtime_configs WHERE tenant_id = $1",
    [tenantId],
  );
  return result.rows[0] ?? null;
}

export async function upsertRuntimeConfig(
  db: Queryable,
  input: UpsertRuntimeConfigInput,
): Promise<RuntimeConfigRow> {
  const result = await db.query<RuntimeConfigRow>(
    `INSERT INTO runtime_configs (
       tenant_id, network_id, asset_id, destination_contract_id, indexer_start_ledger
     )
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id) DO UPDATE SET
       network_id = EXCLUDED.network_id,
       asset_id = EXCLUDED.asset_id,
       destination_contract_id = EXCLUDED.destination_contract_id,
       indexer_start_ledger = COALESCE(EXCLUDED.indexer_start_ledger, runtime_configs.indexer_start_ledger),
       updated_at = now()
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.assetId,
      input.destinationContractId,
      input.indexerStartLedger ?? null,
    ],
  );
  return result.rows[0]!;
}
