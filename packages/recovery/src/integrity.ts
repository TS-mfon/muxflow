import type { Database } from "@muxflow/database";

export interface IntegrityCheck {
  name: string;
  passed: boolean;
  details: Record<string, unknown>;
}

export interface IntegrityReport {
  ok: boolean;
  checkedAt: string;
  checks: IntegrityCheck[];
}

export async function verifyDatabaseIntegrity(database: Database): Promise<IntegrityReport> {
  const checks: IntegrityCheck[] = [];

  const connectivity = await database.query<{ ok: number }>("SELECT 1 AS ok");
  checks.push({
    name: "database_connectivity",
    passed: connectivity.rows[0]?.ok === 1,
    details: {},
  });

  const requiredTables = [
    "tenants",
    "networks",
    "assets",
    "customers",
    "deposit_destinations",
    "chain_events",
    "payments",
    "ledger_entries",
    "checkpoints",
    "webhook_endpoints",
    "webhook_outbox",
    "webhook_attempts",
    "idempotency_keys",
    "reconciliation_runs",
    "reconciliation_issues",
    "system_locks",
    "schema_migrations",
  ];
  const tableResult = await database.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [requiredTables],
  );
  const present = new Set(tableResult.rows.map((row) => row.table_name));
  const missing = requiredTables.filter((table) => !present.has(table));
  checks.push({
    name: "required_tables",
    passed: missing.length === 0,
    details: { missing },
  });

  const duplicateMuxed = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM (
       SELECT network_id, contract_id, muxed_id
       FROM deposit_destinations
       GROUP BY network_id, contract_id, muxed_id
       HAVING count(*) > 1
     ) duplicates`,
  );
  checks.push({
    name: "unique_muxed_allocations",
    passed: Number(duplicateMuxed.rows[0]?.count ?? "0") === 0,
    details: { duplicates: Number(duplicateMuxed.rows[0]?.count ?? "0") },
  });

  const duplicatePayments = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM (
       SELECT network_id, asset_contract_id, event_id
       FROM payments
       GROUP BY network_id, asset_contract_id, event_id
       HAVING count(*) > 1
     ) duplicates`,
  );
  checks.push({
    name: "unique_payment_sources",
    passed: Number(duplicatePayments.rows[0]?.count ?? "0") === 0,
    details: { duplicates: Number(duplicatePayments.rows[0]?.count ?? "0") },
  });

  const duplicateLedger = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM (
       SELECT payment_id
       FROM ledger_entries
       WHERE entry_type = 'credit'
       GROUP BY payment_id
       HAVING count(*) > 1
     ) duplicates`,
  );
  checks.push({
    name: "one_credit_per_payment",
    passed: Number(duplicateLedger.rows[0]?.count ?? "0") === 0,
    details: { duplicates: Number(duplicateLedger.rows[0]?.count ?? "0") },
  });

  const attributedWithoutLedger = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM payments p
     LEFT JOIN ledger_entries le ON le.payment_id = p.id AND le.entry_type = 'credit'
     WHERE p.attribution_status = 'attributed' AND le.id IS NULL`,
  );
  checks.push({
    name: "attributed_payments_have_credit",
    passed: Number(attributedWithoutLedger.rows[0]?.count ?? "0") === 0,
    details: { count: Number(attributedWithoutLedger.rows[0]?.count ?? "0") },
  });

  const unmatchedWithLedger = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM payments p
     JOIN ledger_entries le ON le.payment_id = p.id
     WHERE p.attribution_status = 'unmatched'`,
  );
  checks.push({
    name: "unmatched_payments_have_no_credit",
    passed: Number(unmatchedWithLedger.rows[0]?.count ?? "0") === 0,
    details: { count: Number(unmatchedWithLedger.rows[0]?.count ?? "0") },
  });

  const failedTransactionCredits = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM payments p
     JOIN chain_events ce ON ce.id = p.chain_event_id
     WHERE ce.transaction_status <> 'SUCCESS'`,
  );
  checks.push({
    name: "no_credit_for_failed_transactions",
    passed: Number(failedTransactionCredits.rows[0]?.count ?? "0") === 0,
    details: { count: Number(failedTransactionCredits.rows[0]?.count ?? "0") },
  });

  const customerMismatch = await database.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM payments p
     LEFT JOIN deposit_destinations d
       ON d.tenant_id = p.tenant_id
      AND d.network_id = p.network_id
      AND d.contract_id = p.destination_contract_id
      AND d.muxed_id = p.muxed_id
     WHERE p.attribution_status = 'attributed'
       AND (d.id IS NULL OR d.customer_id <> p.customer_id)`,
  );
  checks.push({
    name: "attribution_matches_destination",
    passed: Number(customerMismatch.rows[0]?.count ?? "0") === 0,
    details: { count: Number(customerMismatch.rows[0]?.count ?? "0") },
  });

  const aggregateMismatch = await database.query<{ count: string }>(
    `WITH payment_totals AS (
       SELECT tenant_id, customer_id, SUM(amount_raw) AS total
       FROM payments
       WHERE attribution_status = 'attributed'
       GROUP BY tenant_id, customer_id
     ),
     ledger_totals AS (
       SELECT tenant_id, customer_id, SUM(amount_raw) AS total
       FROM ledger_entries
       WHERE entry_type = 'credit'
       GROUP BY tenant_id, customer_id
     )
     SELECT count(*)::text AS count
     FROM payment_totals p
     FULL OUTER JOIN ledger_totals l
       ON l.tenant_id = p.tenant_id AND l.customer_id = p.customer_id
     WHERE p.total IS DISTINCT FROM l.total`,
  );
  checks.push({
    name: "customer_credit_totals_match",
    passed: Number(aggregateMismatch.rows[0]?.count ?? "0") === 0,
    details: { count: Number(aggregateMismatch.rows[0]?.count ?? "0") },
  });

  const counterBehind = await database.query<{
    network_id: string;
    contract_id: string;
    next_id: string;
    required_next_id: string;
  }>(
    `SELECT c.network_id, c.contract_id, c.next_id::text,
            COALESCE(MAX(d.muxed_id) + 1, 0)::text AS required_next_id
     FROM muxed_id_counters c
     LEFT JOIN deposit_destinations d
       ON d.network_id = c.network_id AND d.contract_id = c.contract_id
     GROUP BY c.network_id, c.contract_id, c.next_id
     HAVING c.next_id < COALESCE(MAX(d.muxed_id) + 1, 0)`,
  );
  checks.push({
    name: "id_allocator_not_behind",
    passed: counterBehind.rows.length === 0,
    details: { behind: counterBehind.rows },
  });

  return {
    ok: checks.every((check) => check.passed),
    checkedAt: new Date().toISOString(),
    checks,
  };
}
