import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { UINT64_MAX, type CustomerWithDestination } from "@muxflow/core";
import type { RpcEventLike } from "@muxflow/event-decoder";
import type { TransactionVerification } from "@muxflow/payment-engine";

export type FixtureKind =
  | "valid"
  | "duplicate"
  | "unknown"
  | "non_muxed"
  | "wrong_asset"
  | "malformed";

export interface ExpectedPayment {
  customerExternalId: string;
  customerId: string;
  muxedId: string;
  amountRaw: string;
  paymentIndex: number;
  eventId: string;
}

export interface SimulationFixture {
  kind: FixtureKind;
  event: RpcEventLike;
  verification: TransactionVerification;
  expected?: ExpectedPayment;
}

export interface CustomerExpectation {
  customerId: string;
  externalId: string;
  muxedId: string;
  depositAddress: string;
  amountsRaw: bigint[];
  totalRaw: bigint;
}

export interface FixtureSet {
  fixtures: SimulationFixture[];
  validEventIds: string[];
  duplicateEventIds: string[];
  unknownEventIds: string[];
  nonMuxedEventIds: string[];
  wrongAssetEventIds: string[];
  malformedEventIds: string[];
  expectedByCustomer: Map<string, CustomerExpectation>;
  expectedValidByEventId: Map<string, ExpectedPayment>;
  expectedUnknownByEventId: Map<string, { muxedId: string; amountRaw: string }>;
  totals: {
    customers: number;
    valid: number;
    duplicates: number;
    unknown: number;
    nonMuxed: number;
    wrongAsset: number;
    malformed: number;
    totalInputs: number;
  };
}

export interface SacEventInput {
  eventId: string;
  contractId: string;
  fromAddress: string;
  toContractId: string;
  asset: string;
  amount: bigint;
  muxedId?: bigint;
  muxed?: boolean;
  ledger: number;
  ledgerClosedAt: string;
  transactionIndex?: number;
  operationIndex?: number;
  txHash?: string;
}

function transactionHashFor(eventId: string): string {
  return createHash("sha256").update(`sim-tx:${eventId}`, "utf8").digest("hex");
}

export function buildSacTransferEvent(input: SacEventInput): RpcEventLike {
  const topics = [
    xdr.ScVal.scvSymbol("transfer"),
    Address.fromString(input.fromAddress).toScVal(),
    Address.fromString(input.toContractId).toScVal(),
    xdr.ScVal.scvString(input.asset),
  ];

  let value: xdr.ScVal;
  if (input.muxed === false) {
    value = nativeToScVal(input.amount, { type: "i128" });
  } else {
    const entries = [
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(input.amount, { type: "i128" }),
      }),
    ];
    if (input.muxedId !== undefined) {
      entries.push(
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("to_muxed_id"),
          val: nativeToScVal(input.muxedId, { type: "u64" }),
        }),
      );
    }
    value = xdr.ScVal.scvMap(entries);
  }

  return {
    id: input.eventId,
    type: "contract",
    ledger: input.ledger,
    ledgerClosedAt: input.ledgerClosedAt,
    transactionIndex: input.transactionIndex ?? 0,
    operationIndex: input.operationIndex ?? 0,
    txHash: input.txHash ?? transactionHashFor(input.eventId),
    contractId: input.contractId,
    topic: topics,
    value,
    inSuccessfulContractCall: true,
  };
}

export function buildMalformedEvent(input: {
  eventId: string;
  contractId: string;
  ledger: number;
  ledgerClosedAt: string;
}): RpcEventLike {
  return {
    id: input.eventId,
    type: "contract",
    ledger: input.ledger,
    ledgerClosedAt: input.ledgerClosedAt,
    transactionIndex: 0,
    operationIndex: 0,
    txHash: transactionHashFor(input.eventId),
    contractId: input.contractId,
    topic: [xdr.ScVal.scvSymbol("transfer").toXDR("base64"), "!!!not-valid-xdr!!!"],
    value: "!!!not-valid-xdr!!!",
    inSuccessfulContractCall: true,
  };
}

export function deterministicAmountsForCustomer(index: number): bigint[] {
  const i = BigInt(index);
  return [
    1n + i,
    25_000000n + i * 1_000n,
    100_000_000_000000n + i * 1_000_000n,
  ];
}

export function buildFixtureSet(input: {
  customers: CustomerWithDestination[];
  networkId: string;
  assetContractId: string;
  destinationContractId: string;
  expectedAsset: string;
  fromAddress: string;
  otherAssetContractId?: string;
  otherAsset?: string;
  baseLedger?: number;
  duplicates?: number;
  unknownCount?: number;
  nonMuxedCount?: number;
  wrongAssetCount?: number;
  malformedCount?: number;
}): FixtureSet {
  const baseLedger = input.baseLedger ?? 100_000;
  const baseTime = Date.parse("2026-01-01T00:00:00.000Z");
  const fixtures: SimulationFixture[] = [];
  const validEventIds: string[] = [];
  const duplicateEventIds: string[] = [];
  const unknownEventIds: string[] = [];
  const nonMuxedEventIds: string[] = [];
  const wrongAssetEventIds: string[] = [];
  const malformedEventIds: string[] = [];
  const expectedByCustomer = new Map<string, CustomerExpectation>();
  const expectedValidByEventId = new Map<string, ExpectedPayment>();
  const expectedUnknownByEventId = new Map<string, { muxedId: string; amountRaw: string }>();

  let eventCounter = 0;
  let ledger = baseLedger;
  const nextTimestamp = () => new Date(baseTime + eventCounter * 1_000).toISOString();

  for (let customerIndex = 0; customerIndex < input.customers.length; customerIndex += 1) {
    const customer = input.customers[customerIndex]!;
    const amounts = deterministicAmountsForCustomer(customerIndex);
    const expected: CustomerExpectation = {
      customerId: customer.id,
      externalId: customer.externalId,
      muxedId: customer.destination.muxedId,
      depositAddress: customer.destination.depositAddress,
      amountsRaw: amounts,
      totalRaw: amounts.reduce((total, amount) => total + amount, 0n),
    };
    expectedByCustomer.set(customer.id, expected);

    for (let paymentIndex = 0; paymentIndex < amounts.length; paymentIndex += 1) {
      const amount = amounts[paymentIndex]!;
      const eventId = `sim-valid-${String(eventCounter).padStart(6, "0")}`;
      const ledgerClosedAt = nextTimestamp();
      const event = buildSacTransferEvent({
        eventId,
        contractId: input.assetContractId,
        fromAddress: input.fromAddress,
        toContractId: input.destinationContractId,
        asset: input.expectedAsset,
        amount,
        muxedId: BigInt(customer.destination.muxedId),
        ledger,
        ledgerClosedAt,
      });
      const expectedPayment: ExpectedPayment = {
        customerExternalId: customer.externalId,
        customerId: customer.id,
        muxedId: customer.destination.muxedId,
        amountRaw: amount.toString(10),
        paymentIndex,
        eventId,
      };
      fixtures.push({
        kind: "valid",
        event,
        verification: { status: "SUCCESS", ledger, verifiedAt: ledgerClosedAt },
        expected: expectedPayment,
      });
      validEventIds.push(eventId);
      expectedValidByEventId.set(eventId, expectedPayment);
      eventCounter += 1;
      ledger += 1;
    }
  }

  const duplicateCount = Math.min(
    input.duplicates ?? 30,
    validEventIds.length,
  );
  for (let duplicateIndex = 0; duplicateIndex < duplicateCount; duplicateIndex += 1) {
    const sourceIndex = Math.floor(
      ((duplicateIndex + 1) * validEventIds.length) / (duplicateCount + 1),
    );
    const source = fixtures[sourceIndex]!;
    fixtures.push({
      kind: "duplicate",
      event: source.event,
      verification: { ...source.verification },
      expected: source.expected,
    });
    duplicateEventIds.push(source.event.id);
  }

  const unknownCount = input.unknownCount ?? 10;
  for (let index = 0; index < unknownCount; index += 1) {
    const muxedId = UINT64_MAX - BigInt(index);
    const amount = 7_000000n + BigInt(index);
    const eventId = `sim-unknown-${String(index).padStart(4, "0")}`;
    const ledgerClosedAt = nextTimestamp();
    fixtures.push({
      kind: "unknown",
      event: buildSacTransferEvent({
        eventId,
        contractId: input.assetContractId,
        fromAddress: input.fromAddress,
        toContractId: input.destinationContractId,
        asset: input.expectedAsset,
        amount,
        muxedId,
        ledger,
        ledgerClosedAt,
      }),
      verification: { status: "SUCCESS", ledger, verifiedAt: ledgerClosedAt },
    });
    unknownEventIds.push(eventId);
    expectedUnknownByEventId.set(eventId, {
      muxedId: muxedId.toString(10),
      amountRaw: amount.toString(10),
    });
    eventCounter += 1;
    ledger += 1;
  }

  const nonMuxedCount = input.nonMuxedCount ?? 10;
  for (let index = 0; index < nonMuxedCount; index += 1) {
    const eventId = `sim-nonmuxed-${String(index).padStart(4, "0")}`;
    const ledgerClosedAt = nextTimestamp();
    fixtures.push({
      kind: "non_muxed",
      event: buildSacTransferEvent({
        eventId,
        contractId: input.assetContractId,
        fromAddress: input.fromAddress,
        toContractId: input.destinationContractId,
        asset: input.expectedAsset,
        amount: 5_000000n + BigInt(index),
        muxed: false,
        ledger,
        ledgerClosedAt,
      }),
      verification: { status: "SUCCESS", ledger, verifiedAt: ledgerClosedAt },
    });
    nonMuxedEventIds.push(eventId);
    eventCounter += 1;
    ledger += 1;
  }

  const wrongAssetCount = input.wrongAssetCount ?? 10;
  for (let index = 0; index < wrongAssetCount; index += 1) {
    const eventId = `sim-wrongasset-${String(index).padStart(4, "0")}`;
    const ledgerClosedAt = nextTimestamp();
    fixtures.push({
      kind: "wrong_asset",
      event: buildSacTransferEvent({
        eventId,
        contractId:
          input.otherAssetContractId ??
          "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        fromAddress: input.fromAddress,
        toContractId: input.destinationContractId,
        asset: input.otherAsset ?? "native",
        amount: 9_000000n + BigInt(index),
        muxedId: 42n + BigInt(index),
        ledger,
        ledgerClosedAt,
      }),
      verification: { status: "SUCCESS", ledger, verifiedAt: ledgerClosedAt },
    });
    wrongAssetEventIds.push(eventId);
    eventCounter += 1;
    ledger += 1;
  }

  const malformedCount = input.malformedCount ?? 10;
  for (let index = 0; index < malformedCount; index += 1) {
    const eventId = `sim-malformed-${String(index).padStart(4, "0")}`;
    const ledgerClosedAt = nextTimestamp();
    fixtures.push({
      kind: "malformed",
      event: buildMalformedEvent({
        eventId,
        contractId: input.assetContractId,
        ledger,
        ledgerClosedAt,
      }),
      verification: { status: "SUCCESS", ledger, verifiedAt: ledgerClosedAt },
    });
    malformedEventIds.push(eventId);
    eventCounter += 1;
    ledger += 1;
  }

  return {
    fixtures,
    validEventIds,
    duplicateEventIds,
    unknownEventIds,
    nonMuxedEventIds,
    wrongAssetEventIds,
    malformedEventIds,
    expectedByCustomer,
    expectedValidByEventId,
    expectedUnknownByEventId,
    totals: {
      customers: input.customers.length,
      valid: validEventIds.length,
      duplicates: duplicateEventIds.length,
      unknown: unknownEventIds.length,
      nonMuxed: nonMuxedEventIds.length,
      wrongAsset: wrongAssetEventIds.length,
      malformed: malformedEventIds.length,
      totalInputs: fixtures.length,
    },
  };
}

export function shuffleDeterministically<T>(items: T[], seed = 0x5eed1234): T[] {
  const output = [...items];
  let state = seed >>> 0;
  for (let index = output.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swapIndex = state % (index + 1);
    const left = output[index]!;
    const right = output[swapIndex]!;
    output[index] = right;
    output[swapIndex] = left;
  }
  return output;
}
