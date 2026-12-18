import { randomInt } from "node:crypto";
import { types as nodeTypes } from "node:util";
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  WithSchemaPlugin,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult
} from "kysely";
import { RooqxError, isRooqxError } from "../../foundation/errors";
import {
  acquireManagedConnection,
  buildLocalSearchPathSql,
  getWrappedPgFailureKind,
  type DatabaseClient,
  type ManagedConnection,
  type PgQueryResult
} from "./client";

/** Maximum automatic retry attempts permitted after confirmed serialization or deadlock rollbacks. */
export const MAX_TRANSACTION_RETRIES = 2 as const;

/** PostgreSQL transaction isolation posture supported by {@link runTransaction}. */
export type TransactionIsolationLevel = "read_committed" | "serializable";

const DEFAULT_BASE_RETRY_DELAY_MS = 20;
const DEFAULT_MAX_RETRY_DELAY_MS = 100;
const MAX_BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_CAP_MS = 5_000;
const OPERATION_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Options governing isolation level, bounded retry behavior, and safe reconciliation IDs. */
export interface RunTransactionOptions {
  /**
   * Default `"read_committed"` uses explicit row locking and unique constraints per RFC-001 F08.
   * Use `"serializable"` when no parent lock serializes concurrent creates (e.g. trial slots).
   */
  readonly isolationLevel?: TransactionIsolationLevel | undefined;
  /** Number of retries after a confirmed `40001` or `40P01` rollback (`0..2`, default `2`). */
  readonly maxRetries?: number | undefined;
  /** Optional opaque operation correlation ID returned on outcomes for caller reconciliation. */
  readonly operationId?: string | undefined;
  /** Base retry backoff ceiling in milliseconds (`1..1000`, default `20`). */
  readonly baseRetryDelayMs?: number | undefined;
  /** Maximum retry jitter ceiling in milliseconds (`1..5000`, default `100`). */
  readonly maxRetryDelayMs?: number | undefined;
  /** Optional sleep hook for deterministic retry testing. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Optional integer RNG hook `[min, maxExclusive)` for deterministic jitter testing. */
  readonly randomIntFn?: ((min: number, maxExclusive: number) => number) | undefined;
}

/**
 * Single-connection database transaction handle passed to `runTransaction` callbacks.
 *
 * Exposes only database query capabilities and post-lock database time (`readClockTimestamp()`).
 * Supply no HTTP or provider network capabilities inside callbacks.
 *
 * RFC-001 F08 caller obligations:
 * - Acquire locks in canonical order (`customer -> order -> checkout -> payment -> attempt -> refund/adjustment -> subscription -> credit_buckets`) and by ascending ID within each class.
 * - Lock the parent row before querying dependent totals (`SUM`, `COUNT`, capacity checks).
 * - Call `tx.readClockTimestamp()` once after acquiring relevant locks for time-aware eligibility.
 * - Record operation identity, idempotency rows, and financial ledger writes in domain/orchestration owners.
 */
export interface DatabaseTransaction<DB = Record<string, never>> {
  readonly db: Kysely<DB>;
  readonly schema: string;
  readonly isolationLevel: TransactionIsolationLevel;
  /** Reads a single PostgreSQL `clock_timestamp()` from the pinned transaction connection. */
  readClockTimestamp(): Promise<Date>;
}

/** Explicit discriminated outcome returned by {@link runTransaction}. */
export type TransactionResult<T> =
  | {
      readonly status: "committed";
      readonly value: T;
      readonly attempts: number;
      readonly operationId?: string;
      /** `true` when post-commit connection release threw; commit itself succeeded and must NOT be rolled back or retried. */
      readonly cleanupFailed: boolean;
    }
  | {
      readonly status: "rolled_back";
      readonly error: RooqxError<"TRANSACTION_ROLLBACK">;
      readonly attempts: number;
      readonly operationId?: string;
      readonly reason: "serialization_failure" | "deadlock_detected";
    }
  | {
      readonly status: "outcome_unknown";
      readonly error: RooqxError<"OUTCOME_UNKNOWN">;
      readonly attempts: number;
      readonly operationId?: string;
    };

interface NormalizedTransactionOptions {
  readonly isolationLevel: TransactionIsolationLevel;
  readonly maxRetries: number;
  readonly operationId: string | undefined;
  readonly baseRetryDelayMs: number;
  readonly maxRetryDelayMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly randomIntFn: (min: number, maxExclusive: number) => number;
}

function validationError(): RooqxError<"VALIDATION_ERROR"> {
  return new RooqxError("VALIDATION_ERROR");
}

function isPlainNonProxyObject(value: unknown): value is Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    nodeTypes.isProxy(value) ||
    Array.isArray(value)
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeOwnDataProperties(target: object): void {
  if (Object.getOwnPropertySymbols(target).length > 0) {
    throw validationError();
  }
  for (const key of Object.getOwnPropertyNames(target)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw validationError();
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined || !("value" in desc)) {
      throw validationError();
    }
  }
}

function validateIntRange(value: unknown, min: number, max: number): number {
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeOptions(raw: unknown): NormalizedTransactionOptions {
  if (raw === undefined) {
    return {
      isolationLevel: "read_committed",
      maxRetries: MAX_TRANSACTION_RETRIES,
      operationId: undefined,
      baseRetryDelayMs: DEFAULT_BASE_RETRY_DELAY_MS,
      maxRetryDelayMs: DEFAULT_MAX_RETRY_DELAY_MS,
      sleep: defaultSleep,
      randomIntFn: randomInt
    };
  }
  if (!isPlainNonProxyObject(raw)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(raw);

  const isolationLevel = raw.isolationLevel ?? "read_committed";
  if (isolationLevel !== "read_committed" && isolationLevel !== "serializable") {
    throw validationError();
  }

  const maxRetries =
    raw.maxRetries === undefined
      ? MAX_TRANSACTION_RETRIES
      : validateIntRange(raw.maxRetries, 0, MAX_TRANSACTION_RETRIES);

  let operationId: string | undefined;
  if (raw.operationId !== undefined) {
    if (typeof raw.operationId !== "string" || !OPERATION_ID_PATTERN.test(raw.operationId)) {
      throw validationError();
    }
    operationId = raw.operationId;
  }

  const baseRetryDelayMs =
    raw.baseRetryDelayMs === undefined
      ? DEFAULT_BASE_RETRY_DELAY_MS
      : validateIntRange(raw.baseRetryDelayMs, 1, MAX_BASE_RETRY_DELAY_MS);
  const maxRetryDelayMs =
    raw.maxRetryDelayMs === undefined
      ? Math.max(DEFAULT_MAX_RETRY_DELAY_MS, baseRetryDelayMs)
      : validateIntRange(raw.maxRetryDelayMs, baseRetryDelayMs, MAX_RETRY_CAP_MS);

  const sleep = raw.sleep === undefined ? defaultSleep : raw.sleep;
  const randomIntFn = raw.randomIntFn === undefined ? randomInt : raw.randomIntFn;
  if (typeof sleep !== "function" || typeof randomIntFn !== "function") {
    throw validationError();
  }

  return {
    isolationLevel,
    maxRetries,
    operationId,
    baseRetryDelayMs,
    maxRetryDelayMs,
    sleep: sleep as (ms: number) => Promise<void>,
    randomIntFn: randomIntFn as (min: number, maxExclusive: number) => number
  };
}

function createPinnedTransactionHandle<DB>(
  conn: ManagedConnection,
  schema: string,
  isolationLevel: TransactionIsolationLevel
): { readonly tx: DatabaseTransaction<DB>; deactivate: () => void } {
  let txActive = true;

  const pinnedConnection: DatabaseConnection = {
    executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      if (!txActive) {
        return Promise.reject(validationError());
      }
      return conn.executeQuery<R>(compiledQuery);
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    }
  };

  const singleDriver: Driver = {
    async init() {},
    async acquireConnection() {
      if (!txActive) {
        throw validationError();
      }
      return pinnedConnection;
    },
    async beginTransaction() {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    },
    async commitTransaction() {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    },
    async rollbackTransaction() {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    },
    async releaseConnection() {},
    async destroy() {}
  };

  const dialect: Dialect = {
    createDriver: () => singleDriver,
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createAdapter: () => new PostgresAdapter(),
    createIntrospector: (db) => new PostgresIntrospector(db)
  };

  const db = new Kysely<DB>({
    dialect,
    plugins: [new WithSchemaPlugin(schema)]
  });

  const tx: DatabaseTransaction<DB> = {
    db,
    schema,
    isolationLevel,
    async readClockTimestamp(): Promise<Date> {
      if (!txActive) {
        throw validationError();
      }
      const res = await conn.queryRaw<{ now?: unknown }>("SELECT clock_timestamp() AS now");
      if (typeof res !== "object" || res === null || nodeTypes.isProxy(res)) {
        throw new RooqxError("INTERNAL_ERROR");
      }
      const rowsDesc = Object.getOwnPropertyDescriptor(res, "rows");
      const rows = rowsDesc !== undefined && "value" in rowsDesc ? rowsDesc.value : undefined;
      if (!Array.isArray(rows) || nodeTypes.isProxy(rows)) {
        throw new RooqxError("INTERNAL_ERROR");
      }
      const firstRow: unknown = rows[0];
      if (typeof firstRow !== "object" || firstRow === null || nodeTypes.isProxy(firstRow)) {
        throw new RooqxError("INTERNAL_ERROR");
      }
      const nowDesc = Object.getOwnPropertyDescriptor(firstRow, "now");
      const raw = nowDesc !== undefined && "value" in nowDesc ? nowDesc.value : undefined;
      if (
        typeof raw !== "object" ||
        raw === null ||
        nodeTypes.isProxy(raw) ||
        !nodeTypes.isDate(raw)
      ) {
        throw new RooqxError("INTERNAL_ERROR");
      }
      const ms = raw.getTime();
      if (!Number.isFinite(ms)) {
        throw new RooqxError("INTERNAL_ERROR");
      }
      return new Date(ms);
    }
  };

  return {
    tx,
    deactivate: () => {
      txActive = false;
    }
  };
}

function readSafeCommandTag(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || nodeTypes.isProxy(result)) {
    return undefined;
  }
  const desc = Object.getOwnPropertyDescriptor(result, "command");
  if (desc === undefined || !("value" in desc) || typeof desc.value !== "string") {
    return undefined;
  }
  return desc.value;
}

function safeReleaseConnection(conn: ManagedConnection): boolean {
  try {
    conn.releaseOnce();
    return false;
  } catch {
    return true;
  }
}

function computeJitterDelayMs(
  attempt: number,
  options: NormalizedTransactionOptions
): number {
  const backoffCap = Math.min(
    options.maxRetryDelayMs,
    options.baseRetryDelayMs * 2 ** (attempt - 1)
  );
  const raw = options.randomIntFn(1, backoffCap + 1);
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > backoffCap) {
    return backoffCap;
  }
  return raw;
}

/**
 * Executes a database unit inside one pinned PostgreSQL transaction with schema isolation,
 * explicit isolation level, bounded retries on confirmed `40001`/`40P01` rollbacks, and
 * unknown-outcome preservation on commit ambiguity.
 *
 * Protocol guarantees:
 * - Pins the entire callback to a single connection with `READ COMMITTED` by default (or `SERIALIZABLE`).
 * - Applies `SET LOCAL search_path = pg_catalog, "<schema>"` so search_path never leaks across checkouts.
 * - Retries the entire callback at most `maxRetries` (<= 2) with jitter ONLY after PostgreSQL confirms rollback
 *   of a `40001` (`serialization_failure`) or `40P01` (`deadlock_detected`) error.
 * - Never replays remote effects (callbacks must hold no HTTP capabilities).
 * - Never converts a confirmed `COMMIT` into a rollback if connection cleanup subsequently fails.
 * - Treats commit-time connection loss or unconfirmed rollback on retryable errors as `outcome_unknown`
 *   with `RooqxError("OUTCOME_UNKNOWN")` (`canRetrySameOperation === false`) for reconciliation by `operationId`.
 */
export async function runTransaction<DB, T>(
  client: DatabaseClient<DB>,
  callback: (tx: DatabaseTransaction<DB>) => Promise<T>
): Promise<TransactionResult<T>>;
export async function runTransaction<DB, T>(
  client: DatabaseClient<DB>,
  options: RunTransactionOptions,
  callback: (tx: DatabaseTransaction<DB>) => Promise<T>
): Promise<TransactionResult<T>>;
export async function runTransaction<DB, T>(
  client: DatabaseClient<DB>,
  optionsOrCallback: RunTransactionOptions | ((tx: DatabaseTransaction<DB>) => Promise<T>),
  maybeCallback?: (tx: DatabaseTransaction<DB>) => Promise<T>
): Promise<TransactionResult<T>> {
  const hasOptions = typeof optionsOrCallback !== "function";
  const callback = hasOptions ? maybeCallback : optionsOrCallback;
  const options = normalizeOptions(hasOptions ? optionsOrCallback : undefined);

  if (typeof callback !== "function" || (hasOptions && maybeCallback === undefined)) {
    throw validationError();
  }

  const opField = options.operationId !== undefined ? { operationId: options.operationId } : {};

  for (let attempt = 1; attempt <= 1 + options.maxRetries; attempt += 1) {
    const conn = await acquireManagedConnection(client);
    const beginSql =
      options.isolationLevel === "serializable"
        ? "BEGIN ISOLATION LEVEL SERIALIZABLE"
        : "BEGIN ISOLATION LEVEL READ COMMITTED";

    let beginResult: PgQueryResult;
    try {
      beginResult = await conn.queryRaw(beginSql);
    } catch {
      conn.markUnusable();
      safeReleaseConnection(conn);
      throw new RooqxError("INTERNAL_ERROR");
    }
    if (readSafeCommandTag(beginResult) !== "BEGIN") {
      conn.markUnusable();
      safeReleaseConnection(conn);
      throw new RooqxError("INTERNAL_ERROR");
    }

    const { tx, deactivate } = createPinnedTransactionHandle<DB>(
      conn,
      client.schema,
      options.isolationLevel
    );

    let value: T;
    try {
      const setPathResult = await conn.queryRaw(buildLocalSearchPathSql(client.schema));
      if (readSafeCommandTag(setPathResult) !== "SET") {
        conn.markUnusable();
        throw new RooqxError("INTERNAL_ERROR");
      }
      value = await callback(tx);
    } catch (callbackError) {
      deactivate();

      const failureKind = getWrappedPgFailureKind(callbackError);
      const isDomainError = isRooqxError(callbackError) && failureKind === undefined;
      const isRetryablePgConflict =
        failureKind === "serialization_failure" || failureKind === "deadlock_detected";

      // If the connection/statement state is already uncertain, ROLLBACK cannot confirm anything; discard and fail closed.
      let rollbackConfirmed = false;
      let rollbackContradictory = false;
      if (
        failureKind !== "connection_failure" &&
        failureKind !== "statement_completion_unknown" &&
        !conn.isUnusable()
      ) {
        try {
          const rollbackResult = await conn.queryRaw("ROLLBACK");
          if (readSafeCommandTag(rollbackResult) === "ROLLBACK") {
            rollbackConfirmed = true;
          } else {
            rollbackContradictory = true;
            conn.markUnusable();
          }
        } catch {
          conn.markUnusable();
        }
      } else {
        conn.markUnusable();
      }

      safeReleaseConnection(conn);

      if (rollbackConfirmed && isRetryablePgConflict) {
        if (attempt <= options.maxRetries) {
          await options.sleep(computeJitterDelayMs(attempt, options));
          continue;
        }
        return {
          status: "rolled_back",
          error: new RooqxError("TRANSACTION_ROLLBACK"),
          attempts: attempt,
          ...opField,
          reason: failureKind
        };
      }

      if (!rollbackConfirmed && (isRetryablePgConflict || rollbackContradictory)) {
        // Without positive ROLLBACK confirmation (or on contradictory tags), never retry or report not_applied.
        return {
          status: "outcome_unknown",
          error: new RooqxError("OUTCOME_UNKNOWN"),
          attempts: attempt,
          ...opField
        };
      }

      if (isDomainError) {
        throw callbackError;
      }
      throw new RooqxError("INTERNAL_ERROR");
    }

    deactivate();

    if (conn.isUnusable()) {
      safeReleaseConnection(conn);
      throw new RooqxError("INTERNAL_ERROR");
    }

    let commitResult: PgQueryResult;
    try {
      commitResult = await conn.queryRaw("COMMIT");
    } catch (commitError) {
      if (isRooqxError(commitError) && getWrappedPgFailureKind(commitError) === undefined) {
        safeReleaseConnection(conn);
        throw commitError;
      }

      const commitFailureKind = getWrappedPgFailureKind(commitError);
      const isRetryableCommitConflict =
        commitFailureKind === "serialization_failure" ||
        commitFailureKind === "deadlock_detected";

      if (isRetryableCommitConflict && !conn.isUnusable()) {
        safeReleaseConnection(conn);
        if (attempt <= options.maxRetries) {
          await options.sleep(computeJitterDelayMs(attempt, options));
          continue;
        }
        return {
          status: "rolled_back",
          error: new RooqxError("TRANSACTION_ROLLBACK"),
          attempts: attempt,
          ...opField,
          reason: commitFailureKind
        };
      }

      if (commitFailureKind === "other_db_error" && !conn.isUnusable()) {
        safeReleaseConnection(conn);
        throw new RooqxError("INTERNAL_ERROR");
      }

      // Connection loss, 40003 statement_completion_unknown, or cancellation during COMMIT leaves durability unknown.
      conn.markUnusable();
      safeReleaseConnection(conn);
      return {
        status: "outcome_unknown",
        error: new RooqxError("OUTCOME_UNKNOWN"),
        attempts: attempt,
        ...opField
      };
    }

    const commitTag = readSafeCommandTag(commitResult);

    // PostgreSQL completes COMMIT with command tag "ROLLBACK" if an earlier statement aborted the tx.
    if (commitTag === "ROLLBACK") {
      safeReleaseConnection(conn);
      throw new RooqxError("INTERNAL_ERROR");
    }

    // Require positive "COMMIT" tag; missing or unexpected tags leave commit outcome uncertain.
    if (commitTag !== "COMMIT") {
      conn.markUnusable();
      safeReleaseConnection(conn);
      return {
        status: "outcome_unknown",
        error: new RooqxError("OUTCOME_UNKNOWN"),
        attempts: attempt,
        ...opField
      };
    }

    // Commit succeeded: release failure must never disguise a known commit as a rollback.
    const cleanupFailed = safeReleaseConnection(conn);
    return {
      status: "committed",
      value,
      attempts: attempt,
      ...opField,
      cleanupFailed
    };
  }

  // Unreachable because loop returns or throws when attempt === 1 + maxRetries.
  throw new RooqxError("INTERNAL_ERROR");
}
