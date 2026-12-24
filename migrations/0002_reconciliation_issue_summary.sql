ALTER TABLE reconciliation_issues
  DROP CONSTRAINT IF EXISTS reconciliation_issues_type_check;

ALTER TABLE reconciliation_issues
  ADD CONSTRAINT reconciliation_issues_type_check
  CHECK (type IN (
    'missing_ingestion',
    'missing_ledger_entry',
    'orphan_ledger_entry',
    'duplicate_payment',
    'duplicate_ledger_entry',
    'unmatched_payment',
    'rejected_transfer',
    'rejected_transfer_summary',
    'failed_transaction_credit',
    'attribution_integrity_error',
    'amount_mismatch',
    'webhook_not_delivered',
    'indexer_lag',
    'checkpoint_gap'
  ));
