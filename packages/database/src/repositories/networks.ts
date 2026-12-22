import type { Queryable } from "../pool.js";
import type { NetworkRow } from "../types.js";

export interface UpsertNetworkInput {
  id: string;
  name: string;
  passphrase: string;
  rpcUrl: string;
  minimumProtocolVersion?: number;
  enabled?: boolean;
}

export async function getNetwork(db: Queryable, networkId: string): Promise<NetworkRow | null> {
  const result = await db.query<NetworkRow>("SELECT * FROM networks WHERE id = $1", [networkId]);
  return result.rows[0] ?? null;
}

export async function upsertNetwork(db: Queryable, input: UpsertNetworkInput): Promise<NetworkRow> {
  const result = await db.query<NetworkRow>(
    `INSERT INTO networks (id, name, passphrase, rpc_url, minimum_protocol_version, enabled)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       passphrase = EXCLUDED.passphrase,
       rpc_url = EXCLUDED.rpc_url,
       minimum_protocol_version = EXCLUDED.minimum_protocol_version,
       enabled = EXCLUDED.enabled,
       updated_at = now()
     RETURNING *`,
    [
      input.id,
      input.name,
      input.passphrase,
      input.rpcUrl,
      input.minimumProtocolVersion ?? 30,
      input.enabled ?? true,
    ],
  );
  return result.rows[0]!;
}

export async function listNetworks(db: Queryable): Promise<NetworkRow[]> {
  const result = await db.query<NetworkRow>("SELECT * FROM networks ORDER BY id");
  return result.rows;
}
