import crypto from "node:crypto";
import { types } from "node:util";
import { RooqxError } from "./errors";

/** Default lowercase ASCII prefix used when `options.prefix` is omitted. */
export const DEFAULT_REFERENCE_PREFIX = "rqx" as const;

/** Strict lowercase ASCII prefix rule shared with configuration validation. */
export const REFERENCE_PREFIX_PATTERN = /^[a-z0-9]{2,12}$/;

/** Number of cryptographic random bytes drawn per reference (128 bits = 32 lowercase hex chars). */
export const REFERENCE_RANDOM_BYTES = 16 as const;

/** Supported domain purposes encoded into the reference separator segment. */
export type ReferencePurpose = "payment" | "refund";

/** Optional configuration for {@link generateReference}. */
export interface GenerateReferenceOptions {
  /** Custom lowercase ASCII prefix (`^[a-z0-9]{2,12}$`); defaults to `"rqx"` when omitted or `undefined`. */
  readonly prefix?: string | undefined;
}

const PURPOSE_SEGMENTS: Readonly<Record<ReferencePurpose, "pay" | "ref">> =
  Object.freeze({
    payment: "pay",
    refund: "ref"
  });

function resolvePurposeSegment(purpose: unknown): "pay" | "ref" {
  // Own-property check blocks inherited Object.prototype keys such as "toString" or "__proto__".
  if (
    typeof purpose !== "string" ||
    !Object.prototype.hasOwnProperty.call(PURPOSE_SEGMENTS, purpose)
  ) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return PURPOSE_SEGMENTS[purpose as ReferencePurpose];
}

function resolvePrefix(options: unknown): string {
  if (options === undefined) {
    return DEFAULT_REFERENCE_PREFIX;
  }
  // Check types.isProxy before Array.isArray because ECMAScript IsArray throws TypeError on a revoked Proxy.
  if (
    typeof options !== "object" ||
    options === null ||
    types.isProxy(options) ||
    Array.isArray(options)
  ) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  // Inspect own data descriptor so hostile accessor getters cannot run during validation.
  const descriptor = Object.getOwnPropertyDescriptor(options, "prefix");
  if (descriptor === undefined) {
    return DEFAULT_REFERENCE_PREFIX;
  }
  if (!("value" in descriptor)) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  // Only an omitted or undefined prefix falls back to the default; invalid values fail closed.
  if (descriptor.value === undefined) {
    return DEFAULT_REFERENCE_PREFIX;
  }
  return validateReferencePrefix(descriptor.value as string);
}

/**
 * Type guard checking whether `value` is a strictly valid reference prefix (`^[a-z0-9]{2,12}$`).
 * Rejects non-strings, uppercase, whitespace, punctuation, and Unicode lookalikes without coercion.
 */
export function isValidReferencePrefix(value: unknown): value is string {
  return typeof value === "string" && REFERENCE_PREFIX_PATTERN.test(value);
}

/**
 * Validates and returns a configured reference prefix verbatim.
 *
 * Rejects invalid inputs with `RooqxError("VALIDATION_ERROR")` without trimming,
 * lowercasing, truncating, coercing, or substituting the default prefix, because
 * silent normalization would mask misconfiguration across persisted provider references.
 */
export function validateReferencePrefix(prefix: string): string {
  if (!isValidReferencePrefix(prefix)) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return prefix;
}

/**
 * Generates an opaque provider correlation reference (`<prefix>-pay-<hex>` or `<prefix>-ref-<hex>`)
 * using 16 fresh bytes (128 bits) from Node's CSPRNG, encoded as 32 lowercase hex characters
 * with leading zeroes preserved (total length 39-49 characters).
 *
 * Caller obligations:
 * - The attempt or refund owner must allocate under a scoped uniqueness constraint,
 *   persist the reference before provider dispatch, and reuse the stored reference
 *   during lost-reply recovery; never remint automatically on an ambiguous outcome.
 * - A reference is provider correlation data only (distinct from a business idempotency key)
 *   and grants no read or write access.
 * - Output fits the common lowercase `[a-z0-9-]` grammar; each provider adapter must enforce
 *   any verified endpoint-specific length or character restriction without shortening entropy.
 *
 * Throws `RooqxError("VALIDATION_ERROR")` before consuming randomness on invalid input, or
 * `RooqxError("INTERNAL_ERROR")` if the CSPRNG fails (never exposing raw source errors or
 * falling back to weaker randomness).
 */
export function generateReference(
  purpose: ReferencePurpose,
  options?: GenerateReferenceOptions
): string {
  // Validate all inputs before consuming entropy so bad requests fail closed at zero entropy cost.
  const segment = resolvePurposeSegment(purpose);
  const prefix = resolvePrefix(options);

  let entropy: Buffer;
  try {
    entropy = crypto.randomBytes(REFERENCE_RANDOM_BYTES);
  } catch {
    throw new RooqxError("INTERNAL_ERROR");
  }

  // Guard against truncated or non-byte-array test doubles without returning partial references.
  if (!(entropy instanceof Uint8Array) || entropy.byteLength !== REFERENCE_RANDOM_BYTES) {
    throw new RooqxError("INTERNAL_ERROR");
  }

  const hex = Buffer.from(
    entropy.buffer,
    entropy.byteOffset,
    entropy.byteLength
  ).toString("hex");
  return `${prefix}-${segment}-${hex}`;
}
