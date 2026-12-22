import type { Queryable } from "../pool.js";
import type { LedgerEntryRow } from "../types.js";

export interface InsertLedgerEntryInput {
  tenantId: string;
  networkId: string;
  assetId: string;
  customerId: string;
  paymentId: string;
  chainEventId: string;
  eventId: string;
  sourceIdentity: string;
  transactionHash: string;
  ledger: number;
  amountRaw: string;
  entryType: "credit" | "compensation";
}

export async function insertLedgerEntry(
  db: Queryable,
  input: InsertLedgerEntryInput,
): Promise<{ entry: LedgerEntryRow; inserted: boolean }> {
  const result = await db.query<LedgerEntryRow>(
    `INSERT INTO ledger_entries (
       tenant_id, network_id, asset_id, customer_id, payment_id, chain_event_id,
       event_id, source_identity, transaction_hash, ledger, amount_raw, entry_type
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::numeric, $12)
     ON CONFLICT (source_identity) DO NOTHING
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.assetId,
      input.customerId,
      input.paymentId,
      input.chainEventId,
      input.eventId,
      input.sourceIdentity,
      input.transactionHash,
      input.ledger,
      input.amountRaw,
      input.entryType,
    ],
  );
  if (result.rows[0]) {
    return { entry: result.rows[0], inserted: true };
  }
  const existing = await findLedgerEntryBySource(db, input.sourceIdentity);
  if (!existing) {
    throw new Error("ledger entry insert conflict could not be resolved");
  }
  return { entry: existing, inserted: false };
}

export async function findLedgerEntryBySource(
  db: Queryable,
  sourceIdentity: string,
): Promise<LedgerEntryRow | null> {
  const result = await db.query<LedgerEntryRow>(
    "SELECT * FROM ledger_entries WHERE source_identity = $1",
    [sourceIdentity],
  );
  return result.rows[0] ?? null;
}

export async function findLedgerEntryByPayment(
  db: Queryable,
  paymentId: string,
): Promise<LedgerEntryRow | null> {
  const result = await db.query<LedgerEntryRow>(
    `SELECT * FROM ledger_entries
     WHERE payment_id = $1 AND entry_type = 'credit'
     LIMIT 1`,
    [paymentId],
  );
  return result.rows[0] ?? null;
}

export async function listLedgerEntriesByPayment(
  db: Queryable,
  paymentId: string,
): Promise<LedgerEntryRow[]> {
  const result = await db.query<LedgerEntryRow>(
    `SELECT * FROM ledger_entries
     WHERE payment_id = $1
     ORDER BY created_at ASC, id ASC`,
    [paymentId],
  );
  return result.rows;
}

export async function listLedgerEntriesByCustomer(
  db: Queryable,
  tenantId: string,
  customerId: string,
): Promise<LedgerEntryRow[]> {
  const result = await db.query<LedgerEntryRow>(
    `SELECT * FROM ledger_entries
     WHERE tenant_id = $1 AND customer_id = $2
     ORDER BY created_at ASC, id ASC`,
    [tenantId, customerId],
  );
  return result.rows;
}

export async function getCustomerNetTotal(
  db: Queryable,
  tenantId: string,
  customerId: string,
): Promise<bigint> {
  const result = await db.query<{ total: string | null }>(
    `SELECT COALESCE(SUM(amount_raw), 0)::text AS total
     FROM ledger_entries
     WHERE tenant_id = $1 AND customer_id = $2`,
    [tenantId, customerId],
  );
  return BigInt(result.rows[0]?.total ?? "0");
}
