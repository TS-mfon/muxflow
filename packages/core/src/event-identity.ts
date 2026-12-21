export interface EventIdentityInput {
  networkId: string;
  contractId: string;
  eventId: string;
}

export function eventSourceIdentity(input: EventIdentityInput): string {
  return `${input.networkId}:${input.contractId}:${input.eventId}`;
}

export function paymentSourceIdentity(input: EventIdentityInput): string {
  return `payment:${eventSourceIdentity(input)}`;
}

export function ledgerSourceIdentity(input: EventIdentityInput): string {
  return `ledger:${eventSourceIdentity(input)}`;
}

