import { createHash } from "node:crypto";
import { types } from "node:util";
import { RooqxError } from "../../foundation/errors";

export const CURRENT_HASH_VERSION = 1;

export interface BusinessKeySources {
  readonly explicit?: string;
  readonly header?: string;
  readonly derived?: string;
}

export interface CommandIntent {
  /** Server-validated, immutable business terms only; use strings for exact monetary values. */
  readonly terms: unknown;
  /** Transport metadata is deliberately outside the digest. Never persist it. */
  readonly transient?: unknown;
}

function invalid(): never {
  throw new RooqxError("VALIDATION_ERROR");
}

function plainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !types.isProxy(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** Reads a plain input record without invoking accessors. */
export function dataProperty(value: unknown, key: string): unknown {
  if (!plainObject(value) && !(typeof value === "object" && value !== null && !types.isProxy(value) && Array.isArray(value))) invalid();
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor) || !descriptor.enumerable) invalid();
  return descriptor.value;
}

/** Validates an opaque non-sensitive identifier without normalizing it or including it in errors. */
export function assertOpaqueRef(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128 || /[^\x21-\x7e]/.test(value)) invalid();
  return value;
}

/** Requires a stable supplied or server-derived key; all supplied sources must agree exactly. */
export function resolveBusinessKey(input: BusinessKeySources | undefined): string {
  if (input === undefined) throw new RooqxError("IDEMPOTENCY_KEY_REQUIRED");
  if (!plainObject(input)) invalid();
  const keys = ["explicit", "header", "derived"].map(key => dataProperty(input, key))
    .filter(value => value !== undefined).map(assertOpaqueRef);
  const first = keys[0];
  if (first === undefined) throw new RooqxError("IDEMPOTENCY_KEY_REQUIRED");
  if (keys.some(key => key !== first)) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  return first;
}

function canonicalV1(value: unknown, depth: number, budget: { remaining: number }): string {
  if (depth > 64 || --budget.remaining < 0) invalid();
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    budget.remaining -= value.length;
    if (budget.remaining < 0) invalid();
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) invalid();
    return JSON.stringify(value);
  }
  if (typeof value !== "object" || types.isProxy(value) || Object.getOwnPropertySymbols(value).length !== 0) invalid();
  if (Array.isArray(value)) {
    if (value.length > budget.remaining || Object.getOwnPropertyNames(value).length !== value.length + 1) invalid();
    const entries: string[] = [];
    for (let i = 0; i < value.length; i++) {
      entries.push(canonicalV1(dataProperty(value, String(i)), depth + 1, budget));
    }
    return "[" + entries.join(",") + "]";
  }
  if (!plainObject(value)) invalid();
  const parts = Object.getOwnPropertyNames(value).sort().map(key => {
    if (["__proto__", "constructor", "prototype"].includes(key)) invalid();
    budget.remaining -= key.length;
    return JSON.stringify(key) + ":" + canonicalV1(dataProperty(value, key), depth + 1, budget);
  });
  return "{" + parts.join(",") + "}";
}

/** Hashes validated business terms with the saved normalization version; unknown versions fail closed. */
export function hashIntent(input: CommandIntent, version = CURRENT_HASH_VERSION): string {
  if (version !== 1) throw new RooqxError("OUTCOME_UNKNOWN");
  if (!plainObject(input)) invalid();
  const terms = dataProperty(input, "terms");
  if (!plainObject(terms)) invalid();
  // Serialize sorted members directly; JSON.stringify on an object reorders integer-like keys.
  const canonical = canonicalV1(terms, 0, { remaining: 1_000_000 });
  return createHash("sha256").update(canonical).digest("hex");
}
