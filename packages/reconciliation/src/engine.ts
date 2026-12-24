import type { ReconciliationIssue } from "@muxflow/core";
import {
  createReconciliationRun,
  finishReconciliationRun,
  getLatestReconciliationRun,
  insertReconciliationIssue,
  listReconciliationIssues,
  mapReconciliationIssue,
  type Database,
  type Queryable,
  type ReconciliationIssueRow,
} from "@muxflow/database";
import type {
  ReconciliationConfig,
  ReconciliationIssueCounts,
  ReconciliationReport,
  ReconciliationSummary,
} from "./types.js";

interface CountsRow {
  chain_events: number;
  payments: number;
  ledger_entries: number;
  webhook_outbox: number;
}

interface MissingIngestionRow {
  id: string;
  event_id: string;
  ledger: string;
  transaction_hash: string;
}

interface PaymentAuditRow {
  id: string;
  customer_id: string | null;
  muxed_id: string | null;
  amount_raw: string;
  payment_status: string;
  attribution_status: string;
  webhook_status: string;
  event_id: string;
  ledger: string;
  transaction_hash: string;
  source_identity: string;
  ledger_entry_id: string | null;
  ledger_amount_raw: string | null;
  chain_source_identity: string | null;
  chain_transaction_status: string | null;
  decoded_amount_raw: string | null;
  mapped_customer_id: string | null;
}

interface DuplicateRow {
  key: string;
  count: number;
}

interface OrphanLedgerRow {
  id: string;
  payment_id: string;
  chain_event_id: string;
  customer_id: string;
  amount_raw: string;
}

interface RejectedEventSummaryRow {
  reason: string;
  decode_status: string;
  count: number;
}

interface WebhookUndeliveredRow {
  id: string;
  webhook_status: string;
  undelivered: number;
}

interface CheckpointAuditRow {
  id: string;
  last_committed_ledger: string;
  last_seen_ledger: string | null;
  gap_detected_at: Date | null;
  gap_details: Record<string, unknown> | null;
}

interface AggregateMismatchRow {
  customer_id: string | null;
  payment_total: string | null;
  ledger_total: string | null;
}

interface IssueAccumulator {
  counts: ReconciliationIssueCounts;
  issues: ReconciliationIssue[];
}

function emptyIssueCounts(): ReconciliationIssueCounts {
  return { total: 0, info: 0, warning: 0, critical: 0, unresolved: 0 };
}

export class ReconciliationEngine {
  readonly database: Database;
  readonly config: ReconciliationConfig;

  constructor(options: { database: Database; config: ReconciliationConfig }) {
    this.database = options.database;
    this.config = options.config;
  }

  async run(input?: { createdBy?: string | null }): Promise<ReconciliationReport> {
    return this.database.transaction(
      async (client) => {
        const run = await createReconciliationRun(client, {
          tenantId: this.config.tenantId,
          createdBy: input?.createdBy ?? null,
        });
        const accumulator: IssueAccumulator = {
          counts: emptyIssueCounts(),
          issues: [],
        };

        const addIssue = async (
          issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">,
        ): Promise<void> => {
          const row = await insertReconciliationIssue(client, {
            runId: run.id,
            tenantId: this.config.tenantId,
            type: issue.type,
            severity: issue.severity,
            paymentId: issue.payment_id,
            customerId: issue.customer_id,
            eventId: issue.event_id,
            details: issue.details,
          });
          accumulator.issues.push(mapReconciliationIssue(row));
          accumulator.counts.total += 1;
          accumulator.counts[issue.severity] += 1;
          if (issue.severity !== "info") accumulator.counts.unresolved += 1;
        };

        const counts = await this.loadCounts(client);
        await this.checkMissingIngestion(client, addIssue);
        await this.checkPayments(client, addIssue);
        await this.checkDuplicatePayments(client, addIssue);
        await this.checkDuplicateLedgerEntries(client, addIssue);
        await this.checkOrphanLedgerEntries(client, addIssue);
        await this.checkAggregateCustomerTotals(client, addIssue);
        const rejectedEvents = await this.checkRejectedEvents(client, addIssue);
        await this.checkWebhookDelivery(client, addIssue);
        await this.checkCheckpoints(client, addIssue);

        const unmatchedResult = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM payments
           WHERE tenant_id = $1 AND network_id = $2 AND asset_contract_id = $3
             AND attribution_status = 'unmatched'`,
          [this.config.tenantId, this.config.networkId, this.config.assetContractId],
        );
        const unmatchedPayments = Number(unmatchedResult.rows[0]?.count ?? "0");

        const passed = accumulator.counts.unresolved === 0;
        const summary: ReconciliationSummary = {
          counts: {
            chainEvents: counts.chain_events,
            payments: counts.payments,
            ledgerEntries: counts.ledger_entries,
            webhookOutbox: counts.webhook_outbox,
          },
          issues: accumulator.counts,
          unmatchedPayments,
          rejectedEvents,
          passed,
        };
        const finished = await finishReconciliationRun(client, {
          runId: run.id,
          status: passed ? "passed" : "failed",
          summary: summary as unknown as Record<string, unknown>,
        });

        return {
          id: finished.id,
          tenantId: finished.tenant_id,
          status: finished.status,
          startedAt: finished.started_at.toISOString(),
          finishedAt: finished.finished_at ? finished.finished_at.toISOString() : null,
          summary,
          issues: accumulator.issues,
        };
      },
      { isolationLevel: "REPEATABLE READ" },
    );
  }

  async latest(): Promise<ReconciliationReport | null> {
    const run = await getLatestReconciliationRun(this.database, this.config.tenantId);
    if (!run) return null;
    const issueRows = await listReconciliationIssues(this.database, { runId: run.id });
    return {
      id: run.id,
      tenantId: run.tenant_id,
      status: run.status,
      startedAt: run.started_at.toISOString(),
      finishedAt: run.finished_at ? run.finished_at.toISOString() : null,
      summary: run.summary as unknown as ReconciliationSummary,
      issues: issueRows.map(mapReconciliationIssue),
    };
  }

  async listIssues(input?: {
    runId?: string;
    severity?: "info" | "warning" | "critical";
    limit?: number;
  }): Promise<ReconciliationIssue[]> {
    if (!input?.runId) {
      const latest = await this.latest();
      return latest?.issues ?? [];
    }
    const rows = await listReconciliationIssues(this.database, {
      runId: input.runId,
      severity: input.severity,
      limit: input.limit,
    });
    return rows.map(mapReconciliationIssue);
  }

  private async loadCounts(client: Queryable): Promise<CountsRow> {
    const result = await client.query<CountsRow>(
      `SELECT
         (SELECT count(*) FROM chain_events
          WHERE tenant_id = $1 AND network_id = $2)::int AS chain_events,
         (SELECT count(*) FROM payments
          WHERE tenant_id = $1 AND network_id = $2 AND asset_contract_id = $3)::int AS payments,
         (SELECT count(*) FROM ledger_entries
          WHERE tenant_id = $1 AND network_id = $2)::int AS ledger_entries,
         (SELECT count(*) FROM webhook_outbox WHERE tenant_id = $1)::int AS webhook_outbox`,
      [this.config.tenantId, this.config.networkId, this.config.assetContractId],
    );
    return result.rows[0]!;
  }

  private async checkMissingIngestion(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<MissingIngestionRow>(
      `SELECT ce.id, ce.event_id, ce.ledger, ce.transaction_hash
       FROM chain_events ce
       LEFT JOIN payments p ON p.chain_event_id = ce.id
       WHERE ce.tenant_id = $1
         AND ce.network_id = $2
         AND ce.contract_id = $3
         AND ce.decode_status = 'accepted'
         AND ce.transaction_status = 'SUCCESS'
         AND p.id IS NULL`,
      [this.config.tenantId, this.config.networkId, this.config.assetContractId],
    );
    for (const row of result.rows) {
      await addIssue({
        type: "missing_ingestion",
        severity: "critical",
        payment_id: null,
        customer_id: null,
        event_id: row.event_id,
        details: {
          chainEventId: row.id,
          ledger: Number(row.ledger),
          transactionHash: row.transaction_hash,
        },
      });
    }
  }

  private async checkPayments(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<PaymentAuditRow>(
      `SELECT p.id, p.customer_id, p.muxed_id, p.amount_raw, p.payment_status,
              p.attribution_status, p.webhook_status, p.event_id, p.ledger,
              p.transaction_hash, p.source_identity,
              le.id AS ledger_entry_id, le.amount_raw AS ledger_amount_raw,
              ce.source_identity AS chain_source_identity,
              ce.transaction_status AS chain_transaction_status,
              ce.decoded_payload->>'amountRaw' AS decoded_amount_raw,
              d.customer_id AS mapped_customer_id
       FROM payments p
       LEFT JOIN ledger_entries le ON le.payment_id = p.id AND le.entry_type = 'credit'
       LEFT JOIN chain_events ce ON ce.id = p.chain_event_id
       LEFT JOIN deposit_destinations d
         ON d.tenant_id = p.tenant_id
        AND d.network_id = p.network_id
        AND d.contract_id = p.destination_contract_id
        AND d.muxed_id = p.muxed_id
       WHERE p.tenant_id = $1
         AND p.network_id = $2
         AND p.asset_contract_id = $3`,
      [this.config.tenantId, this.config.networkId, this.config.assetContractId],
    );

    for (const row of result.rows) {
      if (row.payment_status === "rejected") {
        await addIssue({
          type: "rejected_transfer",
          severity: "info",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: { paymentStatus: row.payment_status },
        });
        continue;
      }

      if (row.attribution_status === "unmatched") {
        await addIssue({
          type: "unmatched_payment",
          severity: "info",
          payment_id: row.id,
          customer_id: null,
          event_id: row.event_id,
          details: { muxedId: row.muxed_id, amountRaw: row.amount_raw },
        });
        continue;
      }

      if (row.attribution_status !== "attributed") {
        await addIssue({
          type: "attribution_integrity_error",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: { attributionStatus: row.attribution_status },
        });
        continue;
      }

      if (!row.ledger_entry_id) {
        await addIssue({
          type: "missing_ledger_entry",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: { amountRaw: row.amount_raw },
        });
      } else if (row.ledger_amount_raw !== row.amount_raw) {
        await addIssue({
          type: "amount_mismatch",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: {
            paymentAmountRaw: row.amount_raw,
            ledgerAmountRaw: row.ledger_amount_raw,
          },
        });
      }

      if (row.mapped_customer_id !== row.customer_id) {
        await addIssue({
          type: "attribution_integrity_error",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: {
            paymentCustomerId: row.customer_id,
            destinationCustomerId: row.mapped_customer_id,
            muxedId: row.muxed_id,
          },
        });
      }

      if (row.chain_transaction_status !== "SUCCESS") {
        await addIssue({
          type: "failed_transaction_credit",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: { transactionStatus: row.chain_transaction_status },
        });
      }

      if (row.decoded_amount_raw !== null && row.decoded_amount_raw !== row.amount_raw) {
        await addIssue({
          type: "amount_mismatch",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: {
            decodedAmountRaw: row.decoded_amount_raw,
            paymentAmountRaw: row.amount_raw,
          },
        });
      }

      if (
        row.chain_source_identity !== null &&
        row.source_identity !== `payment:${row.chain_source_identity}`
      ) {
        await addIssue({
          type: "attribution_integrity_error",
          severity: "critical",
          payment_id: row.id,
          customer_id: row.customer_id,
          event_id: row.event_id,
          details: {
            paymentSourceIdentity: row.source_identity,
            chainSourceIdentity: row.chain_source_identity,
          },
        });
      }
    }
  }

  private async checkDuplicatePayments(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<DuplicateRow>(
      `SELECT network_id || ':' || asset_contract_id || ':' || event_id AS key, count(*)::int AS count
       FROM payments
       WHERE tenant_id = $1 AND network_id = $2 AND asset_contract_id = $3
       GROUP BY network_id, asset_contract_id, event_id
       HAVING count(*) > 1`,
      [this.config.tenantId, this.config.networkId, this.config.assetContractId],
    );
    for (const row of result.rows) {
      await addIssue({
        type: "duplicate_payment",
        severity: "critical",
        payment_id: null,
        customer_id: null,
        event_id: row.key.split(":").at(-1) ?? null,
        details: { source: row.key, count: row.count },
      });
    }
  }

  private async checkDuplicateLedgerEntries(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<{ payment_id: string; count: number }>(
      `SELECT payment_id, count(*)::int AS count
       FROM ledger_entries
       WHERE tenant_id = $1 AND network_id = $2 AND entry_type = 'credit'
       GROUP BY payment_id
       HAVING count(*) > 1`,
      [this.config.tenantId, this.config.networkId],
    );
    for (const row of result.rows) {
      await addIssue({
        type: "duplicate_ledger_entry",
        severity: "critical",
        payment_id: row.payment_id,
        customer_id: null,
        event_id: null,
        details: { count: row.count },
      });
    }
  }

  private async checkOrphanLedgerEntries(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const orphanResult = await client.query<OrphanLedgerRow>(
      `SELECT le.id, le.payment_id, le.chain_event_id, le.customer_id, le.amount_raw
       FROM ledger_entries le
       LEFT JOIN payments p ON p.id = le.payment_id
       LEFT JOIN chain_events ce ON ce.id = le.chain_event_id
       WHERE le.tenant_id = $1 AND le.network_id = $2
         AND (p.id IS NULL OR ce.id IS NULL)`,
      [this.config.tenantId, this.config.networkId],
    );
    for (const row of orphanResult.rows) {
      await addIssue({
        type: "orphan_ledger_entry",
        severity: "critical",
        payment_id: row.payment_id,
        customer_id: row.customer_id,
        event_id: null,
        details: {
          ledgerEntryId: row.id,
          chainEventId: row.chain_event_id,
          amountRaw: row.amount_raw,
        },
      });
    }

    const nonAttributedResult = await client.query<{
      id: string;
      payment_id: string;
      attribution_status: string;
    }>(
      `SELECT le.id, le.payment_id, p.attribution_status
       FROM ledger_entries le
       JOIN payments p ON p.id = le.payment_id
       WHERE le.tenant_id = $1 AND le.network_id = $2
         AND le.entry_type = 'credit'
         AND p.attribution_status <> 'attributed'`,
      [this.config.tenantId, this.config.networkId],
    );
    for (const row of nonAttributedResult.rows) {
      await addIssue({
        type: "attribution_integrity_error",
        severity: "critical",
        payment_id: row.payment_id,
        customer_id: null,
        event_id: null,
        details: {
          ledgerEntryId: row.id,
          attributionStatus: row.attribution_status,
          reason: "credit exists for non-attributed payment",
        },
      });
    }
  }

  private async checkAggregateCustomerTotals(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<AggregateMismatchRow>(
      `WITH payment_totals AS (
         SELECT customer_id, SUM(amount_raw) AS total
         FROM payments
         WHERE tenant_id = $1 AND network_id = $2 AND asset_contract_id = $3
           AND attribution_status = 'attributed'
         GROUP BY customer_id
       ),
       ledger_totals AS (
         SELECT customer_id, SUM(amount_raw) AS total
         FROM ledger_entries
         WHERE tenant_id = $1 AND network_id = $2 AND entry_type = 'credit'
         GROUP BY customer_id
       )
       SELECT COALESCE(pt.customer_id, lt.customer_id) AS customer_id,
              pt.total::text AS payment_total,
              lt.total::text AS ledger_total
       FROM payment_totals pt
       FULL OUTER JOIN ledger_totals lt ON lt.customer_id = pt.customer_id
       WHERE pt.total IS DISTINCT FROM lt.total`,
      [this.config.tenantId, this.config.networkId, this.config.assetContractId],
    );
    for (const row of result.rows) {
      await addIssue({
        type: "missing_ledger_entry",
        severity: "critical",
        payment_id: null,
        customer_id: row.customer_id,
        event_id: null,
        details: {
          paymentTotalRaw: row.payment_total,
          ledgerTotalRaw: row.ledger_total,
        },
      });
    }
  }

  private async checkRejectedEvents(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<number> {
    const totalResult = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM chain_events
       WHERE tenant_id = $1 AND network_id = $2
         AND decode_status IN ('rejected', 'ignored')`,
      [this.config.tenantId, this.config.networkId],
    );
    const total = Number(totalResult.rows[0]?.count ?? "0");
    if (total === 0) return 0;

    const result = await client.query<RejectedEventSummaryRow>(
      `SELECT COALESCE(rejection_reason, 'UNKNOWN') AS reason,
              decode_status,
              count(*)::int AS count
       FROM chain_events
       WHERE tenant_id = $1 AND network_id = $2
         AND decode_status IN ('rejected', 'ignored')
       GROUP BY COALESCE(rejection_reason, 'UNKNOWN'), decode_status
       ORDER BY count DESC, reason ASC`,
      [this.config.tenantId, this.config.networkId],
    );
    const byReason: Record<string, number> = {};
    for (const row of result.rows) {
      byReason[`${row.decode_status}:${row.reason}`] = row.count;
    }
    await addIssue({
      type: "rejected_transfer_summary",
      severity: "info",
      payment_id: null,
      customer_id: null,
      event_id: null,
      details: { total, byReason },
    });
    return total;
  }

  private async checkWebhookDelivery(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<WebhookUndeliveredRow>(
      `SELECT p.id, p.webhook_status,
              count(o.id) FILTER (WHERE o.status <> 'delivered')::int AS undelivered
       FROM payments p
       LEFT JOIN webhook_outbox o ON o.payment_id = p.id
       WHERE p.tenant_id = $1 AND p.attribution_status = 'attributed'
       GROUP BY p.id
       HAVING p.webhook_status IN ('pending', 'retrying', 'dead_lettered')
           OR count(o.id) FILTER (WHERE o.status <> 'delivered') > 0`,
      [this.config.tenantId],
    );
    for (const row of result.rows) {
      await addIssue({
        type: "webhook_not_delivered",
        severity: "warning",
        payment_id: row.id,
        customer_id: null,
        event_id: null,
        details: { webhookStatus: row.webhook_status, undelivered: row.undelivered },
      });
    }
  }

  private async checkCheckpoints(
    client: Queryable,
    addIssue: (issue: Omit<ReconciliationIssueRow, "id" | "run_id" | "tenant_id" | "created_at">) => Promise<void>,
  ): Promise<void> {
    const result = await client.query<CheckpointAuditRow>(
      `SELECT id, last_committed_ledger, last_seen_ledger, gap_detected_at, gap_details
       FROM checkpoints
       WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3`,
      [this.config.tenantId, this.config.networkId, this.config.assetContractId],
    );
    const threshold = this.config.lagThresholdLedgers ?? 100;
    for (const row of result.rows) {
      if (row.gap_detected_at) {
        await addIssue({
          type: "checkpoint_gap",
          severity: "critical",
          payment_id: null,
          customer_id: null,
          event_id: null,
          details: {
            checkpointId: row.id,
            detectedAt: row.gap_detected_at.toISOString(),
            gap: row.gap_details,
          },
        });
      }
      if (row.last_seen_ledger !== null) {
        const lag = Number(row.last_seen_ledger) - Number(row.last_committed_ledger);
        if (lag > threshold) {
          await addIssue({
            type: "indexer_lag",
            severity: "warning",
            payment_id: null,
            customer_id: null,
            event_id: null,
            details: {
              checkpointId: row.id,
              lastCommittedLedger: Number(row.last_committed_ledger),
              lastSeenLedger: Number(row.last_seen_ledger),
              lagLedgers: lag,
              threshold,
            },
          });
        }
      }
    }
  }
}
