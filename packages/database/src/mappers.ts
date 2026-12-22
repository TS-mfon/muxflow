import type {
  AssetConfig,
  Customer,
  CustomerWithDestination,
  DepositDestination,
  LedgerEntry,
  NetworkConfig,
  Payment,
  ReconciliationIssue,
} from "@muxflow/core";
import type {
  AssetRow,
  CustomerRow,
  DepositDestinationRow,
  LedgerEntryRow,
  NetworkRow,
  PaymentRow,
  ReconciliationIssueRow,
} from "./types.js";

export function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toNullableIsoString(value: Date | string | null): string | null {
  return value === null ? null : toIsoString(value);
}

export function mapNetwork(row: NetworkRow): NetworkConfig {
  return {
    id: row.id,
    name: row.name,
    passphrase: row.passphrase,
    rpcUrl: row.rpc_url,
    minimumProtocolVersion: row.minimum_protocol_version,
    enabled: row.enabled,
  };
}

export function mapAsset(row: AssetRow): AssetConfig {
  return {
    id: row.id,
    networkId: row.network_id,
    code: row.code,
    issuer: row.issuer,
    contractId: row.contract_id,
    decimals: row.decimals,
    sep0011Asset: row.sep0011_asset,
    enabled: row.enabled,
  };
}

export function mapCustomer(row: CustomerRow): Customer {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    externalId: row.external_id,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    archivedAt: toNullableIsoString(row.archived_at),
  };
}

export function mapDepositDestination(row: DepositDestinationRow): DepositDestination {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    customerId: row.customer_id,
    networkId: row.network_id,
    contractId: row.contract_id,
    muxedId: row.muxed_id,
    depositAddress: row.deposit_address,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    archivedAt: toNullableIsoString(row.archived_at),
  };
}

export function mapCustomerWithDestination(
  customer: CustomerRow,
  destination: DepositDestinationRow,
): CustomerWithDestination {
  return {
    ...mapCustomer(customer),
    destination: mapDepositDestination(destination),
  };
}

export function mapPayment(row: PaymentRow, decimals: number): Payment {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    networkId: row.network_id,
    assetId: row.asset_id,
    assetContractId: row.asset_contract_id,
    destinationContractId: row.destination_contract_id,
    chainEventId: row.chain_event_id,
    eventId: row.event_id,
    transactionHash: row.transaction_hash,
    ledger: Number(row.ledger),
    customerId: row.customer_id,
    muxedId: row.muxed_id,
    amountRaw: row.amount_raw,
    amount: formatRawAmount(row.amount_raw, decimals),
    paymentStatus: row.payment_status,
    attributionStatus: row.attribution_status,
    accountingStatus: row.accounting_status,
    webhookStatus: row.webhook_status,
    rejectionReason: row.rejection_reason,
    createdAt: toIsoString(row.created_at),
    confirmedAt: toNullableIsoString(row.confirmed_at),
  };
}

export function mapLedgerEntry(row: LedgerEntryRow): LedgerEntry {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    networkId: row.network_id,
    assetId: row.asset_id,
    customerId: row.customer_id,
    paymentId: row.payment_id,
    chainEventId: row.chain_event_id,
    eventId: row.event_id,
    transactionHash: row.transaction_hash,
    ledger: Number(row.ledger),
    amountRaw: row.amount_raw,
    entryType: row.entry_type,
    createdAt: toIsoString(row.created_at),
  };
}

export function mapReconciliationIssue(row: ReconciliationIssueRow): ReconciliationIssue {
  return {
    id: row.id,
    runId: row.run_id,
    type: row.type,
    severity: row.severity,
    paymentId: row.payment_id,
    customerId: row.customer_id,
    eventId: row.event_id,
    details: row.details,
    createdAt: toIsoString(row.created_at),
  };
}

function formatRawAmount(raw: string, decimals: number): string {
  const value = BigInt(raw);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = absolute % scale;
  const fractionText = decimals === 0 ? "" : `.${fraction.toString().padStart(decimals, "0")}`;
  return `${negative ? "-" : ""}${whole.toString()}${fractionText}`;
}
