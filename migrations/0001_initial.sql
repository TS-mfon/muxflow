-- MUXFLOW initial schema.
-- PostgreSQL is the production reference database. Financial constraints are
-- enforced in SQL rather than relying on application validation alone.

CREATE TABLE tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE networks (
  id TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  name TEXT NOT NULL,
  passphrase TEXT NOT NULL,
  rpc_url TEXT NOT NULL,
  minimum_protocol_version INTEGER NOT NULL DEFAULT 30 CHECK (minimum_protocol_version >= 1),
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  code TEXT NOT NULL CHECK (code ~ '^[A-Za-z0-9]{1,12}$'),
  issuer TEXT,
  contract_id TEXT NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
  decimals INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 38),
  sep0011_asset TEXT NOT NULL CHECK (length(sep0011_asset) BETWEEN 1 AND 200),
  enabled BOOLEAN NOT NULL DEFAULT true,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (network_id, contract_id)
);

CREATE UNIQUE INDEX assets_network_code_issuer_uq
  ON assets (network_id, code, COALESCE(issuer, ''));

CREATE TABLE runtime_configs (
  tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  destination_contract_id TEXT NOT NULL CHECK (destination_contract_id ~ '^C[A-Z2-7]{55}$'),
  indexer_start_ledger BIGINT CHECK (indexer_start_ledger IS NULL OR indexer_start_ledger >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 255),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ,
  UNIQUE (tenant_id, external_id),
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);

CREATE INDEX customers_tenant_created_idx ON customers (tenant_id, created_at, id);
CREATE INDEX customers_tenant_status_idx ON customers (tenant_id, status);

CREATE TABLE muxed_id_counters (
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
  next_id NUMERIC(20, 0) NOT NULL DEFAULT 0
    CHECK (next_id >= 0 AND next_id <= 18446744073709551616),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (network_id, contract_id)
);

CREATE TABLE deposit_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
  muxed_id NUMERIC(20, 0) NOT NULL
    CHECK (muxed_id >= 0 AND muxed_id <= 18446744073709551615),
  deposit_address TEXT NOT NULL UNIQUE CHECK (deposit_address ~ '^W[A-Z2-7]{68}$'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ,
  UNIQUE (network_id, contract_id, muxed_id),
  UNIQUE (customer_id, network_id, contract_id),
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);

CREATE INDEX deposit_destinations_customer_idx
  ON deposit_destinations (tenant_id, customer_id);
CREATE INDEX deposit_destinations_lookup_idx
  ON deposit_destinations (network_id, contract_id, muxed_id);

CREATE TABLE chain_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  source_identity TEXT NOT NULL UNIQUE,
  ledger BIGINT NOT NULL CHECK (ledger >= 0),
  ledger_closed_at TIMESTAMPTZ NOT NULL,
  transaction_hash TEXT NOT NULL CHECK (transaction_hash ~ '^[0-9a-f]{64}$'),
  transaction_index INTEGER NOT NULL CHECK (transaction_index >= 0),
  operation_index INTEGER NOT NULL CHECK (operation_index >= 0),
  event_type TEXT NOT NULL DEFAULT 'contract',
  topics_xdr JSONB NOT NULL DEFAULT '[]'::jsonb,
  value_xdr TEXT NOT NULL,
  raw_event JSONB,
  decode_status TEXT NOT NULL CHECK (decode_status IN ('accepted', 'ignored', 'rejected', 'pending')),
  rejection_reason TEXT,
  decoded_payload JSONB,
  transaction_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (transaction_status IN ('unverified', 'SUCCESS', 'FAILED', 'NOT_FOUND')),
  transaction_verified_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (network_id, contract_id, event_id),
  CHECK (decode_status <> 'rejected' OR rejection_reason IS NOT NULL)
);

CREATE INDEX chain_events_ledger_idx ON chain_events (network_id, ledger, event_id);
CREATE INDEX chain_events_tenant_created_idx ON chain_events (tenant_id, created_at DESC);

CREATE TABLE payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  asset_contract_id TEXT NOT NULL CHECK (asset_contract_id ~ '^C[A-Z2-7]{55}$'),
  destination_contract_id TEXT NOT NULL CHECK (destination_contract_id ~ '^C[A-Z2-7]{55}$'),
  chain_event_id UUID NOT NULL UNIQUE REFERENCES chain_events(id) ON DELETE RESTRICT,
  event_id TEXT NOT NULL,
  source_identity TEXT NOT NULL UNIQUE,
  transaction_hash TEXT NOT NULL CHECK (transaction_hash ~ '^[0-9a-f]{64}$'),
  ledger BIGINT NOT NULL CHECK (ledger >= 0),
  customer_id UUID REFERENCES customers(id) ON DELETE RESTRICT,
  muxed_id NUMERIC(20, 0) CHECK (muxed_id IS NULL OR (muxed_id >= 0 AND muxed_id <= 18446744073709551615)),
  amount_raw NUMERIC(78, 0) NOT NULL CHECK (amount_raw > 0),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('observed', 'validating', 'confirmed', 'rejected')),
  attribution_status TEXT NOT NULL CHECK (attribution_status IN ('unmatched', 'attributed', 'rejected')),
  accounting_status TEXT NOT NULL CHECK (accounting_status IN ('not_applicable', 'pending', 'posted', 'reversed', 'failed')),
  webhook_status TEXT NOT NULL CHECK (webhook_status IN ('not_applicable', 'pending', 'delivered', 'retrying', 'dead_lettered')),
  rejection_reason TEXT,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (network_id, asset_contract_id, event_id),
  CHECK (payment_status <> 'confirmed' OR confirmed_at IS NOT NULL),
  CHECK (attribution_status <> 'attributed' OR customer_id IS NOT NULL),
  CHECK (attribution_status = 'attributed' OR customer_id IS NULL),
  CHECK (payment_status <> 'rejected' OR rejection_reason IS NOT NULL)
);

CREATE INDEX payments_tenant_created_idx ON payments (tenant_id, created_at DESC, id);
CREATE INDEX payments_tenant_customer_idx ON payments (tenant_id, customer_id, created_at DESC);
CREATE INDEX payments_tenant_status_idx ON payments (tenant_id, payment_status, attribution_status);
CREATE INDEX payments_network_ledger_idx ON payments (network_id, ledger, event_id);

CREATE TABLE ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE RESTRICT,
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  chain_event_id UUID NOT NULL REFERENCES chain_events(id) ON DELETE RESTRICT,
  event_id TEXT NOT NULL,
  source_identity TEXT NOT NULL UNIQUE,
  transaction_hash TEXT NOT NULL CHECK (transaction_hash ~ '^[0-9a-f]{64}$'),
  ledger BIGINT NOT NULL CHECK (ledger >= 0),
  amount_raw NUMERIC(78, 0) NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('credit', 'compensation')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((entry_type = 'credit' AND amount_raw > 0) OR (entry_type = 'compensation' AND amount_raw <> 0))
);

CREATE UNIQUE INDEX ledger_entries_payment_credit_uq
  ON ledger_entries (payment_id) WHERE entry_type = 'credit';
CREATE INDEX ledger_entries_customer_idx ON ledger_entries (tenant_id, customer_id, created_at);
CREATE INDEX ledger_entries_payment_idx ON ledger_entries (payment_id);

CREATE OR REPLACE FUNCTION prevent_ledger_entry_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only; use compensating entries';
END;
$$;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_ledger_entry_mutation();

CREATE OR REPLACE FUNCTION enforce_deposit_destination_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id
     OR NEW.customer_id <> OLD.customer_id
     OR NEW.network_id <> OLD.network_id
     OR NEW.contract_id <> OLD.contract_id
     OR NEW.muxed_id <> OLD.muxed_id
     OR NEW.deposit_address <> OLD.deposit_address
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'deposit destination identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER deposit_destinations_immutable_identity
  BEFORE UPDATE ON deposit_destinations
  FOR EACH ROW EXECUTE FUNCTION enforce_deposit_destination_immutability();

CREATE OR REPLACE FUNCTION enforce_payment_financial_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.payment_status = 'confirmed' THEN
    IF NEW.payment_status <> 'confirmed'
       OR NEW.amount_raw <> OLD.amount_raw
       OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
       OR NEW.muxed_id IS DISTINCT FROM OLD.muxed_id
       OR NEW.network_id <> OLD.network_id
       OR NEW.asset_id <> OLD.asset_id
       OR NEW.asset_contract_id <> OLD.asset_contract_id
       OR NEW.destination_contract_id <> OLD.destination_contract_id
       OR NEW.chain_event_id <> OLD.chain_event_id
       OR NEW.event_id <> OLD.event_id
       OR NEW.transaction_hash <> OLD.transaction_hash
       OR NEW.ledger <> OLD.ledger
       OR NEW.confirmed_at <> OLD.confirmed_at THEN
      RAISE EXCEPTION 'confirmed payment financial fields are immutable';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payments_financial_immutability
  BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION enforce_payment_financial_immutability();

CREATE TABLE checkpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL CHECK (contract_id ~ '^C[A-Z2-7]{55}$'),
  stream_name TEXT NOT NULL DEFAULT 'sac-events',
  rpc_cursor TEXT,
  last_committed_ledger BIGINT NOT NULL DEFAULT 0 CHECK (last_committed_ledger >= 0),
  last_committed_event_id TEXT,
  last_committed_at TIMESTAMPTZ,
  last_seen_ledger BIGINT CHECK (last_seen_ledger IS NULL OR last_seen_ledger >= 0),
  last_health_check_at TIMESTAMPTZ,
  gap_detected_at TIMESTAMPTZ,
  gap_details JSONB,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, network_id, contract_id, stream_name)
);

CREATE TABLE webhook_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  url TEXT NOT NULL CHECK (length(url) BETWEEN 8 AND 2048),
  description TEXT,
  secret_encrypted TEXT NOT NULL,
  secret_last4 TEXT NOT NULL CHECK (length(secret_last4) = 4),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'revoked')),
  event_types TEXT[] NOT NULL DEFAULT ARRAY['payment.confirmed'],
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX webhook_endpoints_tenant_idx ON webhook_endpoints (tenant_id, status);

CREATE TABLE webhook_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  endpoint_id UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE RESTRICT,
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'delivered', 'retrying', 'dead_lettered')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id, event_type)
);

CREATE INDEX webhook_outbox_due_idx
  ON webhook_outbox (status, next_attempt_at)
  WHERE status IN ('pending', 'retrying');
CREATE INDEX webhook_outbox_lease_idx
  ON webhook_outbox (lease_expires_at)
  WHERE status = 'processing';

CREATE TABLE webhook_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  outbox_id UUID NOT NULL REFERENCES webhook_outbox(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  status TEXT NOT NULL CHECK (status IN ('success', 'failure')),
  http_status INTEGER,
  response_body TEXT,
  error TEXT,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL,
  UNIQUE (outbox_id, attempt_number)
);

CREATE TABLE idempotency_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER,
  response_body JSONB,
  resource_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  UNIQUE (tenant_id, scope, key)
);

CREATE TABLE reconciliation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT
);

CREATE TABLE reconciliation_issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES reconciliation_runs(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  type TEXT NOT NULL CHECK (type IN (
    'missing_ingestion',
    'missing_ledger_entry',
    'orphan_ledger_entry',
    'duplicate_payment',
    'duplicate_ledger_entry',
    'unmatched_payment',
    'rejected_transfer',
    'failed_transaction_credit',
    'attribution_integrity_error',
    'amount_mismatch',
    'webhook_not_delivered',
    'indexer_lag',
    'checkpoint_gap'
  )),
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
  customer_id UUID REFERENCES customers(id) ON DELETE RESTRICT,
  event_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX reconciliation_issues_run_idx ON reconciliation_issues (run_id, severity);

CREATE TABLE system_locks (
  lock_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  job_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'dead_lettered')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX jobs_due_idx ON jobs (status, available_at) WHERE status IN ('pending', 'failed');
CREATE INDEX jobs_lease_idx ON jobs (lease_expires_at) WHERE status = 'processing';

CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL UNIQUE,
  permissions TEXT[] NOT NULL DEFAULT ARRAY['read', 'write'],
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  rotated_from UUID REFERENCES api_keys(id)
);

CREATE TABLE worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  status TEXT NOT NULL,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- Default tenant. Operators can create additional tenants in the future.
INSERT INTO tenants (id, slug, name)
VALUES ('00000000-0000-0000-0000-000000000001', 'default', 'Default tenant')
ON CONFLICT (id) DO NOTHING;

-- Verified Stellar Testnet network and assets from M0 evidence.
INSERT INTO networks (id, name, passphrase, rpc_url, minimum_protocol_version, enabled)
VALUES (
  'testnet',
  'Stellar Testnet',
  'Test SDF Network ; September 2015',
  'https://soroban-testnet.stellar.org',
  30,
  true
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO assets (network_id, code, issuer, contract_id, decimals, sep0011_asset, enabled, verified_at)
VALUES
  (
    'testnet',
    'XLM',
    NULL,
    'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    7,
    'native',
    true,
    now()
  ),
  (
    'testnet',
    'USDC',
    'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    7,
    'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    true,
    now()
  )
ON CONFLICT (network_id, contract_id) DO NOTHING;
