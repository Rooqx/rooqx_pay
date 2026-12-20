import { describe, expect, it } from "vitest";
import { z } from "zod";
import { decimalToken, opaqueId, parseProviderJson } from "../../../../src/infra/providers/contract";
import { decodeProviderAmount, encodeProviderAmount } from "../../../../src/infra/providers/money";

describe("synthetic F15 wire endpoint fixtures", () => {
  const schema = z.object({ id: opaqueId, amount: decimalToken });
  it.each([
    ["stripe", "ISK", '{"id":"pi_1","amount":500}', 5n, "500"],
    ["stripe", "UGX", '{"id":"pi_2","amount":500}', 5n, "500"],
    ["paystack", "XOF", '{"id":9007199254740993,"amount":"500"}', 5n, "500"],
    ["paystack", "NGN", '{"id":9007199254740992,"amount":5000}', 5000n, "5000"],
    ["flutterwave", "NGN", '{"id":9007199254740993,"amount":100}', 10000n, "100"]
  ] as const)("round trips %s %s without numeric coercion", (provider, currency, raw, minor, wire) => {
    const parsed = parseProviderJson(raw, schema);
    const canonical = decodeProviderAmount(provider, "checkout", currency, parsed.amount);
    expect(canonical.amountMinor).toBe(minor);
    expect(encodeProviderAmount(provider, "checkout", canonical)).toBe(wire);
  });
});
