import { UINT64_MAX } from "./constants.js";
import { MuxFlowError } from "./errors.js";

export type Uint64Input = bigint | string;

const DECIMAL_UINT64 = /^(0|[1-9][0-9]{0,19})$/;

export function parseUint64(value: Uint64Input, field = "muxedId"): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > UINT64_MAX) {
      throw new MuxFlowError(
        "INVALID_MUXED_ID",
        `${field} must be an unsigned 64-bit integer`,
        { details: { field, value: value.toString() } },
      );
    }
    return value;
  }

  if (typeof value !== "string" || !DECIMAL_UINT64.test(value)) {
    throw new MuxFlowError(
      "INVALID_MUXED_ID",
      `${field} must be a canonical decimal unsigned 64-bit integer string`,
      { details: { field, value } },
    );
  }

  const parsed = BigInt(value);
  if (parsed > UINT64_MAX) {
    throw new MuxFlowError(
      "INVALID_MUXED_ID",
      `${field} exceeds the uint64 maximum ${UINT64_MAX.toString()}`,
      { details: { field, value } },
    );
  }
  return parsed;
}

export function uint64ToDecimalString(value: bigint): string {
  if (value < 0n || value > UINT64_MAX) {
    throw new MuxFlowError(
      "INVALID_MUXED_ID",
      "value is outside the unsigned 64-bit integer range",
      { details: { value: value.toString() } },
    );
  }
  return value.toString(10);
}

