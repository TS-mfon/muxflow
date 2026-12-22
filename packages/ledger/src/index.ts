import {
  MuxFlowError,
  assertI128,
  assertPositiveAmount,
  ledgerSourceIdentity,
  type LedgerEntry,
} from "@muxflow/core";
import {
  findLedgerEntryByPayment,
  getCustomerNetTotal,
  insertLedgerEntry,
  listLedgerEntriesByCustomer,
  listLedgerEntriesByPayment,
  mapLedgerEntry,
  type Queryable,
} from "@muxflow/database";

export interface PostPaymentCreditInput {
  tenantId: string;
  networkId: string;
  assetId: string;
  contractId: string;
  customerId: string;
  paymentId: string;
  chainEventId: string;
  eventId: string;
  transactionHash: string;
  ledger: number;
  amountRaw: string;
}

export interface PostCompensationInput {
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
  sourceIdentity: string;
}

function parseRawInteger(value: string, field: string): bigint {
  if (typeof value !== "string" || !/^-?[0-9]+$/.test(value)) {
    throw new MuxFlowError("INVALID_AMOUNT", `${field} must be an exact integer string`, {
      details: { field, value },
    });
  }
  return assertI128(BigInt(value), field);
}

export class LedgerService {
  constructor(private readonly db: Queryable) {}

  async postPaymentCredit(input: PostPaymentCreditInput): Promise<{ entry: LedgerEntry; inserted: boolean }> {
    const amount = assertPositiveAmount(parseRawInteger(input.amountRaw, "amountRaw"));
    const sourceIdentity = ledgerSourceIdentity({
      networkId: input.networkId,
      contractId: input.contractId,
      eventId: input.eventId,
    });
    const result = await insertLedgerEntry(this.db, {
      tenantId: input.tenantId,
      networkId: input.networkId,
      assetId: input.assetId,
      customerId: input.customerId,
      paymentId: input.paymentId,
      chainEventId: input.chainEventId,
      eventId: input.eventId,
      sourceIdentity,
      transactionHash: input.transactionHash,
      ledger: input.ledger,
      amountRaw: amount.toString(10),
      entryType: "credit",
    });
    return { entry: mapLedgerEntry(result.entry), inserted: result.inserted };
  }

  async postCompensation(input: PostCompensationInput): Promise<{ entry: LedgerEntry; inserted: boolean }> {
    const amount = parseRawInteger(input.amountRaw, "amountRaw");
    if (amount === 0n) {
      throw new MuxFlowError("INVALID_AMOUNT", "compensation amount must be non-zero");
    }
    const result = await insertLedgerEntry(this.db, {
      tenantId: input.tenantId,
      networkId: input.networkId,
      assetId: input.assetId,
      customerId: input.customerId,
      paymentId: input.paymentId,
      chainEventId: input.chainEventId,
      eventId: input.eventId,
      sourceIdentity: input.sourceIdentity,
      transactionHash: input.transactionHash,
      ledger: input.ledger,
      amountRaw: amount.toString(10),
      entryType: "compensation",
    });
    return { entry: mapLedgerEntry(result.entry), inserted: result.inserted };
  }

  async getPaymentCredit(paymentId: string): Promise<LedgerEntry | null> {
    const row = await findLedgerEntryByPayment(this.db, paymentId);
    return row ? mapLedgerEntry(row) : null;
  }

  async listPaymentEntries(paymentId: string): Promise<LedgerEntry[]> {
    const rows = await listLedgerEntriesByPayment(this.db, paymentId);
    return rows.map(mapLedgerEntry);
  }

  async listCustomerEntries(tenantId: string, customerId: string): Promise<LedgerEntry[]> {
    const rows = await listLedgerEntriesByCustomer(this.db, tenantId, customerId);
    return rows.map(mapLedgerEntry);
  }

  async getCustomerNetTotal(tenantId: string, customerId: string): Promise<bigint> {
    return getCustomerNetTotal(this.db, tenantId, customerId);
  }
}
