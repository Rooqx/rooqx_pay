import { createHash } from "node:crypto";
import { types as nodeTypes } from "node:util";
import { sql } from "kysely";
import { validateDatabaseSchema } from "../../../foundation/config";
import { RooqxError } from "../../../foundation/errors";
import { encodePgInt8 } from "../codecs";
import type { DatabaseTransaction } from "../transaction";

/** Domain separation tag for 64-bit migration advisory lock keys. */
export const MIGRATION_LOCK_DOMAIN = "rooqx_pay:migration_lock:v1" as const;

/** Default PostgreSQL `lock_timeout` in milliseconds applied per migration transaction. */
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000 as const;

/** Minimum permitted `lockTimeoutMs` in milliseconds. */
export const MIN_LOCK_TIMEOUT_MS = 100 as const;

/** Maximum permitted `lockTimeoutMs` in milliseconds. */
export const MAX_LOCK_TIMEOUT_MS = 60_000 as const;

/** Default PostgreSQL `statement_timeout` in milliseconds applied per migration transaction. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000 as const;

/** Minimum permitted `statementTimeoutMs` in milliseconds. */
export const MIN_STATEMENT_TIMEOUT_MS = 100 as const;

/** Maximum permitted `statementTimeoutMs` in milliseconds. */
export const MAX_STATEMENT_TIMEOUT_MS = 300_000 as const;

const MAX_PG_IDENTIFIER_BYTES = 63;
const MAX_PG_BACKEND_PID = 2_147_483_647;
const ASCII_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

/** Verified database session identity read on the pinned migration connection. */
export interface SessionIdentity {
  readonly databaseName: string;
  readonly currentUser: string;
  readonly backendPid: number;
}

function validationError(): RooqxError<"VALIDATION_ERROR"> {
  return new RooqxError("VALIDATION_ERROR");
}

function encodeLengthPrefixedUtf8(value: string): Buffer {
  const utf8 = Buffer.from(value, "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(utf8.length, 0);
  return Buffer.concat([header, utf8]);
}

function readOwnSafeDescriptor(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null || nodeTypes.isProxy(target)) {
    throw new RooqxError("INTERNAL_ERROR");
  }
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc === undefined || !("value" in desc)) {
    throw new RooqxError("INTERNAL_ERROR");
  }
  return desc.value;
}

function validateBoundedInt(value: unknown, min: number, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < min ||
    value > max
  ) {
    throw validationError();
  }
  return value;
}

/**
 * Validates a PostgreSQL database name (1–63 UTF-8 bytes without ASCII control characters).
 * Throws `RooqxError("VALIDATION_ERROR")` when malformed.
 */
export function validateDatabaseName(databaseName: string): string {
  if (
    typeof databaseName !== "string" ||
    databaseName.length === 0 ||
    Buffer.byteLength(databaseName, "utf8") > MAX_PG_IDENTIFIER_BYTES ||
    ASCII_CONTROL_PATTERN.test(databaseName)
  ) {
    throw validationError();
  }
  return databaseName;
}

/**
 * Validates a PostgreSQL role or owner identifier (1–63 UTF-8 bytes without control characters).
 * Throws `RooqxError("VALIDATION_ERROR")` when malformed.
 */
export function validatePgRoleName(roleName: string): string {
  if (
    typeof roleName !== "string" ||
    roleName.length === 0 ||
    Buffer.byteLength(roleName, "utf8") > MAX_PG_IDENTIFIER_BYTES ||
    ASCII_CONTROL_PATTERN.test(roleName)
  ) {
    throw validationError();
  }
  return roleName;
}

/**
 * Validates `lockTimeoutMs` in `[100, 60_000]` milliseconds.
 * Rejects floats, `-0`, `NaN`, and out-of-range values with `RooqxError("VALIDATION_ERROR")`.
 */
export function validateLockTimeoutMs(value: unknown): number {
  return validateBoundedInt(value, MIN_LOCK_TIMEOUT_MS, MAX_LOCK_TIMEOUT_MS);
}

/**
 * Validates `statementTimeoutMs` in `[minFloorMs, 300_000]` milliseconds.
 * Rejects floats, `-0`, `NaN`, and values below `minFloorMs` with `RooqxError("VALIDATION_ERROR")`.
 */
export function validateStatementTimeoutMs(
  value: unknown,
  minFloorMs: number = MIN_STATEMENT_TIMEOUT_MS
): number {
  const effectiveMin = Math.max(MIN_STATEMENT_TIMEOUT_MS, minFloorMs);
  return validateBoundedInt(value, effectiveMin, MAX_STATEMENT_TIMEOUT_MS);
}

/**
 * Derives a deterministic signed 64-bit PostgreSQL advisory lock key for `(databaseName, schema)`.
 *
 * Derivation contract:
 * 1. Validate `databaseName` (`validateDatabaseName`) and `schema` (`validateDatabaseSchema`).
 * 2. Concatenate length-prefixed UTF-8 frames:
 *    `u32be(len(tag)) || utf8(tag) || u32be(len(databaseName)) || utf8(databaseName) || u32be(len(schema)) || utf8(schema)`
 *    where `tag` is `"rooqx_pay:migration_lock:v1"`.
 * 3. Compute `SHA-256` and decode bytes `0..7` as big-endian signed `int64`, preserving all 64 bits
 *    across the full PostgreSQL `bigint` range `[-2^63, 2^63 - 1]`.
 *
 * Fixed test vectors:
 * - `("rooqx_pay", "rooqx_pay")` -> `-7898214462368669922n`
 * - `("payments_prod", "billing_v1")` -> `7922183307929998988n`
 *
 * Throws `RooqxError("VALIDATION_ERROR")` if `databaseName` or `schema` is invalid.
 */
export function deriveMigrationLockKey(databaseName: string, schema: string): bigint {
  const validDb = validateDatabaseName(databaseName);
  const validSchema = validateDatabaseSchema(schema);

  const payload = Buffer.concat([
    encodeLengthPrefixedUtf8(MIGRATION_LOCK_DOMAIN),
    encodeLengthPrefixedUtf8(validDb),
    encodeLengthPrefixedUtf8(validSchema)
  ]);

  const digest = createHash("sha256").update(payload).digest();
  return digest.readBigInt64BE(0);
}

/**
 * Bounds PostgreSQL `lock_timeout` and `statement_timeout` transaction-locally (`is_local = true`)
 * via bound parameters before any advisory lock or DDL executes.
 */
export async function configureTransactionTimeouts(
  tx: DatabaseTransaction<Record<string, never>>,
  lockTimeoutMs: number,
  statementTimeoutMs: number
): Promise<void> {
  const validLockMs = validateLockTimeoutMs(lockTimeoutMs);
  const validStmtMs = validateStatementTimeoutMs(statementTimeoutMs, validLockMs);

  const res = await sql<{ lock_timeout: unknown; statement_timeout: unknown }>`
    SELECT
      pg_catalog.set_config('lock_timeout', ${`${validLockMs}ms`}, true) AS lock_timeout,
      pg_catalog.set_config('statement_timeout', ${`${validStmtMs}ms`}, true) AS statement_timeout
  `.execute(tx.db);

  const row = res.rows[0];
  const lockValue = readOwnSafeDescriptor(row, "lock_timeout");
  const stmtValue = readOwnSafeDescriptor(row, "statement_timeout");
  if (
    typeof lockValue !== "string" ||
    lockValue.length === 0 ||
    typeof stmtValue !== "string" ||
    stmtValue.length === 0
  ) {
    throw new RooqxError("INTERNAL_ERROR");
  }
}

/**
 * Reads `current_database()`, `CURRENT_USER`, and `pg_backend_pid()` from the pinned transaction
 * connection so lock derivation and ownership checks match the actual PostgreSQL session.
 */
export async function readSessionIdentity(
  tx: DatabaseTransaction<Record<string, never>>
): Promise<SessionIdentity> {
  const res = await sql<{
    database_name: unknown;
    current_user: unknown;
    backend_pid: unknown;
  }>`
    SELECT
      pg_catalog.current_database() AS database_name,
      CURRENT_USER AS current_user,
      pg_catalog.pg_backend_pid() AS backend_pid
  `.execute(tx.db);

  const row = res.rows[0];
  const rawDb = readOwnSafeDescriptor(row, "database_name");
  const rawUser = readOwnSafeDescriptor(row, "current_user");
  const rawPid = readOwnSafeDescriptor(row, "backend_pid");

  if (
    typeof rawDb !== "string" ||
    typeof rawUser !== "string" ||
    typeof rawPid !== "number" ||
    !Number.isSafeInteger(rawPid) ||
    rawPid <= 0 ||
    rawPid > MAX_PG_BACKEND_PID
  ) {
    throw new RooqxError("INTERNAL_ERROR");
  }

  const databaseName = validateDatabaseName(rawDb);
  const currentUser = validatePgRoleName(rawUser);

  return Object.freeze({
    databaseName,
    currentUser,
    backendPid: rawPid
  });
}

/**
 * Acquires the transaction-scoped PostgreSQL advisory lock (`pg_advisory_xact_lock`) for
 * `lockKey` on the pinned connection.
 *
 * Failure handling contract:
 * The shared database classifier in `../client.ts` currently groups SQLSTATE `55P03`
 * (`lock_not_available`) with permission (`42501`), undefined-function (`42883`), and other
 * database errors under `"other_db_error"`, and cancellation (`57014`) does not prove lock
 * contention. This helper therefore fails conservatively instead of relabeling database failures
 * as retryable `lock_timeout`: `runTransaction` rolls back cleanly for non-transport errors (or
 * discards unsafe checkouts on transport failures) and throws sanitized `RooqxError("INTERNAL_ERROR")`.
 * Operators should inspect PostgreSQL logs/locks to distinguish contention from privilege or schema
 * errors before retrying.
 */
export async function acquireMigrationAdvisoryLock(
  tx: DatabaseTransaction<Record<string, never>>,
  lockKey: bigint
): Promise<void> {
  const encodedKey = encodePgInt8(lockKey);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(${encodedKey}::bigint)`.execute(tx.db);
}
