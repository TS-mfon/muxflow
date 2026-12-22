import type { ReconciliationIssue } from "@muxflow/core";

export interface ReconciliationConfig {
  tenantId: string;
  networkId: string;
  assetContractId: string;
  destinationContractId: string;
  lagThresholdLedgers?: number;
}

export interface ReconciliationIssueCounts {
  total: number;
  info: number;
  warning: number;
  critical: number;
  unresolved: number;
}

export interface ReconciliationSummary {
  counts: {
    chainEvents: number;
    payments: number;
    ledgerEntries: number;
    webhookOutbox: number;
  };
  issues: ReconciliationIssueCounts;
  unmatchedPayments: number;
  rejectedEvents: number;
  passed: boolean;
}

export interface ReconciliationReport {
  id: string;
  tenantId: string;
  status: "running" | "passed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  summary: ReconciliationSummary;
  issues: ReconciliationIssue[];
}
