import type { Queryable } from "../pool.js";
import type { CheckpointRow } from "../types.js";

export async function getCheckpoint(
  db: Queryable,
  input: { tenantId: string; networkId: string; contractId: string; streamName?: string },
): Promise<CheckpointRow | null> {
  const result = await db.query<CheckpointRow>(
    `SELECT * FROM checkpoints
     WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3 AND stream_name = $4`,
    [input.tenantId, input.networkId, input.contractId, input.streamName ?? "sac-events"],
  );
  return result.rows[0] ?? null;
}

export async function ensureCheckpoint(
  db: Queryable,
  input: { tenantId: string; networkId: string; contractId: string; streamName?: string },
): Promise<CheckpointRow> {
  const result = await db.query<CheckpointRow>(
    `INSERT INTO checkpoints (tenant_id, network_id, contract_id, stream_name)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, network_id, contract_id, stream_name) DO UPDATE
       SET updated_at = checkpoints.updated_at
     RETURNING *`,
    [input.tenantId, input.networkId, input.contractId, input.streamName ?? "sac-events"],
  );
  return result.rows[0]!;
}

export async function advanceCheckpoint(
  db: Queryable,
  input: {
    tenantId: string;
    networkId: string;
    contractId: string;
    streamName?: string;
    rpcCursor: string | null;
    lastCommittedLedger: number;
    lastCommittedEventId: string | null;
    lastCommittedAt?: Date;
  },
): Promise<CheckpointRow | null> {
  const result = await db.query<CheckpointRow>(
    `UPDATE checkpoints
     SET rpc_cursor = $5,
         last_committed_ledger = $6,
         last_committed_event_id = $7,
         last_committed_at = $8,
         last_error = NULL,
         updated_at = now()
     WHERE tenant_id = $1
       AND network_id = $2
       AND contract_id = $3
       AND stream_name = $4
       AND last_committed_ledger <= $6
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.contractId,
      input.streamName ?? "sac-events",
      input.rpcCursor,
      input.lastCommittedLedger,
      input.lastCommittedEventId,
      input.lastCommittedAt ?? new Date(),
    ],
  );
  return result.rows[0] ?? null;
}

export async function markCheckpointGap(
  db: Queryable,
  input: {
    tenantId: string;
    networkId: string;
    contractId: string;
    streamName?: string;
    details: Record<string, unknown>;
  },
): Promise<CheckpointRow | null> {
  const result = await db.query<CheckpointRow>(
    `UPDATE checkpoints
     SET gap_detected_at = now(),
         gap_details = $5::jsonb,
         last_error = $6,
         updated_at = now()
     WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3 AND stream_name = $4
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.contractId,
      input.streamName ?? "sac-events",
      JSON.stringify(input.details),
      String(input.details.message ?? "unrecoverable RPC history gap"),
    ],
  );
  return result.rows[0] ?? null;
}

export async function updateCheckpointHealth(
  db: Queryable,
  input: {
    tenantId: string;
    networkId: string;
    contractId: string;
    streamName?: string;
    lastSeenLedger: number | null;
    lastError?: string | null;
  },
): Promise<CheckpointRow | null> {
  const result = await db.query<CheckpointRow>(
    `UPDATE checkpoints
     SET last_seen_ledger = COALESCE($5, last_seen_ledger),
         last_health_check_at = now(),
         last_error = $6,
         updated_at = now()
     WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3 AND stream_name = $4
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.contractId,
      input.streamName ?? "sac-events",
      input.lastSeenLedger,
      input.lastError ?? null,
    ],
  );
  return result.rows[0] ?? null;
}
