import type { Queryable } from "../pool.js";

export async function acquireLock(
  db: Queryable,
  input: { lockKey: string; owner: string; ttlMs: number },
): Promise<boolean> {
  const result = await db.query<{ lock_key: string }>(
    `INSERT INTO system_locks (lock_key, owner, expires_at, heartbeat_at)
     VALUES ($1, $2, now() + ($3::int * interval '1 millisecond'), now())
     ON CONFLICT (lock_key) DO UPDATE
       SET owner = EXCLUDED.owner,
           acquired_at = now(),
           expires_at = EXCLUDED.expires_at,
           heartbeat_at = now()
       WHERE system_locks.expires_at < now()
     RETURNING lock_key`,
    [input.lockKey, input.owner, input.ttlMs],
  );
  return result.rows.length > 0;
}

export async function releaseLock(
  db: Queryable,
  lockKey: string,
  owner: string,
): Promise<void> {
  await db.query("DELETE FROM system_locks WHERE lock_key = $1 AND owner = $2", [lockKey, owner]);
}

export async function heartbeatLock(
  db: Queryable,
  input: { lockKey: string; owner: string; ttlMs: number },
): Promise<boolean> {
  const result = await db.query<{ lock_key: string }>(
    `UPDATE system_locks
     SET heartbeat_at = now(), expires_at = now() + ($3::int * interval '1 millisecond')
     WHERE lock_key = $1 AND owner = $2
     RETURNING lock_key`,
    [input.lockKey, input.owner, input.ttlMs],
  );
  return result.rows.length > 0;
}
