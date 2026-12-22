import type { Queryable } from "../pool.js";
import type { JobRow } from "../types.js";

export async function enqueueJob(
  db: Queryable,
  input: {
    tenantId: string;
    jobType: string;
    payload: Record<string, unknown>;
    availableAt?: Date;
    maxAttempts?: number;
  },
): Promise<JobRow> {
  const result = await db.query<JobRow>(
    `INSERT INTO jobs (tenant_id, job_type, payload, available_at, max_attempts)
     VALUES ($1, $2, $3::jsonb, $4, $5)
     RETURNING *`,
    [
      input.tenantId,
      input.jobType,
      JSON.stringify(input.payload),
      input.availableAt ?? new Date(),
      input.maxAttempts ?? 8,
    ],
  );
  return result.rows[0]!;
}

export async function claimDueJobs(
  db: Queryable,
  input: { workerId: string; limit: number; leaseMs: number },
): Promise<JobRow[]> {
  const result = await db.query<JobRow>(
    `WITH candidates AS (
       SELECT id FROM jobs
       WHERE (status IN ('pending', 'failed') AND available_at <= now())
          OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at < now())
       ORDER BY available_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $2
     )
     UPDATE jobs j
     SET status = 'processing',
         lease_owner = $1,
         lease_expires_at = now() + ($3::int * interval '1 millisecond'),
         updated_at = now()
     FROM candidates c
     WHERE j.id = c.id
     RETURNING j.*`,
    [input.workerId, input.limit, input.leaseMs],
  );
  return result.rows;
}

export async function completeJob(db: Queryable, jobId: string): Promise<JobRow | null> {
  const result = await db.query<JobRow>(
    `UPDATE jobs SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [jobId],
  );
  return result.rows[0] ?? null;
}

export async function failJob(
  db: Queryable,
  jobId: string,
  input: { error: string; retryDelayMs: number },
): Promise<JobRow | null> {
  const result = await db.query<JobRow>(
    `UPDATE jobs
     SET attempts = attempts + 1,
         status = CASE WHEN attempts + 1 >= max_attempts THEN 'dead_lettered' ELSE 'failed' END,
         available_at = now() + ($2::int * interval '1 millisecond'),
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error = $3,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [jobId, input.retryDelayMs, input.error],
  );
  return result.rows[0] ?? null;
}
