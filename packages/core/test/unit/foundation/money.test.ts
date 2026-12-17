import { describe, expect, test } from "vitest";
import {
  canRetrySameOperation,
  isRooqxError,
  toSafeError
} from "../../../src/foundation/errors";
import {
  CURRENCY_EXPONENTS,
  MAX_PG_BIGINT,
  MAX_SAFE_PUBLIC_MINOR,
  MIN_PG_BIGINT,
  MIN_SAFE_PUBLIC_MINOR,
  SUPPORTED_CURRENCIES,
  addCanonicalMoney,
  assertNonNegativeStorageMinor,
  assertPositivePrincipalMinor,
  assertSignedStorageMinor,
  createCanonicalMoney,
  formatMinorUnitsString,
  formatMinorUnitsToMajor,
  getCurrencyExponent,
  isSupportedCurrency,
  minorUnitsToSafeNumber,
  parseMajorUnitsToMinor,
  parseMinorUnitsString,
  safeNumberToMinorUnits,
  scaleCanonicalToWireMinor,
  subtractCanonicalMoney,
  unscaleWireMinorToCanonical,
  type CanonicalMoney,
  type SupportedCurrency,
  type WireMinorInput,
  type WireScaledAmount
} from "../../../src/foundation/money";

function expectValidationFailure(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(isRooqxError(caught)).toBe(true);
  if (isRooqxError(caught)) {
    expect(caught.code).toBe("VALIDATION_ERROR");
  }
}

describe("foundation exact money primitives (RQXP-1B.1)", () => {
  test("preserves distinct adjacent integer strings around 2^53 where Number collapses", () => {
    const first = "9007199254740992"; // 2^53
    const second = "9007199254740993"; // 2^53 + 1

    expect(Number(first)).toBe(Number(second));
    expect(parseMinorUnitsString(first)).toBe(9_007_199_254_740_992n);
    expect(parseMinorUnitsString(second)).toBe(9_007_199_254_740_993n);
    expect(parseMinorUnitsString(first)).not.toBe(parseMinorUnitsString(second));

    expect(parseMinorUnitsString("9007199254740991")).toBe(MAX_SAFE_PUBLIC_MINOR);
    expect(parseMinorUnitsString("-9007199254740992")).toBe(-9_007_199_254_740_992n);
    expect(parseMinorUnitsString("-9007199254740993")).toBe(-9_007_199_254_740_993n);
    expect(formatMinorUnitsString(9_007_199_254_740_993n)).toBe("9007199254740993");
  });

  test("enforces public JS safe-integer boundaries and rejects unsafe or untyped numbers", () => {
    expect(safeNumberToMinorUnits(0)).toBe(0n);
    expect(safeNumberToMinorUnits(1)).toBe(1n);
    expect(safeNumberToMinorUnits(-1)).toBe(-1n);
    expect(safeNumberToMinorUnits(Number.MAX_SAFE_INTEGER)).toBe(MAX_SAFE_PUBLIC_MINOR);
    expect(safeNumberToMinorUnits(Number.MIN_SAFE_INTEGER)).toBe(MIN_SAFE_PUBLIC_MINOR);

    expect(minorUnitsToSafeNumber(0n)).toBe(0);
    expect(minorUnitsToSafeNumber(MAX_SAFE_PUBLIC_MINOR)).toBe(Number.MAX_SAFE_INTEGER);
    expect(minorUnitsToSafeNumber(MIN_SAFE_PUBLIC_MINOR)).toBe(Number.MIN_SAFE_INTEGER);

    // Unsafe integers (where BigInt(n) would succeed) must fail closed before conversion.
    for (const badNum of [
      2 ** 53,
      -(2 ** 53),
      Number.MAX_SAFE_INTEGER + 1,
      Number.MIN_SAFE_INTEGER - 1,
      1.5,
      0.01,
      -0.01,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY
    ]) {
      expectValidationFailure(() => safeNumberToMinorUnits(badNum));
    }

    for (const untyped of [
      "100",
      100n,
      null,
      undefined,
      {},
      new Number(100)
    ]) {
      expectValidationFailure(() => safeNumberToMinorUnits(untyped as unknown as number));
    }

    for (const outOfPublicRange of [
      MAX_SAFE_PUBLIC_MINOR + 1n,
      MIN_SAFE_PUBLIC_MINOR - 1n,
      MAX_PG_BIGINT,
      MIN_PG_BIGINT
    ]) {
      expectValidationFailure(() => minorUnitsToSafeNumber(outOfPublicRange));
    }
    expectValidationFailure(() => minorUnitsToSafeNumber(100 as unknown as bigint));
  });

  test("enforces PostgreSQL signed int8 storage limits separately from wide exact intermediates", () => {
    expect(assertPositivePrincipalMinor(1n)).toBe(1n);
    expect(assertPositivePrincipalMinor(MAX_PG_BIGINT)).toBe(MAX_PG_BIGINT);
    for (const badPrincipal of [0n, -1n, MIN_PG_BIGINT, MAX_PG_BIGINT + 1n]) {
      expectValidationFailure(() => assertPositivePrincipalMinor(badPrincipal));
    }
    expectValidationFailure(() => assertPositivePrincipalMinor(1 as unknown as bigint));

    expect(assertNonNegativeStorageMinor(0n)).toBe(0n);
    expect(assertNonNegativeStorageMinor(1n)).toBe(1n);
    expect(assertNonNegativeStorageMinor(MAX_PG_BIGINT)).toBe(MAX_PG_BIGINT);
    for (const badNonNeg of [-1n, MAX_PG_BIGINT + 1n]) {
      expectValidationFailure(() => assertNonNegativeStorageMinor(badNonNeg));
    }

    expect(assertSignedStorageMinor(MIN_PG_BIGINT)).toBe(MIN_PG_BIGINT);
    expect(assertSignedStorageMinor(0n)).toBe(0n);
    expect(assertSignedStorageMinor(MAX_PG_BIGINT)).toBe(MAX_PG_BIGINT);
    for (const badSigned of [MIN_PG_BIGINT - 1n, MAX_PG_BIGINT + 1n]) {
      expectValidationFailure(() => assertSignedStorageMinor(badSigned));
    }

    // Wide exact intermediates (e.g., SUM(bigint) or C * R before division) exceed MAX_PG_BIGINT.
    const wideSum = MAX_PG_BIGINT * 3n;
    expect(parseMinorUnitsString(formatMinorUnitsString(wideSum))).toBe(wideSum);

    // RFC-001 F07 proportional reversal: floor(C * R / P) with intermediate product > int8 max.
    const originalCredits = 1_000_000_000n;
    const capturedPrincipal = 10_000_000_000n;
    const cumulativeRefund = 9_999_999_999n;
    const intermediateProduct = originalCredits * cumulativeRefund;
    expect(intermediateProduct).toBeGreaterThan(MAX_PG_BIGINT);
    expect(intermediateProduct / capturedPrincipal).toBe(999_999_999n);

    // ECOMMERCE.md exact integer quote: 2*2500 - 500 + 450 + 1500 + 150 + 800 = 7400n.
    const shirtLineNet = 2500n * 2n - 500n + 450n;
    const bookLineNet = 1500n * 1n - 0n + 150n;
    const orderTotal = shirtLineNet + bookLineNet + 800n + 0n;
    expect(assertPositivePrincipalMinor(orderTotal)).toBe(7400n);
  });

  test("rejects malformed minor-unit integer strings and oversized inputs", () => {
    expect(parseMinorUnitsString("0")).toBe(0n);
    for (const badStr of [
      "",
      " ",
      " 100",
      "100 ",
      "+100",
      "-0",
      "00",
      "01",
      "-01",
      "50.00",
      "5.",
      ".5",
      "1e2",
      "1E2",
      "1,000",
      "1_000",
      "0x10",
      "5n",
      "9".repeat(65)
    ]) {
      expectValidationFailure(() => parseMinorUnitsString(badStr));
    }
    for (const untyped of [100, 100n, null, undefined, {}]) {
      expectValidationFailure(() => parseMinorUnitsString(untyped as unknown as string));
    }
  });

  test("codes and fails closed on currency exponents", () => {
    expect(SUPPORTED_CURRENCIES).toEqual([
      "EUR",
      "GBP",
      "GHS",
      "ISK",
      "JPY",
      "KES",
      "KWD",
      "NGN",
      "UGX",
      "USD",
      "XOF",
      "ZAR"
    ]);
    expect(CURRENCY_EXPONENTS).toEqual({
      EUR: 2,
      GBP: 2,
      GHS: 2,
      ISK: 0,
      JPY: 0,
      KES: 2,
      KWD: 3,
      NGN: 2,
      UGX: 0,
      USD: 2,
      XOF: 0,
      ZAR: 2
    });

    for (const currency of SUPPORTED_CURRENCIES) {
      expect(isSupportedCurrency(currency)).toBe(true);
      expect(getCurrencyExponent(currency)).toBe(CURRENCY_EXPONENTS[currency]);
    }

    for (const invalidCurrency of [
      "",
      "usd",
      "Usd",
      " USD",
      "USD ",
      "US",
      "USDD",
      "123",
      "CHF",
      "BRL",
      "XXX",
      "toString",
      "constructor",
      "__proto__",
      null,
      undefined,
      840,
      {}
    ]) {
      expect(isSupportedCurrency(invalidCurrency)).toBe(false);
      expectValidationFailure(() =>
        getCurrencyExponent(invalidCurrency as unknown as SupportedCurrency)
      );
      expectValidationFailure(() =>
        parseMajorUnitsToMinor("10", invalidCurrency as unknown as SupportedCurrency)
      );
      expectValidationFailure(() =>
        formatMinorUnitsToMajor(10n, invalidCurrency as unknown as SupportedCurrency)
      );
    }
  });

  test("round-trips exact major-unit strings across scales 0, 2, and 3 without float drift", () => {
    const cases: ReadonlyArray<{
      currency: SupportedCurrency;
      majorInput: string;
      expectedMinor: bigint;
      expectedFormatted: string;
    }> = [
      // Scale 0 (ISK, UGX, XOF, JPY)
      { currency: "ISK", majorInput: "0", expectedMinor: 0n, expectedFormatted: "0" },
      { currency: "ISK", majorInput: "1", expectedMinor: 1n, expectedFormatted: "1" },
      { currency: "UGX", majorInput: "5", expectedMinor: 5n, expectedFormatted: "5" },
      { currency: "XOF", majorInput: "500", expectedMinor: 500n, expectedFormatted: "500" },
      {
        currency: "JPY",
        majorInput: "9007199254740993",
        expectedMinor: 9_007_199_254_740_993n,
        expectedFormatted: "9007199254740993"
      },
      // Scale 2 (NGN, USD, EUR, GBP, GHS, KES, ZAR)
      { currency: "USD", majorInput: "0", expectedMinor: 0n, expectedFormatted: "0.00" },
      { currency: "USD", majorInput: "0.00", expectedMinor: 0n, expectedFormatted: "0.00" },
      { currency: "USD", majorInput: "0.01", expectedMinor: 1n, expectedFormatted: "0.01" },
      { currency: "USD", majorInput: "0.1", expectedMinor: 10n, expectedFormatted: "0.10" },
      { currency: "USD", majorInput: "0.10", expectedMinor: 10n, expectedFormatted: "0.10" },
      { currency: "NGN", majorInput: "50", expectedMinor: 5000n, expectedFormatted: "50.00" },
      { currency: "NGN", majorInput: "50.00", expectedMinor: 5000n, expectedFormatted: "50.00" },
      { currency: "KES", majorInput: "10.5", expectedMinor: 1050n, expectedFormatted: "10.50" },
      { currency: "EUR", majorInput: "-0.01", expectedMinor: -1n, expectedFormatted: "-0.01" },
      {
        currency: "GBP",
        majorInput: "90071992547409.93",
        expectedMinor: 9_007_199_254_740_993n,
        expectedFormatted: "90071992547409.93"
      },
      {
        currency: "ZAR",
        majorInput: "-92233720368547758.08",
        expectedMinor: MIN_PG_BIGINT,
        expectedFormatted: "-92233720368547758.08"
      },
      // Scale 3 (KWD)
      { currency: "KWD", majorInput: "0", expectedMinor: 0n, expectedFormatted: "0.000" },
      { currency: "KWD", majorInput: "0.001", expectedMinor: 1n, expectedFormatted: "0.001" },
      { currency: "KWD", majorInput: "1.2", expectedMinor: 1200n, expectedFormatted: "1.200" },
      { currency: "KWD", majorInput: "12.340", expectedMinor: 12_340n, expectedFormatted: "12.340" },
      { currency: "KWD", majorInput: "-0.05", expectedMinor: -50n, expectedFormatted: "-0.050" }
    ];

    for (const item of cases) {
      const parsed = parseMajorUnitsToMinor(item.majorInput, item.currency);
      expect(parsed).toBe(item.expectedMinor);
      const formatted = formatMinorUnitsToMajor(parsed, item.currency);
      expect(formatted).toBe(item.expectedFormatted);
      expect(parseMajorUnitsToMinor(formatted, item.currency)).toBe(item.expectedMinor);
    }

    // Deterministic generated round-trips across scales 0, 2, and 3.
    const sampleCurrencies: readonly SupportedCurrency[] = ["ISK", "NGN", "KWD"];
    const sampleMagnitudes = [
      0n,
      1n,
      9n,
      10n,
      99n,
      100n,
      999n,
      1000n,
      12345n,
      9_007_199_254_740_991n,
      9_007_199_254_740_993n,
      MAX_PG_BIGINT
    ];
    for (const currency of sampleCurrencies) {
      for (const mag of sampleMagnitudes) {
        const roundTripPos = parseMajorUnitsToMinor(
          formatMinorUnitsToMajor(mag, currency),
          currency
        );
        expect(roundTripPos).toBe(mag);

        if (mag > 0n) {
          const neg = -mag;
          const roundTripNeg = parseMajorUnitsToMinor(
            formatMinorUnitsToMajor(neg, currency),
            currency
          );
          expect(roundTripNeg).toBe(neg);
        }
      }
    }
  });

  test("rejects excess precision (even trailing zeros) and malformed major-unit decimals", () => {
    const invalidMajorCases: ReadonlyArray<[string, SupportedCurrency]> = [
      ["5.0", "ISK"],
      ["5.00", "UGX"],
      ["5.0", "XOF"],
      ["0.0", "JPY"],
      ["50.000", "NGN"],
      ["50.123", "USD"],
      ["1.0000", "KWD"],
      ["1.2345", "KWD"],
      ["", "USD"],
      [" ", "USD"],
      [" 50.00", "USD"],
      ["50.00 ", "USD"],
      ["+50.00", "USD"],
      ["-0", "USD"],
      ["-0.0", "USD"],
      ["-0.00", "USD"],
      ["-0.000", "KWD"],
      ["-0", "ISK"],
      [".50", "USD"],
      ["50.", "USD"],
      ["00.50", "USD"],
      ["050.00", "USD"],
      ["05", "ISK"],
      ["1e2", "USD"],
      ["1E2", "ISK"],
      ["50,000.00", "USD"],
      ["50_000.00", "USD"],
      ["50.0.0", "USD"],
      ["9".repeat(65), "USD"]
    ];

    for (const [badInput, currency] of invalidMajorCases) {
      expectValidationFailure(() => parseMajorUnitsToMinor(badInput, currency));
    }

    for (const untyped of [50, 50.0, 5000n, null, undefined, {}]) {
      expectValidationFailure(() =>
        parseMajorUnitsToMinor(untyped as unknown as string, "USD")
      );
    }
    expectValidationFailure(() =>
      formatMinorUnitsToMajor(5000 as unknown as bigint, "NGN")
    );
  });

  test("keeps fees in their own currency and rejects cross-currency arithmetic", () => {
    const principalNgn = createCanonicalMoney(5000n, "NGN");
    const taxNgn = createCanonicalMoney(375n, "NGN");
    const feeNgn = createCanonicalMoney(100n, "NGN");
    const zeroDiscountNgn = createCanonicalMoney(0n, "NGN");

    expect(addCanonicalMoney(principalNgn, taxNgn)).toEqual({
      kind: "canonical_money",
      amountMinor: 5375n,
      currency: "NGN"
    });
    expect(addCanonicalMoney(principalNgn, zeroDiscountNgn)).toEqual(principalNgn);
    expect(subtractCanonicalMoney(principalNgn, feeNgn)).toEqual({
      kind: "canonical_money",
      amountMinor: 4900n,
      currency: "NGN"
    });
    expect(subtractCanonicalMoney(principalNgn, principalNgn)).toEqual({
      kind: "canonical_money",
      amountMinor: 0n,
      currency: "NGN"
    });

    const settlementFeeUsd = createCanonicalMoney(150n, "USD");
    expectValidationFailure(() => addCanonicalMoney(principalNgn, settlementFeeUsd));
    expectValidationFailure(() => subtractCanonicalMoney(principalNgn, settlementFeeUsd));
    expectValidationFailure(() =>
      createCanonicalMoney(100n, "CHF" as unknown as SupportedCurrency)
    );
    expectValidationFailure(() =>
      createCanonicalMoney(100 as unknown as bigint, "NGN")
    );
  });

  test("separates canonical value from Stripe, Paystack, and Flutterwave v3 wire representations", () => {
    // NGN 50.00 -> 5000n canonical minor units (Paystack kobo uses extraScaleDecimals: 0).
    const ngnMinor = parseMajorUnitsToMinor("50.00", "NGN");
    expect(ngnMinor).toBe(5000n);
    const ngnCanonical = createCanonicalMoney(ngnMinor, "NGN");
    const ngnWire = scaleCanonicalToWireMinor(ngnCanonical, 0);
    expect(ngnWire.wireAmountMinor).toBe(5000n);
    expect(unscaleWireMinorToCanonical(ngnWire)).toEqual(ngnCanonical);

    // ISK, UGX, and XOF keep canonical exponent 0 under RFC-005.
    // Five whole units encode as 500 on Stripe (ISK, UGX) and Paystack (XOF) wire endpoints.
    for (const currency of ["ISK", "UGX", "XOF"] as const) {
      expect(getCurrencyExponent(currency)).toBe(0);
      const canonical = createCanonicalMoney(parseMajorUnitsToMinor("5", currency), currency);
      expect(canonical.amountMinor).toBe(5n);
      expect(formatMinorUnitsToMajor(canonical.amountMinor, currency)).toBe("5");

      const wireScaled = scaleCanonicalToWireMinor(canonical, 2);
      expect(wireScaled.wireAmountMinor).toBe(500n);
      expect(wireScaled.extraScaleDecimals).toBe(2);
      expect(unscaleWireMinorToCanonical(wireScaled)).toEqual(canonical);

      // Canonical exponent remains 0 after wire conversion.
      expect(getCurrencyExponent(currency)).toBe(0);

      // Already-converted wire value must never be scaled again, and CanonicalMoney cannot be unscaled.
      expectValidationFailure(() =>
        scaleCanonicalToWireMinor(wireScaled as unknown as CanonicalMoney, 2)
      );
      expectValidationFailure(() =>
        unscaleWireMinorToCanonical(canonical as unknown as WireMinorInput)
      );

      // Non-divisible wire inverses must fail closed without truncation.
      for (const nonDivisible of [501n, 499n, -501n]) {
        expectValidationFailure(() =>
          unscaleWireMinorToCanonical({
            wireAmountMinor: nonDivisible,
            currency,
            extraScaleDecimals: 2
          })
        );
      }
    }

    // Invalid extraScaleDecimals must fail closed.
    const isk = createCanonicalMoney(5n, "ISK");
    for (const badScale of [-1, -0, 1.5, 7, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectValidationFailure(() => scaleCanonicalToWireMinor(isk, badScale));
      expectValidationFailure(() =>
        unscaleWireMinorToCanonical({
          wireAmountMinor: 500n,
          currency: "ISK",
          extraScaleDecimals: badScale
        })
      );
    }

    // This checks exact major-unit formatting for the adapter.
    // The adapter must verify the endpoint's wire type and fractional support.
    expect(formatMinorUnitsToMajor(5000n, "NGN")).toBe("50.00");
    expect(formatMinorUnitsToMajor(10_000n, "NGN")).toBe("100.00");
    expect(formatMinorUnitsToMajor(1000n, "KES")).toBe("10.00");
    expect(formatMinorUnitsToMajor(5n, "UGX")).toBe("5");
  });

  test("rejects merged canonical/wire objects, wrong wire tags, and conflicting getters without execution (C1)", () => {
    const sent = scaleCanonicalToWireMinor(createCanonicalMoney(5n, "XOF"), 2);
    const revised = createCanonicalMoney(7n, "XOF");

    // Both spread orders retain conflicting canonical and wire fields and must fail closed.
    const mixedCanonicalLast = { ...sent, ...revised };
    const mixedWireLast = { ...revised, ...sent };

    for (const mixed of [mixedCanonicalLast, mixedWireLast]) {
      expectValidationFailure(() =>
        unscaleWireMinorToCanonical(mixed as unknown as WireMinorInput)
      );
      expectValidationFailure(() =>
        addCanonicalMoney(
          mixed as unknown as CanonicalMoney,
          createCanonicalMoney(0n, "XOF")
        )
      );
      expectValidationFailure(() =>
        subtractCanonicalMoney(
          mixed as unknown as CanonicalMoney,
          createCanonicalMoney(0n, "XOF")
        )
      );
      expectValidationFailure(() =>
        scaleCanonicalToWireMinor(mixed as unknown as CanonicalMoney, 2)
      );
    }

    // Wrong or malformed kind tags on otherwise valid wire objects must reject with no disclosure or retry.
    const syntheticMarker = "synthetic_tag_secret_9911";
    for (const badTag of [syntheticMarker, "canonical_money", undefined]) {
      let caught: unknown;
      try {
        unscaleWireMinorToCanonical({
          kind: badTag,
          wireAmountMinor: 500n,
          currency: "XOF",
          extraScaleDecimals: 2
        } as unknown as WireMinorInput);
      } catch (err) {
        caught = err;
      }
      expect(isRooqxError(caught)).toBe(true);
      expect(canRetrySameOperation(caught)).toBe(false);
      if (isRooqxError(caught)) {
        expect(caught.code).toBe("VALIDATION_ERROR");
        expect(caught.retryable).toBe(false);
        expect(JSON.stringify(caught)).not.toContain(syntheticMarker);
        expect(JSON.stringify(toSafeError(caught))).not.toContain(syntheticMarker);
      }
    }

    // Conflicting own accessor properties must be rejected without executing getters.
    let conflictGetterHits = 0;
    const canonicalWithWireGetter = createCanonicalMoney(5n, "XOF");
    const canonicalWithWireProp = { ...canonicalWithWireGetter };
    Object.defineProperty(canonicalWithWireProp, "wireAmountMinor", {
      enumerable: true,
      get() {
        conflictGetterHits += 1;
        throw new Error("Conflicting wireAmountMinor getter executed");
      }
    });
    const canonicalWithScaleProp = { ...canonicalWithWireGetter };
    Object.defineProperty(canonicalWithScaleProp, "extraScaleDecimals", {
      enumerable: true,
      get() {
        conflictGetterHits += 1;
        throw new Error("Conflicting extraScaleDecimals getter executed");
      }
    });

    for (const poisonedCanonical of [canonicalWithWireProp, canonicalWithScaleProp]) {
      expectValidationFailure(() =>
        addCanonicalMoney(
          poisonedCanonical as unknown as CanonicalMoney,
          createCanonicalMoney(1n, "XOF")
        )
      );
      expectValidationFailure(() =>
        subtractCanonicalMoney(
          createCanonicalMoney(10n, "XOF"),
          poisonedCanonical as unknown as CanonicalMoney
        )
      );
      expectValidationFailure(() =>
        scaleCanonicalToWireMinor(poisonedCanonical as unknown as CanonicalMoney, 2)
      );
    }

    const wireWithAmountGetter: Record<string, unknown> = {
      wireAmountMinor: 500n,
      currency: "XOF",
      extraScaleDecimals: 2
    };
    Object.defineProperty(wireWithAmountGetter, "amountMinor", {
      enumerable: true,
      get() {
        conflictGetterHits += 1;
        throw new Error("Conflicting amountMinor getter executed");
      }
    });
    const wireWithKindGetter: Record<string, unknown> = {
      wireAmountMinor: 500n,
      currency: "XOF",
      extraScaleDecimals: 2
    };
    Object.defineProperty(wireWithKindGetter, "kind", {
      enumerable: true,
      get() {
        conflictGetterHits += 1;
        throw new Error("Conflicting kind getter executed");
      }
    });

    expectValidationFailure(() =>
      unscaleWireMinorToCanonical(wireWithAmountGetter as unknown as WireMinorInput)
    );
    expectValidationFailure(() =>
      unscaleWireMinorToCanonical(wireWithKindGetter as unknown as WireMinorInput)
    );
    expect(conflictGetterHits).toBe(0);

    // Valid untagged wire input and frozen wire output still round-trip cleanly; 501n fails.
    const untaggedWire: WireMinorInput = {
      wireAmountMinor: 500n,
      currency: "XOF",
      extraScaleDecimals: 2
    };
    expect(unscaleWireMinorToCanonical(untaggedWire)).toEqual(createCanonicalMoney(5n, "XOF"));
    expect(unscaleWireMinorToCanonical(sent)).toEqual(createCanonicalMoney(5n, "XOF"));
    expectValidationFailure(() =>
      unscaleWireMinorToCanonical({
        wireAmountMinor: 501n,
        currency: "XOF",
        extraScaleDecimals: 2
      })
    );
  });

  test("enforces a consistent 64-char normalized length bound across scales 0, 2, and 3 while preserving unrestricted internal formatting (C2)", () => {
    const acceptedCases: ReadonlyArray<{
      currency: SupportedCurrency;
      input: string;
      expectedMinor: bigint;
      expectedNormalizedLength: 63 | 64;
    }> = [
      // Scale 0 (ISK): normalized length equals raw length
      {
        currency: "ISK",
        input: "1".repeat(63),
        expectedMinor: BigInt("1".repeat(63)),
        expectedNormalizedLength: 63
      },
      {
        currency: "ISK",
        input: "1".repeat(64),
        expectedMinor: BigInt("1".repeat(64)),
        expectedNormalizedLength: 64
      },
      {
        currency: "ISK",
        input: `-${"1".repeat(62)}`,
        expectedMinor: BigInt(`-${"1".repeat(62)}`),
        expectedNormalizedLength: 63
      },
      {
        currency: "ISK",
        input: `-${"1".repeat(63)}`,
        expectedMinor: BigInt(`-${"1".repeat(63)}`),
        expectedNormalizedLength: 64
      },
      // Scale 2 (USD): normalized adds "." + 2 fractional digits (+3 chars over whole integer)
      {
        currency: "USD",
        input: "1".repeat(60),
        expectedMinor: BigInt(`${"1".repeat(60)}00`),
        expectedNormalizedLength: 63
      },
      {
        currency: "USD",
        input: "1".repeat(61),
        expectedMinor: BigInt(`${"1".repeat(61)}00`),
        expectedNormalizedLength: 64
      },
      {
        currency: "USD",
        input: `${"1".repeat(60)}.5`,
        expectedMinor: BigInt(`${"1".repeat(60)}50`),
        expectedNormalizedLength: 63
      },
      {
        currency: "USD",
        input: `${"1".repeat(61)}.5`,
        expectedMinor: BigInt(`${"1".repeat(61)}50`),
        expectedNormalizedLength: 64
      },
      {
        currency: "USD",
        input: `${"1".repeat(61)}.50`,
        expectedMinor: BigInt(`${"1".repeat(61)}50`),
        expectedNormalizedLength: 64
      },
      {
        currency: "USD",
        input: `-${"1".repeat(59)}`,
        expectedMinor: BigInt(`-${"1".repeat(59)}00`),
        expectedNormalizedLength: 63
      },
      {
        currency: "USD",
        input: `-${"1".repeat(60)}`,
        expectedMinor: BigInt(`-${"1".repeat(60)}00`),
        expectedNormalizedLength: 64
      },
      {
        currency: "USD",
        input: `-${"1".repeat(60)}.5`,
        expectedMinor: BigInt(`-${"1".repeat(60)}50`),
        expectedNormalizedLength: 64
      },
      // Scale 3 (KWD): normalized adds "." + 3 fractional digits (+4 chars over whole integer)
      {
        currency: "KWD",
        input: "1".repeat(59),
        expectedMinor: BigInt(`${"1".repeat(59)}000`),
        expectedNormalizedLength: 63
      },
      {
        currency: "KWD",
        input: "1".repeat(60),
        expectedMinor: BigInt(`${"1".repeat(60)}000`),
        expectedNormalizedLength: 64
      },
      {
        currency: "KWD",
        input: `${"1".repeat(60)}.5`,
        expectedMinor: BigInt(`${"1".repeat(60)}500`),
        expectedNormalizedLength: 64
      },
      {
        currency: "KWD",
        input: `${"1".repeat(60)}.52`,
        expectedMinor: BigInt(`${"1".repeat(60)}520`),
        expectedNormalizedLength: 64
      },
      {
        currency: "KWD",
        input: `${"1".repeat(60)}.525`,
        expectedMinor: BigInt(`${"1".repeat(60)}525`),
        expectedNormalizedLength: 64
      },
      {
        currency: "KWD",
        input: `-${"1".repeat(58)}`,
        expectedMinor: BigInt(`-${"1".repeat(58)}000`),
        expectedNormalizedLength: 63
      },
      {
        currency: "KWD",
        input: `-${"1".repeat(59)}`,
        expectedMinor: BigInt(`-${"1".repeat(59)}000`),
        expectedNormalizedLength: 64
      },
      {
        currency: "KWD",
        input: `-${"1".repeat(59)}.5`,
        expectedMinor: BigInt(`-${"1".repeat(59)}500`),
        expectedNormalizedLength: 64
      }
    ];

    for (const item of acceptedCases) {
      const parsed = parseMajorUnitsToMinor(item.input, item.currency);
      expect(parsed).toBe(item.expectedMinor);

      const normalized = formatMinorUnitsToMajor(parsed, item.currency);
      expect(normalized.length).toBe(item.expectedNormalizedLength);
      expect(parseMajorUnitsToMinor(normalized, item.currency)).toBe(item.expectedMinor);

      const minorString = formatMinorUnitsString(parsed);
      expect(minorString.length).toBeLessThanOrEqual(64);
      expect(parseMinorUnitsString(minorString)).toBe(item.expectedMinor);
    }

    // Normalized length 65 (and longer) must be rejected even when raw input length <= 64.
    const rejectedOverNormalizedCases: ReadonlyArray<[string, SupportedCurrency]> = [
      ["1".repeat(65), "ISK"],
      [`-${"1".repeat(64)}`, "ISK"],
      ["1".repeat(62), "USD"],
      [`${"1".repeat(62)}.5`, "USD"],
      [`${"1".repeat(62)}.50`, "USD"],
      [`-${"1".repeat(61)}`, "USD"],
      [`-${"1".repeat(61)}.5`, "USD"],
      ["1".repeat(61), "KWD"],
      [`${"1".repeat(61)}.5`, "KWD"],
      [`${"1".repeat(61)}.52`, "KWD"],
      [`-${"1".repeat(60)}`, "KWD"],
      [`-${"1".repeat(60)}.5`, "KWD"]
    ];

    for (const [badInput, currency] of rejectedOverNormalizedCases) {
      expectValidationFailure(() => parseMajorUnitsToMinor(badInput, currency));
    }

    // Arbitrary wide internal bigints format losslessly without truncation or clamping.
    const ultraWide = 10n ** 70n;
    expect(formatMinorUnitsString(ultraWide)).toBe(`1${"0".repeat(70)}`);
    expect(formatMinorUnitsToMajor(ultraWide, "USD")).toBe(`1${"0".repeat(68)}.00`);
  });

  test("emits safe RooqxError with zero input disclosure and ignores hostile getters or proxies", () => {
    const secretMarker = "sk_live_synthetic_money_secret_98765";
    const piiMarker = "ada.synthetic@example.invalid";

    const failingCalls: ReadonlyArray<() => unknown> = [
      () => parseMinorUnitsString(secretMarker),
      () => parseMajorUnitsToMinor(piiMarker, "USD"),
      () => parseMajorUnitsToMinor("10.00", secretMarker as unknown as SupportedCurrency),
      () => getCurrencyExponent(piiMarker as unknown as SupportedCurrency)
    ];

    for (const call of failingCalls) {
      let caught: unknown;
      try {
        call();
      } catch (err) {
        caught = err;
      }
      expect(isRooqxError(caught)).toBe(true);
      expect(canRetrySameOperation(caught)).toBe(false);
      if (isRooqxError(caught)) {
        expect(caught.code).toBe("VALIDATION_ERROR");
        expect(caught.outcome).toBe("not_applied");
        expect(caught.retryable).toBe(false);
        expect(caught.nextAction).toBe("fix_input");

        const safe = toSafeError(caught);
        const outputs = [
          caught.message,
          String(caught),
          JSON.stringify(caught),
          JSON.stringify(safe)
        ];
        for (const out of outputs) {
          expect(out).not.toContain(secretMarker);
          expect(out).not.toContain(piiMarker);
        }
      }
    }

    let getterHits = 0;
    const hostileObject: Record<string, unknown> = {};
    for (const prop of ["kind", "amountMinor", "currency", "wireAmountMinor", "extraScaleDecimals"]) {
      Object.defineProperty(hostileObject, prop, {
        enumerable: true,
        get() {
          getterHits += 1;
          throw new Error(`Getter accessed: ${prop}`);
        }
      });
    }

    expectValidationFailure(() =>
      addCanonicalMoney(
        hostileObject as unknown as CanonicalMoney,
        createCanonicalMoney(100n, "USD")
      )
    );
    expectValidationFailure(() =>
      scaleCanonicalToWireMinor(hostileObject as unknown as CanonicalMoney, 2)
    );
    expectValidationFailure(() =>
      unscaleWireMinorToCanonical(hostileObject as unknown as WireMinorInput)
    );
    expect(getterHits).toBe(0);

    let proxyTraps = 0;
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          proxyTraps += 1;
          throw new Error("Proxy get trap");
        },
        getOwnPropertyDescriptor() {
          proxyTraps += 1;
          throw new Error("Proxy descriptor trap");
        }
      }
    );

    expectValidationFailure(() =>
      subtractCanonicalMoney(
        createCanonicalMoney(100n, "USD"),
        hostileProxy as unknown as CanonicalMoney
      )
    );
    expectValidationFailure(() =>
      unscaleWireMinorToCanonical(hostileProxy as unknown as WireMinorInput)
    );
    expect(proxyTraps).toBe(0);

    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expectValidationFailure(() =>
      scaleCanonicalToWireMinor(revocable.proxy as unknown as CanonicalMoney, 2)
    );
  });
});

// Compile-only negative type assertions verified by `tsc --noEmit` (`pnpm lint`).
function verifyCompileTimeTypeRejections(): void {
  const canonical = createCanonicalMoney(5n, "ISK");
  const wire: WireScaledAmount = scaleCanonicalToWireMinor(canonical, 2);
  const mixedCanonicalLast = { ...wire, ...canonical };
  const mixedWireLast = { ...canonical, ...wire };

  // @ts-expect-error -- already-scaled wire amount cannot be scaled a second time
  scaleCanonicalToWireMinor(wire, 2);

  // @ts-expect-error -- canonical money is missing wire fields and cannot be unscaled directly
  unscaleWireMinorToCanonical(canonical);

  // @ts-expect-error -- merged object retaining wire fields cannot be unscaled (canonical last)
  unscaleWireMinorToCanonical(mixedCanonicalLast);

  // @ts-expect-error -- merged object retaining wire fields cannot be added as canonical (canonical last)
  addCanonicalMoney(mixedCanonicalLast, canonical);

  // @ts-expect-error -- merged object retaining wire fields cannot be scaled again (canonical last)
  scaleCanonicalToWireMinor(mixedCanonicalLast, 2);

  // @ts-expect-error -- merged object retaining canonical amount cannot be unscaled (wire last)
  unscaleWireMinorToCanonical(mixedWireLast);

  // @ts-expect-error -- merged object retaining wire tag/fields cannot be added as canonical (wire last)
  addCanonicalMoney(mixedWireLast, canonical);

  // @ts-expect-error -- merged object retaining wire tag/fields cannot be scaled again (wire last)
  scaleCanonicalToWireMinor(mixedWireLast, 2);

  unscaleWireMinorToCanonical({
    // @ts-expect-error -- wrong kind tag on wire input must be rejected at compile time
    kind: "other_tag",
    wireAmountMinor: 500n,
    currency: "XOF",
    extraScaleDecimals: 2
  });

  unscaleWireMinorToCanonical({
    // @ts-expect-error -- canonical_money kind tag on wire input must be rejected at compile time
    kind: "canonical_money",
    wireAmountMinor: 500n,
    currency: "XOF",
    extraScaleDecimals: 2
  });

  // @ts-expect-error -- minorUnitsToSafeNumber requires bigint, not number
  minorUnitsToSafeNumber(500);

  // @ts-expect-error -- assertPositivePrincipalMinor requires bigint, not number
  assertPositivePrincipalMinor(500);

  // @ts-expect-error -- formatMinorUnitsToMajor requires bigint, not number
  formatMinorUnitsToMajor(500, "USD");

  // @ts-expect-error -- createCanonicalMoney requires bigint, not number
  createCanonicalMoney(500, "USD");

  // @ts-expect-error -- safeNumberToMinorUnits requires number, not string
  safeNumberToMinorUnits("500");

  // @ts-expect-error -- unlisted currency code must be rejected at compile time
  createCanonicalMoney(100n, "CHF");

  // @ts-expect-error -- lowercase currency code must be rejected at compile time
  getCurrencyExponent("usd");
}

void verifyCompileTimeTypeRejections;
