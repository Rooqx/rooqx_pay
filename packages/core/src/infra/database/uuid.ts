import { randomBytes } from "node:crypto";
import { types } from "node:util";
import { RooqxError } from "../../foundation/errors";

/** Maximum 48-bit unsigned millisecond timestamp representable in RFC 9562 UUIDv7. */
export const MAX_UUID_V7_TIMESTAMP_MS = 0xffff_ffff_ffff;

const CANONICAL_UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Optional parameters accepted by {@link generateUuidV7}. */
export interface UuidV7Options {
  /** Override Unix epoch milliseconds (`0 .. 2^48 - 1`). Defaults to `Date.now()`. */
  readonly timestampMs?: number | undefined;
}

function readTimestampMsOption(options: unknown): number {
  if (options === undefined) {
    return Date.now();
  }
  if (
    typeof options !== "object" ||
    options === null ||
    types.isProxy(options) ||
    Array.isArray(options) ||
    Object.getOwnPropertySymbols(options).length > 0
  ) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  for (const key of Object.getOwnPropertyNames(options)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new RooqxError("VALIDATION_ERROR");
    }
    const desc = Object.getOwnPropertyDescriptor(options, key);
    if (desc === undefined || !("value" in desc)) {
      throw new RooqxError("VALIDATION_ERROR");
    }
  }

  const tsDesc = Object.getOwnPropertyDescriptor(options, "timestampMs");
  if (tsDesc === undefined || tsDesc.value === undefined) {
    return Date.now();
  }
  const ts = tsDesc.value;
  // Reject -0, floats, NaN, and timestamps outside the 48-bit UUIDv7 field.
  if (
    typeof ts !== "number" ||
    !Number.isSafeInteger(ts) ||
    Object.is(ts, -0) ||
    ts < 0 ||
    ts > MAX_UUID_V7_TIMESTAMP_MS
  ) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return ts;
}

/**
 * Generates an RFC 9562 UUIDv7 string using `node:crypto.randomBytes`.
 *
 * Encodes the 48-bit big-endian Unix millisecond timestamp in the leading bytes, sets version `7`
 * and RFC 9562 variant `10xx`, and fills the remaining 74 bits with CSPRNG randomness.
 *
 * Ordering guarantee: millisecond-resolution ordering only; calls within the same millisecond are
 * randomly ordered and are NOT guaranteed to be monotonic.
 *
 * Throws `RooqxError("VALIDATION_ERROR")` if `options.timestampMs` is malformed or out of range.
 */
export function generateUuidV7(options?: UuidV7Options): string {
  const timestampMs = readTimestampMsOption(options);
  const bytes = new Uint8Array(16);

  // Split 48-bit integer with arithmetic division rather than 32-bit bitwise shifts, which truncate above 2^31-1.
  const high32 = Math.floor(timestampMs / 0x10000);
  const low16 = timestampMs % 0x10000;
  bytes[0] = (high32 >>> 24) & 0xff;
  bytes[1] = (high32 >>> 16) & 0xff;
  bytes[2] = (high32 >>> 8) & 0xff;
  bytes[3] = high32 & 0xff;
  bytes[4] = (low16 >>> 8) & 0xff;
  bytes[5] = low16 & 0xff;

  const rand = randomBytes(10);
  bytes.set(rand, 6);

  // Set version 0b0111 (byte 6 high nibble) and RFC 9562 variant 0b10xx (byte 8 top 2 bits).
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Returns `true` when `value` is a canonical lowercase RFC 9562 UUIDv7 string
 * (`8-4-4-4-12` hex with version nibble `7` and variant `[89ab]`).
 */
export function isUuidV7(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_UUID_V7_PATTERN.test(value);
}

/**
 * Validates that `value` is a canonical lowercase RFC 9562 UUIDv7 string and returns it.
 * Throws `RooqxError("VALIDATION_ERROR")` otherwise without echoing input.
 */
export function assertUuidV7(value: unknown): string {
  if (!isUuidV7(value)) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return value;
}

/**
 * Extracts the 48-bit Unix epoch millisecond timestamp embedded in a canonical UUIDv7 string.
 * Throws `RooqxError("VALIDATION_ERROR")` when `uuid` is not a valid lowercase UUIDv7.
 */
export function extractUuidV7TimestampMs(uuid: string): number {
  const valid = assertUuidV7(uuid);
  const tsHex = `${valid.slice(0, 8)}${valid.slice(9, 13)}`;
  return Number.parseInt(tsHex, 16);
}
