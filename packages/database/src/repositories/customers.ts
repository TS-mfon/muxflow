import {
  MuxFlowError,
  UINT64_MAX,
  parseUint64,
  uint64ToDecimalString,
} from "@muxflow/core";
import type { Queryable } from "../pool.js";
import type { CustomerRow, DepositDestinationRow } from "../types.js";

export interface CustomerPage {
  customers: CustomerRow[];
  destinations: DepositDestinationRow[];
  nextCursor: string | null;
}

type CustomerRowWithCursor = CustomerRow & { created_at_cursor: string };

export interface ListCustomersOptions {
  tenantId: string;
  limit: number;
  cursor?: string | null;
}

interface CursorPayload {
  createdAt: string;
  id: string;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorPayload>;
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
      throw new Error("missing cursor fields");
    }
    if (Number.isNaN(Date.parse(parsed.createdAt))) {
      throw new Error("invalid cursor timestamp");
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch (error) {
    throw new MuxFlowError("INVALID_INPUT", "invalid customer pagination cursor", {
      cause: error,
    });
  }
}

export async function allocateMuxedId(
  db: Queryable,
  networkId: string,
  contractId: string,
): Promise<bigint> {
  const max = UINT64_MAX.toString();
  const updateSql = `
    UPDATE muxed_id_counters
    SET next_id = next_id + 1, updated_at = now()
    WHERE network_id = $1 AND contract_id = $2 AND next_id <= $3
    RETURNING (next_id - 1)::text AS allocated_id
  `;

  let result = await db.query<{ allocated_id: string }>(updateSql, [networkId, contractId, max]);
  if (result.rows[0]) {
    return parseUint64(result.rows[0].allocated_id, "allocated muxedId");
  }

  await db.query(
    `INSERT INTO muxed_id_counters (network_id, contract_id, next_id)
     VALUES ($1, $2, 0)
     ON CONFLICT (network_id, contract_id) DO NOTHING`,
    [networkId, contractId],
  );

  result = await db.query<{ allocated_id: string }>(updateSql, [networkId, contractId, max]);
  if (result.rows[0]) {
    return parseUint64(result.rows[0].allocated_id, "allocated muxedId");
  }

  throw new MuxFlowError(
    "ID_SPACE_EXHAUSTED",
    "the uint64 muxed ID space for this network and contract is exhausted",
    { details: { networkId, contractId } },
  );
}

export async function allocateMuxedIdBlock(
  db: Queryable,
  networkId: string,
  contractId: string,
  count: number,
): Promise<bigint> {
  if (!Number.isInteger(count) || count <= 0) {
    throw new MuxFlowError("INVALID_INPUT", "allocation block size must be a positive integer");
  }
  if (count > Number.MAX_SAFE_INTEGER) {
    throw new MuxFlowError("INVALID_INPUT", "allocation block size is too large");
  }
  const blockSize = BigInt(count);
  const maxFirst = UINT64_MAX - blockSize + 1n;
  if (maxFirst < 0n) {
    throw new MuxFlowError("ID_SPACE_EXHAUSTED", "requested allocation block exceeds uint64 space");
  }

  const updateSql = `
    UPDATE muxed_id_counters
    SET next_id = next_id + $3::numeric, updated_at = now()
    WHERE network_id = $1 AND contract_id = $2 AND next_id <= $4::numeric
    RETURNING (next_id - $3::numeric)::text AS first_id
  `;

  let result = await db.query<{ first_id: string }>(updateSql, [
    networkId,
    contractId,
    blockSize.toString(),
    maxFirst.toString(),
  ]);
  if (result.rows[0]) {
    return parseUint64(result.rows[0].first_id, "allocated muxedId block");
  }

  await db.query(
    `INSERT INTO muxed_id_counters (network_id, contract_id, next_id)
     VALUES ($1, $2, 0)
     ON CONFLICT (network_id, contract_id) DO NOTHING`,
    [networkId, contractId],
  );

  result = await db.query<{ first_id: string }>(updateSql, [
    networkId,
    contractId,
    blockSize.toString(),
    maxFirst.toString(),
  ]);
  if (result.rows[0]) {
    return parseUint64(result.rows[0].first_id, "allocated muxedId block");
  }

  throw new MuxFlowError(
    "ID_SPACE_EXHAUSTED",
    "not enough uint64 muxed IDs remain for this network and contract",
    { details: { networkId, contractId, requested: count } },
  );
}

export async function getMuxedIdCounter(
  db: Queryable,
  networkId: string,
  contractId: string,
): Promise<bigint | null> {
  const result = await db.query<{ next_id: string }>(
    "SELECT next_id FROM muxed_id_counters WHERE network_id = $1 AND contract_id = $2",
    [networkId, contractId],
  );
  return result.rows[0] ? BigInt(result.rows[0].next_id) : null;
}

export async function findCustomerByExternalId(
  db: Queryable,
  tenantId: string,
  externalId: string,
): Promise<CustomerRow | null> {
  const result = await db.query<CustomerRow>(
    "SELECT * FROM customers WHERE tenant_id = $1 AND external_id = $2",
    [tenantId, externalId],
  );
  return result.rows[0] ?? null;
}

export async function findCustomerById(
  db: Queryable,
  tenantId: string,
  customerId: string,
): Promise<CustomerRow | null> {
  const result = await db.query<CustomerRow>(
    "SELECT * FROM customers WHERE tenant_id = $1 AND id = $2",
    [tenantId, customerId],
  );
  return result.rows[0] ?? null;
}

export async function insertCustomer(
  db: Queryable,
  input: { tenantId: string; externalId: string },
): Promise<CustomerRow> {
  const result = await db.query<CustomerRow>(
    `INSERT INTO customers (tenant_id, external_id)
     VALUES ($1, $2)
     RETURNING *`,
    [input.tenantId, input.externalId],
  );
  return result.rows[0]!;
}

export async function getDestinationForCustomer(
  db: Queryable,
  input: {
    tenantId: string;
    customerId: string;
    networkId?: string;
    contractId?: string;
  },
): Promise<DepositDestinationRow | null> {
  const clauses = ["tenant_id = $1", "customer_id = $2"];
  const values: unknown[] = [input.tenantId, input.customerId];
  if (input.networkId) {
    values.push(input.networkId);
    clauses.push(`network_id = $${values.length}`);
  }
  if (input.contractId) {
    values.push(input.contractId);
    clauses.push(`contract_id = $${values.length}`);
  }
  const result = await db.query<DepositDestinationRow>(
    `SELECT * FROM deposit_destinations
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at ASC, id ASC
     LIMIT 1`,
    values,
  );
  return result.rows[0] ?? null;
}

export async function getDestinationByMuxedId(
  db: Queryable,
  input: { tenantId: string; networkId: string; contractId: string; muxedId: string | bigint },
): Promise<DepositDestinationRow | null> {
  const muxedId = uint64ToDecimalString(parseUint64(input.muxedId));
  const result = await db.query<DepositDestinationRow>(
    `SELECT * FROM deposit_destinations
     WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3 AND muxed_id = $4::numeric`,
    [input.tenantId, input.networkId, input.contractId, muxedId],
  );
  return result.rows[0] ?? null;
}

export async function insertDepositDestination(
  db: Queryable,
  input: {
    tenantId: string;
    customerId: string;
    networkId: string;
    contractId: string;
    muxedId: bigint;
    depositAddress: string;
  },
): Promise<DepositDestinationRow> {
  const result = await db.query<DepositDestinationRow>(
    `INSERT INTO deposit_destinations (
       tenant_id, customer_id, network_id, contract_id, muxed_id, deposit_address
     )
     VALUES ($1, $2, $3, $4, $5::numeric, $6)
     RETURNING *`,
    [
      input.tenantId,
      input.customerId,
      input.networkId,
      input.contractId,
      uint64ToDecimalString(input.muxedId),
      input.depositAddress,
    ],
  );
  return result.rows[0]!;
}

export async function listCustomers(db: Queryable, options: ListCustomersOptions): Promise<CustomerPage> {
  const limit = Math.min(Math.max(options.limit, 1), 500);
  const cursor = options.cursor ? decodeCursor(options.cursor) : null;

  const result = await db.query<CustomerRowWithCursor>(
    `SELECT *,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
     FROM customers
     WHERE tenant_id = $1
       AND ($2::timestamptz IS NULL OR (created_at, id) > ($2::timestamptz, $3::uuid))
     ORDER BY created_at ASC, id ASC
     LIMIT $4`,
    [options.tenantId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
  );

  const hasMore = result.rows.length > limit;
  const customers = hasMore ? result.rows.slice(0, limit) : result.rows;
  const last = customers.at(-1);
  const nextCursor =
    hasMore && last ? encodeCursor({ createdAt: last.created_at_cursor, id: last.id }) : null;

  if (customers.length === 0) {
    return { customers: [], destinations: [], nextCursor: null };
  }

  const ids = customers.map((customer) => customer.id);
  const destinationResult = await db.query<DepositDestinationRow>(
    `SELECT * FROM deposit_destinations
     WHERE tenant_id = $1 AND customer_id = ANY($2::uuid[])
     ORDER BY created_at ASC, id ASC`,
    [options.tenantId, ids],
  );

  return { customers, destinations: destinationResult.rows, nextCursor };
}

export async function archiveCustomerRows(
  db: Queryable,
  tenantId: string,
  customerId: string,
): Promise<{ customer: CustomerRow; destinations: DepositDestinationRow[] } | null> {
  const customerResult = await db.query<CustomerRow>(
    `UPDATE customers
     SET status = 'archived', archived_at = COALESCE(archived_at, now()), updated_at = now()
     WHERE tenant_id = $1 AND id = $2
     RETURNING *`,
    [tenantId, customerId],
  );
  const customer = customerResult.rows[0];
  if (!customer) return null;

  const destinationsResult = await db.query<DepositDestinationRow>(
    `UPDATE deposit_destinations
     SET status = 'archived', archived_at = COALESCE(archived_at, now()), updated_at = now()
     WHERE tenant_id = $1 AND customer_id = $2
     RETURNING *`,
    [tenantId, customerId],
  );

  return { customer, destinations: destinationsResult.rows };
}

export async function setCustomerStatus(
  db: Queryable,
  tenantId: string,
  customerId: string,
  status: "active" | "suspended",
): Promise<CustomerRow | null> {
  const result = await db.query<CustomerRow>(
    `UPDATE customers
     SET status = $3, archived_at = NULL, updated_at = now()
     WHERE tenant_id = $1 AND id = $2 AND status <> 'archived'
     RETURNING *`,
    [tenantId, customerId, status],
  );
  return result.rows[0] ?? null;
}

export async function setDestinationStatus(
  db: Queryable,
  tenantId: string,
  customerId: string,
  status: "active" | "suspended",
): Promise<DepositDestinationRow[]> {
  const result = await db.query<DepositDestinationRow>(
    `UPDATE deposit_destinations
     SET status = $3, updated_at = now()
     WHERE tenant_id = $1 AND customer_id = $2 AND status <> 'archived'
     RETURNING *`,
    [tenantId, customerId, status],
  );
  return result.rows;
}
