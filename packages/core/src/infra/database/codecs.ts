import { types } from "node:util";
import { RooqxError } from "../../foundation/errors";
import {
  assertSignedStorageMinor,
  minorUnitsToSafeNumber,
  safeNumberToMinorUnits
} from "../../foundation/money";

/** PostgreSQL built-in OIDs requiring exact string preservation across `pg` queries. */
export const PG_TYPE_OIDS = Object.freeze({
  INT8: 20,
  NUMERIC: 1700
} as const);

const MAX_PG_INT8_STRING_LENGTH = 20;
const MAX_PG_NUMERIC_INTEGRAL_LENGTH = 128;
const CANONICAL_INTEGRAL_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;

/** Text parser signature used by `pg` for column decoding. */
export type PgTypeParser = (value: string) => unknown;

/** Minimal `pg` type-parser lookup contract passed per query without mutating global `pg.types`. */
export interface PgTypesConfig {
  getTypeParser(oid: number, format?: "text" | "binary"): PgTypeParser;
}

function rawIdentityParser(value: string): string {
  return value;
}

function parseCanonicalIntegerString(value: unknown, maxLength: number): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    !CANONICAL_INTEGRAL_PATTERN.test(value)
  ) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return BigInt(value);
}

/**
 * Returns a frozen per-query `PgTypesConfig` wrapper that forces PostgreSQL `int8` (OID 20)
 * and `numeric` (OID 1700) text values to return as raw canonical strings while delegating all
 * other types to `baseTypes`.
 *
 * Neither `baseTypes` nor process-global `pg.types` is mutated, so other pool consumers keep
 * their configured parsers.
 */
export function createIsolatedPgTypeParsers(baseTypes: PgTypesConfig): PgTypesConfig {
  if (typeof baseTypes !== "object" || baseTypes === null || types.isProxy(baseTypes)) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  const getParser = baseTypes.getTypeParser;
  if (typeof getParser !== "function") {
    throw new RooqxError("VALIDATION_ERROR");
  }

  return Object.freeze({
    getTypeParser(oid: number, format?: "text" | "binary"): PgTypeParser {
      if ((oid === PG_TYPE_OIDS.INT8 || oid === PG_TYPE_OIDS.NUMERIC) && format !== "binary") {
        return rawIdentityParser;
      }
      return getParser.call(baseTypes, oid, format);
    }
  });
}

/**
 * Decodes a non-null PostgreSQL `int8` (`bigint`) column value into an exact signed 64-bit `bigint`.
 *
 * Rejects `null`, `undefined`, JavaScript `number` (to prevent silent IEEE-754 precision loss),
 * decimals, scientific notation, whitespace, `-0`, leading zeros, and values outside
 * `[MIN_PG_BIGINT, MAX_PG_BIGINT]`.
 */
export function decodePgInt8(value: unknown): bigint {
  const parsed = parseCanonicalIntegerString(value, MAX_PG_INT8_STRING_LENGTH);
  return assertSignedStorageMinor(parsed);
}

/**
 * Decodes a nullable PostgreSQL `int8` (`bigint`) column value, distinguishing SQL `null`
 * from `0n`. Rejects `undefined` and malformed or out-of-range values.
 */
export function decodeNullablePgInt8(value: unknown): bigint | null {
  if (value === null) {
    return null;
  }
  return decodePgInt8(value);
}

/**
 * Validates that `value` fits in PostgreSQL signed `int8` (`[-2^63, 2^63 - 1]`) and formats
 * it as a canonical base-10 string parameter for `pg`.
 */
export function encodePgInt8(value: bigint): string {
  return assertSignedStorageMinor(value).toString();
}

/**
 * Encodes a nullable signed `int8` `bigint` parameter, preserving `null` strictly and
 * rejecting `undefined` or out-of-range values.
 */
export function encodeNullablePgInt8(value: bigint | null): string | null {
  if (value === null) {
    return null;
  }
  return encodePgInt8(value);
}

/**
 * Decodes a non-null integral PostgreSQL `NUMERIC` value (such as `SUM(bigint)`) into an exact
 * `bigint`, preserving totals outside signed 64-bit `int8` bounds.
 *
 * Rejects `null`, `undefined`, JavaScript `number`, fractional decimals (`"1.0"`, `"1.5"`),
 * scientific notation, whitespace, `-0`, leading zeros, and strings exceeding 128 digits.
 */
export function decodePgNumericIntegral(value: unknown): bigint {
  return parseCanonicalIntegerString(value, MAX_PG_NUMERIC_INTEGRAL_LENGTH);
}

/**
 * Decodes a nullable integral PostgreSQL `NUMERIC` value (such as `SUM(bigint)` over zero
 * matching rows), distinguishing SQL `null` from `0n`. Rejects `undefined` and fractional strings.
 */
export function decodeNullablePgNumericIntegral(value: unknown): bigint | null {
  if (value === null) {
    return null;
  }
  return decodePgNumericIntegral(value);
}

/**
 * Converts an exact `bigint` value to a JavaScript safe integer (`±(2^53 - 1)`) for public DTOs.
 * Rejects values outside safe-integer bounds with `RooqxError("VALIDATION_ERROR")`.
 */
export function toPublicSafeInteger(value: bigint): number {
  return minorUnitsToSafeNumber(value);
}

/**
 * Validates a public JavaScript safe integer and encodes it as a canonical `int8` parameter string.
 * Rejects floats, `-0`, `NaN`, `±Infinity`, and unsafe integers.
 */
export function safeNumberToPgInt8(value: number): string {
  return encodePgInt8(safeNumberToMinorUnits(value));
}
