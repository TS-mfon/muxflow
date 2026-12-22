import type { Database } from "@muxflow/database";

export interface LeaseCleanupSummary {
  webhookOutbox: number;
  jobs: number;
  systemLocks: number;
}

export async function releaseExpiredLeases(database: Database): Promise<LeaseCleanupSummary> {
  return database.transaction(async (client) => {
    const outbox = await client.query(
      `UPDATE webhook_outbox
       SET status = CASE WHEN attempts >= max_attempts THEN 'dead_lettered' ELSE 'retrying' END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_attempt_at = now(),
           last_error = COALESCE(last_error, 'lease expired before delivery completed'),
           updated_at = now()
       WHERE status = 'processing'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < now()`,
    );
    const jobs = await client.query(
      `UPDATE jobs
       SET status = CASE WHEN attempts >= max_attempts THEN 'dead_lettered' ELSE 'failed' END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           available_at = now(),
           last_error = COALESCE(last_error, 'lease expired before job completed'),
           updated_at = now()
       WHERE status = 'processing'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < now()`,
    );
    const locks = await client.query("DELETE FROM system_locks WHERE expires_at < now()");
    return {
      webhookOutbox: outbox.rowCount ?? 0,
      jobs: jobs.rowCount ?? 0,
      systemLocks: locks.rowCount ?? 0,
    };
  });
}
