import { describe, expect, it } from "vitest";
import {
  I128_MAX,
  MuxFlowError,
  formatBaseUnits,
  parseDecimalToBaseUnits,
} from "../src/index.js";

describe("exact integer money handling", () => {
  it("parses and formats USDC amounts with 7 decimals without floating point", () => {
    expect(parseDecimalToBaseUnits("25.0000000", 7)).toBe(250_000_000n);
    expect(parseDecimalToBaseUnits("0.0000001", 7)).toBe(1n);
    expect(parseDecimalToBaseUnits("0", 7)).toBe(0n);
    expect(formatBaseUnits(250_000_000n, 7)).toBe("25.0000000");
    expect(formatBaseUnits(1n, 7)).toBe("0.0000001");
    expect(formatBaseUnits(-250_000_000n, 7)).toBe("-25.0000000");
  });

  it("rejects fractional precision loss and malformed decimals", () => {
    for (const value of ["1.00000001", "-1", "1e3", "1,000", "0x10", " 1"]) {
      expect(() => parseDecimalToBaseUnits(value, 7)).toThrow(MuxFlowError);
    }
  });

  it("enforces i128 bounds", () => {
    expect(parseDecimalToBaseUnits(I128_MAX.toString(), 0)).toBe(I128_MAX);
    expect(() => parseDecimalToBaseUnits((I128_MAX + 1n).toString(), 0)).toThrow(
      MuxFlowError,
    );
  });
});

