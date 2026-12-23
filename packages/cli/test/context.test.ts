import { describe, expect, it, vi } from "vitest";
import { printJson } from "../src/context.js";

describe("printJson", () => {
  it("serializes bigint values as decimal strings", () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      printJson({ muxedId: 18446744073709551615n, nested: [1n] });
      const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(JSON.parse(output)).toEqual({
        muxedId: "18446744073709551615",
        nested: ["1"],
      });
    } finally {
      write.mockRestore();
    }
  });
});
