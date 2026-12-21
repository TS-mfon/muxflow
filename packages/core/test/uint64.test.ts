import { describe, expect, it } from "vitest";
import {
  MuxFlowError,
  UINT64_MAX,
  parseUint64,
  uint64ToDecimalString,
} from "../src/index.js";

describe("uint64 handling", () => {
  it("accepts the full unsigned 64-bit range", () => {
    expect(parseUint64("0")).toBe(0n);
    expect(parseUint64("9223372036854775808")).toBe(9223372036854775808n);
    expect(parseUint64(UINT64_MAX)).toBe(UINT64_MAX);
    expect(uint64ToDecimalString(UINT64_MAX)).toBe("18446744073709551615");
  });

  it("rejects overflow, negatives, non-canonical strings, and numbers", () => {
    for (const value of ["18446744073709551616", "-1", "01", "1.0", "1e3", ""]) {
      expect(() => parseUint64(value)).toThrow(MuxFlowError);
    }
    expect(() => parseUint64(-1n)).toThrow(MuxFlowError);
    expect(() => parseUint64(UINT64_MAX + 1n)).toThrow(MuxFlowError);
    expect(() => parseUint64(1 as unknown as string)).toThrow(MuxFlowError);
  });
});

