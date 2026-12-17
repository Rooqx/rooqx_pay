import crypto from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isRooqxError, toSafeError } from "../../../src/foundation/errors";
import {
  DEFAULT_REFERENCE_PREFIX,
  REFERENCE_PREFIX_PATTERN,
  REFERENCE_RANDOM_BYTES,
  generateReference,
  isValidReferencePrefix,
  validateReferencePrefix,
  type ReferencePurpose
} from "../../../src/foundation/reference";

afterEach(() => {
  vi.restoreAllMocks();
});

function expectValidationError(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(isRooqxError(caught)).toBe(true);
  if (isRooqxError(caught)) {
    expect(caught.code).toBe("VALIDATION_ERROR");
    expect(caught.outcome).toBe("not_applied");
    expect(caught.retryable).toBe(false);
    expect(caught.nextAction).toBe("fix_input");
  }
}

describe("foundation reference prefix validation (RQXP-1B.5)", () => {
  test("accepts valid ASCII lowercase/digit prefixes of lengths 2 through 12 verbatim", () => {
    expect(DEFAULT_REFERENCE_PREFIX).toBe("rqx");
    expect(REFERENCE_RANDOM_BYTES).toBe(16);
    expect(REFERENCE_PREFIX_PATTERN.source).toBe("^[a-z0-9]{2,12}$");

    const validPrefixes = [
      "ab",
      "09",
      "rqx",
      "acme1",
      "paystack99",
      "abcdefgh1234",
      "0123456789ab"
    ];

    for (const prefix of validPrefixes) {
      expect(isValidReferencePrefix(prefix)).toBe(true);
      expect(validateReferencePrefix(prefix)).toBe(prefix);
    }
  });

  test("rejects invalid lengths, uppercase, hyphens, newlines, whitespace, and Unicode lookalikes without coercion", () => {
    const invalidStrings = [
      "", // length 0
      "a", // length 1
      "0", // length 1
      "abcdefgh12345", // length 13
      "RQX", // uppercase
      "RqX", // mixed case
      "rq-x", // embedded hyphen
      "-rqx", // leading hyphen
      "rqx-", // trailing hyphen
      "rq_x", // underscore
      "rq.x", // dot
      "rq=x", // equals
      "rqx\n", // trailing LF
      "rqx\r\n", // trailing CRLF
      "\nrqx", // leading LF
      " rqx", // leading space
      "rqx ", // trailing space
      "rq x", // embedded space
      "\trqx", // leading tab
      "   ", // spaces only
      "\u0430bc", // Cyrillic small letter a lookalike
      "\uFF52\uFF51\uFF58", // fullwidth ASCII lookalike
      "\u0661\u0662\u0663", // Arabic-Indic digits
      "r\u00E9q" // accented Latin character
    ];

    for (const invalid of invalidStrings) {
      expect(isValidReferencePrefix(invalid)).toBe(false);
      expectValidationError(() => validateReferencePrefix(invalid));
    }
  });

  test("rejects non-string prefix values without invoking coercion methods", () => {
    let toStringCalled = false;
    const coercibleObject = {
      toString() {
        toStringCalled = true;
        return "rqx";
      }
    };

    const nonStrings: unknown[] = [
      undefined,
      null,
      123,
      true,
      {},
      [],
      Symbol("rqx"),
      new String("rqx"),
      coercibleObject
    ];

    for (const value of nonStrings) {
      expect(isValidReferencePrefix(value)).toBe(false);
      expectValidationError(() => validateReferencePrefix(value as unknown as string));
    }
    expect(toStringCalled).toBe(false);
  });
});

describe("foundation reference generator (RQXP-1B.5)", () => {
  test("validates prefixes, purposes, and options before consuming randomness", () => {
    const randomBytesSpy = vi.spyOn(crypto, "randomBytes");

    const invalidPrefixes: unknown[] = [
      "",
      "a",
      "abcdefgh12345",
      "RQX",
      "rq-x",
      "rqx\n",
      " rqx",
      "rqx ",
      "\u0430bc",
      null,
      123,
      true,
      {}
    ];

    for (const prefix of invalidPrefixes) {
      expectValidationError(() =>
        generateReference("payment", { prefix: prefix as unknown as string })
      );
      expectValidationError(() =>
        generateReference("refund", { prefix: prefix as unknown as string })
      );
    }

    const invalidPurposes: unknown[] = [
      "",
      "pay",
      "ref",
      "PAYMENT",
      "payment ",
      "refund\n",
      "checkout",
      "toString",
      "__proto__",
      undefined,
      null,
      42
    ];

    for (const purpose of invalidPurposes) {
      expectValidationError(() =>
        generateReference(purpose as unknown as ReferencePurpose)
      );
    }

    const invalidOptions: unknown[] = [null, "rqx", 123, [], new Date()];
    for (const badOptions of invalidOptions) {
      expectValidationError(() =>
        generateReference("payment", badOptions as unknown as { prefix?: string })
      );
    }

    // Hostile getter or Proxy options must fail closed before running traps or drawing entropy.
    let getterHits = 0;
    const hostileOptions = {};
    Object.defineProperty(hostileOptions, "prefix", {
      enumerable: true,
      get() {
        getterHits += 1;
        return "rqx";
      }
    });
    expectValidationError(() =>
      generateReference("payment", hostileOptions as unknown as { prefix?: string })
    );
    expect(getterHits).toBe(0);

    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error("Proxy get trap should not run");
        }
      }
    );
    expectValidationError(() =>
      generateReference("payment", hostileProxy as unknown as { prefix?: string })
    );

    expect(randomBytesSpy).not.toHaveBeenCalled();
  });

  test("rejects revoked object and array proxy options with VALIDATION_ERROR before drawing randomness (C1)", () => {
    const randomBytesSpy = vi.spyOn(crypto, "randomBytes");
    let trapCalls = 0;

    function createCountingTraps(): ProxyHandler<object> {
      const failTrap = (trap: string): never => {
        trapCalls += 1;
        throw new Error(`Proxy ${trap} trap should not run`);
      };
      return {
        get: () => failTrap("get"),
        has: () => failTrap("has"),
        ownKeys: () => failTrap("ownKeys"),
        getOwnPropertyDescriptor: () => failTrap("getOwnPropertyDescriptor"),
        getPrototypeOf: () => failTrap("getPrototypeOf")
      };
    }

    const revokedObject = Proxy.revocable({ prefix: "ab" }, createCountingTraps());
    const revokedArray = Proxy.revocable(["ab"], createCountingTraps());
    revokedObject.revoke();
    revokedArray.revoke();

    for (const proxy of [revokedObject.proxy, revokedArray.proxy]) {
      for (const purpose of ["payment", "refund"] as const) {
        expectValidationError(() =>
          generateReference(purpose, proxy as unknown as { prefix?: string })
        );
      }
    }

    expect(trapCalls).toBe(0);
    expect(randomBytesSpy).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    const ordinaryRef = generateReference("payment", { prefix: "ab" });
    expect(ordinaryRef).toMatch(/^ab-pay-[0-9a-f]{32}$/);
    expect(ordinaryRef).toHaveLength(39);
  });

  test("formats deterministic 16-byte entropy preserving leading zeroes and exact separators", () => {
    const allZeroBytes = Buffer.alloc(16, 0x00);
    const mixedBytes = Buffer.from([
      0x00, 0x0a, 0xbc, 0xde, 0xf1, 0x23, 0x45, 0x67,
      0x89, 0x00, 0xab, 0xcd, 0xef, 0x01, 0x02, 0x0f
    ]);

    const randomBytesSpy = vi
      .spyOn(crypto, "randomBytes")
      .mockImplementationOnce((() => allZeroBytes) as unknown as typeof crypto.randomBytes)
      .mockImplementationOnce((() => mixedBytes) as unknown as typeof crypto.randomBytes)
      .mockImplementationOnce((() => allZeroBytes) as unknown as typeof crypto.randomBytes)
      .mockImplementationOnce((() => mixedBytes) as unknown as typeof crypto.randomBytes)
      .mockImplementationOnce((() => allZeroBytes) as unknown as typeof crypto.randomBytes);

    // Omitted options, empty object, and explicit undefined prefix default to "rqx".
    const defaultPay = generateReference("payment");
    expect(defaultPay).toBe("rqx-pay-00000000000000000000000000000000");
    expect(defaultPay).toHaveLength(40);

    const defaultRef = generateReference("refund", {});
    expect(defaultRef).toBe("rqx-ref-000abcdef12345678900abcdef01020f");
    expect(defaultRef).toHaveLength(40);

    const undefinedPrefixPay = generateReference("payment", { prefix: undefined });
    expect(undefinedPrefixPay).toBe("rqx-pay-00000000000000000000000000000000");

    // Minimum prefix length (2) -> total length 39 (2 + 1 + 3 + 1 + 32).
    const minPrefixRef = generateReference("refund", { prefix: "ab" });
    expect(minPrefixRef).toBe("ab-ref-000abcdef12345678900abcdef01020f");
    expect(minPrefixRef).toHaveLength(39);

    // Maximum prefix length (12) -> total length 49 (12 + 1 + 3 + 1 + 32).
    const maxPrefixPay = generateReference("payment", { prefix: "merchant1234" });
    expect(maxPrefixPay).toBe("merchant1234-pay-00000000000000000000000000000000");
    expect(maxPrefixPay).toHaveLength(49);

    expect(randomBytesSpy).toHaveBeenCalledTimes(5);
    for (const call of randomBytesSpy.mock.calls) {
      expect(call).toEqual([16]);
    }
  });

  test("draws fresh entropy for repeated allocations with the same purpose and prefix (C2)", () => {
    const firstBytes = Buffer.alloc(16, 0x00);
    const secondBytes = Buffer.alloc(16, 0xab);

    const randomBytesSpy = vi
      .spyOn(crypto, "randomBytes")
      .mockImplementationOnce((() => firstBytes) as unknown as typeof crypto.randomBytes)
      .mockImplementationOnce((() => secondBytes) as unknown as typeof crypto.randomBytes);

    const first = generateReference("payment", { prefix: "zz" });
    const second = generateReference("payment", { prefix: "zz" });

    expect(first).toBe(`zz-pay-${"00".repeat(16)}`);
    expect(second).toBe(`zz-pay-${"ab".repeat(16)}`);
    expect(first).toHaveLength(39);
    expect(second).toHaveLength(39);
    expect(randomBytesSpy).toHaveBeenCalledTimes(2);
    expect(randomBytesSpy.mock.calls).toEqual([[16], [16]]);

    vi.restoreAllMocks();
  });

  test("exercises the real default cryptographic source for valid shape after restoring doubles", () => {
    vi.restoreAllMocks();

    const defaultPay = generateReference("payment");
    expect(defaultPay).toMatch(/^rqx-pay-[0-9a-f]{32}$/);
    expect(defaultPay).toHaveLength(40);

    const defaultRef = generateReference("refund");
    expect(defaultRef).toMatch(/^rqx-ref-[0-9a-f]{32}$/);
    expect(defaultRef).toHaveLength(40);

    const customPay = generateReference("payment", { prefix: "acme9" });
    expect(customPay).toMatch(/^acme9-pay-[0-9a-f]{32}$/);
    expect(customPay).toHaveLength(42);
  });

  test("maps CSPRNG failures to a library-owned INTERNAL_ERROR without fallback or marker leakage", () => {
    const entropyFailureMarker = "synthetic_csprng_failure_marker_918273";
    const randomBytesSpy = vi
      .spyOn(crypto, "randomBytes")
      .mockImplementation(() => {
        throw new Error(`entropy unavailable: ${entropyFailureMarker}`);
      });

    let caught: unknown;
    try {
      generateReference("payment");
    } catch (err) {
      caught = err;
    }

    expect(randomBytesSpy).toHaveBeenCalledTimes(1);
    expect(isRooqxError(caught)).toBe(true);
    if (isRooqxError(caught)) {
      expect(caught.code).toBe("INTERNAL_ERROR");
      expect(caught.outcome).toBe("unknown");
      expect(caught.retryable).toBe(false);
      expect(caught.nextAction).toBe("reconcile_operation");

      const safe = toSafeError(caught);
      expect(safe.code).toBe("INTERNAL_ERROR");
      for (const text of [
        caught.message,
        String(caught),
        JSON.stringify(caught),
        JSON.stringify(safe)
      ]) {
        expect(text).not.toContain(entropyFailureMarker);
        expect(text).not.toContain("entropy unavailable");
      }
    }
  });

  test("rejects short or malformed byte buffers from the entropy source without returning partial references", () => {
    const badOutputs: unknown[] = [Buffer.alloc(8, 0xab), undefined, null, "00".repeat(16)];
    for (const badOutput of badOutputs) {
      vi.restoreAllMocks();
      vi.spyOn(crypto, "randomBytes").mockImplementation(
        (() => badOutput) as unknown as typeof crypto.randomBytes
      );

      let caught: unknown;
      try {
        generateReference("refund");
      } catch (err) {
        caught = err;
      }

      expect(isRooqxError(caught)).toBe(true);
      if (isRooqxError(caught)) {
        expect(caught.code).toBe("INTERNAL_ERROR");
      }
    }
  });
});

// Compile-only negative type assertions verified by `tsc --noEmit` (`pnpm lint`).
function verifyCompileTimeTypeRejections(): void {
  // @ts-expect-error -- unrecognized purpose must be rejected
  generateReference("checkout");

  // @ts-expect-error -- short separator token is not a valid purpose input
  generateReference("pay");

  // @ts-expect-error -- non-string prefix must be rejected
  generateReference("payment", { prefix: 123 });

  // @ts-expect-error -- weaker entropy injection hook is forbidden
  generateReference("payment", { randomBytes: () => Buffer.alloc(16) });

  // @ts-expect-error -- byte-length override is forbidden
  generateReference("payment", { bytes: 8 });

  // @ts-expect-error -- validateReferencePrefix requires a string
  validateReferencePrefix(123);
}

void verifyCompileTimeTypeRejections;
