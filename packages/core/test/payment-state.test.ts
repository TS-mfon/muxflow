import { describe, expect, it } from "vitest";
import {
  MuxFlowError,
  assertAccountingTransition,
  assertAttributionTransition,
  assertPaymentTransition,
  canTransitionPaymentStatus,
} from "../src/index.js";

describe("payment state machine", () => {
  it("allows only forward payment transitions", () => {
    expect(canTransitionPaymentStatus("observed", "validating")).toBe(true);
    expect(canTransitionPaymentStatus("validating", "confirmed")).toBe(true);
    expect(canTransitionPaymentStatus("confirmed", "validating")).toBe(false);
    expect(() => assertPaymentTransition("confirmed", "rejected")).toThrow(MuxFlowError);
  });

  it("keeps attribution and accounting transitions separate", () => {
    expect(() => assertAttributionTransition("unmatched", "attributed")).not.toThrow();
    expect(() => assertAttributionTransition("attributed", "unmatched")).toThrow(
      MuxFlowError,
    );
    expect(() => assertAccountingTransition("posted", "reversed")).not.toThrow();
    expect(() => assertAccountingTransition("reversed", "posted")).toThrow(
      MuxFlowError,
    );
  });
});

