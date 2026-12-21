import { describe, expect, it } from "vitest";
import {
  decodeMuxedContractAddress,
  encodeMuxedContractAddress,
  extractBaseContractId,
  isValidMuxedContractAddress,
} from "../src/index.js";
import { MuxFlowError, UINT64_MAX } from "@muxflow/core";

const VALID_VECTORS = [
  {
    address: "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC",
    contractId: "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA",
    id: 0n,
  },
  {
    address: "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAACWJY",
    contractId: "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA",
    id: 9223372036854775808n,
  },
];

const INVALID_VECTORS = [
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWD",
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWCA",
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAAIOUI",
  "W47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAADXHW",
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWA",
  "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
];

describe("muxed contract address factory", () => {
  it.each(VALID_VECTORS)("decodes and round-trips SEP-23 vector $address", (vector) => {
    expect(isValidMuxedContractAddress(vector.address)).toBe(true);
    const decoded = decodeMuxedContractAddress(vector.address);
    expect(decoded.contractId).toBe(vector.contractId);
    expect(decoded.muxedId).toBe(vector.id);
    expect(decoded.depositAddress).toBe(vector.address);
    expect(encodeMuxedContractAddress(vector.contractId, vector.id)).toBe(vector.address);
  });

  it("round-trips the maximum uint64 ID", () => {
    const contractId = VALID_VECTORS[0]!.contractId;
    const address = encodeMuxedContractAddress(contractId, UINT64_MAX);
    expect(decodeMuxedContractAddress(address).muxedId).toBe(UINT64_MAX);
    expect(decodeMuxedContractAddress(address).contractId).toBe(contractId);
  });

  it.each(INVALID_VECTORS)("rejects invalid SEP-23 vector %s", (address) => {
    expect(isValidMuxedContractAddress(address)).toBe(false);
    expect(() => decodeMuxedContractAddress(address)).toThrow(MuxFlowError);
  });

  it("rejects invalid contract IDs and uint64 values", () => {
    expect(() =>
      encodeMuxedContractAddress("not-a-contract", 1n),
    ).toThrow(MuxFlowError);
    expect(() =>
      encodeMuxedContractAddress(VALID_VECTORS[0]!.contractId, UINT64_MAX + 1n),
    ).toThrow(MuxFlowError);
  });

  it("extracts the base contract from W addresses and leaves C addresses intact", () => {
    expect(extractBaseContractId(VALID_VECTORS[0]!.address)).toBe(
      VALID_VECTORS[0]!.contractId,
    );
    expect(extractBaseContractId(VALID_VECTORS[0]!.contractId)).toBe(
      VALID_VECTORS[0]!.contractId,
    );
  });
});

