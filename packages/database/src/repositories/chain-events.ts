import type { Queryable } from "../pool.js";
import type { ChainEventRow } from "../types.js";

export interface InsertChainEventInput {
  tenantId: string;
  networkId: string;
  contractId: string;
  eventId: string;
  sourceIdentity: string;
  ledger: number;
  ledgerClosedAt: string;
  transactionHash: string;
  transactionIndex: number;
  operationIndex: number;
  eventType?: string;
  topicsXdr: string[];
  valueXdr: string;
  rawEvent?: Record<string, unknown> | null;
  decodeStatus: ChainEventRow["decode_status"];
  rejectionReason?: string | null;
  decodedPayload?: Record<string, unknown> | null;
  transactionStatus?: ChainEventRow["transaction_status"];
  transactionVerifiedAt?: string | null;
  processedAt?: string | null;
}

export async function insertChainEvent(
  db: Queryable,
  input: InsertChainEventInput,
): Promise<{ event: ChainEventRow; inserted: boolean }> {
  const result = await db.query<ChainEventRow>(
    `INSERT INTO chain_events (
       tenant_id, network_id, contract_id, event_id, source_identity, ledger,
       ledger_closed_at, transaction_hash, transaction_index, operation_index,
       event_type, topics_xdr, value_xdr, raw_event, decode_status,
       rejection_reason, decoded_payload, transaction_status,
       transaction_verified_at, processed_at
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13,
       $14::jsonb, $15, $16, $17::jsonb, $18, $19, $20
     )
     ON CONFLICT (network_id, contract_id, event_id) DO NOTHING
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.contractId,
      input.eventId,
      input.sourceIdentity,
      input.ledger,
      input.ledgerClosedAt,
      input.transactionHash,
      input.transactionIndex,
      input.operationIndex,
      input.eventType ?? "contract",
      JSON.stringify(input.topicsXdr),
      input.valueXdr,
      input.rawEvent ? JSON.stringify(input.rawEvent) : null,
      input.decodeStatus,
      input.rejectionReason ?? null,
      input.decodedPayload ? JSON.stringify(input.decodedPayload) : null,
      input.transactionStatus ?? "unverified",
      input.transactionVerifiedAt ?? null,
      input.processedAt ?? null,
    ],
  );
  if (result.rows[0]) {
    return { event: result.rows[0], inserted: true };
  }
  const existing = await findChainEventBySource(db, input.networkId, input.contractId, input.eventId);
  if (!existing) {
    throw new Error("chain event insert conflict could not be resolved");
  }
  return { event: existing, inserted: false };
}

export async function findChainEventBySource(
  db: Queryable,
  networkId: string,
  contractId: string,
  eventId: string,
): Promise<ChainEventRow | null> {
  const result = await db.query<ChainEventRow>(
    `SELECT * FROM chain_events
     WHERE network_id = $1 AND contract_id = $2 AND event_id = $3`,
    [networkId, contractId, eventId],
  );
  return result.rows[0] ?? null;
}

export async function findChainEventById(
  db: Queryable,
  chainEventId: string,
): Promise<ChainEventRow | null> {
  const result = await db.query<ChainEventRow>("SELECT * FROM chain_events WHERE id = $1", [
    chainEventId,
  ]);
  return result.rows[0] ?? null;
}

export async function listChainEvents(
  db: Queryable,
  input: { tenantId: string; limit?: number; afterLedger?: number },
): Promise<ChainEventRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 1000);
  const result = await db.query<ChainEventRow>(
    `SELECT * FROM chain_events
     WHERE tenant_id = $1 AND ($2::bigint IS NULL OR ledger > $2)
     ORDER BY ledger ASC, event_id ASC
     LIMIT $3`,
    [input.tenantId, input.afterLedger ?? null, limit],
  );
  return result.rows;
}

export async function markChainEventProcessed(
  db: Queryable,
  chainEventId: string,
  processedAt = new Date(),
): Promise<ChainEventRow | null> {
  const result = await db.query<ChainEventRow>(
    "UPDATE chain_events SET processed_at = $2 WHERE id = $1 RETURNING *",
    [chainEventId, processedAt],
  );
  return result.rows[0] ?? null;
}
