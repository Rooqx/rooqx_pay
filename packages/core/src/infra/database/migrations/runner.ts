import util, { types as nodeTypes } from "node:util";
import { CompiledQuery } from "kysely";
import {
  DEFAULT_DATABASE_SCHEMA,
  parseConfig,
  validateDatabaseSchema
} from "../../../foundation/config";
import { RooqxError } from "../../../foundation/errors";
import {
  buildLocalSearchPathSql,
  createDatabaseClient,
  getWrappedPgFailureKind,
  type DatabaseClient,
  type OwnedPgPoolConfig,
  type OwnedPoolOptions,
  type PgPoolLike
} from "../client";
import { runTransaction } from "../transaction";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";
import {
  MIGRATION_HISTORY_TABLE,
  MIGRATION_SCHEMA_PLACEHOLDER,
  assertTransactionalMigrationSql,
  computeMigrationChecksum,
  defineMigration,
  ensureSchemaAndHistory,
  readAndValidateAppliedHistory,
  recordAppliedMigration,
  validateMigrationSequence,
  type AppliedMigrationRecord,
  type DefineMigrationInput,
  type MigrationDefinition,
  type MigrationSqlStep,
  type MigrationStepContext
} from "./history";
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  acquireMigrationAdvisoryLock,
  configureTransactionTimeouts,
  deriveMigrationLockKey,
  readSessionIdentity,
  validateDatabaseName,
  validateLockTimeoutMs,
  validatePgRoleName,
  validateStatementTimeoutMs
} from "./lock";

export {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  MIGRATION_HISTORY_TABLE,
  MIGRATION_SCHEMA_PLACEHOLDER,
  computeMigrationChecksum,
  defineMigration,
  deriveMigrationLockKey
};
export type {
  AppliedMigrationRecord,
  DefineMigrationInput,
  MigrationDefinition,
  MigrationSqlStep,
  MigrationStepContext
};

/** Pool bounds accepted when constructing an owned migration authority (`maxConnections` is pinned to `1`). */
export type MigrationAuthorityPoolOptions = Omit<OwnedPoolOptions, "maxConnections">;

/**
 * Input accepted by {@link createMigrationAuthority}.
 * Keeps migration owner credentials strictly separate from the runtime {@link DatabaseClient}.
 */
export type CreateMigrationAuthorityInput =
  | {
      readonly connectionUrl: string;
      readonly schema?: string | undefined;
      readonly expectedOwner?: string | undefined;
      readonly poolOptions?: MigrationAuthorityPoolOptions | undefined;
      readonly poolFactory?: ((config: OwnedPgPoolConfig) => PgPoolLike) | undefined;
      readonly pool?: undefined;
      readonly expectedDatabaseName?: undefined;
    }
  | {
      readonly pool: PgPoolLike;
      readonly schema?: string | undefined;
      readonly expectedDatabaseName?: string | undefined;
      readonly expectedOwner?: string | undefined;
      readonly connectionUrl?: undefined;
      readonly poolOptions?: undefined;
      readonly poolFactory?: undefined;
    };

/**
 * Dedicated, credential-redacted migration authority bound to one validated schema.
 * Owner credentials never appear in `JSON.stringify`, `String()`, `util.inspect`, or thrown errors.
 */
export interface MigrationAuthority {
  readonly schema: string;
  readonly quotedSchema: string;
  readonly owned: boolean;
  readonly expectedDatabaseName?: string;
  readonly expectedOwner?: string;
  isClosed(): boolean;
  close(): Promise<void>;
  toJSON(): string;
  toString(): string;
  valueOf(): string;
}

/** Options accepted by {@link runMigrations}. */
export interface RunMigrationsOptions {
  readonly authority: MigrationAuthority;
  readonly migrations: readonly MigrationDefinition[];
  /** Internal installation mapping: verify its role boundary even on a zero-pending replay. */
  readonly installationRoles?: InstallationRoles | undefined;
  readonly lockTimeoutMs?: number | undefined;
  readonly statementTimeoutMs?: number | undefined;
  readonly operationId?: string | undefined;
}

/** Explicit discriminated outcome returned by {@link runMigrations}. */
export type MigrationRunResult =
  | {
      readonly status: "applied";
      readonly schema: string;
      readonly databaseName: string;
      readonly lockKey: bigint;
      readonly backendPid: number;
      readonly applied: readonly AppliedMigrationRecord[];
      readonly alreadyApplied: readonly AppliedMigrationRecord[];
      /** `true` when post-commit connection release threw; commit itself succeeded and must NOT be replayed. */
      readonly cleanupFailed: boolean;
      readonly operationId?: string;
    }
  | {
      readonly status: "rolled_back";
      readonly schema: string;
      readonly error: RooqxError<"TRANSACTION_ROLLBACK">;
      readonly reason: "serialization_failure" | "deadlock_detected";
      readonly operationId?: string;
    }
  | {
      readonly status: "outcome_unknown";
      readonly schema: string;
      readonly error: RooqxError<"OUTCOME_UNKNOWN">;
      readonly operationId?: string;
    };

interface AuthorityRecord {
  readonly client: DatabaseClient<Record<string, never>>;
  readonly expectedDatabaseName: string | undefined;
  readonly expectedOwner: string | undefined;
}

const MAX_OPERATION_TIMEOUT_MS = 300_000;
const OPERATION_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// WeakMap registration guarantees runtime clients, forged objects, and proxies cannot act as authorities.
const authorityRegistry = new WeakMap<object, AuthorityRecord>();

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

function resolveOwnedMigrationPoolOptions(rawPoolOptions: unknown): OwnedPoolOptions {
  if (rawPoolOptions === undefined) {
    return {
      maxConnections: 1,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 5_000,
      statementTimeoutMillis: DEFAULT_STATEMENT_TIMEOUT_MS,
      queryTimeoutMillis: Math.min(MAX_OPERATION_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS + 5_000)
    };
  }
  if (!isPlainNonProxyObject(rawPoolOptions)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(rawPoolOptions);
  if (Object.getOwnPropertyDescriptor(rawPoolOptions, "maxConnections") !== undefined) {
    throw validationError();
  }

  const statementTimeoutMillis =
    typeof rawPoolOptions.statementTimeoutMillis === "number"
      ? rawPoolOptions.statementTimeoutMillis
      : DEFAULT_STATEMENT_TIMEOUT_MS;
  const queryTimeoutMillis =
    rawPoolOptions.queryTimeoutMillis === undefined
      ? Math.min(MAX_OPERATION_TIMEOUT_MS, Math.max(35_000, statementTimeoutMillis + 5_000))
      : (rawPoolOptions.queryTimeoutMillis as number);

  return {
    maxConnections: 1,
    connectionTimeoutMillis:
      (rawPoolOptions.connectionTimeoutMillis as number | undefined) ?? 5_000,
    idleTimeoutMillis: (rawPoolOptions.idleTimeoutMillis as number | undefined) ?? 5_000,
    statementTimeoutMillis,
    queryTimeoutMillis
  };
}

function validateStepParameters(raw: unknown): readonly unknown[] {
  if (!Array.isArray(raw) || nodeTypes.isProxy(raw)) {
    throw validationError();
  }
  const copy: unknown[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(raw, i);
    if (desc === undefined || !("value" in desc)) {
      throw validationError();
    }
    copy.push(desc.value);
  }
  return copy;
}

/**
 * Creates a dedicated single-connection migration authority separated from the runtime pool.
 *
 * Security & TLS contract:
 * - Remote `connectionUrl` targets must specify verified TLS (`?sslmode=verify-full`); loopback
 *   targets (`localhost`, `127.0.0.1`, `::1`) allow local test connections.
 * - Owned pools use `maxConnections: 1`. A borrowed pool must be dedicated to migrations;
 *   the host owns its TLS, timeouts and shutdown. Wrapping a pool cannot enforce those policies.
 * - Never exposes connection strings, usernames, or passwords in return values, `util.inspect`,
 *   `JSON.stringify`, or thrown `RooqxError` instances.
 */
export function createMigrationAuthority(
  input: CreateMigrationAuthorityInput
): MigrationAuthority {
  if (!isPlainNonProxyObject(input)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(input);

  const hasUrl = input.connectionUrl !== undefined;
  const hasPool = input.pool !== undefined;
  if (hasUrl === hasPool) {
    throw validationError();
  }

  const schema =
    input.schema === undefined ? DEFAULT_DATABASE_SCHEMA : validateDatabaseSchema(input.schema);
  const expectedOwner =
    input.expectedOwner === undefined ? undefined : validatePgRoleName(input.expectedOwner);
  const expectedDatabaseName =
    input.expectedDatabaseName === undefined
      ? undefined
      : validateDatabaseName(input.expectedDatabaseName);

  let client: DatabaseClient<Record<string, never>>;

  if (hasUrl) {
    if (typeof input.connectionUrl !== "string" || expectedDatabaseName !== undefined) {
      throw validationError();
    }
    const parsed = parseConfig(
      {
        environment: "test",
        deployment: "local",
        database: input.connectionUrl,
        schema
      },
      {}
    );
    const poolOptions = resolveOwnedMigrationPoolOptions(input.poolOptions);
    client = createDatabaseClient({
      database: parsed.database,
      schema: parsed.schema,
      poolOptions,
      poolFactory: input.poolFactory
    });
  } else {
    if (input.poolOptions !== undefined || input.poolFactory !== undefined) {
      throw validationError();
    }
    const parsed = parseConfig(
      {
        environment: "test",
        deployment: "local",
        database: input.pool,
        schema
      },
      {}
    );
    client = createDatabaseClient({
      database: parsed.database,
      schema: parsed.schema
    });
  }

  const redactedSummary = `MigrationAuthority(schema="${client.schema}", owned=${String(client.owned)})`;
  const authority: MigrationAuthority = {
    schema: client.schema,
    quotedSchema: client.quotedSchema,
    owned: client.owned,
    ...(expectedDatabaseName !== undefined ? { expectedDatabaseName } : {}),
    ...(expectedOwner !== undefined ? { expectedOwner } : {}),
    isClosed: () => client.isClosed(),
    close: () => client.close(),
    toJSON: () => redactedSummary,
    toString: () => redactedSummary,
    valueOf: () => redactedSummary
  };

  Object.defineProperty(authority, util.inspect.custom, {
    value: () => redactedSummary,
    enumerable: false,
    writable: false,
    configurable: false
  });
  Object.freeze(authority);
  authorityRegistry.set(authority, {
    client,
    expectedDatabaseName,
    expectedOwner
  });
  return authority;
}

/**
 * Applies ordered trusted migrations atomically on one pinned PostgreSQL connection under a
 * deterministic transaction-scoped advisory lock (`pg_advisory_xact_lock`).
 *
 * Protocol guarantees:
 * 1. Begins one transaction, sets transaction-local `search_path`, and bounds `lock_timeout`
 *    and `statement_timeout` before acquiring `pg_advisory_xact_lock(deriveMigrationLockKey(db, schema))`.
 * 2. Under the lock, creates or verifies schema and protected history ownership, `PUBLIC`
 *    privilege revocations, non-owner write exclusions, and exact history table structure, then
 *    validates the entire applied prefix before executing any missing step.
 * 3. Executes every step verbatim through a single guarded runner path (no unrestricted `db`
 *    handle exposed), verifies the row returned by `INSERT ... RETURNING` matches the exact pending
 *    version, name, and checksum, and commits all steps and history atomically.
 * 4. Fails conservatively with sanitized `RooqxError("INTERNAL_ERROR")` when advisory lock
 *    acquisition fails, because the shared client classifier groups `55P03` with non-contention
 *    SQLSTATEs (`42501`, `42883`).
 * 5. Preserves uncertain `COMMIT` outcomes as `status: "outcome_unknown"` without blind replay.
 *    After `outcome_unknown`, re-run `runMigrations` on a fresh authority with the exact same
 *    migrations: durable commit becomes a harmless no-op; rollback reapplies cleanly.
 */
export async function runMigrations(
  options: RunMigrationsOptions
): Promise<MigrationRunResult> {
  if (!isPlainNonProxyObject(options)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(options);

  const authority = options.authority;
  if (typeof authority !== "object" || authority === null || nodeTypes.isProxy(authority)) {
    throw validationError();
  }
  const authorityRecord = authorityRegistry.get(authority);
  if (authorityRecord === undefined || authorityRecord.client.isClosed()) {
    throw validationError();
  }

  const installationRoles = options.installationRoles === undefined
    ? undefined
    : validateInstallationRoles(options.installationRoles);
  // Only an authority bound to the same explicit owner can request installation policy checks.
  if (installationRoles !== undefined && authorityRecord.expectedOwner !== installationRoles.owner) {
    throw validationError();
  }
  const specs = validateMigrationSequence(options.migrations);
  const lockTimeoutMs =
    options.lockTimeoutMs === undefined
      ? DEFAULT_LOCK_TIMEOUT_MS
      : validateLockTimeoutMs(options.lockTimeoutMs);
  const statementTimeoutMs =
    options.statementTimeoutMs === undefined
      ? Math.max(DEFAULT_STATEMENT_TIMEOUT_MS, lockTimeoutMs)
      : validateStatementTimeoutMs(options.statementTimeoutMs, lockTimeoutMs);

  let operationId: string | undefined;
  if (options.operationId !== undefined) {
    if (
      typeof options.operationId !== "string" ||
      !OPERATION_ID_PATTERN.test(options.operationId)
    ) {
      throw validationError();
    }
    operationId = options.operationId;
  }

  const opField = operationId !== undefined ? { operationId } : {};

  const txResult = await runTransaction(
    authorityRecord.client,
    {
      isolationLevel: "read_committed",
      // Never auto-retry inside runMigrations; callers reconcile failures or outcome_unknown explicitly.
      maxRetries: 0,
      ...(operationId !== undefined ? { operationId } : {})
    },
    async (tx) => {
      await configureTransactionTimeouts(tx, lockTimeoutMs, statementTimeoutMs);
      const identity = await readSessionIdentity(tx);

      if (
        authorityRecord.expectedDatabaseName !== undefined &&
        identity.databaseName !== authorityRecord.expectedDatabaseName
      ) {
        throw validationError();
      }

      const lockKey = deriveMigrationLockKey(identity.databaseName, authority.schema);
      await acquireMigrationAdvisoryLock(tx, lockKey);

      const protectedObjects = await ensureSchemaAndHistory(
        tx,
        authority.schema,
        authority.quotedSchema,
        identity.currentUser,
        authorityRecord.expectedOwner
      );

      // Role grants can drift after installation. Reuse the locked installation policy even
      // when there are no pending migrations; a clean history alone cannot establish safety.
      if (installationRoles !== undefined) {
        const renderedPreflight = rolePreflightSql(installationRoles).replaceAll(
          MIGRATION_SCHEMA_PLACEHOLDER,
          authority.quotedSchema
        );
        assertTransactionalMigrationSql(renderedPreflight);
        try {
          await tx.db.executeQuery(CompiledQuery.raw(renderedPreflight));
        } catch (error) {
          // A definite SQL rejection of this fixed policy check occurs before COMMIT.
          // Do not turn transport loss, cancellation or a conflicting transaction into a
          // validation failure; the existing transaction outcome protocol must handle them.
          if (getWrappedPgFailureKind(error) === "other_db_error") {
            throw validationError();
          }
          throw error;
        }
      }

      const alreadyApplied = await readAndValidateAppliedHistory(
        tx,
        authority.quotedSchema,
        specs
      );

      const applied: AppliedMigrationRecord[] = [];
      for (const spec of specs.slice(alreadyApplied.length)) {
        for (const step of spec.steps) {
          const renderedSql = step.sql.replaceAll(
            MIGRATION_SCHEMA_PLACEHOLDER,
            authority.quotedSchema
          );
          // Re-validate immediately before dispatch so no transaction-control statement can execute.
          assertTransactionalMigrationSql(renderedSql);

          let params: readonly unknown[] | undefined;
          if (step.parameters !== undefined) {
            let builderActive = true;
            const stepCtx: MigrationStepContext = Object.freeze({
              schema: authority.schema,
              quotedSchema: authority.quotedSchema,
              currentUser: identity.currentUser,
              backendPid: identity.backendPid,
              async readClockTimestamp(): Promise<Date> {
                if (!builderActive) {
                  throw validationError();
                }
                return tx.readClockTimestamp();
              },
              async readBackendPid(): Promise<number> {
                if (!builderActive) {
                  throw validationError();
                }
                const current = await readSessionIdentity(tx);
                return current.backendPid;
              }
            });
            let rawParams: unknown;
            try {
              const built = step.parameters(stepCtx);
              // Do not yield after a synchronous builder has already returned.
              rawParams = Array.isArray(built) ? built : await built;
            } finally {
              // A retained reader must never reach the driver during a later step.
              builderActive = false;
            }
            params = validateStepParameters(rawParams);
          }
          await tx.db.executeQuery(
            CompiledQuery.raw(renderedSql, params === undefined ? undefined : [...params])
          );
          // Re-pin before the next builder or history insert can observe a changed search path.
          await tx.db.executeQuery(CompiledQuery.raw(buildLocalSearchPathSql(authority.schema)));
        }

        // Grants must be safe before history records the version; otherwise roll back its steps.
        await ensureSchemaAndHistory(
          tx,
          authority.schema,
          authority.quotedSchema,
          identity.currentUser,
          authorityRecord.expectedOwner,
          protectedObjects
        );
        const appliedRecord = await recordAppliedMigration(tx, authority.quotedSchema, spec);
        applied.push(appliedRecord);
      }

      return {
        databaseName: identity.databaseName,
        lockKey,
        backendPid: identity.backendPid,
        applied: Object.freeze(applied),
        alreadyApplied
      };
    }
  );

  if (txResult.status === "committed") {
    return {
      status: "applied",
      schema: authority.schema,
      databaseName: txResult.value.databaseName,
      lockKey: txResult.value.lockKey,
      backendPid: txResult.value.backendPid,
      applied: txResult.value.applied,
      alreadyApplied: txResult.value.alreadyApplied,
      cleanupFailed: txResult.cleanupFailed,
      ...opField
    };
  }

  if (txResult.status === "rolled_back") {
    return {
      status: "rolled_back",
      schema: authority.schema,
      error: txResult.error,
      reason: txResult.reason,
      ...opField
    };
  }

  return {
    status: "outcome_unknown",
    schema: authority.schema,
    error: txResult.error,
    ...opField
  };
}
