import { expect, test } from "vitest";
import { assessIncrement } from "../../../../src/domain/credits/assessment";

test("three equal refund confirmations allocate the rounding remainder at full refund", () => {
  expect([1n, 2n, 3n].map((r, i) => assessIncrement(100n, 3n, r, BigInt(i) * 33n))).toEqual([33n, 33n, 34n]);
});

test("subtracts earlier shortfall assessments, not just withdrawals", () => {
  expect(assessIncrement(100n, 10000n, 5000n, 30n)).toBe(20n);
  expect(assessIncrement(100n, 10000n, 5000n, 50n)).toBe(0n);
});

test("large products remain exact", () => {
  const max = 9223372036854775807n;
  expect(assessIncrement(max, max, max - 1n, 0n)).toBe(max - 1n);
});

test.each([[0n, 3n, 1n, 0n], [100n, 0n, 0n, 0n], [100n, 3n, 4n, 0n], [100n, 3n, 1n, 34n], [100n, 3n, -1n, 0n]])(
  "rejects invalid assessment inputs %s %s %s %s", (units, principal, refunded, prior) => {
    expect(() => assessIncrement(units, principal, refunded, prior)).toThrow(expect.objectContaining({code: "VALIDATION_ERROR"}));
  }
);

test("cumulative targets telescope under deterministic varied refund partitions", () => {
  let seed = 137n;
  for (let i = 0; i < 100; i++) {
    seed = (seed * 48271n) % 2147483647n;
    const units = seed + 1n;
    const principal = 97n;
    let refunded = 0n, assessed = 0n;
    while (refunded < principal) {
      seed = (seed * 48271n) % 2147483647n;
      const part = seed % 17n + 1n;
      refunded = refunded + part > principal ? principal : refunded + part;
      assessed += assessIncrement(units, principal, refunded, assessed);
      expect(assessed).toBe(units * refunded / principal);
    }
    expect(assessed).toBe(units);
  }
});
