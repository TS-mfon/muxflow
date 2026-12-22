import { createHash } from "node:crypto";
import { MuxFlowError } from "@muxflow/core";
import type { Database, Queryable } from "../pool.js";

export interface IdempotencyKeyRow {
  id: string;
  tenant_id: string;
  scope: string;
  key: string;
  request_hash: string;
  response_status: number | null;
  response_body: unknown;
  resource_id: string | null;
  created_at: Date;
  expires_at: Date | null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJson(entryValue)}`).join(",")}}`;
}

export function hashIdempotentRequest(value: unknown): string {
  return createHash("sha256").update(stableJson(value), "utf8").digest("hex");
}

export async function getIdempotencyRecord(
  db: Queryable,
  tenantId: string,
  scope: string,
  key: string,
): Promise<IdempotencyKeyRow | null> {
  const result = await db.query<IdempotencyKeyRow>(
    `SELECT * FROM idempotency_keys
     WHERE tenant_id = $1 AND scope = $2 AND key = $3`,
    [tenantId, scope, key],
  );
  return result.rows[0] ?? null;
}

export async function runIdempotent<T>(
  database: Database,
  input: {
    tenantId: string;
    scope: string;
    key: string | null | undefined;
    request: unknown;
    handler: (client: Queryable) => Promise<{ value: T; status?: number; resourceId?: string | null }>;
  },
): Promise<T> {
  const key = input.key?.trim();
  if (!key) {
    const result = await database.transaction((client) => input.handler(client));
    return result.value;
  }

  const requestHash = hashIdempotentRequest(input.request);

  return database.transaction(async (client) => {
    const inserted = await client.query<IdempotencyKeyRow>(
      `INSERT INTO idempotency_keys (tenant_id, scope, key, request_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, scope, key) DO NOTHING
       RETURNING *`,
      [input.tenantId, input.scope, key, requestHash],
    );

    if (inserted.rows.length === 0) {
      const existingResult = await client.query<IdempotencyKeyRow>(
        `SELECT * FROM idempotency_keys
         WHERE tenant_id = $1 AND scope = $2 AND key = $3`,
        [input.tenantId, input.scope, key],
      );
      const existing = existingResult.rows[0];
      if (!existing) {
        throw new MuxFlowError("DATABASE_ERROR", "idempotency key disappeared during lookup");
      }
      if (existing.request_hash !== requestHash) {
        throw new MuxFlowError(
          "IDEMPOTENCY_CONFLICT",
          "idempotency key was already used with a different request payload",
          { details: { scope: input.scope, key } },
        );
      }
      return existing.response_body as T;
    }

    const result = await input.handler(client);
    await client.query(
      `UPDATE idempotency_keys
       SET response_status = $4, response_body = $5::jsonb, resource_id = $6
       WHERE id = $1 AND tenant_id = $2 AND scope = $3 AND key = $7`,
      [
        inserted.rows[0]!.id,
        input.tenantId,
        input.scope,
        result.status ?? 200,
        JSON.stringify(result.value),
        result.resourceId ?? null,
        key,
      ],
    );
    return result.value;
  });
}
