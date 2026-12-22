import { describe, expect, it } from "vitest";
import { MuxFlowError, UINT64_MAX } from "@muxflow/core";
import { AddressFactory } from "@muxflow/address-factory";
import { VERIFIED_TESTNET_ASSETS } from "@muxflow/stellar";

const USDC = VERIFIED_TESTNET_ASSETS.USDC!;

describe("AddressFactory", () => {
  it("generates and decodes W addresses for one underlying contract", () => {
    const factory = new AddressFactory({ networkId: "testnet", contractId: USDC.contractId });
    for (const id of [0n, 1n, 100_001n, 9223372036854775808n, UINT64_MAX]) {
      const generated = factory.generate(id);
      expect(generated.contractId).toBe(USDC.contractId);
      expect(generated.muxedId).toBe(id);
      expect(generated.depositAddress.startsWith("W")).toBe(true);
      const decoded = factory.decode(generated.depositAddress);
      expect(decoded.contractId).toBe(USDC.contractId);
      expect(decoded.muxedId).toBe(id);
    }
  });

  it("rejects a W address whose base contract differs from the configured contract", () => {
    const factory = new AddressFactory({ networkId: "testnet", contractId: USDC.contractId });
    const other = new AddressFactory({
      networkId: "testnet",
      contractId: VERIFIED_TESTNET_ASSETS.XLM!.contractId,
    });
    const otherAddress = other.generate(7n).depositAddress;
    expect(() => factory.decode(otherAddress)).toThrow(MuxFlowError);
  });

  it("rejects malformed contract IDs", () => {
    expect(() => new AddressFactory({ networkId: "testnet", contractId: "not-a-contract" })).toThrow(
      MuxFlowError,
    );
  });
});
