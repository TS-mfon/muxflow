import type { Database, Queryable } from "../pool.js";
import type { ApiKeyRow } from "../types.js";

export async function insertApiKey(
  db: Queryable,
  input: {
    tenantId: string;
    name: string;
    keyPrefix: string;
    keyHash: string;
    permissions?: string[];
    rotatedFrom?: string | null;
  },
): Promise<ApiKeyRow> {
  const result = await db.query<ApiKeyRow>(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, permissions, rotated_from)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      input.tenantId,
      input.name,
      input.keyPrefix,
      input.keyHash,
      input.permissions ?? ["read", "write"],
      input.rotatedFrom ?? null,
    ],
  );
  return result.rows[0]!;
}

export async function findApiKeyByPrefix(
  db: Queryable,
  keyPrefix: string,
): Promise<ApiKeyRow | null> {
  const result = await db.query<ApiKeyRow>(
    "SELECT * FROM api_keys WHERE key_prefix = $1",
    [keyPrefix],
  );
  return result.rows[0] ?? null;
}

export async function revokeApiKey(
  db: Queryable,
  tenantId: string,
  keyId: string,
): Promise<ApiKeyRow | null> {
  const result = await db.query<ApiKeyRow>(
    `UPDATE api_keys
     SET status = 'revoked', revoked_at = COALESCE(revoked_at, now())
     WHERE tenant_id = $1 AND id = $2
     RETURNING *`,
    [tenantId, keyId],
  );
  return result.rows[0] ?? null;
}

export async function rotateApiKey(
  db: Database,
  input: {
    tenantId: string;
    keyId: string;
    name: string;
    keyPrefix: string;
    keyHash: string;
    permissions?: string[];
  },
): Promise<{ previous: ApiKeyRow; replacement: ApiKeyRow } | null> {
  return db.transaction(async (client) => {
    const existing = await client.query<ApiKeyRow>(
      `SELECT * FROM api_keys
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [input.tenantId, input.keyId],
    );
    const previous = existing.rows[0];
    if (!previous || previous.status !== "active") return null;

    const inserted = await client.query<ApiKeyRow>(
      `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, permissions, rotated_from)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        input.tenantId,
        input.name,
        input.keyPrefix,
        input.keyHash,
        input.permissions ?? previous.permissions,
        previous.id,
      ],
    );
    const revoked = await client.query<ApiKeyRow>(
      `UPDATE api_keys
       SET status = 'revoked', revoked_at = now()
       WHERE tenant_id = $1 AND id = $2
       RETURNING *`,
      [input.tenantId, input.keyId],
    );
    return {
      previous: revoked.rows[0]!,
      replacement: inserted.rows[0]!,
    };
  });
}

export async function listApiKeys(db: Queryable, tenantId: string): Promise<ApiKeyRow[]> {
  const result = await db.query<ApiKeyRow>(
    "SELECT * FROM api_keys WHERE tenant_id = $1 ORDER BY created_at ASC, id ASC",
    [tenantId],
  );
  return result.rows;
}
