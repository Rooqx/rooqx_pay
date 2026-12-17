import { types } from "node:util";
import { RooqxError } from "./errors";

/** Maximum minor-unit value representable losslessly as a JavaScript safe integer (`2^53 - 1`). */
export const MAX_SAFE_PUBLIC_MINOR = 9_007_199_254_740_991n;

/** Minimum minor-unit value representable losslessly as a JavaScript safe integer (`-(2^53 - 1)`). */
export const MIN_SAFE_PUBLIC_MINOR = -9_007_199_254_740_991n;

/** Maximum signed 64-bit integer storable in PostgreSQL `bigint` (`2^63 - 1`). */
export const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

/** Minimum signed 64-bit integer storable in PostgreSQL `bigint` (`-2^63`). */
export const MIN_PG_BIGINT = -9_223_372_036_854_775_808n;

// Bound input length before running regexes or BigInt parsing to avoid allocating oversized tokens.
const MAX_EXACT_STRING_LENGTH = 64;
const MAX_WIRE_EXTRA_SCALE_DECIMALS = 6;
const CANONICAL_MINOR_INT_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;
const CANONICAL_CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const MAJOR_DECIMAL_PATTERN = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

/**
 * Reviewed set of ISO 4217 decimal exponents for currencies used in project specs and fixtures.
 *
 * Verified against SIX Financial Information ISO 4217 List One (published 2026-09-17):
 * - 0 decimals: ISK, JPY, UGX, XOF
 * - 2 decimals: EUR, GBP, GHS, KES, NGN, USD, ZAR
 * - 3 decimals: KWD
 *
 * Presence here defines canonical decimal precision only; it never enables a provider rail,
 * payment method, or default fallback for unlisted currencies.
 */
export const CURRENCY_EXPONENTS = Object.freeze({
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
} as const);

/** Explicit ISO 4217 currency code admitted by the foundation currency table. */
export type SupportedCurrency = keyof typeof CURRENCY_EXPONENTS;

/** Canonical decimal exponent (number of minor-unit digits) for a supported currency. */
export type CurrencyExponent = (typeof CURRENCY_EXPONENTS)[SupportedCurrency];

/** Ordered list of all currency codes supported by `CURRENCY_EXPONENTS`. */
export const SUPPORTED_CURRENCIES: readonly SupportedCurrency[] = Object.freeze(
  Object.keys(CURRENCY_EXPONENTS) as SupportedCurrency[]
);

/**
 * Canonical minor-unit amount carrying the `"canonical_money"` `kind` tag and validated ISO 4217 currency.
 *
 * Mutually exclusive with wire-scaled inputs (`wireAmountMinor` and `extraScaleDecimals` are forbidden)
 * so merged or stale provider wire fields cannot coexist with an internal amount.
 * Callers must enforce positive-principal vs non-negative zero-total bounds separately.
 */
export interface CanonicalMoney {
  readonly kind: "canonical_money";
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly wireAmountMinor?: never;
  readonly extraScaleDecimals?: never;
}

/**
 * Wire-scaled minor-unit amount carrying `"wire_scaled_amount"` and an explicit `0`–`6` decimal
 * shift (`extraScaleDecimals`) above the currency's canonical ISO 4217 exponent.
 *
 * Mutually exclusive with `CanonicalMoney` (`amountMinor` is forbidden) so an already-scaled
 * provider amount cannot be re-entered into forward scaling or canonical arithmetic.
 */
export interface WireScaledAmount {
  readonly kind: "wire_scaled_amount";
  readonly wireAmountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly extraScaleDecimals: number;
  readonly amountMinor?: never;
}

/**
 * Input accepted when unscaling a provider wire minor-unit integer back to `CanonicalMoney`.
 *
 * Accepts either a frozen `WireScaledAmount` or a plain untagged wire object with
 * `wireAmountMinor`, `currency`, and `extraScaleDecimals` (`0`–`6`). Rejects wrong `kind` tags
 * and conflicting `amountMinor` fields; adapters must supply scale and currency from trusted
 * endpoint rules.
 */
export interface WireMinorInput {
  readonly kind?: "wire_scaled_amount";
  readonly wireAmountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly extraScaleDecimals: number;
  readonly amountMinor?: never;
}

function validationError(): RooqxError<"VALIDATION_ERROR"> {
  return new RooqxError("VALIDATION_ERROR");
}

function assertBigIntValue(value: unknown): asserts value is bigint {
  if (typeof value !== "bigint") {
    throw validationError();
  }
}

function assertBigIntInRange(value: unknown, min: bigint, max: bigint): bigint {
  assertBigIntValue(value);
  if (value < min || value > max) {
    throw validationError();
  }
  return value;
}

function isStrictSafeInteger(value: unknown): value is number {
  // Reject -0 alongside unsafe/non-integer numbers so sign normalization cannot hide bad inputs.
  return typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0);
}

function assertNonProxyObject(target: unknown): asserts target is object {
  if (typeof target !== "object" || target === null || types.isProxy(target)) {
    throw validationError();
  }
}

function assertNoOwnProperty(target: object, key: string): void {
  // Check property presence via descriptor only so conflicting getters never execute.
  if (Object.getOwnPropertyDescriptor(target, key) !== undefined) {
    throw validationError();
  }
}

function readOwnDataProperty(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  // Read own data descriptors only so hostile getters never run during validation.
  if (descriptor === undefined || !("value" in descriptor)) {
    throw validationError();
  }
  return descriptor.value;
}

function readCanonicalMoney(value: unknown): CanonicalMoney {
  assertNonProxyObject(value);
  assertNoOwnProperty(value, "wireAmountMinor");
  assertNoOwnProperty(value, "extraScaleDecimals");
  const kind = readOwnDataProperty(value, "kind");
  const amountMinor = readOwnDataProperty(value, "amountMinor");
  const currency = readOwnDataProperty(value, "currency");
  if (
    kind !== "canonical_money" ||
    typeof amountMinor !== "bigint" ||
    !isSupportedCurrency(currency)
  ) {
    throw validationError();
  }
  return { kind: "canonical_money", amountMinor, currency };
}

function readMatchingCanonicalPair(
  left: CanonicalMoney,
  right: CanonicalMoney
): readonly [CanonicalMoney, CanonicalMoney] {
  const validatedLeft = readCanonicalMoney(left);
  const validatedRight = readCanonicalMoney(right);
  if (validatedLeft.currency !== validatedRight.currency) {
    throw validationError();
  }
  return [validatedLeft, validatedRight];
}

function assertExtraScaleDecimals(extraScaleDecimals: unknown): number {
  if (
    !isStrictSafeInteger(extraScaleDecimals) ||
    extraScaleDecimals < 0 ||
    extraScaleDecimals > MAX_WIRE_EXTRA_SCALE_DECIMALS
  ) {
    throw validationError();
  }
  return extraScaleDecimals;
}

/**
 * Type guard checking whether `value` is an exact uppercase 3-letter code present in
 * `CURRENCY_EXPONENTS`. Unknown, malformed, lowercase, or prototype-named codes fail closed.
 */
export function isSupportedCurrency(value: unknown): value is SupportedCurrency {
  return (
    typeof value === "string" &&
    CANONICAL_CURRENCY_CODE_PATTERN.test(value) &&
    Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, value)
  );
}

/**
 * Returns the canonical ISO 4217 minor-unit exponent for a supported currency.
 * Fails closed with `RooqxError("VALIDATION_ERROR")` for unknown, malformed, or unlisted codes.
 */
export function getCurrencyExponent(currency: SupportedCurrency): CurrencyExponent {
  if (!isSupportedCurrency(currency)) {
    throw validationError();
  }
  return CURRENCY_EXPONENTS[currency];
}

/**
 * Bounded input codec parsing a canonical base-10 integer string (at most 64 characters)
 * directly into `bigint` without passing through IEEE-754 `Number`.
 *
 * Suitable for serialized minor units, PostgreSQL `int8` strings, and bounded aggregate strings.
 * Rejects empty strings, strings exceeding 64 characters, whitespace, leading `+`, `-0`,
 * leading zeros (`00`, `01`), decimals, scientific notation, and non-strings.
 * Throws `RooqxError("VALIDATION_ERROR")` without echoing raw input.
 */
export function parseMinorUnitsString(input: string): bigint {
  if (
    typeof input !== "string" ||
    input.length === 0 ||
    input.length > MAX_EXACT_STRING_LENGTH ||
    !CANONICAL_MINOR_INT_PATTERN.test(input)
  ) {
    throw validationError();
  }
  return BigInt(input);
}

/**
 * Formats an exact `bigint` minor-unit or arbitrary wide internal intermediate as a canonical
 * base-10 integer string without length clamping.
 *
 * Caller obligation: `parseMinorUnitsString` accepts at most 64 characters; validate storage
 * or public JS bounds separately if the target sink requires them.
 * Throws `RooqxError("VALIDATION_ERROR")` for non-`bigint` values.
 */
export function formatMinorUnitsString(amountMinor: bigint): string {
  assertBigIntValue(amountMinor);
  return amountMinor.toString();
}

/**
 * Converts a public JavaScript number representing canonical minor units to `bigint`.
 *
 * Validates before conversion so unsafe integers (such as `2^53`), fractional floats,
 * `NaN`, `±Infinity`, `-0`, boxed `Number` objects, and non-numbers fail closed even when
 * `BigInt(value)` would succeed. Preserves `0` -> `0n` for non-principal totals.
 */
export function safeNumberToMinorUnits(value: number): bigint {
  if (!isStrictSafeInteger(value)) {
    throw validationError();
  }
  return BigInt(value);
}

/**
 * Converts an exact `bigint` minor-unit value to a JavaScript `number` for public DTOs
 * only when it fits within `±Number.MAX_SAFE_INTEGER` (`±(2^53 - 1)`).
 *
 * Values valid in PostgreSQL `bigint` (`2^53 .. 2^63 - 1`) are intentionally rejected here
 * to prevent silent precision loss at the JS number boundary; use string formatting instead.
 */
export function minorUnitsToSafeNumber(amountMinor: bigint): number {
  return Number(
    assertBigIntInRange(amountMinor, MIN_SAFE_PUBLIC_MINOR, MAX_SAFE_PUBLIC_MINOR)
  );
}

/**
 * Guards a persisted principal minor-unit amount (`1n <= amountMinor <= MAX_PG_BIGINT`),
 * matching PostgreSQL `bigint NOT NULL CHECK (amount_minor > 0)` columns.
 *
 * Rejects `0n`, negative amounts, values exceeding signed `int8`, and non-`bigint` values.
 */
export function assertPositivePrincipalMinor(amountMinor: bigint): bigint {
  return assertBigIntInRange(amountMinor, 1n, MAX_PG_BIGINT);
}

/**
 * Guards a persisted non-negative minor-unit value (`0n <= amountMinor <= MAX_PG_BIGINT`)
 * for non-principal quantities such as zero totals, discounts, taxes, shipping, or zero fees.
 *
 * Preserving `0n` here does not authorize a zero-amount charge or payment.
 */
export function assertNonNegativeStorageMinor(amountMinor: bigint): bigint {
  return assertBigIntInRange(amountMinor, 0n, MAX_PG_BIGINT);
}

/**
 * Guards a signed 64-bit integer storable in PostgreSQL `bigint`
 * (`MIN_PG_BIGINT <= amountMinor <= MAX_PG_BIGINT`), e.g., `credit_ledger_entries.delta`.
 */
export function assertSignedStorageMinor(amountMinor: bigint): bigint {
  return assertBigIntInRange(amountMinor, MIN_PG_BIGINT, MAX_PG_BIGINT);
}

/**
 * Bounded input codec parsing a major-unit base-10 decimal string into canonical minor-unit
 * `bigint` using the validated currency's ISO 4217 exponent, without float math or `parseFloat`.
 *
 * Enforces both a 64-character raw input ceiling and a 64-character normalized output ceiling
 * (sign + integer digits + decimal point + padded fraction) so every accepted input formats
 * and re-parses losslessly through both `formatMinorUnitsToMajor` and `parseMinorUnitsString`.
 * Rejects excess precision even when extra digits are zero (for example `"5.0"` for `ISK` or
 * `"50.000"` for `NGN`), leading `+`, `-0` / `"-0.00"`, whitespace, and separators.
 * Throws `RooqxError("VALIDATION_ERROR")` without echoing input.
 */
export function parseMajorUnitsToMinor(input: string, currency: SupportedCurrency): bigint {
  const exponent = getCurrencyExponent(currency);
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_EXACT_STRING_LENGTH) {
    throw validationError();
  }

  if (exponent === 0) {
    if (!CANONICAL_MINOR_INT_PATTERN.test(input)) {
      throw validationError();
    }
    return BigInt(input);
  }

  const match = MAJOR_DECIMAL_PATTERN.exec(input);
  if (match === null) {
    throw validationError();
  }

  const sign = match[1] ?? "";
  const integerPart = match[2] ?? "";
  const fractionPart = match[3] ?? "";

  if (fractionPart.length > exponent) {
    throw validationError();
  }

  // Keep normalized output (sign + integer + "." + padded fraction) within the 64-char codec ceiling.
  const normalizedLength = sign.length + integerPart.length + 1 + exponent;
  if (normalizedLength > MAX_EXACT_STRING_LENGTH) {
    throw validationError();
  }

  const paddedFraction = fractionPart.padEnd(exponent, "0");
  const magnitude = BigInt(`${integerPart}${paddedFraction}`);

  // Reject negative zero representations such as "-0", "-0.0", and "-0.00".
  if (sign === "-" && magnitude === 0n) {
    throw validationError();
  }

  return sign === "-" ? -magnitude : magnitude;
}

/**
 * Formats an exact `bigint` minor-unit value or arbitrary wide internal intermediate as an
 * exact major-unit decimal string with fixed currency fractional padding
 * (for example `5000n` `NGN` -> `"50.00"`, `5n` `ISK` -> `"5"`).
 *
 * Unlike the 64-character bounded input codecs, formatting imposes no length ceiling on internal
 * `bigint` values; uses pure `bigint` string formatting only and never converts through `Number`.
 */
export function formatMinorUnitsToMajor(
  amountMinor: bigint,
  currency: SupportedCurrency
): string {
  assertBigIntValue(amountMinor);
  const exponent = getCurrencyExponent(currency);
  if (exponent === 0) {
    return amountMinor.toString();
  }

  const isNegative = amountMinor < 0n;
  const digits = (isNegative ? -amountMinor : amountMinor)
    .toString()
    .padStart(exponent + 1, "0");
  const splitIndex = digits.length - exponent;
  const formatted = `${digits.slice(0, splitIndex)}.${digits.slice(splitIndex)}`;
  return isNegative ? `-${formatted}` : formatted;
}

/**
 * Wraps an exact canonical minor-unit `bigint` and a validated ISO 4217 currency code.
 * Provider IDs are opaque identifiers and must never be passed as `amountMinor`.
 */
export function createCanonicalMoney(
  amountMinor: bigint,
  currency: SupportedCurrency
): CanonicalMoney {
  assertBigIntValue(amountMinor);
  getCurrencyExponent(currency);
  return Object.freeze({
    kind: "canonical_money",
    amountMinor,
    currency
  });
}

/**
 * Adds two `CanonicalMoney` values only when both share the exact same validated currency.
 * Cross-currency sums (such as principal in `NGN` plus a fee in `USD`) fail closed.
 */
export function addCanonicalMoney(
  left: CanonicalMoney,
  right: CanonicalMoney
): CanonicalMoney {
  const [validatedLeft, validatedRight] = readMatchingCanonicalPair(left, right);
  return createCanonicalMoney(
    validatedLeft.amountMinor + validatedRight.amountMinor,
    validatedLeft.currency
  );
}

/**
 * Subtracts `right` from `left` only when both `CanonicalMoney` values share the same currency.
 * Cross-currency subtractions (for example deducting a foreign-currency fee) fail closed.
 */
export function subtractCanonicalMoney(
  left: CanonicalMoney,
  right: CanonicalMoney
): CanonicalMoney {
  const [validatedLeft, validatedRight] = readMatchingCanonicalPair(left, right);
  return createCanonicalMoney(
    validatedLeft.amountMinor - validatedRight.amountMinor,
    validatedLeft.currency
  );
}

/**
 * Scales a `CanonicalMoney` value by `10^extraScaleDecimals` (supported shift: integer `0`–`6`)
 * for a provider wire endpoint (for example `extraScaleDecimals = 2` turns canonical `5n`
 * ISK/UGX/XOF into `500n` on the wire).
 *
 * Caller obligation: the adapter must select `extraScaleDecimals` and `currency` from trusted
 * endpoint rules and retain the canonical exponent in `CURRENCY_EXPONENTS`. Accepts
 * `CanonicalMoney` only (never `WireScaledAmount` or conflicting wire fields) so an
 * already-scaled wire amount cannot be scaled a second time.
 */
export function scaleCanonicalToWireMinor(
  money: CanonicalMoney,
  extraScaleDecimals: number
): WireScaledAmount {
  const canonical = readCanonicalMoney(money);
  const scale = assertExtraScaleDecimals(extraScaleDecimals);
  const factor = 10n ** BigInt(scale);
  return Object.freeze({
    kind: "wire_scaled_amount",
    wireAmountMinor: canonical.amountMinor * factor,
    currency: canonical.currency,
    extraScaleDecimals: scale
  });
}

/**
 * Converts a provider wire minor-unit integer back to `CanonicalMoney` by dividing by
 * `10^extraScaleDecimals` (supported shift: integer `0`–`6`).
 *
 * Caller obligation: the adapter must supply the expected `currency` and `extraScaleDecimals`
 * from trusted endpoint rules. Accepts either a valid `WireScaledAmount` or an untagged
 * `WireMinorInput`; rejects wrong `kind` tags and conflicting own `amountMinor` properties.
 * Fails closed with `RooqxError("VALIDATION_ERROR")` when `wireAmountMinor` is not evenly
 * divisible (for example `501n` with `extraScaleDecimals = 2`), never rounding or truncating.
 */
export function unscaleWireMinorToCanonical(input: WireMinorInput): CanonicalMoney {
  assertNonProxyObject(input);
  assertNoOwnProperty(input, "amountMinor");
  const kindDescriptor = Object.getOwnPropertyDescriptor(input, "kind");
  if (
    kindDescriptor !== undefined &&
    (!("value" in kindDescriptor) || kindDescriptor.value !== "wire_scaled_amount")
  ) {
    throw validationError();
  }

  const wireAmountMinor = readOwnDataProperty(input, "wireAmountMinor");
  const currency = readOwnDataProperty(input, "currency");
  const extraScaleDecimals = readOwnDataProperty(input, "extraScaleDecimals");

  assertBigIntValue(wireAmountMinor);
  if (!isSupportedCurrency(currency)) {
    throw validationError();
  }
  const scale = assertExtraScaleDecimals(extraScaleDecimals);
  const factor = 10n ** BigInt(scale);

  // Reject non-divisible wire amounts instead of silently truncating or rounding.
  if (wireAmountMinor % factor !== 0n) {
    throw validationError();
  }
  return createCanonicalMoney(wireAmountMinor / factor, currency);
}
