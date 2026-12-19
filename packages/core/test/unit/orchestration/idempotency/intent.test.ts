import { describe, expect, test } from "vitest";
import { hashIntent, resolveBusinessKey } from "../../../../src/orchestration/idempotency/intent";

describe("versioned command intent", () => {
  test("recursive object order and transient envelope changes do not change the digest", () => {
    expect(hashIntent({ terms: { snapshot: { currency: "USD", amount: "9007199254740993" }, items: ["a", "b"] }, transient: { token: "first" } }))
      .toBe(hashIntent({ terms: { items: ["a", "b"], snapshot: { amount: "9007199254740993", currency: "USD" } }, transient: { token: "second" } }));
  });

  test("preserves exact numeric strings, array order and immutable price terms", () => {
    const original = hashIntent({ terms: { amount: "9007199254740993", items: ["a", "b"] } });
    expect(original).not.toBe(hashIntent({ terms: { amount: "9007199254740992", items: ["a", "b"] } }));
    expect(original).not.toBe(hashIntent({ terms: { amount: "9007199254740993", items: ["b", "a"] } }));
    expect(hashIntent({ terms: { price: "100" } })).not.toBe(hashIntent({ terms: { price: "101" } }));
  });

  test("remaining refund intent differs from explicit amount", () => {
    expect(hashIntent({ terms: { paymentId: "p" } })).not.toBe(hashIntent({ terms: { paymentId: "p", amount: "100" } }));
  });

  test("rejects malformed input without invoking getters", () => {
    const hostile = Object.defineProperty({}, "amount", { enumerable: true, get() { throw new Error("secret"); } });
    for (const terms of [hostile, { amount: NaN }, { amount: 9007199254740992 }, { amount: undefined }, { items: [, "a"] }]) {
      expect(() => hashIntent({ terms })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }
  });

  test("canonical V1 has a fixed digest including integer-like property names", () => {
    expect(hashIntent({ terms: { "2": "b", "10": "a" } })).toBe("a76f9931f09e47db676e50eebb06409ca3288449353bcd0eed02e168f7c6caf2");
  });

  test("rejects cycles, proxies, symbols and non-data terms", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const terms of [cyclic, new Proxy({}, { get() { throw new Error("must not read"); } }), { [Symbol("hidden")]: 1 }, { amount: 0.5 }, { amount: -0 }, new Date()]) {
      expect(() => hashIntent({ terms })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    }
  });

  test("fails closed on unsupported saved normalization version", () => {
    expect(() => hashIntent({ terms: {} }, 99)).toThrow(expect.objectContaining({ code: "OUTCOME_UNKNOWN" }));
    expect(hashIntent({ terms: {} }, 1)).toBe(hashIntent({ terms: {} }));
  });
});

describe("business key", () => {
  test("accepts agreement or one stable source, never silently generates a key", () => {
    expect(resolveBusinessKey({ explicit: "order-1", derived: "order-1" })).toBe("order-1");
    expect(resolveBusinessKey({ derived: "order-2" })).toBe("order-2");
    expect(resolveBusinessKey({ header: "order-3" })).toBe("order-3");
    expect(() => resolveBusinessKey({})).toThrow(expect.objectContaining({ code: "IDEMPOTENCY_KEY_REQUIRED" }));
    expect(() => resolveBusinessKey({ explicit: "one", derived: "two" })).toThrow(expect.objectContaining({ code: "IDEMPOTENCY_CONFLICT" }));
    expect(() => resolveBusinessKey({ explicit: "key\n" })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(() => resolveBusinessKey({ explicit: " " })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  });
});
