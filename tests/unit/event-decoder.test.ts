import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { SacEventDecoder, type RpcEventLike } from "@muxflow/event-decoder";
import { VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";
import { buildSacTransferEvent } from "@muxflow/simulator";

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;
const XLM = VERIFIED_TESTNET_ASSETS.XLM!;
const SOURCE = "GBXHVKQFDAWYU4TTWHIUR5QU4Z5VD6NU6RAKXA6OIG45VUF3TOCOVSWM";

function decoder(): SacEventDecoder {
  return new SacEventDecoder({
    tenantId: "test-tenant",
    networkId: "testnet",
    assetContractId: USDC.contractId,
    destinationContractId: USDC.contractId,
    expectedAsset: USDC.sep0011Asset,
  });
}

function validEvent(overrides: Partial<Parameters<typeof buildSacTransferEvent>[0]> = {}): RpcEventLike {
  return buildSacTransferEvent({
    eventId: "evt-1",
    contractId: USDC.contractId,
    fromAddress: SOURCE,
    toContractId: USDC.contractId,
    asset: USDC.sep0011Asset,
    amount: 25_000_000n,
    muxedId: 100_001n,
    ledger: 100,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  });
}

describe("SAC event decoder", () => {
  it("decodes a valid muxed SAC transfer", () => {
    const result = decoder().decode(validEvent());
    expect(result.status).toBe("accepted");
    expect(result.payment?.muxedId).toBe("100001");
    expect(result.payment?.amountRaw).toBe("25000000");
    expect(result.payment?.asset).toBe(USDC.sep0011Asset);
  });

  it("rejects an event emitted by a different asset contract", () => {
    const result = decoder().decode(validEvent({ contractId: XLM.contractId }));
    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("WRONG_ASSET_CONTRACT");
  });

  it("rejects a mismatched SEP-11 asset string", () => {
    const result = decoder().decode(validEvent({ asset: XLM.sep0011Asset }));
    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("WRONG_ASSET");
  });

  it("ignores non-muxed transfers", () => {
    const result = decoder().decode(validEvent({ muxed: false, muxedId: undefined }));
    expect(result.status).toBe("ignored");
    expect(result.reason).toBe("NON_MUXED_TRANSFER");
  });

  it("rejects a muxed transfer missing to_muxed_id", () => {
    const result = decoder().decode(validEvent({ muxedId: undefined }));
    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("MISSING_MUXED_ID");
  });

  it("rejects zero and negative amounts", () => {
    for (const amount of [0n, -1n]) {
      const result = decoder().decode(validEvent({ amount }));
      expect(result.status).toBe("rejected");
      expect(result.reason).toBe("INVALID_AMOUNT");
    }
  });

  it("rejects malformed XDR safely", () => {
    const result = decoder().decode({
      id: "evt-bad",
      type: "contract",
      ledger: 100,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      transactionIndex: 0,
      operationIndex: 0,
      txHash: "a".repeat(64),
      contractId: USDC.contractId,
      topic: ["!!!not-xdr!!!"],
      value: "!!!not-xdr!!!",
    });
    expect(result.status).toBe("rejected");
    expect(result.reason).toBe("MALFORMED_EVENT");
  });

  it("rejects unexpected address types and topic counts", () => {
    const event = validEvent();
    const badTopics = { ...event, topic: (event.topic ?? []).slice(0, 3) };
    expect(decoder().decode(badTopics).reason).toBe("UNSUPPORTED_EVENT_SIGNATURE");

    const toAccount = validEvent();
    toAccount.topic = [
      xdr.ScVal.scvSymbol("transfer"),
      Address.fromString(SOURCE).toScVal(),
      Address.fromString(SOURCE).toScVal(),
      xdr.ScVal.scvString(USDC.sep0011Asset),
    ];
    expect(decoder().decode(toAccount).reason).toBe("UNEXPECTED_ADDRESS_TYPE");
  });

  it("ignores non-transfer SAC events such as fee events", () => {
    const event = validEvent();
    event.topic = [
      xdr.ScVal.scvSymbol("fee"),
      Address.fromString(SOURCE).toScVal(),
      Address.fromString(USDC.contractId).toScVal(),
      xdr.ScVal.scvString(USDC.sep0011Asset),
    ];
    event.value = nativeToScVal(100n, { type: "i128" });
    const result = decoder().decode(event);
    expect(result.status).toBe("ignored");
    expect(result.reason).toBe("UNSUPPORTED_EVENT_TYPE");

    const shortEvent = validEvent();
    shortEvent.topic = [xdr.ScVal.scvSymbol("fee")];
    shortEvent.value = nativeToScVal(100n, { type: "i128" });
    expect(decoder().decode(shortEvent).status).toBe("ignored");
  });
});
