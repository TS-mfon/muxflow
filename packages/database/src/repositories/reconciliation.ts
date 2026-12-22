import type { Queryable } from "../pool.js";
import type {
  ReconciliationIssueRow,
  ReconciliationRunRow,
} from "../types.js";

export async function createReconciliationRun(
  db: Queryable,
  input: { tenantId: string; createdBy?: string | null },
): Promise<ReconciliationRunRow> {
  const result = await db.query<ReconciliationRunRow>(
    `INSERT INTO reconciliation_runs (tenant_id, status, created_by)
     VALUES ($1, 'running', $2)
     RETURNING *`,
    [input.tenantId, input.createdBy ?? null],
  );
  return result.rows[0]!;
}

export async function finishReconciliationRun(
  db: Queryable,
  input: {
    runId: string;
    status: "passed" | "failed";
    summary: Record<string, unknown>;
  },
): Promise<ReconciliationRunRow> {
  const result = await db.query<ReconciliationRunRow>(
    `UPDATE reconciliation_runs
     SET status = $2, summary = $3::jsonb, finished_at = now()
     WHERE id = $1
     RETURNING *`,
    [input.runId, input.status, JSON.stringify(input.summary)],
  );
  return result.rows[0]!;
}

export async function insertReconciliationIssue(
  db: Queryable,
  input: {
    runId: string;
    tenantId: string;
    type: ReconciliationIssueRow["type"];
    severity: ReconciliationIssueRow["severity"];
    paymentId?: string | null;
    customerId?: string | null;
    eventId?: string | null;
    details: Record<string, unknown>;
  },
): Promise<ReconciliationIssueRow> {
  const result = await db.query<ReconciliationIssueRow>(
    `INSERT INTO reconciliation_issues (
       run_id, tenant_id, type, severity, payment_id, customer_id, event_id, details
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING *`,
    [
      input.runId,
      input.tenantId,
      input.type,
      input.severity,
      input.paymentId ?? null,
      input.customerId ?? null,
      input.eventId ?? null,
      JSON.stringify(input.details),
    ],
  );
  return result.rows[0]!;
}

export async function getLatestReconciliationRun(
  db: Queryable,
  tenantId: string,
): Promise<ReconciliationRunRow | null> {
  const result = await db.query<ReconciliationRunRow>(
    `SELECT * FROM reconciliation_runs
     WHERE tenant_id = $1
     ORDER BY started_at DESC, id DESC
     LIMIT 1`,
    [tenantId],
  );
  return result.rows[0] ?? null;
}

export async function listReconciliationIssues(
  db: Queryable,
  input: { runId: string; severity?: "info" | "warning" | "critical"; limit?: number },
): Promise<ReconciliationIssueRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 2000);
  const result = await db.query<ReconciliationIssueRow>(
    `SELECT * FROM reconciliation_issues
     WHERE run_id = $1 AND ($2::text IS NULL OR severity = $2)
     ORDER BY created_at ASC, id ASC
     LIMIT $3`,
    [input.runId, input.severity ?? null, limit],
  );
  return result.rows;
}

export async function listReconciliationIssuesByTenant(
  db: Queryable,
  tenantId: string,
  limit = 500,
): Promise<ReconciliationIssueRow[]> {
  const result = await db.query<ReconciliationIssueRow>(
    `SELECT * FROM reconciliation_issues
     WHERE tenant_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [tenantId, Math.min(Math.max(limit, 1), 2000)],
  );
  return result.rows;
}
