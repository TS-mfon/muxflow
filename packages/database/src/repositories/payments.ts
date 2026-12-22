import { MuxFlowError } from "@muxflow/core";
import type { Queryable } from "../pool.js";
import type { PaymentRow } from "../types.js";

export interface PaymentWithAssetRow extends PaymentRow {
  asset_decimals: number;
}

type PaymentWithAssetCursorRow = PaymentWithAssetRow & { created_at_cursor: string };

export interface InsertPaymentInput {
  tenantId: string;
  networkId: string;
  assetId: string;
  assetContractId: string;
  destinationContractId: string;
  chainEventId: string;
  eventId: string;
  sourceIdentity: string;
  transactionHash: string;
  ledger: number;
  customerId: string | null;
  muxedId: string | null;
  amountRaw: string;
  paymentStatus: PaymentRow["payment_status"];
  attributionStatus: PaymentRow["attribution_status"];
  accountingStatus: PaymentRow["accounting_status"];
  webhookStatus: PaymentRow["webhook_status"];
  rejectionReason?: string | null;
  confirmedAt?: string | null;
}

export interface PaymentPage {
  payments: PaymentWithAssetRow[];
  nextCursor: string | null;
}

interface PaymentCursor {
  createdAt: string;
  id: string;
}

function encodeCursor(cursor: PaymentCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): PaymentCursor {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<PaymentCursor>;
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
      throw new Error("missing cursor fields");
    }
    if (Number.isNaN(Date.parse(parsed.createdAt))) {
      throw new Error("invalid cursor timestamp");
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch (error) {
    throw new MuxFlowError("INVALID_INPUT", "invalid payment pagination cursor", {
      cause: error,
    });
  }
}

const PAYMENT_SELECT = `
  SELECT p.*, a.decimals AS asset_decimals,
         to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
  FROM payments p
  JOIN assets a ON a.id = p.asset_id
`;

export async function insertPayment(
  db: Queryable,
  input: InsertPaymentInput,
): Promise<{ payment: PaymentWithAssetRow; inserted: boolean }> {
  const result = await db.query<PaymentRow>(
    `INSERT INTO payments (
       tenant_id, network_id, asset_id, asset_contract_id, destination_contract_id,
       chain_event_id, event_id, source_identity, transaction_hash, ledger,
       customer_id, muxed_id, amount_raw, payment_status, attribution_status,
       accounting_status, webhook_status, rejection_reason, confirmed_at
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
       $11, $12::numeric, $13::numeric, $14, $15, $16, $17, $18, $19
     )
     ON CONFLICT (source_identity) DO NOTHING
     RETURNING *`,
    [
      input.tenantId,
      input.networkId,
      input.assetId,
      input.assetContractId,
      input.destinationContractId,
      input.chainEventId,
      input.eventId,
      input.sourceIdentity,
      input.transactionHash,
      input.ledger,
      input.customerId,
      input.muxedId,
      input.amountRaw,
      input.paymentStatus,
      input.attributionStatus,
      input.accountingStatus,
      input.webhookStatus,
      input.rejectionReason ?? null,
      input.confirmedAt ?? null,
    ],
  );

  if (result.rows[0]) {
    const payment = await findPaymentById(db, input.tenantId, result.rows[0].id);
    if (!payment) throw new MuxFlowError("DATABASE_ERROR", "inserted payment was not found");
    return { payment, inserted: true };
  }

  const existing = await findPaymentBySource(
    db,
    input.networkId,
    input.assetContractId,
    input.eventId,
  );
  if (!existing) {
    throw new MuxFlowError("DATABASE_ERROR", "payment insert conflict could not be resolved");
  }
  return { payment: existing, inserted: false };
}

export async function findPaymentById(
  db: Queryable,
  tenantId: string,
  paymentId: string,
): Promise<PaymentWithAssetRow | null> {
  const result = await db.query<PaymentWithAssetCursorRow>(
    `${PAYMENT_SELECT} WHERE p.tenant_id = $1 AND p.id = $2`,
    [tenantId, paymentId],
  );
  return result.rows[0] ?? null;
}

export async function findPaymentBySource(
  db: Queryable,
  networkId: string,
  assetContractId: string,
  eventId: string,
): Promise<PaymentWithAssetRow | null> {
  const result = await db.query<PaymentWithAssetRow>(
    `${PAYMENT_SELECT}
     WHERE p.network_id = $1 AND p.asset_contract_id = $2 AND p.event_id = $3`,
    [networkId, assetContractId, eventId],
  );
  return result.rows[0] ?? null;
}

export async function listPayments(
  db: Queryable,
  input: {
    tenantId: string;
    customerId?: string | null;
    paymentStatus?: PaymentRow["payment_status"] | null;
    attributionStatus?: PaymentRow["attribution_status"] | null;
    limit?: number;
    cursor?: string | null;
  },
): Promise<PaymentPage> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  const values: unknown[] = [input.tenantId];
  const clauses = ["p.tenant_id = $1"];

  if (input.customerId) {
    values.push(input.customerId);
    clauses.push(`p.customer_id = $${values.length}`);
  }
  if (input.paymentStatus) {
    values.push(input.paymentStatus);
    clauses.push(`p.payment_status = $${values.length}`);
  }
  if (input.attributionStatus) {
    values.push(input.attributionStatus);
    clauses.push(`p.attribution_status = $${values.length}`);
  }
  if (cursor) {
    values.push(cursor.createdAt, cursor.id);
    clauses.push(
      `(p.created_at, p.id) > ($${values.length - 1}::timestamptz, $${values.length}::uuid)`,
    );
  }
  values.push(limit + 1);

  const result = await db.query<PaymentWithAssetCursorRow>(
    `${PAYMENT_SELECT}
     WHERE ${clauses.join(" AND ")}
     ORDER BY p.created_at ASC, p.id ASC
     LIMIT $${values.length}`,
    values,
  );

  const hasMore = result.rows.length > limit;
  const payments = hasMore ? result.rows.slice(0, limit) : result.rows;
  const last = payments.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeCursor({ createdAt: last.created_at_cursor, id: last.id })
      : null;
  return { payments, nextCursor };
}

export async function updatePaymentWebhookStatus(
  db: Queryable,
  paymentId: string,
  status: PaymentRow["webhook_status"],
): Promise<PaymentRow | null> {
  const result = await db.query<PaymentRow>(
    `UPDATE payments SET webhook_status = $2, updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [paymentId, status],
  );
  return result.rows[0] ?? null;
}

export async function updatePaymentAccountingStatus(
  db: Queryable,
  paymentId: string,
  status: PaymentRow["accounting_status"],
): Promise<PaymentRow | null> {
  const result = await db.query<PaymentRow>(
    `UPDATE payments SET accounting_status = $2, updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [paymentId, status],
  );
  return result.rows[0] ?? null;
}

export async function countPayments(
  db: Queryable,
  tenantId: string,
): Promise<{ total: number; confirmed: number; unmatched: number; attributed: number }> {
  const result = await db.query<{
    total: string;
    confirmed: string;
    unmatched: string;
    attributed: string;
  }>(
    `SELECT
       count(*)::text AS total,
       count(*) FILTER (WHERE payment_status = 'confirmed')::text AS confirmed,
       count(*) FILTER (WHERE attribution_status = 'unmatched')::text AS unmatched,
       count(*) FILTER (WHERE attribution_status = 'attributed')::text AS attributed
     FROM payments WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = result.rows[0]!;
  return {
    total: Number(row.total),
    confirmed: Number(row.confirmed),
    unmatched: Number(row.unmatched),
    attributed: Number(row.attributed),
  };
}
