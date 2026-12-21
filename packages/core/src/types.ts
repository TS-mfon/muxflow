import type {
  ACCOUNTING_STATUSES,
  ATTRIBUTION_STATUSES,
  CUSTOMER_STATUSES,
  DEPOSIT_DESTINATION_STATUSES,
  PAYMENT_STATUSES,
  RECONCILIATION_ISSUE_TYPES,
  WEBHOOK_STATUSES,
} from "./constants.js";

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];
export type AttributionStatus = (typeof ATTRIBUTION_STATUSES)[number];
export type AccountingStatus = (typeof ACCOUNTING_STATUSES)[number];
export type WebhookStatus = (typeof WEBHOOK_STATUSES)[number];
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];
export type DepositDestinationStatus = (typeof DEPOSIT_DESTINATION_STATUSES)[number];
export type ReconciliationIssueType = (typeof RECONCILIATION_ISSUE_TYPES)[number];

export interface NetworkConfig {
  id: string;
  name: string;
  passphrase: string;
  rpcUrl: string;
  minimumProtocolVersion: number;
  enabled: boolean;
}

export interface AssetConfig {
  id: string;
  networkId: string;
  code: string;
  issuer: string | null;
  contractId: string;
  decimals: number;
  sep0011Asset: string;
  enabled: boolean;
}

export interface Customer {
  id: string;
  tenantId: string;
  externalId: string;
  status: CustomerStatus;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface DepositDestination {
  id: string;
  tenantId: string;
  customerId: string;
  networkId: string;
  contractId: string;
  muxedId: string;
  depositAddress: string;
  status: DepositDestinationStatus;
  createdAt: string;
  archivedAt: string | null;
}

export interface CustomerWithDestination extends Customer {
  destination: DepositDestination;
}

export type EventDecodeStatus = "accepted" | "ignored" | "rejected";

export interface DecodedSacTransfer {
  networkId: string;
  assetContractId: string;
  destinationContractId: string;
  eventId: string;
  ledger: number;
  ledgerClosedAt: string;
  transactionHash: string;
  transactionIndex: number;
  operationIndex: number;
  fromAddress: string;
  toContractId: string;
  muxedId: string;
  amountRaw: string;
  asset: string;
  topicsXdr: string[];
  valueXdr: string;
}

export interface Payment {
  id: string;
  tenantId: string;
  networkId: string;
  assetId: string;
  assetContractId: string;
  destinationContractId: string;
  chainEventId: string;
  eventId: string;
  transactionHash: string;
  ledger: number;
  customerId: string | null;
  muxedId: string | null;
  amountRaw: string;
  amount: string;
  paymentStatus: PaymentStatus;
  attributionStatus: AttributionStatus;
  accountingStatus: AccountingStatus;
  webhookStatus: WebhookStatus;
  rejectionReason: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

export interface LedgerEntry {
  id: string;
  tenantId: string;
  networkId: string;
  assetId: string;
  customerId: string;
  paymentId: string;
  chainEventId: string;
  eventId: string;
  transactionHash: string;
  ledger: number;
  amountRaw: string;
  entryType: "credit" | "compensation";
  createdAt: string;
}

export interface ReconciliationIssue {
  id: string;
  runId: string;
  type: ReconciliationIssueType;
  severity: "info" | "warning" | "critical";
  paymentId: string | null;
  customerId: string | null;
  eventId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

