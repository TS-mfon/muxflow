export const UINT64_MAX = 18_446_744_073_709_551_615n;
export const I128_MAX = (1n << 127n) - 1n;
export const I128_MIN = -(1n << 127n);

export const DEFAULT_EVENT_PAGE_LIMIT = 100;
export const MAX_EVENT_PAGE_LIMIT = 10_000;
export const DEFAULT_RPC_RETENTION_LEDGERS = 120_960;

export const PAYMENT_STATUSES = [
  "observed",
  "validating",
  "confirmed",
  "rejected",
] as const;

export const ATTRIBUTION_STATUSES = [
  "unmatched",
  "attributed",
  "rejected",
] as const;

export const ACCOUNTING_STATUSES = [
  "not_applicable",
  "pending",
  "posted",
  "reversed",
  "failed",
] as const;

export const WEBHOOK_STATUSES = [
  "not_applicable",
  "pending",
  "delivered",
  "retrying",
  "dead_lettered",
] as const;

export const CUSTOMER_STATUSES = [
  "active",
  "suspended",
  "archived",
] as const;

export const DEPOSIT_DESTINATION_STATUSES = [
  "active",
  "suspended",
  "archived",
] as const;

export const RECONCILIATION_ISSUE_TYPES = [
  "missing_ingestion",
  "missing_ledger_entry",
  "orphan_ledger_entry",
  "duplicate_payment",
  "duplicate_ledger_entry",
  "unmatched_payment",
  "rejected_transfer",
  "rejected_transfer_summary",
  "failed_transaction_credit",
  "attribution_integrity_error",
  "amount_mismatch",
  "webhook_not_delivered",
  "indexer_lag",
  "checkpoint_gap",
] as const;

