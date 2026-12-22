import type { Payment } from "@muxflow/core";

export interface PaymentConfirmedPayload {
  id: string;
  type: "payment.confirmed";
  createdAt: string;
  data: {
    paymentId: string;
    customerId: string;
    internalCustomerId: string;
    amount: string;
    amountRaw: string;
    asset: string;
    assetContractId: string;
    network: string;
    destinationContractId: string;
    transactionHash: string;
    ledger: number;
    eventId: string;
    muxedId: string | null;
    confirmedAt: string | null;
  };
}

export function paymentConfirmedEventId(paymentId: string): string {
  return `evt_pay_${paymentId}_confirmed`;
}

export function buildPaymentConfirmedPayload(input: {
  payment: Payment;
  externalCustomerId: string;
  assetCode: string;
}): PaymentConfirmedPayload {
  if (!input.payment.customerId) {
    throw new Error("cannot build payment.confirmed payload for an unattributed payment");
  }
  return {
    id: paymentConfirmedEventId(input.payment.id),
    type: "payment.confirmed",
    createdAt: input.payment.confirmedAt ?? input.payment.createdAt,
    data: {
      paymentId: input.payment.id,
      customerId: input.externalCustomerId,
      internalCustomerId: input.payment.customerId,
      amount: input.payment.amount,
      amountRaw: input.payment.amountRaw,
      asset: input.assetCode,
      assetContractId: input.payment.assetContractId,
      network: input.payment.networkId,
      destinationContractId: input.payment.destinationContractId,
      transactionHash: input.payment.transactionHash,
      ledger: input.payment.ledger,
      eventId: input.payment.eventId,
      muxedId: input.payment.muxedId,
      confirmedAt: input.payment.confirmedAt,
    },
  };
}
