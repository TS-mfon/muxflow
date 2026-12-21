import type { AccountingStatus, AttributionStatus, PaymentStatus } from "./types.js";
import { MuxFlowError } from "./errors.js";

const PAYMENT_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  observed: ["validating", "rejected"],
  validating: ["confirmed", "rejected"],
  confirmed: [],
  rejected: [],
};

const ATTRIBUTION_TRANSITIONS: Record<AttributionStatus, readonly AttributionStatus[]> = {
  unmatched: ["attributed", "rejected"],
  attributed: [],
  rejected: [],
};

const ACCOUNTING_TRANSITIONS: Record<AccountingStatus, readonly AccountingStatus[]> = {
  not_applicable: ["pending", "posted"],
  pending: ["posted", "failed"],
  posted: ["reversed"],
  failed: ["pending"],
  reversed: [],
};

export function canTransitionPaymentStatus(from: PaymentStatus, to: PaymentStatus): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

export function assertPaymentTransition(from: PaymentStatus, to: PaymentStatus): void {
  if (!canTransitionPaymentStatus(from, to)) {
    throw new MuxFlowError(
      "INVALID_STATE_TRANSITION",
      `payment status cannot transition from ${from} to ${to}`,
      { details: { from, to } },
    );
  }
}

export function assertAttributionTransition(
  from: AttributionStatus,
  to: AttributionStatus,
): void {
  if (!ATTRIBUTION_TRANSITIONS[from].includes(to)) {
    throw new MuxFlowError(
      "INVALID_STATE_TRANSITION",
      `attribution status cannot transition from ${from} to ${to}`,
      { details: { from, to } },
    );
  }
}

export function assertAccountingTransition(
  from: AccountingStatus,
  to: AccountingStatus,
): void {
  if (!ACCOUNTING_TRANSITIONS[from].includes(to)) {
    throw new MuxFlowError(
      "INVALID_STATE_TRANSITION",
      `accounting status cannot transition from ${from} to ${to}`,
      { details: { from, to } },
    );
  }
}

