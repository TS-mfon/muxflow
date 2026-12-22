import { MuxFlowError } from "@muxflow/core";
import type { Queryable } from "../pool.js";
import type { TenantRow } from "../types.js";

export const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000001";

export async function ensureTenant(
  db: Queryable,
  input: { id?: string; slug: string; name: string },
): Promise<TenantRow> {
  const result = await db.query<TenantRow>(
    `INSERT INTO tenants (id, slug, name)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, updated_at = now()
     RETURNING *`,
    [input.id ?? null, input.slug, input.name],
  );
  const row = result.rows[0];
  if (!row) {
    throw new MuxFlowError("DATABASE_ERROR", "failed to ensure tenant");
  }
  return row;
}

export async function getTenantById(db: Queryable, tenantId: string): Promise<TenantRow | null> {
  const result = await db.query<TenantRow>("SELECT * FROM tenants WHERE id = $1", [tenantId]);
  return result.rows[0] ?? null;
}

export async function getTenantBySlug(db: Queryable, slug: string): Promise<TenantRow | null> {
  const result = await db.query<TenantRow>("SELECT * FROM tenants WHERE slug = $1", [slug]);
  return result.rows[0] ?? null;
}

export async function getDefaultTenant(db: Queryable): Promise<TenantRow> {
  const existing = await getTenantById(db, DEFAULT_TENANT_ID);
  if (existing) return existing;
  return ensureTenant(db, { id: DEFAULT_TENANT_ID, slug: "default", name: "Default tenant" });
}
