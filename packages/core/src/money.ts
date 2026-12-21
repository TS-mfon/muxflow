import { I128_MAX, I128_MIN } from "./constants.js";
import { MuxFlowError } from "./errors.js";

const DECIMAL_AMOUNT = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

export function assertI128(value: bigint, field = "amount"): bigint {
  if (value < I128_MIN || value > I128_MAX) {
    throw new MuxFlowError("INVALID_AMOUNT", `${field} is outside the i128 range`, {
      details: { field, value: value.toString() },
    });
  }
  return value;
}

export function assertPositiveAmount(value: bigint, field = "amount"): bigint {
  assertI128(value, field);
  if (value <= 0n) {
    throw new MuxFlowError("INVALID_AMOUNT", `${field} must be positive`, {
      details: { field, value: value.toString() },
    });
  }
  return value;
}

export function parseDecimalToBaseUnits(
  decimal: string,
  decimals: number,
  field = "amount",
): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new MuxFlowError("INVALID_AMOUNT", "asset decimals must be between 0 and 38");
  }
  const match = DECIMAL_AMOUNT.exec(decimal);
  if (!match) {
    throw new MuxFlowError(
      "INVALID_AMOUNT",
      `${field} must be a plain non-negative decimal string`,
      { details: { field, value: decimal } },
    );
  }

  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) {
    throw new MuxFlowError(
      "INVALID_AMOUNT",
      `${field} has more than ${decimals} decimal places`,
      { details: { field, value: decimal, decimals } },
    );
  }

  const scale = 10n ** BigInt(decimals);
  const fractionPadded = fraction.padEnd(decimals, "0");
  const baseUnits = BigInt(whole) * scale + BigInt(fractionPadded || "0");
  return assertI128(baseUnits, field);
}

export function formatBaseUnits(baseUnits: bigint, decimals: number): string {
  assertI128(baseUnits, "baseUnits");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new MuxFlowError("INVALID_AMOUNT", "asset decimals must be between 0 and 38");
  }
  const negative = baseUnits < 0n;
  const absolute = negative ? -baseUnits : baseUnits;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = absolute % scale;
  const fractionText = decimals === 0 ? "" : `.${fraction.toString().padStart(decimals, "0")}`;
  return `${negative ? "-" : ""}${whole.toString()}${fractionText}`;
}

