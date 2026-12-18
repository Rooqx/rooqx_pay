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
import util, { types as nodeTypes } from "node:util";
import { Pool, types as pgTypes } from "pg";
import {
  readDatabasePool,
  readSecretString,
  validateDatabaseSchema,
  type ValidatedDatabaseConfig,
  type ValidatedRooqxConfig
} from "../../foundation/config";
import { RooqxError } from "../../foundation/errors";
import { createIsolatedPgTypeParsers, type PgTypesConfig } from "./codecs";

/** Coarse failure classification derived safely from raw PostgreSQL/socket errors. */
export type PgFailureKind =
  | "serialization_failure"
  | "deadlock_detected"
  | "statement_completion_unknown"
  | "connection_failure"
  | "query_canceled"
  | "other_db_error";

/** Minimal query configuration passed to a `pg` PoolClient without mutating global `pg.types`. */
export interface PgQueryConfig {
  readonly text: string;
  readonly values?: readonly unknown[];
  readonly types?: PgTypesConfig;
}

/** Minimal query result returned by a `pg` PoolClient. */
export interface PgQueryResult<Row = Record<string, unknown>> {
  readonly command?: string;
  readonly rows: Row[];
  readonly rowCount?: number | null;
}

/**
 * Minimal contract for a checked-out PostgreSQL client connection.
 * Injecting hosts using a custom pool must guarantee `release(err)` disposes broken sockets when `err` is truthy.
 */
export interface PgPoolClientLike {
  query<Row = Record<string, unknown>>(config: PgQueryConfig): Promise<PgQueryResult<Row>>;
  release(err?: boolean | Error): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * Structural contract required for an externally injected PostgreSQL pool.
 *
 * Host obligations when injecting a pool:
 * - Own pool creation, TLS posture, connection/idle/statement/query timeouts, and final `pool.end()`.
 * - Return compatible `PgPoolClientLike` instances from `connect()` supporting per-query `types` overrides.
 * - Never mutate process-global `pg.types` parsers in ways incompatible with concurrent consumers.
 */
export interface PgPoolLike {
  connect(): Promise<PgPoolClientLike>;
  query(...args: unknown[]): unknown;
  end?(): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** Explicit configuration passed to `pg.Pool` when Rooqx Pay owns the pool. */
export interface OwnedPgPoolConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user?: string;
  readonly password?: string;
  readonly ssl: false | { readonly rejectUnauthorized: true };
  readonly max: number;
  readonly connectionTimeoutMillis: number;
  readonly idleTimeoutMillis: number;
  readonly query_timeout: number;
  readonly statement_timeout: number;
  readonly types: PgTypesConfig;
}

/** Bounded pool sizing and wait limits applied only when Rooqx Pay owns the connection pool. */
export interface OwnedPoolOptions {
  readonly maxConnections?: number | undefined;
  readonly connectionTimeoutMillis?: number | undefined;
  readonly idleTimeoutMillis?: number | undefined;
  readonly queryTimeoutMillis?: number | undefined;
  readonly statementTimeoutMillis?: number | undefined;
}

/** Conservative defaults bounding owned connections and waits. */
export const DEFAULT_OWNED_POOL_OPTIONS = Object.freeze({
  maxConnections: 10,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  queryTimeoutMillis: 15_000,
  statementTimeoutMillis: 15_000
} as const);

/** Input accepted by {@link createDatabaseClient}. */
export interface CreateDatabaseClientInput<DB = Record<string, never>> {
  readonly database: ValidatedDatabaseConfig;
  readonly schema: string;
  readonly poolOptions?: OwnedPoolOptions | undefined;
  /** Optional pool factory used by tests to inspect owned pool configuration without opening sockets. */
  readonly poolFactory?: ((config: OwnedPgPoolConfig) => PgPoolLike) | undefined;
  readonly _dbBrand?: DB;
}

/** Internal single-checkout wrapper ensuring exactly-once release and safe error sanitization. */
export interface ManagedConnection {
  executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>>;
  queryRaw<Row = Record<string, unknown>>(
    sqlText: string,
    values?: readonly unknown[]
  ): Promise<PgQueryResult<Row>>;
  markUnusable(): void;
  isUnusable(): boolean;
  releaseOnce(): void;
}

/**
 * Schema-scoped Kysely client with explicit pool ownership tracking.
 * Calling `close()` or `kysely.destroy()` ends the pool only when `owned === true`.
 * Use `runTransaction()` for all transactions; direct `kysely.transaction()` and
 * `kysely.startTransaction()` fail closed with `RooqxError("UNSUPPORTED_CAPABILITY")`.
 */
export interface DatabaseClient<DB = Record<string, never>> {
  readonly schema: string;
  readonly quotedSchema: string;
  readonly owned: boolean;
  readonly kysely: Kysely<DB>;
  isClosed(): boolean;
  close(): Promise<void>;
  toJSON(): string;
  toString(): string;
  valueOf(): string;
}

const MAX_OWNED_CONNECTIONS = 100;
const MIN_TIMEOUT_MS = 100;
const MAX_CONNECT_TIMEOUT_MS = 60_000;
const MAX_OPERATION_TIMEOUT_MS = 300_000;
const PG_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const MUTATION_COMMANDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);
const SOCKET_FAILURE_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_STREAM_DESTROYED"
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isolatedPgParsers = createIsolatedPgTypeParsers(pgTypes);
const wrappedFailureKinds = new WeakMap<object, PgFailureKind>();
const clientRegistry = new WeakMap<object, () => Promise<ManagedConnection>>();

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

function hasCallableMethod(target: object, methodName: string): boolean {
  let current: object | null = target;
  let depth = 0;
  while (current !== null && depth < 8) {
    if (nodeTypes.isProxy(current)) {
      return false;
    }
    const desc = Object.getOwnPropertyDescriptor(current, methodName);
    if (desc !== undefined) {
      return "value" in desc && typeof desc.value === "function";
    }
    current = Object.getPrototypeOf(current);
    depth += 1;
  }
  return false;
}

function readOwnStringDescriptor(target: object, key: string): string | undefined {
  let current: object | null = target;
  let depth = 0;
  while (current !== null && depth < 6) {
    if (nodeTypes.isProxy(current)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(current, key);
    if (desc !== undefined) {
      return "value" in desc && typeof desc.value === "string" ? desc.value : undefined;
    }
    current = Object.getPrototypeOf(current);
    depth += 1;
  }
  return undefined;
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

function resolveOwnedPoolOptions(rawOptions: unknown): {
  maxConnections: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  queryTimeoutMillis: number;
  statementTimeoutMillis: number;
} {
  if (rawOptions === undefined) {
    return { ...DEFAULT_OWNED_POOL_OPTIONS };
  }
  if (!isPlainNonProxyObject(rawOptions)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(rawOptions);

  return {
    maxConnections:
      rawOptions.maxConnections === undefined
        ? DEFAULT_OWNED_POOL_OPTIONS.maxConnections
        : validateBoundedInt(rawOptions.maxConnections, 1, MAX_OWNED_CONNECTIONS),
    connectionTimeoutMillis:
      rawOptions.connectionTimeoutMillis === undefined
        ? DEFAULT_OWNED_POOL_OPTIONS.connectionTimeoutMillis
        : validateBoundedInt(
            rawOptions.connectionTimeoutMillis,
            MIN_TIMEOUT_MS,
            MAX_CONNECT_TIMEOUT_MS
          ),
    idleTimeoutMillis:
      rawOptions.idleTimeoutMillis === undefined
        ? DEFAULT_OWNED_POOL_OPTIONS.idleTimeoutMillis
        : validateBoundedInt(
            rawOptions.idleTimeoutMillis,
            MIN_TIMEOUT_MS,
            MAX_OPERATION_TIMEOUT_MS
          ),
    queryTimeoutMillis:
      rawOptions.queryTimeoutMillis === undefined
        ? DEFAULT_OWNED_POOL_OPTIONS.queryTimeoutMillis
        : validateBoundedInt(
            rawOptions.queryTimeoutMillis,
            MIN_TIMEOUT_MS,
            MAX_OPERATION_TIMEOUT_MS
          ),
    statementTimeoutMillis:
      rawOptions.statementTimeoutMillis === undefined
        ? DEFAULT_OWNED_POOL_OPTIONS.statementTimeoutMillis
        : validateBoundedInt(
            rawOptions.statementTimeoutMillis,
            MIN_TIMEOUT_MS,
            MAX_OPERATION_TIMEOUT_MS
          )
  };
}

function unbracketHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function buildOwnedPgPoolConfig(
  database: Extract<ValidatedDatabaseConfig, { readonly kind: "url" }>,
  options: ReturnType<typeof resolveOwnedPoolOptions>
): OwnedPgPoolConfig {
  const connectionUrl = readSecretString(database.connectionUrl);
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl);
  } catch {
    throw validationError();
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw validationError();
  }

  const parsedHost = unbracketHostname(parsed.hostname);
  const parsedPort = parsed.port === "" ? 5432 : Number(parsed.port);
  const parsedDatabase = parsed.pathname.slice(1);
  if (
    parsed.search !== "" &&
    parsed.search !== "?sslmode=verify-full" &&
    parsed.search !== "?sslmode=disable"
  ) {
    throw validationError();
  }
  const parsedTlsVerified = parsed.search === "?sslmode=verify-full";
  const isLoopback =
    parsedHost === "localhost" || parsedHost === "127.0.0.1" || parsedHost === "::1";

  // Re-verify URL fields and remote TLS posture match the validated config snapshot before passing fields to pg.Pool.
  if (
    (!isLoopback && !parsedTlsVerified) ||
    parsedHost !== database.host ||
    parsedPort !== database.port ||
    parsedDatabase !== database.databaseName ||
    parsedTlsVerified !== database.tlsVerified
  ) {
    throw validationError();
  }

  let decodedUser: string | undefined;
  let decodedPassword: string | undefined;
  try {
    if (parsed.username !== "") {
      decodedUser = decodeURIComponent(parsed.username);
    }
    if (parsed.password !== "") {
      decodedPassword = decodeURIComponent(parsed.password);
    }
  } catch {
    throw validationError();
  }

  return {
    host: database.host,
    port: database.port,
    database: database.databaseName,
    ...(decodedUser !== undefined ? { user: decodedUser } : {}),
    ...(decodedPassword !== undefined ? { password: decodedPassword } : {}),
    ssl: database.tlsVerified ? { rejectUnauthorized: true } : false,
    max: options.maxConnections,
    connectionTimeoutMillis: options.connectionTimeoutMillis,
    idleTimeoutMillis: options.idleTimeoutMillis,
    query_timeout: options.queryTimeoutMillis,
    statement_timeout: options.statementTimeoutMillis,
    types: isolatedPgParsers
  };
}

/**
 * Re-validates a PostgreSQL schema name and returns a safely double-quoted identifier.
 * Rejects system schemas, `public`, and non-canonical identifiers with `RooqxError("VALIDATION_ERROR")`.
 */
export function quotePgIdentifier(schema: string): string {
  const validated = validateDatabaseSchema(schema);
  return `"${validated.replace(/"/g, '""')}"`;
}

/**
 * Builds the transaction-scoped `SET LOCAL search_path` SQL statement pinning `pg_catalog` first
 * followed by the validated application schema so session-level search paths never leak across checkouts.
 */
export function buildLocalSearchPathSql(schema: string): string {
  return `SET LOCAL search_path = pg_catalog, ${quotePgIdentifier(schema)}`;
}

/**
 * Classifies a raw PostgreSQL driver or socket error into a coarse internal failure kind without
 * reading hostile accessors or exposing raw messages.
 */
export function classifyRawPgError(error: unknown): PgFailureKind {
  if (typeof error !== "object" || error === null || nodeTypes.isProxy(error)) {
    return "connection_failure";
  }

  const code = readOwnStringDescriptor(error, "code");
  if (code !== undefined) {
    if (code === "40001") {
      return "serialization_failure";
    }
    if (code === "40P01") {
      return "deadlock_detected";
    }
    if (code === "40003") {
      return "statement_completion_unknown";
    }
    if (code === "57014") {
      return "query_canceled";
    }
    if (
      code.startsWith("08") ||
      code === "57P01" ||
      code === "57P02" ||
      code === "57P03" ||
      SOCKET_FAILURE_CODES.has(code)
    ) {
      return "connection_failure";
    }
    if (PG_SQLSTATE_PATTERN.test(code)) {
      return "other_db_error";
    }
  }

  const errno = readOwnStringDescriptor(error, "errno");
  if (errno !== undefined && SOCKET_FAILURE_CODES.has(errno)) {
    return "connection_failure";
  }

  // Non-SQLSTATE driver errors (such as pg "Connection terminated unexpectedly") indicate broken transport.
  return "connection_failure";
}

/**
 * Wraps a raw driver error into a safe `RooqxError("INTERNAL_ERROR")` with zero attached `.cause`
 * or raw driver strings, recording its coarse {@link PgFailureKind} internally.
 */
export function wrapDriverError(error: unknown): RooqxError<"INTERNAL_ERROR"> {
  const kind = classifyRawPgError(error);
  const safe = new RooqxError("INTERNAL_ERROR");
  wrappedFailureKinds.set(safe, kind);
  return safe;
}

/**
 * Returns the internally recorded {@link PgFailureKind} for a wrapped driver error, or `undefined`
 * if `error` is a domain/caller error rather than a wrapped `pg` driver failure.
 */
export function getWrappedPgFailureKind(error: unknown): PgFailureKind | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  return wrappedFailureKinds.get(error);
}

/**
 * Acquires one validated {@link ManagedConnection} from a genuine {@link DatabaseClient}.
 * Intended for `transaction.ts` in the same database layer.
 */
export async function acquireManagedConnection<DB>(
  client: DatabaseClient<DB>
): Promise<ManagedConnection> {
  if (typeof client !== "object" || client === null || nodeTypes.isProxy(client)) {
    throw validationError();
  }
  const acquire = clientRegistry.get(client);
  if (acquire === undefined) {
    throw validationError();
  }
  return acquire();
}

function createManagedConnection(rawClient: PgPoolClientLike): ManagedConnection {
  let released = false;
  let unusable = false;
  let listenerAttached = false;

  const onClientError = () => {
    // Asynchronous socket errors on a checked-out client mark it unusable for pool return.
    unusable = true;
  };
  if (hasCallableMethod(rawClient, "on")) {
    try {
      rawClient.on!("error", onClientError);
      listenerAttached = true;
    } catch (error) {
      // Never leak an attached/unattached checkout or raw driver error if listener registration throws.
      try {
        rawClient.release(true);
      } catch {
        // Best-effort discard; surface sanitized driver error below.
      }
      throw wrapDriverError(error);
    }
  }

  function detachErrorListener(): void {
    if (hasCallableMethod(rawClient, "off")) {
      rawClient.off!("error", onClientError);
    } else if (hasCallableMethod(rawClient, "removeListener")) {
      rawClient.removeListener!("error", onClientError);
    }
  }

  async function runQuery<Row = Record<string, unknown>>(
    sqlText: string,
    values?: readonly unknown[]
  ): Promise<PgQueryResult<Row>> {
    // Fail closed before touching the driver so released or unusable handles never interfere with a new borrower.
    if (released || unusable) {
      throw validationError();
    }
    try {
      return await rawClient.query<Row>({
        text: sqlText,
        ...(values !== undefined ? { values } : {}),
        types: isolatedPgParsers
      });
    } catch (error) {
      const wrapped = wrapDriverError(error);
      const kind = getWrappedPgFailureKind(wrapped);
      if (kind === "connection_failure" || kind === "statement_completion_unknown") {
        unusable = true;
      }
      throw wrapped;
    }
  }

  return {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      const result = await runQuery<R>(compiledQuery.sql, compiledQuery.parameters);
      const command = result.command;
      if (
        command !== undefined &&
        MUTATION_COMMANDS.has(command) &&
        typeof result.rowCount === "number"
      ) {
        return {
          numAffectedRows: BigInt(result.rowCount),
          rows: result.rows ?? []
        };
      }
      return {
        rows: result.rows ?? []
      };
    },
    queryRaw: runQuery,
    markUnusable() {
      unusable = true;
    },
    isUnusable() {
      return unusable;
    },
    releaseOnce() {
      if (released) {
        return;
      }
      // Record release before invoking driver cleanup so throwing hooks never permit duplicate release.
      released = true;
      let listenerRemovalFailed = false;
      if (listenerAttached) {
        listenerAttached = false;
        try {
          detachErrorListener();
        } catch {
          listenerRemovalFailed = true;
          unusable = true;
        }
      }

      let releaseThrew = false;
      let releaseError: unknown;
      try {
        if (unusable || listenerRemovalFailed) {
          rawClient.release(true);
        } else {
          rawClient.release();
        }
      } catch (error) {
        releaseThrew = true;
        releaseError = error;
      }

      if (releaseThrew) {
        throw wrapDriverError(releaseError);
      }
      if (listenerRemovalFailed) {
        throw new RooqxError("INTERNAL_ERROR");
      }
    }
  };
}

function validateCompatiblePool(pool: unknown): PgPoolLike {
  if (typeof pool !== "object" || pool === null || nodeTypes.isProxy(pool) || Array.isArray(pool)) {
    throw validationError();
  }
  if (!hasCallableMethod(pool, "connect") || !hasCallableMethod(pool, "query")) {
    throw validationError();
  }
  return pool as PgPoolLike;
}

function validateCheckedOutClient(client: unknown): PgPoolClientLike {
  if (typeof client !== "object" || client === null || nodeTypes.isProxy(client) || Array.isArray(client)) {
    throw validationError();
  }
  const hasRelease = hasCallableMethod(client, "release");
  if (!hasCallableMethod(client, "query") || !hasRelease) {
    if (hasRelease) {
      try {
        (client as PgPoolClientLike).release(true);
      } catch {
        // Ignore release errors when discarding an incompatible checkout.
      }
    }
    throw validationError();
  }
  return client as PgPoolClientLike;
}

/**
 * Builds a lazy, schema-scoped Kysely PostgreSQL client from either a Task 007 protected
 * `connectionUrl` (`owned: true`) or an externally injected pool handle (`owned: false`).
 *
 * Ownership contract:
 * - When `database.kind === "url"`, Rooqx owns the bounded `pg.Pool` and `close()` ends it once.
 * - When `database.kind === "pool"`, the injecting host owns pool bounds, TLS, and shutdown;
 *   neither `client.close()` nor `client.kysely.destroy()` will ever call `pool.end()`.
 *
 * No network connections are opened at import or construction time.
 */
export function createDatabaseClient<DB = Record<string, never>>(
  input: CreateDatabaseClientInput<DB>
): DatabaseClient<DB> {
  if (!isPlainNonProxyObject(input)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(input);

  const schema = validateDatabaseSchema(input.schema);
  const quotedSchema = quotePgIdentifier(schema);

  const dbConfig = input.database;
  if (
    typeof dbConfig !== "object" ||
    dbConfig === null ||
    nodeTypes.isProxy(dbConfig)
  ) {
    throw validationError();
  }

  let pool: PgPoolLike;
  let owned: boolean;

  if (dbConfig.kind === "url") {
    owned = true;
    const poolOptions = resolveOwnedPoolOptions(input.poolOptions);
    const ownedPoolConfig = buildOwnedPgPoolConfig(dbConfig, poolOptions);
    if (input.poolFactory !== undefined) {
      if (typeof input.poolFactory !== "function") {
        throw validationError();
      }
      let createdPool: unknown;
      try {
        createdPool = input.poolFactory(ownedPoolConfig);
      } catch (error) {
        throw wrapDriverError(error);
      }
      pool = validateCompatiblePool(createdPool);
    } else {
      pool = new Pool(ownedPoolConfig) as unknown as PgPoolLike;
    }
    if (hasCallableMethod(pool, "on")) {
      // Prevent idle backend disconnects on an owned pool from triggering unhandled 'error' crashes.
      try {
        pool.on!("error", () => {});
      } catch (error) {
        if (hasCallableMethod(pool, "end")) {
          try {
            void Promise.resolve(pool.end!()).catch(() => {});
          } catch {
            // Best-effort cleanup of partially initialized owned pool before throwing sanitized error.
          }
        }
        throw wrapDriverError(error);
      }
    }
  } else if (dbConfig.kind === "pool") {
    if (input.poolOptions !== undefined) {
      // Reject owned pool bounds on a borrowed pool so callers never assume Rooqx resized their pool.
      throw validationError();
    }
    owned = false;
    pool = validateCompatiblePool(readDatabasePool(dbConfig.pool));
  } else {
    throw validationError();
  }

  let closed = false;
  let closePromise: Promise<void> | undefined;
  const driverConnections = new WeakMap<DatabaseConnection, ManagedConnection>();

  async function acquireRawManagedConnection(): Promise<ManagedConnection> {
    if (closed) {
      throw validationError();
    }
    let rawClientUnknown: unknown;
    try {
      rawClientUnknown = await pool.connect();
    } catch (error) {
      throw wrapDriverError(error);
    }

    const rawClient = validateCheckedOutClient(rawClientUnknown);
    const managed = createManagedConnection(rawClient);

    // If close() ran concurrently while connect() was in flight, release immediately and fail closed.
    if (closed) {
      try {
        managed.releaseOnce();
      } catch {
        // Ignore cleanup errors when failing closed on an already-closed client.
      }
      throw validationError();
    }
    return managed;
  }

  function close(): Promise<void> {
    if (closePromise !== undefined) {
      return closePromise;
    }
    // Flip closed synchronously so concurrent or subsequent checkouts reject immediately.
    closed = true;
    closePromise = (async () => {
      if (!owned) {
        return;
      }
      if (typeof pool.end === "function") {
        try {
          await pool.end();
        } catch (error) {
          throw wrapDriverError(error);
        }
      }
    })();
    return closePromise;
  }

  const driver: Driver = {
    async init() {},
    async acquireConnection(): Promise<DatabaseConnection> {
      const managed = await acquireRawManagedConnection();
      const kyselyConn: DatabaseConnection = {
        executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
          return managed.executeQuery<R>(compiledQuery);
        },
        async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
          throw new RooqxError("UNSUPPORTED_CAPABILITY");
        }
      };
      driverConnections.set(kyselyConn, managed);
      return kyselyConn;
    },
    // Enforce runTransaction() as the sole transaction boundary; direct Kysely transactions fail closed before BEGIN.
    async beginTransaction() {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    },
    async commitTransaction() {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    },
    async rollbackTransaction() {
      throw new RooqxError("UNSUPPORTED_CAPABILITY");
    },
    async releaseConnection(connection) {
      const managed = driverConnections.get(connection);
      if (managed !== undefined) {
        managed.releaseOnce();
      }
    },
    async destroy() {
      await close();
    }
  };

  const dialect: Dialect = {
    createDriver: () => driver,
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createAdapter: () => new PostgresAdapter(),
    createIntrospector: (db) => new PostgresIntrospector(db)
  };

  const kysely = new Kysely<DB>({
    dialect,
    plugins: [new WithSchemaPlugin(schema)]
  });

  const redactedSummary = `DatabaseClient(schema="${schema}", owned=${String(owned)})`;
  const client: DatabaseClient<DB> = {
    schema,
    quotedSchema,
    owned,
    kysely,
    isClosed: () => closed,
    close,
    toJSON: () => redactedSummary,
    toString: () => redactedSummary,
    valueOf: () => redactedSummary
  };

  Object.defineProperty(client, util.inspect.custom, {
    value: () => redactedSummary,
    enumerable: false,
    writable: false,
    configurable: false
  });
  Object.freeze(client);
  clientRegistry.set(client, acquireRawManagedConnection);
  return client;
}

/**
 * Convenience wrapper constructing a {@link DatabaseClient} directly from a {@link ValidatedRooqxConfig}.
 */
export function createDatabaseClientFromConfig<DB = Record<string, never>>(
  config: ValidatedRooqxConfig,
  poolOptions?: OwnedPoolOptions
): DatabaseClient<DB> {
  if (typeof config !== "object" || config === null || nodeTypes.isProxy(config)) {
    throw validationError();
  }
  return createDatabaseClient<DB>({
    database: config.database,
    schema: config.schema,
    poolOptions
  });
}
