import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  decodeSacTransferEvent,
  type SacEventDecodeContext,
} from "../src/index.js";
import { VERIFIED_TESTNET_ASSETS } from "../src/networks.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const nativeEvidence = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "docs/evidence/m0-testnet-transfer.json"), "utf8"),
);

const XLM = VERIFIED_TESTNET_ASSETS.XLM!;
const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const SOURCE_ACCOUNT = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

function baseContext(overrides: Partial<SacEventDecodeContext> = {}): SacEventDecodeContext {
  return {
    networkId: "testnet",
    assetContractId: XLM.contractId,
    destinationContractId: XLM.contractId,
    expectedAsset: XLM.sep0011Asset,
    eventId: "0027317997752352768-0000000000",
    ledger: 6360467,
    ledgerClosedAt: "2026-12-21T04:06:31Z",
    transactionHash: "c2bea3ff0adc9336dd2c8dc597956897abef3e146403ce68362b7f480d44399b",
    transactionIndex: 16,
    operationIndex: 0,
    emittingContractId: XLM.contractId,
    topicsXdr: [],
    valueXdr: "",
    ...overrides,
  };
}

function encodeTopic(value: xdr.ScVal): string {
  return value.toXDR("base64");
}

function buildEvent(overrides: {
  contractId?: string;
  destinationContractId?: string;
  asset?: string;
  amount?: bigint;
  muxedId?: bigint | null;
  data?: xdr.ScVal;
  eventName?: string;
  topicCount?: number;
  topic3?: xdr.ScVal;
} = {}) {
  const contractId = overrides.contractId ?? USDC.contractId;
  const destination = overrides.destinationContractId ?? USDC.contractId;
  const asset = overrides.asset ?? USDC.sep0011Asset;
  const amount = overrides.amount ?? 25_000_000n;
  const muxedId = overrides.muxedId === undefined ? 100_001n : overrides.muxedId;

  const topics = [
    xdr.ScVal.scvSymbol(overrides.eventName ?? "transfer"),
    Address.fromString(SOURCE_ACCOUNT).toScVal(),
    Address.fromString(destination).toScVal(),
    overrides.topic3 ?? xdr.ScVal.scvString(asset),
  ];
  if (overrides.topicCount !== undefined) {
    topics.length = overrides.topicCount;
  }

  let data = overrides.data;
  if (!data) {
    if (muxedId === null) {
      data = nativeToScVal(amount, { type: "i128" });
    } else {
      data = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("amount"),
          val: nativeToScVal(amount, { type: "i128" }),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("to_muxed_id"),
          val: nativeToScVal(muxedId, { type: "u64" }),
        }),
      ]);
    }
  }

  return baseContext({
    assetContractId: USDC.contractId,
    destinationContractId: USDC.contractId,
    expectedAsset: USDC.sep0011Asset,
    emittingContractId: contractId,
    topicsXdr: topics.map(encodeTopic),
    valueXdr: data.toXDR("base64"),
  });
}

describe("SAC transfer event decoder", () => {
  it("decodes the live testnet muxed transfer event with max uint64 ID", () => {
    const event = nativeEvidence.event;
    const result = decodeSacTransferEvent(
      baseContext({
        eventId: event.id,
        ledger: event.ledger,
        ledgerClosedAt: event.ledgerClosedAt,
        transactionHash: event.transactionHash,
        transactionIndex: event.transactionIndex,
        operationIndex: event.operationIndex,
        topicsXdr: event.topicXdr,
        valueXdr: event.valueXdr,
      }),
    );

    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.payment.muxedId).toBe("18446744073709551615");
    expect(result.payment.amountRaw).toBe("1000000");
    expect(result.payment.asset).toBe("native");
    expect(result.payment.fromAddress).toBe(nativeEvidence.transfer.sourcePublicKey);
    expect(result.payment.toContractId).toBe(nativeEvidence.transfer.contractId);
    expect(result.payment.transactionHash).toBe(nativeEvidence.transfer.transactionHash);
  });

  it("accepts a valid USDC muxed transfer", () => {
    const result = decodeSacTransferEvent(buildEvent());
    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.payment.muxedId).toBe("100001");
    expect(result.payment.amountRaw).toBe("25000000");
    expect(result.payment.asset).toBe(USDC.sep0011Asset);
  });

  it("ignores a non-muxed transfer", () => {
    const result = decodeSacTransferEvent(buildEvent({ muxedId: null }));
    expect(result.status).toBe("ignored");
    if (result.status === "ignored") expect(result.reason).toBe("NON_MUXED_TRANSFER");
  });

  it("ignores non-transfer SAC events such as fee and approve", () => {
    for (const eventName of ["fee", "approve", "mint"]) {
      const result = decodeSacTransferEvent(buildEvent({ eventName }));
      expect(result.status).toBe("ignored");
      if (result.status === "ignored") expect(result.reason).toBe("UNSUPPORTED_EVENT_TYPE");
    }

    const shortEvent = decodeSacTransferEvent(buildEvent({ eventName: "fee", topicCount: 1 }));
    expect(shortEvent.status).toBe("ignored");
    if (shortEvent.status === "ignored") expect(shortEvent.reason).toBe("UNSUPPORTED_EVENT_TYPE");
  });

  it("rejects wrong asset contract, wrong destination, and wrong asset string", () => {
    const wrongContract = decodeSacTransferEvent(
      buildEvent({ contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }),
    );
    expect(wrongContract.status).toBe("rejected");
    if (wrongContract.status === "rejected") {
      expect(wrongContract.reason).toBe("WRONG_ASSET_CONTRACT");
    }

    const wrongDestination = decodeSacTransferEvent(
      buildEvent({ destinationContractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }),
    );
    expect(wrongDestination.status).toBe("rejected");
    if (wrongDestination.status === "rejected") {
      expect(wrongDestination.reason).toBe("WRONG_DESTINATION_CONTRACT");
    }

    const wrongAsset = decodeSacTransferEvent(buildEvent({ asset: "FAKE:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" }));
    expect(wrongAsset.status).toBe("rejected");
    if (wrongAsset.status === "rejected") expect(wrongAsset.reason).toBe("WRONG_ASSET");
  });

  it("rejects missing or non-u64 muxed IDs", () => {
    const sparseMap = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(1000n, { type: "i128" }),
      }),
    ]);
    const missing = decodeSacTransferEvent(buildEvent({ data: sparseMap }));
    expect(missing.status).toBe("rejected");
    if (missing.status === "rejected") expect(missing.reason).toBe("MISSING_MUXED_ID");

    const wrongTypeMap = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(1000n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("to_muxed_id"),
        val: nativeToScVal(1000, { type: "u32" }),
      }),
    ]);
    const wrongType = decodeSacTransferEvent(buildEvent({ data: wrongTypeMap }));
    expect(wrongType.status).toBe("rejected");
    if (wrongType.status === "rejected") expect(wrongType.reason).toBe("INVALID_MUXED_ID");
  });

  it("rejects invalid amounts and malformed XDR", () => {
    for (const amount of [0n, -1n]) {
      const result = decodeSacTransferEvent(buildEvent({ amount }));
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(result.reason).toBe("INVALID_AMOUNT");
    }

    const malformed = decodeSacTransferEvent(
      baseContext({
        emittingContractId: XLM.contractId,
        topicsXdr: ["not-base64", "not-base64", "not-base64", "not-base64"],
        valueXdr: "also-not-base64",
      }),
    );
    expect(malformed.status).toBe("rejected");
    if (malformed.status === "rejected") expect(malformed.reason).toBe("MALFORMED_EVENT");
  });

  it("rejects wrong topic counts and non-string asset topics", () => {
    const threeTopics = decodeSacTransferEvent(buildEvent({ topicCount: 3 }));
    expect(threeTopics.status).toBe("rejected");
    if (threeTopics.status === "rejected") {
      expect(threeTopics.reason).toBe("UNSUPPORTED_EVENT_SIGNATURE");
    }

    const symbolAsset = decodeSacTransferEvent(
      buildEvent({ topic3: xdr.ScVal.scvSymbol("native") }),
    );
    expect(symbolAsset.status).toBe("rejected");
    if (symbolAsset.status === "rejected") {
      expect(symbolAsset.reason).toBe("UNSUPPORTED_EVENT_SIGNATURE");
    }
  });
});

