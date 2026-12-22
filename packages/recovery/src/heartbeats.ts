import type { Database } from "@muxflow/database";

export async function upsertWorkerHeartbeat(
  database: Database,
  input: { workerId: string; service: string; status: string; metadata?: Record<string, unknown> },
): Promise<void> {
  await database.query(
    `INSERT INTO worker_heartbeats (worker_id, service, status, last_heartbeat_at, metadata)
     VALUES ($1, $2, $3, now(), $4::jsonb)
     ON CONFLICT (worker_id) DO UPDATE
       SET service = EXCLUDED.service,
           status = EXCLUDED.status,
           last_heartbeat_at = now(),
           metadata = EXCLUDED.metadata`,
    [input.workerId, input.service, input.status, JSON.stringify(input.metadata ?? {})],
  );
}

export async function listStaleWorkerHeartbeats(
  database: Database,
  staleAfterMs: number,
): Promise<Array<{ worker_id: string; service: string; status: string; last_heartbeat_at: Date }>> {
  const result = await database.query<{
    worker_id: string;
    service: string;
    status: string;
    last_heartbeat_at: Date;
  }>(
    `SELECT worker_id, service, status, last_heartbeat_at
     FROM worker_heartbeats
     WHERE last_heartbeat_at < now() - ($1::int * interval '1 millisecond')
     ORDER BY last_heartbeat_at ASC`,
    [staleAfterMs],
  );
  return result.rows;
}
