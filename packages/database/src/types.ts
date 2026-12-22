import type {
  AccountingStatus,
  AttributionStatus,
  CustomerStatus,
  DepositDestinationStatus,
  PaymentStatus,
  ReconciliationIssueType,
  WebhookStatus,
} from "@muxflow/core";

export interface TenantRow {
  id: string;
  slug: string;
  name: string;
  created_at: Date;
  updated_at: Date;
}

export interface NetworkRow {
  id: string;
  name: string;
  passphrase: string;
  rpc_url: string;
  minimum_protocol_version: number;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface AssetRow {
  id: string;
  network_id: string;
  code: string;
  issuer: string | null;
  contract_id: string;
  decimals: number;
  sep0011_asset: string;
  enabled: boolean;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface RuntimeConfigRow {
  tenant_id: string;
  network_id: string;
  asset_id: string;
  destination_contract_id: string;
  indexer_start_ledger: string | null;
  updated_at: Date;
}

export interface CustomerRow {
  id: string;
  tenant_id: string;
  external_id: string;
  status: CustomerStatus;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export interface DepositDestinationRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  network_id: string;
  contract_id: string;
  muxed_id: string;
  deposit_address: string;
  status: DepositDestinationStatus;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

export interface ChainEventRow {
  id: string;
  tenant_id: string;
  network_id: string;
  contract_id: string;
  event_id: string;
  source_identity: string;
  ledger: string;
  ledger_closed_at: Date;
  transaction_hash: string;
  transaction_index: number;
  operation_index: number;
  event_type: string;
  topics_xdr: string[];
  value_xdr: string;
  raw_event: Record<string, unknown> | null;
  decode_status: "accepted" | "ignored" | "rejected" | "pending";
  rejection_reason: string | null;
  decoded_payload: Record<string, unknown> | null;
  transaction_status: "unverified" | "SUCCESS" | "FAILED" | "NOT_FOUND";
  transaction_verified_at: Date | null;
  processed_at: Date | null;
  created_at: Date;
}

export interface PaymentRow {
  id: string;
  tenant_id: string;
  network_id: string;
  asset_id: string;
  asset_contract_id: string;
  destination_contract_id: string;
  chain_event_id: string;
  event_id: string;
  source_identity: string;
  transaction_hash: string;
  ledger: string;
  customer_id: string | null;
  muxed_id: string | null;
  amount_raw: string;
  payment_status: PaymentStatus;
  attribution_status: AttributionStatus;
  accounting_status: AccountingStatus;
  webhook_status: WebhookStatus;
  rejection_reason: string | null;
  confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface LedgerEntryRow {
  id: string;
  tenant_id: string;
  network_id: string;
  asset_id: string;
  customer_id: string;
  payment_id: string;
  chain_event_id: string;
  event_id: string;
  source_identity: string;
  transaction_hash: string;
  ledger: string;
  amount_raw: string;
  entry_type: "credit" | "compensation";
  created_at: Date;
}

export interface CheckpointRow {
  id: string;
  tenant_id: string;
  network_id: string;
  contract_id: string;
  stream_name: string;
  rpc_cursor: string | null;
  last_committed_ledger: string;
  last_committed_event_id: string | null;
  last_committed_at: Date | null;
  last_seen_ledger: string | null;
  last_health_check_at: Date | null;
  gap_detected_at: Date | null;
  gap_details: Record<string, unknown> | null;
  last_error: string | null;
  updated_at: Date;
}

export interface WebhookEndpointRow {
  id: string;
  tenant_id: string;
  url: string;
  description: string | null;
  secret_encrypted: string;
  secret_last4: string;
  status: "active" | "disabled" | "revoked";
  event_types: string[];
  created_at: Date;
  updated_at: Date;
  revoked_at: Date | null;
}

export interface WebhookOutboxRow {
  id: string;
  tenant_id: string;
  endpoint_id: string;
  payment_id: string;
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "delivered" | "retrying" | "dead_lettered";
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  delivered_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookAttemptRow {
  id: string;
  outbox_id: string;
  attempt_number: number;
  status: "success" | "failure";
  http_status: number | null;
  response_body: string | null;
  error: string | null;
  duration_ms: number;
  started_at: Date;
  finished_at: Date;
}

export interface ReconciliationRunRow {
  id: string;
  tenant_id: string;
  status: "running" | "passed" | "failed";
  started_at: Date;
  finished_at: Date | null;
  summary: Record<string, unknown>;
  created_by: string | null;
}

export interface ReconciliationIssueRow {
  id: string;
  run_id: string;
  tenant_id: string;
  type: ReconciliationIssueType;
  severity: "info" | "warning" | "critical";
  payment_id: string | null;
  customer_id: string | null;
  event_id: string | null;
  details: Record<string, unknown>;
  created_at: Date;
}

export interface JobRow {
  id: string;
  tenant_id: string;
  job_type: string;
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "completed" | "failed" | "dead_lettered";
  attempts: number;
  max_attempts: number;
  available_at: Date;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ApiKeyRow {
  id: string;
  tenant_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  permissions: string[];
  status: "active" | "revoked";
  created_at: Date;
  revoked_at: Date | null;
  rotated_from: string | null;
}
