import util from "node:util";
import { Pool, types as pgTypes } from "pg";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseConfig } from "../../../src/foundation/config";
import { RooqxError, canRetrySameOperation, toSafeError } from "../../../src/foundation/errors";
import {
  MAX_PG_BIGINT,
  MAX_SAFE_PUBLIC_MINOR,
  MIN_PG_BIGINT,
  MIN_SAFE_PUBLIC_MINOR
} from "../../../src/foundation/money";
import {
  DEFAULT_OWNED_POOL_OPTIONS,
  acquireManagedConnection,
  buildLocalSearchPathSql,
  createDatabaseClient,
  createDatabaseClientFromConfig,
  quotePgIdentifier,
  type OwnedPgPoolConfig,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryConfig,
  type PgQueryResult
} from "../../../src/infra/database/client";
import {
  PG_TYPE_OIDS,
  createIsolatedPgTypeParsers,
  decodeNullablePgInt8,
  decodeNullablePgNumericIntegral,
  decodePgInt8,
  decodePgNumericIntegral,
  encodeNullablePgInt8,
  encodePgInt8,
  safeNumberToPgInt8,
  toPublicSafeInteger
} from "../../../src/infra/database/codecs";
import {
  MAX_TRANSACTION_RETRIES,
  runTransaction,
  type DatabaseTransaction
} from "../../../src/infra/database/transaction";
import {
  MAX_UUID_V7_TIMESTAMP_MS,
  assertUuidV7,
  extractUuidV7TimestampMs,
  generateUuidV7,
  isUuidV7
} from "../../../src/infra/database/uuid";

interface TestSchema {
  ledger_entries: {
    id: string;
    amount_minor: string;
  };
}

function makePgError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("infra/database unit suite (RQXP-1C.1)", () => {
  let unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on("unhandledRejection", onUnhandledRejection);
  });

  afterEach(() => {
    process.off("unhandledRejection", onUnhandledRejection);
    expect(unhandledRejections).toEqual([]);
  });

  describe("uuid.ts — RFC 9562 UUIDv7 generation and validation", () => {
    test("generates lowercase RFC 9562 UUIDv7 with exact version, variant, and 48-bit timestamp", () => {
      const timestamps = [0, 1, 1_765_900_000_123, MAX_UUID_V7_TIMESTAMP_MS];

      for (const ts of timestamps) {
        const id = generateUuidV7({ timestampMs: ts });
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(isUuidV7(id)).toBe(true);
        expect(assertUuidV7(id)).toBe(id);
        expect(extractUuidV7TimestampMs(id)).toBe(ts);
      }

      const before = Date.now();
      const nowId = generateUuidV7();
      const after = Date.now();
      const extracted = extractUuidV7TimestampMs(nowId);
      expect(extracted).toBeGreaterThanOrEqual(before);
      expect(extracted).toBeLessThanOrEqual(after);
    });

    test("generates distinct collision-resistant IDs within the same millisecond without claiming monotonicity", () => {
      const seen = new Set<string>();
      for (let i = 0; i < 64; i += 1) {
        const id = generateUuidV7({ timestampMs: 1_765_900_000_000 });
        expect(isUuidV7(id)).toBe(true);
        seen.add(id);
      }
      expect(seen.size).toBe(64);
    });

    test("rejects invalid timestamps, non-v7 UUIDs, uppercase UUIDs, bad variants, and malformed inputs", () => {
      for (const badTs of [-1, -0, 1.5, Number.NaN, Infinity, MAX_UUID_V7_TIMESTAMP_MS + 1]) {
        expect(() => generateUuidV7({ timestampMs: badTs })).toThrowError(RooqxError);
      }

      const invalidUuids: unknown[] = [
        "",
        null,
        undefined,
        123,
        "01950000-0000-4000-8000-000000000000", // v4
        "01950000-0000-7000-0000-000000000000", // NCS variant
        "01950000-0000-7000-c000-000000000000", // Microsoft variant
        "0195abcd-0000-7000-8000-000000000000".toUpperCase(),
        "01950000-0000-7000-8000-00000000000",
        "01950000000070008000000000000000"
      ];

      for (const candidate of invalidUuids) {
        expect(isUuidV7(candidate)).toBe(false);
        expect(() => assertUuidV7(candidate)).toThrowError(RooqxError);
        expect(() => extractUuidV7TimestampMs(candidate as string)).toThrowError(RooqxError);
      }
    });
  });

  describe("codecs.ts — exact PostgreSQL int8, integral NUMERIC, and isolated parsers", () => {
    test("encodes and decodes exact signed int8 boundaries and distinguishes SQL null from zero", () => {
      const boundaryValues = [
        MIN_PG_BIGINT,
        MIN_SAFE_PUBLIC_MINOR - 1n,
        MIN_SAFE_PUBLIC_MINOR,
        -1n,
        0n,
        1n,
        MAX_SAFE_PUBLIC_MINOR,
        MAX_SAFE_PUBLIC_MINOR + 1n,
        MAX_PG_BIGINT
      ];

      for (const value of boundaryValues) {
        const encoded = encodePgInt8(value);
        expect(encoded).toBe(value.toString());
        expect(decodePgInt8(encoded)).toBe(value);
        expect(decodePgInt8(value)).toBe(value);
        expect(encodeNullablePgInt8(value)).toBe(encoded);
        expect(decodeNullablePgInt8(encoded)).toBe(value);
      }

      expect(encodeNullablePgInt8(null)).toBeNull();
      expect(decodeNullablePgInt8(null)).toBeNull();
      expect(decodeNullablePgInt8("0")).toBe(0n);
    });

    test("decodes exact integral NUMERIC results from SUM(bigint) outside int8 without loss", () => {
      const hugePositive = MAX_PG_BIGINT * 3n + 42n;
      const hugeNegative = MIN_PG_BIGINT * 4n - 7n;
      const fiftyDigits = 12345678901234567890123456789012345678901234567890n;

      for (const sum of [0n, MAX_PG_BIGINT + 1n, MIN_PG_BIGINT - 1n, hugePositive, hugeNegative, fiftyDigits]) {
        expect(decodePgNumericIntegral(sum.toString())).toBe(sum);
        expect(decodePgNumericIntegral(sum)).toBe(sum);
        expect(decodeNullablePgNumericIntegral(sum.toString())).toBe(sum);
      }

      expect(decodeNullablePgNumericIntegral(null)).toBeNull();
      expect(decodeNullablePgNumericIntegral("0")).toBe(0n);
    });

    test("enforces safe-integer bounds on public conversions and rejects malformed or lossy inputs", () => {
      expect(toPublicSafeInteger(MAX_SAFE_PUBLIC_MINOR)).toBe(Number.MAX_SAFE_INTEGER);
      expect(toPublicSafeInteger(MIN_SAFE_PUBLIC_MINOR)).toBe(Number.MIN_SAFE_INTEGER);
      expect(toPublicSafeInteger(0n)).toBe(0);
      expect(safeNumberToPgInt8(0)).toBe("0");
      expect(safeNumberToPgInt8(Number.MAX_SAFE_INTEGER)).toBe(MAX_SAFE_PUBLIC_MINOR.toString());

      expect(() => toPublicSafeInteger(MAX_SAFE_PUBLIC_MINOR + 1n)).toThrowError(RooqxError);
      expect(() => toPublicSafeInteger(MIN_SAFE_PUBLIC_MINOR - 1n)).toThrowError(RooqxError);
      expect(() => safeNumberToPgInt8(Number.MAX_SAFE_INTEGER + 1)).toThrowError(RooqxError);
      expect(() => safeNumberToPgInt8(-0)).toThrowError(RooqxError);
      expect(() => safeNumberToPgInt8(1.5)).toThrowError(RooqxError);

      expect(() => encodePgInt8(MAX_PG_BIGINT + 1n)).toThrowError(RooqxError);
      expect(() => encodePgInt8(MIN_PG_BIGINT - 1n)).toThrowError(RooqxError);
      expect(() => encodeNullablePgInt8(undefined as unknown as null)).toThrowError(RooqxError);

      const badInt8Inputs: unknown[] = [
        null,
        undefined,
        0,
        42,
        1.5,
        "",
        " 10",
        "10 ",
        "+10",
        "-0",
        "00",
        "01",
        "1.0",
        "1e5",
        (MAX_PG_BIGINT + 1n).toString(),
        (MIN_PG_BIGINT - 1n).toString(),
        "9".repeat(25)
      ];
      for (const bad of badInt8Inputs) {
        expect(() => decodePgInt8(bad)).toThrowError(RooqxError);
      }
      expect(() => decodeNullablePgInt8(undefined)).toThrowError(RooqxError);

      const badNumericInputs: unknown[] = [
        null,
        undefined,
        0,
        100,
        "",
        " 0",
        "+1",
        "-0",
        "00",
        "01",
        "1.0",
        "1.5",
        "1e10",
        "NaN",
        "1".repeat(129)
      ];
      for (const bad of badNumericInputs) {
        expect(() => decodePgNumericIntegral(bad)).toThrowError(RooqxError);
      }
      expect(() => decodeNullablePgNumericIntegral(undefined)).toThrowError(RooqxError);
    });

    test("isolates int8 and numeric type parsers per query without mutating global pg.types", () => {
      const globalInt8Before = pgTypes.getTypeParser(PG_TYPE_OIDS.INT8, "text");
      const globalNumericBefore = pgTypes.getTypeParser(PG_TYPE_OIDS.NUMERIC, "text");
      const poisonedBase = {
        getTypeParser(oid: number, format?: "text" | "binary") {
          if (oid === PG_TYPE_OIDS.INT8 || oid === PG_TYPE_OIDS.NUMERIC) {
            return (v: string) => Number(v);
          }
          return pgTypes.getTypeParser(oid, format);
        }
      };

      const isolated = createIsolatedPgTypeParsers(poisonedBase);
      expect(isolated.getTypeParser(PG_TYPE_OIDS.INT8, "text")("9223372036854775807")).toBe(
        "9223372036854775807"
      );
      expect(
        isolated.getTypeParser(PG_TYPE_OIDS.NUMERIC, "text")("18446744073709551614")
      ).toBe("18446744073709551614");

      // Global pg.types parsers and poisoned base remain untouched.
      expect(poisonedBase.getTypeParser(PG_TYPE_OIDS.INT8, "text")("9223372036854775807")).toBeTypeOf(
        "number"
      );
      expect(pgTypes.getTypeParser(PG_TYPE_OIDS.INT8, "text")).toBe(globalInt8Before);
      expect(pgTypes.getTypeParser(PG_TYPE_OIDS.NUMERIC, "text")).toBe(globalNumericBefore);
    });
  });

  describe("client.ts — ownership, validated URL TLS/schema, pool compatibility, and redaction", () => {
    test("builds lazy owned client from Task 007 protected URL preserving host, port, schema, TLS, and bounds", async () => {
      const config = parseConfig({
        environment: "test",
        deployment: "deployed",
        appOrigin: "https://app.example.invalid",
        allowedDestinations: ["https://app.example.invalid/checkout/return"],
        schema: "billing_v1",
        database:
          "postgres://app_user:super-secret-password@db.example.invalid:5433/payments_db?sslmode=verify-full"
      });

      let capturedPoolConfig: OwnedPgPoolConfig | undefined;
      let poolFactoryCalls = 0;
      let endCalls = 0;
      let connectCalls = 0;

      const fakePool: PgPoolLike = {
        async connect() {
          connectCalls += 1;
          return {
            async query<Row = Record<string, unknown>>() {
              return { command: "SELECT", rows: [] as Row[], rowCount: 0 };
            },
            release() {}
          };
        },
        async query() {
          return { rows: [] };
        },
        async end() {
          endCalls += 1;
        }
      };

      const client = createDatabaseClient<TestSchema>({
        database: config.database,
        schema: config.schema,
        poolOptions: {
          maxConnections: 6,
          connectionTimeoutMillis: 2_500,
          idleTimeoutMillis: 12_000,
          queryTimeoutMillis: 8_000,
          statementTimeoutMillis: 7_000
        },
        poolFactory(poolConfig) {
          poolFactoryCalls += 1;
          capturedPoolConfig = poolConfig;
          return fakePool;
        }
      });

      // No eager connection or checkout at construction.
      expect(poolFactoryCalls).toBe(1);
      expect(connectCalls).toBe(0);
      expect(client.owned).toBe(true);
      expect(client.schema).toBe("billing_v1");
      expect(client.quotedSchema).toBe('"billing_v1"');
      expect(buildLocalSearchPathSql(client.schema)).toBe('SET LOCAL search_path = pg_catalog, "billing_v1"');
      expect(quotePgIdentifier("billing_v1")).toBe('"billing_v1"');

      expect(capturedPoolConfig).toEqual(
        expect.objectContaining({
          host: "db.example.invalid",
          port: 5433,
          database: "payments_db",
          user: "app_user",
          password: "super-secret-password",
          ssl: { rejectUnauthorized: true },
          max: 6,
          connectionTimeoutMillis: 2_500,
          idleTimeoutMillis: 12_000,
          query_timeout: 8_000,
          statement_timeout: 7_000
        })
      );

      // Redaction: secrets and credentials must never appear in serialization or inspect output.
      const serialized = [
        JSON.stringify(client),
        String(client),
        util.inspect(client)
      ].join("\n");
      expect(serialized).not.toContain("super-secret-password");
      expect(serialized).not.toContain("app_user");
      expect(serialized).not.toContain("db.example.invalid");

      // Concurrent and repeat close() calls end the owned pool at most once.
      await Promise.all([client.close(), client.close()]);
      await client.close();
      expect(endCalls).toBe(1);
      expect(client.isClosed()).toBe(true);

      // Closed client fails closed on further operations.
      await expect(
        runTransaction(client, async () => "unreachable")
      ).rejects.toSatisfy((err: unknown) => err instanceof RooqxError && err.code === "VALIDATION_ERROR");
    });

    test("uses default pool bounds when poolOptions omitted and preserves loopback ssl=false when unverified", async () => {
      const config = parseConfig({
        environment: "test",
        deployment: "local",
        database: "postgres://localhost/local_dev?sslmode=disable"
      });

      let capturedPoolConfig: OwnedPgPoolConfig | undefined;
      const client = createDatabaseClient({
        database: config.database,
        schema: config.schema,
        poolFactory(poolConfig) {
          capturedPoolConfig = poolConfig;
          return {
            async connect() {
              return {
                async query() {
                  return { rows: [] };
                },
                release() {}
              };
            },
            async query() {
              return { rows: [] };
            },
            async end() {}
          };
        }
      });

      expect(capturedPoolConfig).toEqual(
        expect.objectContaining({
          host: "localhost",
          port: 5432,
          database: "local_dev",
          ssl: false,
          max: DEFAULT_OWNED_POOL_OPTIONS.maxConnections,
          connectionTimeoutMillis: DEFAULT_OWNED_POOL_OPTIONS.connectionTimeoutMillis,
          idleTimeoutMillis: DEFAULT_OWNED_POOL_OPTIONS.idleTimeoutMillis,
          query_timeout: DEFAULT_OWNED_POOL_OPTIONS.queryTimeoutMillis,
          statement_timeout: DEFAULT_OWNED_POOL_OPTIONS.statementTimeoutMillis
        })
      );

      await client.close();
    });

    test("accepts an actual injected pg.Pool and leaves it open and usable after shutdown", async () => {
      const borrowedPool = new Pool({
        host: "127.0.0.1",
        port: 5432,
        database: "nonexistent_unit_test_db",
        max: 2
      });

      try {
        const config = parseConfig({
          environment: "test",
          deployment: "local",
          database: borrowedPool,
          schema: "tenant_a"
        });

        const client = createDatabaseClientFromConfig<TestSchema>(config);
        expect(client.owned).toBe(false);
        expect(client.schema).toBe("tenant_a");

        await client.close();
        await client.kysely.destroy();
        await client.close();

        expect(client.isClosed()).toBe(true);
        // Borrowed pg.Pool must NEVER be ended by Rooqx client/Kysely shutdown.
        expect(borrowedPool.ended).toBe(false);
        expect(borrowedPool.ending).toBe(false);
      } finally {
        await borrowedPool.end();
      }
      expect(borrowedPool.ended).toBe(true);
    });

    test("rejects incompatible pools, invalid schemas, invalid pool bounds, and poolOptions on borrowed pools", () => {
      // Incompatible pool: passes parseConfig (has query()) but lacks connect().
      const queryOnlyConfig = parseConfig({
        environment: "test",
        deployment: "local",
        database: { query: async () => ({ rows: [] }) }
      });

      expect(() =>
        createDatabaseClient({
          database: queryOnlyConfig.database,
          schema: queryOnlyConfig.schema
        })
      ).toThrowError(RooqxError);

      // Reserved or malformed schema identifiers must be rejected.
      const validPool = new Pool({ max: 1 });
      try {
        const validConfig = parseConfig({
          environment: "test",
          deployment: "local",
          database: validPool
        });

        for (const badSchema of ["public", "information_schema", "pg_catalog", "BadSchema", "1abc"]) {
          expect(() =>
            createDatabaseClient({
              database: validConfig.database,
              schema: badSchema
            })
          ).toThrowError(RooqxError);
        }

        // poolOptions cannot be passed for a caller-owned pool.
        expect(() =>
          createDatabaseClient({
            database: validConfig.database,
            schema: validConfig.schema,
            poolOptions: { maxConnections: 5 }
          })
        ).toThrowError(RooqxError);
      } finally {
        void validPool.end();
      }

      // Invalid owned pool bounds.
      const urlConfig = parseConfig({
        environment: "test",
        deployment: "local",
        database: "postgres://127.0.0.1:5432/local_db?sslmode=disable"
      });
      expect(() =>
        createDatabaseClient({
          database: urlConfig.database,
          schema: urlConfig.schema,
          poolOptions: { maxConnections: 0 }
        })
      ).toThrowError(RooqxError);
      expect(() =>
        createDatabaseClient({
          database: urlConfig.database,
          schema: urlConfig.schema,
          poolOptions: { connectionTimeoutMillis: -1 }
        })
      ).toThrowError(RooqxError);
    });
  });

  describe("transaction.ts — isolation, pinning, bounded retries, commit ambiguity, and cleanup", () => {
    function createScriptedPool(
      createAttemptScript: (attemptIndex: number) => {
        onQuery: (sql: string, values?: readonly unknown[]) => Promise<PgQueryResult>;
        onRelease?: (err?: boolean | Error) => void;
      }
    ) {
      let attemptCounter = 0;
      const releaseArgs: Array<boolean | Error | undefined> = [];
      const executedSql: string[] = [];

      const pool: PgPoolLike = {
        async connect(): Promise<PgPoolClientLike> {
          attemptCounter += 1;
          const script = createAttemptScript(attemptCounter);
          let released = false;
          return {
            async query<Row = Record<string, unknown>>(
              config: PgQueryConfig
            ): Promise<PgQueryResult<Row>> {
              executedSql.push(config.text);
              const res = await script.onQuery(config.text, config.values);
              const upper = config.text.trim().toUpperCase();
              if (res.command === "SELECT" && upper.startsWith("BEGIN")) {
                return { ...res, command: "BEGIN" } as PgQueryResult<Row>;
              }
              if (res.command === "SELECT" && upper.startsWith("SET ")) {
                return { ...res, command: "SET" } as PgQueryResult<Row>;
              }
              if (res.command === "SELECT" && upper === "COMMIT") {
                return { ...res, command: "COMMIT" } as PgQueryResult<Row>;
              }
              if (res.command === "SELECT" && upper === "ROLLBACK") {
                return { ...res, command: "ROLLBACK" } as PgQueryResult<Row>;
              }
              return res as PgQueryResult<Row>;
            },
            release(err?: boolean | Error) {
              if (released) {
                throw new Error("Duplicate release called on same checkout");
              }
              released = true;
              releaseArgs.push(err);
              script.onRelease?.(err);
            }
          };
        },
        async query() {
          return { rows: [] };
        }
      };

      const config = parseConfig({
        environment: "test",
        deployment: "local",
        database: pool,
        schema: "payments_v1"
      });
      const client = createDatabaseClientFromConfig<TestSchema>(config);

      return { client, releaseArgs, executedSql };
    }

    test("pins READ COMMITTED + local search_path, reads clock_timestamp(), and rejects post-commit tx use", async () => {
      const { client, releaseArgs, executedSql } = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql.includes("clock_timestamp()")) {
            return {
              command: "SELECT",
              rows: [{ now: new Date("2026-12-18T16:00:00.000Z") }],
              rowCount: 1
            };
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      let capturedTx!: DatabaseTransaction<TestSchema>;
      const result = await runTransaction(client, async (tx) => {
        capturedTx = tx;
        const ts = await tx.readClockTimestamp();
        expect(ts.toISOString()).toBe("2026-12-18T16:00:00.000Z");
        expect(tx.schema).toBe("payments_v1");
        expect(tx.isolationLevel).toBe("read_committed");
        return "ok";
      });

      expect(result).toEqual({
        status: "committed",
        value: "ok",
        attempts: 1,
        cleanupFailed: false
      });
      expect(executedSql[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
      expect(executedSql[1]).toBe('SET LOCAL search_path = pg_catalog, "payments_v1"');
      expect(executedSql[executedSql.length - 1]).toBe("COMMIT");
      expect(releaseArgs).toEqual([undefined]);

      // Post-completion tx handle must fail closed.
      await expect(capturedTx.readClockTimestamp()).rejects.toThrowError(RooqxError);
    });

    test("supports explicit serializable isolation and retries at most MAX_TRANSACTION_RETRIES with jitter after confirmed 40001/40P01 rollback", async () => {
      expect(MAX_TRANSACTION_RETRIES).toBe(2);
      const sleepDelays: number[] = [];

      const { client, releaseArgs, executedSql } = createScriptedPool((attempt) => ({
        async onQuery(sql) {
          if (sql.toUpperCase().startsWith("SELECT") && attempt <= 2) {
            throw makePgError(attempt === 1 ? "40001" : "40P01", "secret internal conflict detail");
          }
          return { command: "SELECT", rows: [{ ok: 1 }], rowCount: 1 };
        }
      }));

      const result = await runTransaction(
        client,
        {
          isolationLevel: "serializable",
          operationId: "op_123",
          baseRetryDelayMs: 10,
          maxRetryDelayMs: 40,
          sleep: async (ms) => {
            sleepDelays.push(ms);
          },
          randomIntFn: (min, maxExclusive) => min + Math.floor((maxExclusive - min) / 2)
        },
        async (tx) => {
          expect(tx.isolationLevel).toBe("serializable");
          await tx.db.selectFrom("ledger_entries").select("id").limit(1).execute();
          return 42n;
        }
      );

      expect(result).toEqual({
        status: "committed",
        value: 42n,
        attempts: 3,
        operationId: "op_123",
        cleanupFailed: false
      });
      expect(executedSql.filter((s) => s === "BEGIN ISOLATION LEVEL SERIALIZABLE")).toHaveLength(3);
      expect(executedSql.filter((s) => s === "ROLLBACK")).toHaveLength(2);
      expect(executedSql.filter((s) => s === "COMMIT")).toHaveLength(1);
      expect(releaseArgs).toEqual([undefined, undefined, undefined]);
      expect(sleepDelays).toHaveLength(2);
      expect(sleepDelays[0]).toBeGreaterThanOrEqual(1);
      expect(sleepDelays[1]).toBeGreaterThanOrEqual(1);
    });

    test("returns typed retryable rolled_back result without leaking raw driver text after maxRetries exhausted", async () => {
      const { client, releaseArgs } = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql.toUpperCase().startsWith("SELECT")) {
            throw makePgError("40001", "raw table secret_ledger serialization failure");
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      const result = await runTransaction(
        client,
        {
          isolationLevel: "serializable",
          operationId: "op_exhausted",
          sleep: async () => {}
        },
        async (tx) => {
          await tx.db.selectFrom("ledger_entries").select("id").execute();
          return "never";
        }
      );

      expect(result.status).toBe("rolled_back");
      if (result.status !== "rolled_back") {
        throw new Error("Expected rolled_back status");
      }
      expect(result.attempts).toBe(3);
      expect(result.operationId).toBe("op_exhausted");
      expect(result.reason).toBe("serialization_failure");
      expect(result.error).toBeInstanceOf(RooqxError);
      expect(result.error.code).toBe("TRANSACTION_ROLLBACK");
      expect(canRetrySameOperation(result.error)).toBe(true);
      expect(toSafeError(result.error).message).not.toContain("secret_ledger");
      expect(releaseArgs).toEqual([undefined, undefined, undefined]);
    });

    test("does NOT retry non-retryable DB errors or domain RooqxErrors and rejects invalid maxRetries > 2", async () => {
      const urlCfg = parseConfig({
        environment: "test",
        deployment: "local",
        database: "postgres://127.0.0.1:5432/db?sslmode=disable"
      });
      const dummyClient = createDatabaseClientFromConfig(urlCfg, { maxConnections: 1 });
      await expect(
        runTransaction(dummyClient, { maxRetries: 3 }, async () => "no")
      ).rejects.toThrowError(RooqxError);
      await dummyClient.close();

      let callbackRuns = 0;
      const { client, releaseArgs, executedSql } = createScriptedPool(() => ({
        async onQuery() {
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      const domainErr = new RooqxError("IDEMPOTENCY_CONFLICT");
      await expect(
        runTransaction(client, async () => {
          callbackRuns += 1;
          throw domainErr;
        })
      ).rejects.toBe(domainErr);

      expect(callbackRuns).toBe(1);
      expect(executedSql).toContain("ROLLBACK");
      expect(executedSql).not.toContain("COMMIT");
      expect(releaseArgs).toEqual([undefined]);

      // Unique violation 23505 must NOT retry and must sanitize raw error.
      let uniqueRuns = 0;
      const uniqueSetup = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql.toUpperCase().startsWith("SELECT")) {
            throw makePgError("23505", "Key (email)=(alice@example.com) already exists");
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      await expect(
        runTransaction(uniqueSetup.client, async (tx) => {
          uniqueRuns += 1;
          await tx.db.selectFrom("ledger_entries").select("id").execute();
        })
      ).rejects.toSatisfy((err: unknown) => {
        if (!(err instanceof RooqxError)) return false;
        expect(err.code).toBe("INTERNAL_ERROR");
        expect(err.message).not.toContain("alice@example.com");
        expect((err as { cause?: unknown }).cause).toBeUndefined();
        return true;
      });
      expect(uniqueRuns).toBe(1);
      expect(uniqueSetup.releaseArgs).toEqual([undefined]);
    });

    test("preserves outcome_unknown and discards connection on commit-time connection loss without retrying", async () => {
      let runs = 0;
      const { client, releaseArgs } = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql === "COMMIT") {
            throw makePgError("08006", "connection failure during COMMIT");
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      const result = await runTransaction(
        client,
        { operationId: "op_commit_lost", sleep: async () => {} },
        async () => {
          runs += 1;
          return "applied-maybe";
        }
      );

      expect(runs).toBe(1);
      expect(result.status).toBe("outcome_unknown");
      if (result.status !== "outcome_unknown") {
        throw new Error("Expected outcome_unknown status");
      }
      expect(result.attempts).toBe(1);
      expect(result.operationId).toBe("op_commit_lost");
      expect(result.error).toBeInstanceOf(RooqxError);
      expect(result.error.code).toBe("OUTCOME_UNKNOWN");
      expect(canRetrySameOperation(result.error)).toBe(false);
      // Unusable connection must be discarded via release(true)
      expect(releaseArgs).toEqual([true]);
    });

    test("does NOT turn a known commit into an apparent rollback when release() throws after COMMIT", async () => {
      const { client, releaseArgs } = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql === "COMMIT") {
            return { command: "COMMIT", rows: [], rowCount: 0 };
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        },
        onRelease() {
          throw new Error("release exploded after commit");
        }
      }));

      const result = await runTransaction(
        client,
        { operationId: "op_release_fail" },
        async () => "committed-value"
      );

      expect(result).toEqual({
        status: "committed",
        value: "committed-value",
        attempts: 1,
        operationId: "op_release_fail",
        cleanupFailed: true
      });
      expect(releaseArgs).toEqual([undefined]);
    });

    test("does NOT retry when ROLLBACK fails after 40001 and discards unusable connection", async () => {
      let runs = 0;
      const { client, releaseArgs } = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql.toUpperCase().startsWith("SELECT")) {
            throw makePgError("40001", "serialization failure");
          }
          if (sql === "ROLLBACK") {
            throw makePgError("08006", "connection lost during rollback");
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        },
        onRelease() {
          throw new Error("discard also failed");
        }
      }));

      const result = await runTransaction(
        client,
        { operationId: "op_rollback_lost", sleep: async () => {} },
        async (tx) => {
          runs += 1;
          await tx.db.selectFrom("ledger_entries").select("id").execute();
          return "never";
        }
      );

      expect(runs).toBe(1);
      expect(result.status).toBe("outcome_unknown");
      if (result.status !== "outcome_unknown") {
        throw new Error("Expected outcome_unknown when rollback fails");
      }
      expect(result.error.code).toBe("OUTCOME_UNKNOWN");
      expect(canRetrySameOperation(result.error)).toBe(false);
      expect(releaseArgs).toEqual([true]);
    });

    test("rejects COMMIT that PostgreSQL completes with ROLLBACK command tag (aborted transaction)", async () => {
      const { client, releaseArgs } = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql === "COMMIT") {
            return { command: "ROLLBACK", rows: [], rowCount: 0 };
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      await expect(
        runTransaction(client, async () => "should-not-look-committed")
      ).rejects.toSatisfy((err: unknown) => err instanceof RooqxError && err.code === "INTERNAL_ERROR");
      expect(releaseArgs).toEqual([undefined]);
    });

    test("rejects checked-out client missing release() with VALIDATION_ERROR", async () => {
      const badCheckoutPool = {
        async connect() {
          return {
            async query() {
              return { rows: [] };
            }
          };
        },
        async query() {
          return { rows: [] };
        }
      };

      const config = parseConfig({
        environment: "test",
        deployment: "local",
        database: badCheckoutPool as unknown as Pool
      });
      const client = createDatabaseClientFromConfig(config);

      await expect(
        runTransaction(client, async () => "unreachable")
      ).rejects.toSatisfy((err: unknown) => err instanceof RooqxError && err.code === "VALIDATION_ERROR");
    });

    test("returns outcome_unknown without retry on COMMIT 57014 cancellation and non-SQLSTATE transport drop", async () => {
      for (const commitFailure of [
        makePgError("57014", "canceling statement due to statement timeout"),
        new Error("Connection terminated unexpectedly")
      ]) {
        let runs = 0;
        const { client, releaseArgs } = createScriptedPool(() => ({
          async onQuery(sql) {
            if (sql === "COMMIT") {
              throw commitFailure;
            }
            return { command: "SELECT", rows: [], rowCount: 0 };
          }
        }));

        const result = await runTransaction(
          client,
          { operationId: "op_commit_ambiguous", sleep: async () => {} },
          async () => {
            runs += 1;
            return "maybe-committed";
          }
        );

        expect(runs).toBe(1);
        expect(result.status).toBe("outcome_unknown");
        if (result.status !== "outcome_unknown") {
          throw new Error("Expected outcome_unknown");
        }
        expect(result.error.code).toBe("OUTCOME_UNKNOWN");
        expect(canRetrySameOperation(result.error)).toBe(false);
        expect(releaseArgs).toEqual([true]);
      }
    });

    test("retries with jitter when COMMIT fails with 40001 and succeeds on retry", async () => {
      const sleepDelays: number[] = [];
      const { client, releaseArgs } = createScriptedPool((attempt) => ({
        async onQuery(sql) {
          if (sql === "COMMIT" && attempt === 1) {
            throw makePgError("40001", "could not serialize access due to concurrent update");
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      const result = await runTransaction(
        client,
        {
          isolationLevel: "serializable",
          baseRetryDelayMs: 12,
          maxRetryDelayMs: 24,
          sleep: async (ms) => {
            sleepDelays.push(ms);
          },
          randomIntFn: () => 9
        },
        async () => "recovered"
      );

      expect(result).toEqual({
        status: "committed",
        value: "recovered",
        attempts: 2,
        cleanupFailed: false
      });
      expect(sleepDelays).toEqual([9]);
      expect(releaseArgs).toEqual([undefined, undefined]);
    });

    test("handles ROLLBACK failure on non-retryable error and release() failure after confirmed ROLLBACK safely", async () => {
      const failedRollback = createScriptedPool(() => ({
        async onQuery(sql) {
          if (sql.toUpperCase().startsWith("SELECT")) {
            throw makePgError("22P02", "invalid input syntax for type uuid: secret_value");
          }
          if (sql === "ROLLBACK") {
            throw new Error("Connection terminated unexpectedly");
          }
          return { command: "SELECT", rows: [], rowCount: 0 };
        }
      }));

      await expect(
        runTransaction(failedRollback.client, async (tx) => {
          await tx.db.selectFrom("ledger_entries").select("id").execute();
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RooqxError &&
          err.code === "INTERNAL_ERROR" &&
          !err.message.includes("secret_value")
      );
      expect(failedRollback.releaseArgs).toEqual([true]);

      const failedReleaseAfterRollback = createScriptedPool(() => ({
        async onQuery() {
          return { command: "SELECT", rows: [], rowCount: 0 };
        },
        onRelease() {
          throw new Error("release failed after rollback");
        }
      }));

      const domainErr = new RooqxError("VALIDATION_ERROR");
      await expect(
        runTransaction(failedReleaseAfterRollback.client, async () => {
          throw domainErr;
        })
      ).rejects.toBe(domainErr);
      expect(failedReleaseAfterRollback.releaseArgs).toEqual([undefined]);
    });
  });

  describe("Correction 01 regressions (C1–C4)", () => {
    function makeTagAwarePool(
      createAttemptScript: (attemptIndex: number) => {
        onQuery: (sql: string, values?: readonly unknown[]) => Promise<PgQueryResult>;
        onRelease?: (err?: boolean | Error) => void;
      }
    ) {
      let attemptCounter = 0;
      const releaseArgs: Array<boolean | Error | undefined> = [];
      const executedSql: string[] = [];

      const pool: PgPoolLike = {
        async connect(): Promise<PgPoolClientLike> {
          attemptCounter += 1;
          const script = createAttemptScript(attemptCounter);
          let released = false;
          return {
            async query<Row = Record<string, unknown>>(
              config: PgQueryConfig
            ): Promise<PgQueryResult<Row>> {
              executedSql.push(config.text);
              return (await script.onQuery(config.text, config.values)) as PgQueryResult<Row>;
            },
            release(err?: boolean | Error) {
              if (released) {
                throw new Error("Duplicate release called on same checkout");
              }
              released = true;
              releaseArgs.push(err);
              script.onRelease?.(err);
            }
          };
        },
        async query() {
          return { rows: [] };
        }
      };

      const config = parseConfig({
        environment: "test",
        deployment: "local",
        database: pool,
        schema: "payments_v1"
      });
      const client = createDatabaseClientFromConfig<TestSchema>(config);

      return { client, releaseArgs, executedSql };
    }

    function defaultPgTagResult(sqlText: string): PgQueryResult {
      const upper = sqlText.trim().toUpperCase();
      if (upper.startsWith("BEGIN")) return { command: "BEGIN", rows: [], rowCount: 0 };
      if (upper.startsWith("SET ")) return { command: "SET", rows: [], rowCount: 0 };
      if (upper === "COMMIT") return { command: "COMMIT", rows: [], rowCount: 0 };
      if (upper === "ROLLBACK") return { command: "ROLLBACK", rows: [], rowCount: 0 };
      return { command: "SELECT", rows: [], rowCount: 0 };
    }

    test("C1: rejects direct client.kysely.transaction() and startTransaction() before BEGIN while preserving ordinary queries and clean next borrower", async () => {
      const { client, releaseArgs, executedSql } = makeTagAwarePool(() => ({
        async onQuery(sql) {
          if (sql.toUpperCase().startsWith("SELECT")) {
            return { command: "SELECT", rows: [{ id: "row-1" }], rowCount: 1 };
          }
          return defaultPgTagResult(sql);
        }
      }));

      let txCallbackCalls = 0;
      await expect(
        client.kysely
          .transaction()
          .setIsolationLevel("repeatable read")
          .setAccessMode("read only")
          .execute(async () => {
            txCallbackCalls += 1;
            return "nope";
          })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RooqxError && err.code === "UNSUPPORTED_CAPABILITY"
      );

      await expect(
        client.kysely
          .startTransaction()
          .setIsolationLevel("repeatable read")
          .setAccessMode("read only")
          .execute()
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RooqxError && err.code === "UNSUPPORTED_CAPABILITY"
      );

      expect(txCallbackCalls).toBe(0);
      expect(executedSql).toEqual([]);
      expect(releaseArgs).toEqual([undefined, undefined]);

      // Ordinary queries and runTransaction on subsequent borrowers still work cleanly.
      const ordinaryRows = await client.kysely.selectFrom("ledger_entries").select("id").execute();
      expect(ordinaryRows).toEqual([{ id: "row-1" }]);

      const nextTx = await runTransaction(client, async (tx) => {
        const rows = await tx.db.selectFrom("ledger_entries").select("id").execute();
        return rows.length;
      });
      expect(nextTx).toEqual({
        status: "committed",
        value: 1,
        attempts: 1,
        cleanupFailed: false
      });
      expect(releaseArgs).toEqual([undefined, undefined, undefined, undefined]);
    });

    test("C2: rejects retained connection-scoped db and direct ManagedConnection queries after release or markUnusable without touching recycled client", async () => {
      const driverCalls: Array<{ checkout: number; sql: string }> = [];
      let checkoutSeq = 0;
      let sharedReleaseCount = 0;
      let activeCheckout = 0;

      // Single physical client reused across sequential pool checkouts to prove zero interference.
      const sharedPhysicalClient: PgPoolClientLike = {
        async query<Row = Record<string, unknown>>(
          config: PgQueryConfig
        ): Promise<PgQueryResult<Row>> {
          driverCalls.push({ checkout: activeCheckout, sql: config.text });
          return {
            command: "SELECT",
            rows: [{ id: `checkout-${String(activeCheckout)}` }] as Row[],
            rowCount: 1
          };
        },
        release() {
          sharedReleaseCount += 1;
        }
      };

      const pool: PgPoolLike = {
        async connect() {
          checkoutSeq += 1;
          activeCheckout = checkoutSeq;
          return sharedPhysicalClient;
        },
        async query() {
          return { rows: [] };
        }
      };

      const config = parseConfig({
        environment: "test",
        deployment: "local",
        database: pool,
        schema: "payments_v1"
      });
      const client = createDatabaseClientFromConfig<TestSchema>(config);

      // Retain the connection-scoped db past kysely.connection() release.
      const leakedDb = await client.kysely.connection().execute(async (db) => {
        await db.selectFrom("ledger_entries").select("id").execute();
        return db;
      });
      expect(sharedReleaseCount).toBe(1);
      const callsAfterFirstCheckout = driverCalls.length;

      // Second borrower acquires the exact same underlying rawClient.
      const secondCheckoutResult = await client.kysely.connection().execute(async (db2) => {
        await expect(
          leakedDb.selectFrom("ledger_entries").select("id").execute()
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof RooqxError && err.code === "VALIDATION_ERROR"
        );
        return db2.selectFrom("ledger_entries").select("id").execute();
      });

      expect(secondCheckoutResult).toEqual([{ id: "checkout-2" }]);
      expect(sharedReleaseCount).toBe(2);
      expect(driverCalls).toHaveLength(callsAfterFirstCheckout + 1);
      expect(driverCalls[callsAfterFirstCheckout]?.checkout).toBe(2);

      // Direct ManagedConnection paths reject after releaseOnce() and after markUnusable().
      const managedReleased = await acquireManagedConnection(client);
      managedReleased.releaseOnce();
      managedReleased.releaseOnce();
      expect(sharedReleaseCount).toBe(3);

      await expect(managedReleased.queryRaw("SELECT 1")).rejects.toSatisfy(
        (err: unknown) => err instanceof RooqxError && err.code === "VALIDATION_ERROR"
      );
      expect(driverCalls).toHaveLength(callsAfterFirstCheckout + 1);

      const managedUnusable = await acquireManagedConnection(client);
      managedUnusable.markUnusable();
      await expect(managedUnusable.queryRaw("SELECT 1")).rejects.toSatisfy(
        (err: unknown) => err instanceof RooqxError && err.code === "VALIDATION_ERROR"
      );
      managedUnusable.releaseOnce();
      expect(sharedReleaseCount).toBe(4);
      expect(driverCalls).toHaveLength(callsAfterFirstCheckout + 1);
    });

    test("C3: requires positive command tags at transaction boundaries and preserves outcome_unknown on 40003 or contradictory replies", async () => {
      // 1. COMMIT returning wrong tag ("SELECT") or missing tag (undefined) -> outcome_unknown + discard, 0 retries.
      for (const badCommitTag of ["SELECT", undefined] as const) {
        let callbackRuns = 0;
        const { client, releaseArgs } = makeTagAwarePool(() => ({
          async onQuery(sql) {
            if (sql === "COMMIT") {
              return badCommitTag === undefined
                ? { rows: [], rowCount: 0 }
                : { command: badCommitTag, rows: [], rowCount: 0 };
            }
            return defaultPgTagResult(sql);
          }
        }));

        const res = await runTransaction(
          client,
          { operationId: "op_bad_commit_tag", sleep: async () => {} },
          async () => {
            callbackRuns += 1;
            return "applied-maybe";
          }
        );

        expect(callbackRuns).toBe(1);
        expect(releaseArgs).toEqual([true]);
        expect(res.status).toBe("outcome_unknown");
        if (res.status !== "outcome_unknown") throw new Error("Expected outcome_unknown");
        expect(res.operationId).toBe("op_bad_commit_tag");
        expect(res.error.code).toBe("OUTCOME_UNKNOWN");
        expect(canRetrySameOperation(res.error)).toBe(false);
      }

      // 2. COMMIT failing with SQLSTATE 40003 (statement_completion_unknown) -> outcome_unknown + discard, 0 retries.
      {
        let callbackRuns = 0;
        const { client, releaseArgs } = makeTagAwarePool(() => ({
          async onQuery(sql) {
            if (sql === "COMMIT") {
              throw makePgError("40003", "statement completion unknown");
            }
            return defaultPgTagResult(sql);
          }
        }));

        const res = await runTransaction(
          client,
          { operationId: "op_40003", sleep: async () => {} },
          async () => {
            callbackRuns += 1;
            return "uncertain";
          }
        );

        expect(callbackRuns).toBe(1);
        expect(releaseArgs).toEqual([true]);
        expect(res.status).toBe("outcome_unknown");
        if (res.status !== "outcome_unknown") throw new Error("Expected outcome_unknown");
        expect(res.operationId).toBe("op_40003");
        expect(res.error.code).toBe("OUTCOME_UNKNOWN");
        expect(canRetrySameOperation(res.error)).toBe(false);
      }

      // 3. 40001 followed by ROLLBACK returning contradictory "COMMIT" or missing tag -> outcome_unknown + discard, 0 retries.
      for (const badRollbackTag of ["COMMIT", undefined] as const) {
        let callbackRuns = 0;
        const { client, releaseArgs } = makeTagAwarePool(() => ({
          async onQuery(sql) {
            if (sql.toUpperCase().startsWith("SELECT")) {
              throw makePgError("40001", "serialization failure");
            }
            if (sql === "ROLLBACK") {
              return badRollbackTag === undefined
                ? { rows: [], rowCount: 0 }
                : { command: badRollbackTag, rows: [], rowCount: 0 };
            }
            return defaultPgTagResult(sql);
          }
        }));

        const res = await runTransaction(
          client,
          { operationId: "op_contradictory_rollback", sleep: async () => {} },
          async (tx) => {
            callbackRuns += 1;
            await tx.db.selectFrom("ledger_entries").select("id").execute();
            return "never";
          }
        );

        expect(callbackRuns).toBe(1);
        expect(releaseArgs).toEqual([true]);
        expect(res.status).toBe("outcome_unknown");
        if (res.status !== "outcome_unknown") throw new Error("Expected outcome_unknown");
        expect(res.operationId).toBe("op_contradictory_rollback");
        expect(res.error.code).toBe("OUTCOME_UNKNOWN");
        expect(canRetrySameOperation(res.error)).toBe(false);
      }

      // 4. Wrong/missing command tag on BEGIN or SET LOCAL fails closed without invoking callback and discards connection.
      for (const targetSql of ["BEGIN ISOLATION LEVEL READ COMMITTED", 'SET LOCAL search_path = pg_catalog, "payments_v1"']) {
        let callbackRuns = 0;
        const { client, releaseArgs } = makeTagAwarePool(() => ({
          async onQuery(sql) {
            if (sql === targetSql) {
              return { command: "SELECT", rows: [], rowCount: 0 };
            }
            return defaultPgTagResult(sql);
          }
        }));

        await expect(
          runTransaction(client, async () => {
            callbackRuns += 1;
            return "nope";
          })
        ).rejects.toSatisfy((err: unknown) => err instanceof RooqxError && err.code === "INTERNAL_ERROR");
        expect(callbackRuns).toBe(0);
        expect(releaseArgs).toEqual([true]);
      }
    });

    test("C4: guards listener attach/detach failures, discards checkout once, sanitizes errors, and preserves known commits", async () => {
      // 1. Throwing client.on() discards checkout once, sanitizes error, and keeps borrowed pool open.
      const onReleaseCalls: Array<boolean | Error | undefined> = [];
      let poolEndCalls = 0;
      const badOnPool: PgPoolLike = {
        async connect() {
          return {
            on() {
              throw new Error("raw-on-listener-marker");
            },
            async query() {
              return { command: "SELECT", rows: [], rowCount: 0 };
            },
            release(err?: boolean | Error) {
              onReleaseCalls.push(err);
            }
          };
        },
        async query() {
          return { rows: [] };
        },
        async end() {
          poolEndCalls += 1;
        }
      };

      const badOnClient = createDatabaseClientFromConfig<TestSchema>(
        parseConfig({ environment: "test", deployment: "local", database: badOnPool, schema: "payments_v1" })
      );

      await expect(
        runTransaction(badOnClient, async () => "unreachable")
      ).rejects.toSatisfy((err: unknown) => {
        if (!(err instanceof RooqxError)) return false;
        expect(err.code).toBe("INTERNAL_ERROR");
        expect(err.message).not.toContain("raw-on-listener-marker");
        expect((err as { cause?: unknown }).cause).toBeUndefined();
        return true;
      });
      expect(onReleaseCalls).toEqual([true]);
      await badOnClient.close();
      expect(poolEndCalls).toBe(0);

      // 2. Throwing off() or removeListener() (and even release() throwing too) still attempts release(true) once and preserves committed result.
      for (const mode of ["off-throws", "removeListener-throws", "off-and-release-throw"] as const) {
        const releaseArgs: Array<boolean | Error | undefined> = [];
        const pool: PgPoolLike = {
          async connect() {
            const clientObj: PgPoolClientLike = {
              on() {},
              ...(mode === "removeListener-throws"
                ? {
                    removeListener() {
                      throw new Error("raw-remove-listener-marker");
                    }
                  }
                : {
                    off() {
                      throw new Error("raw-off-listener-marker");
                    }
                  }),
              async query<Row = Record<string, unknown>>(config: PgQueryConfig): Promise<PgQueryResult<Row>> {
                return defaultPgTagResult(config.text) as PgQueryResult<Row>;
              },
              release(err?: boolean | Error) {
                releaseArgs.push(err);
                if (mode === "off-and-release-throw") {
                  throw new Error("raw-release-marker");
                }
              }
            };
            return clientObj;
          },
          async query() {
            return { rows: [] };
          },
          async end() {
            poolEndCalls += 1;
          }
        };

        const dbClient = createDatabaseClientFromConfig<TestSchema>(
          parseConfig({ environment: "test", deployment: "local", database: pool, schema: "payments_v1" })
        );

        const committed = await runTransaction(dbClient, async () => `ok-${mode}`);
        expect(committed).toEqual({
          status: "committed",
          value: `ok-${mode}`,
          attempts: 1,
          cleanupFailed: true
        });
        expect(releaseArgs).toEqual([true]);

        // Direct query cleanup failure also sanitizes raw listener/release markers.
        await expect(
          dbClient.kysely.selectFrom("ledger_entries").select("id").execute()
        ).rejects.toSatisfy((err: unknown) => {
          if (!(err instanceof RooqxError)) return false;
          expect(err.code).toBe("INTERNAL_ERROR");
          expect(err.message).not.toContain("raw-");
          expect((err as { cause?: unknown }).cause).toBeUndefined();
          return true;
        });
        expect(releaseArgs).toEqual([true, true]);

        await Promise.all([dbClient.close(), dbClient.close()]);
        expect(poolEndCalls).toBe(0);
      }
    });
  });

  describe("Correction 02 regressions (C3a + factory guard)", () => {
    function makeMalformedResultVariant(
      kind: "undefined" | "null" | "throwing_getter",
      marker: string,
      onGetterCall: () => void
    ): unknown {
      if (kind === "undefined") {
        return undefined;
      }
      if (kind === "null") {
        return null;
      }
      return {
        get command(): string {
          onGetterCall();
          throw new Error(marker);
        }
      };
    }

    function createSequentialPool(
      scriptedQuery: (
        text: string,
        checkoutIndex: number
      ) => unknown | Promise<unknown>,
      releaseLog: Array<Array<boolean | Error | undefined>>
    ): PgPoolLike {
      let checkoutCount = 0;
      return {
        async connect(): Promise<PgPoolClientLike> {
          const idx = checkoutCount;
          checkoutCount += 1;
          const releases: Array<boolean | Error | undefined> = [];
          releaseLog.push(releases);
          return {
            on() {},
            off() {},
            async query<Row = Record<string, unknown>>(config: PgQueryConfig): Promise<PgQueryResult<Row>> {
              return (await scriptedQuery(config.text, idx)) as PgQueryResult<Row>;
            },
            release(err?: boolean | Error) {
              releases.push(err);
            }
          };
        },
        async query() {
          return { rows: [] };
        },
        async end() {}
      };
    }

    test("C3a: malformed or getter-throwing BEGIN and SET LOCAL results fail closed, release dirty checkout, and allow follow-up checkout", async () => {
      const stages = ["begin", "set_local"] as const;
      const variants = ["undefined", "null", "throwing_getter"] as const;

      for (const stage of stages) {
        for (const variant of variants) {
          let getterCalls = 0;
          let callbackRuns = 0;
          const releaseLog: Array<Array<boolean | Error | undefined>> = [];

          const pool = createSequentialPool((text, checkoutIndex) => {
            if (checkoutIndex === 0) {
              if (stage === "begin" && text.startsWith("BEGIN")) {
                return makeMalformedResultVariant(variant, `raw-${stage}-getter-marker`, () => {
                  getterCalls += 1;
                });
              }
              if (stage === "set_local" && text.startsWith("SET LOCAL")) {
                return makeMalformedResultVariant(variant, `raw-${stage}-getter-marker`, () => {
                  getterCalls += 1;
                });
              }
            }
            if (text.startsWith("BEGIN")) return { command: "BEGIN", rowCount: 0, rows: [] };
            if (text.startsWith("SET LOCAL")) return { command: "SET", rowCount: 0, rows: [] };
            if (text === "COMMIT") return { command: "COMMIT", rowCount: 0, rows: [] };
            if (text === "ROLLBACK") return { command: "ROLLBACK", rowCount: 0, rows: [] };
            return { command: "SELECT", rowCount: 0, rows: [] };
          }, releaseLog);

          const dbClient = createDatabaseClientFromConfig<TestSchema>(
            parseConfig({ environment: "test", deployment: "local", database: pool, schema: "payments_v1" })
          );

          await expect(
            runTransaction(dbClient, async () => {
              callbackRuns += 1;
              return "unreachable";
            })
          ).rejects.toSatisfy((err: unknown) => {
            if (!(err instanceof RooqxError)) return false;
            expect(err.code).toBe("INTERNAL_ERROR");
            expect(err.message).not.toContain("raw-");
            expect((err as { cause?: unknown }).cause).toBeUndefined();
            return true;
          });

          expect(callbackRuns).toBe(0);
          expect(getterCalls).toBe(0);
          expect(releaseLog).toEqual([[true]]);

          const followUp = await runTransaction(dbClient, async () => "recovered");
          expect(followUp).toEqual({
            status: "committed",
            value: "recovered",
            attempts: 1,
            cleanupFailed: false
          });
          expect(releaseLog).toEqual([[true], [undefined]]);
        }
      }
    });

    test("C3a: malformed or getter-throwing COMMIT result returns OUTCOME_UNKNOWN, releases dirty checkout, and allows follow-up checkout", async () => {
      const variants = ["undefined", "null", "throwing_getter"] as const;

      for (const variant of variants) {
        let getterCalls = 0;
        let callbackRuns = 0;
        const releaseLog: Array<Array<boolean | Error | undefined>> = [];

        const pool = createSequentialPool((text, checkoutIndex) => {
          if (checkoutIndex === 0 && text === "COMMIT") {
            return makeMalformedResultVariant(variant, "raw-commit-getter-marker", () => {
              getterCalls += 1;
            });
          }
          if (text.startsWith("BEGIN")) return { command: "BEGIN", rowCount: 0, rows: [] };
          if (text.startsWith("SET LOCAL")) return { command: "SET", rowCount: 0, rows: [] };
          if (text === "COMMIT") return { command: "COMMIT", rowCount: 0, rows: [] };
          if (text === "ROLLBACK") return { command: "ROLLBACK", rowCount: 0, rows: [] };
          return { command: "SELECT", rowCount: 0, rows: [] };
        }, releaseLog);

        const dbClient = createDatabaseClientFromConfig<TestSchema>(
          parseConfig({ environment: "test", deployment: "local", database: pool, schema: "payments_v1" })
        );

        const result = await runTransaction(
          dbClient,
          { operationId: `op-c3a-commit-${variant}` },
          async () => {
            callbackRuns += 1;
            return "committed-maybe";
          }
        );

        expect(result.status).toBe("outcome_unknown");
        if (result.status !== "outcome_unknown") {
          throw new Error("Expected outcome_unknown");
        }
        expect(result.error).toBeInstanceOf(RooqxError);
        expect(result.error.code).toBe("OUTCOME_UNKNOWN");
        expect(result.error.message).not.toContain("raw-");
        expect((result.error as { cause?: unknown }).cause).toBeUndefined();
        expect(canRetrySameOperation(result.error)).toBe(false);
        expect(result.attempts).toBe(1);
        expect(result.operationId).toBe(`op-c3a-commit-${variant}`);
        expect(callbackRuns).toBe(1);
        expect(getterCalls).toBe(0);
        expect(releaseLog).toEqual([[true]]);

        const followUp = await runTransaction(dbClient, async () => "recovered");
        expect(followUp).toEqual({
          status: "committed",
          value: "recovered",
          attempts: 1,
          cleanupFailed: false
        });
        expect(releaseLog).toEqual([[true], [undefined]]);
      }
    });

    test("C3a: malformed or getter-throwing ROLLBACK result after 40001 returns OUTCOME_UNKNOWN, does not retry, and releases dirty checkout", async () => {
      const variants = ["undefined", "null", "throwing_getter"] as const;

      for (const variant of variants) {
        let getterCalls = 0;
        let callbackRuns = 0;
        const releaseLog: Array<Array<boolean | Error | undefined>> = [];

        const pool = createSequentialPool((text, checkoutIndex) => {
          if (checkoutIndex === 0 && text === "ROLLBACK") {
            return makeMalformedResultVariant(variant, "raw-rollback-getter-marker", () => {
              getterCalls += 1;
            });
          }
          if (checkoutIndex === 0 && text.trim().toUpperCase().startsWith("SELECT")) {
            throw makePgError("40001", "serialization failure");
          }
          if (text.startsWith("BEGIN")) return { command: "BEGIN", rowCount: 0, rows: [] };
          if (text.startsWith("SET LOCAL")) return { command: "SET", rowCount: 0, rows: [] };
          if (text === "COMMIT") return { command: "COMMIT", rowCount: 0, rows: [] };
          if (text === "ROLLBACK") return { command: "ROLLBACK", rowCount: 0, rows: [] };
          return { command: "SELECT", rowCount: 0, rows: [] };
        }, releaseLog);

        const dbClient = createDatabaseClientFromConfig<TestSchema>(
          parseConfig({ environment: "test", deployment: "local", database: pool, schema: "payments_v1" })
        );

        const result = await runTransaction(
          dbClient,
          { maxRetries: 2, operationId: `op-c3a-rollback-${variant}` },
          async (tx) => {
            callbackRuns += 1;
            await tx.db.selectFrom("ledger_entries").select("id").execute();
            return "unreachable";
          }
        );

        expect(result.status).toBe("outcome_unknown");
        if (result.status !== "outcome_unknown") {
          throw new Error("Expected outcome_unknown");
        }
        expect(result.error).toBeInstanceOf(RooqxError);
        expect(result.error.code).toBe("OUTCOME_UNKNOWN");
        expect(result.error.message).not.toContain("raw-");
        expect((result.error as { cause?: unknown }).cause).toBeUndefined();
        expect(canRetrySameOperation(result.error)).toBe(false);
        expect(result.attempts).toBe(1);
        expect(result.operationId).toBe(`op-c3a-rollback-${variant}`);
        expect(callbackRuns).toBe(1);
        expect(getterCalls).toBe(0);
        expect(releaseLog).toEqual([[true]]);

        const followUp = await runTransaction(dbClient, async () => "recovered");
        expect(followUp).toEqual({
          status: "committed",
          value: "recovered",
          attempts: 1,
          cleanupFailed: false
        });
        expect(releaseLog).toEqual([[true], [undefined]]);
      }
    });

    test("C3a: readClockTimestamp sanitizes absent or malformed query result objects", async () => {
      const releaseLog: Array<Array<boolean | Error | undefined>> = [];
      const pool = createSequentialPool((text) => {
        if (text.startsWith("BEGIN")) return { command: "BEGIN", rowCount: 0, rows: [] };
        if (text.startsWith("SET LOCAL")) return { command: "SET", rowCount: 0, rows: [] };
        if (text === "ROLLBACK") return { command: "ROLLBACK", rowCount: 0, rows: [] };
        if (text === "SELECT clock_timestamp() AS now") return undefined;
        return { command: "SELECT", rowCount: 0, rows: [] };
      }, releaseLog);

      const dbClient = createDatabaseClientFromConfig<TestSchema>(
        parseConfig({ environment: "test", deployment: "local", database: pool, schema: "payments_v1" })
      );

      let capturedError: unknown;
      await expect(
        runTransaction(dbClient, async (tx) => {
          try {
            return await tx.readClockTimestamp();
          } catch (err) {
            capturedError = err;
            throw err;
          }
        })
      ).rejects.toSatisfy((err: unknown) => {
        if (!(err instanceof RooqxError)) return false;
        expect(err.code).toBe("INTERNAL_ERROR");
        expect((err as { cause?: unknown }).cause).toBeUndefined();
        return true;
      });
      expect(capturedError).toBeInstanceOf(RooqxError);
      expect((capturedError as RooqxError).code).toBe("INTERNAL_ERROR");
    });

    test("optional poolFactory guard sanitizes raw factory throws and synchronous end() throws during on('error') failure", () => {
      const parsed = parseConfig({
        environment: "test",
        deployment: "local",
        database: "postgres://user:pass@localhost:5432/rooqx_test",
        schema: "payments_v1"
      });

      expect(() =>
        createDatabaseClient({
          database: parsed.database,
          schema: parsed.schema,
          poolFactory: () => {
            throw new Error("raw-factory-marker");
          }
        })
      ).toThrowError(
        expect.objectContaining({
          name: "RooqxError",
          code: "INTERNAL_ERROR"
        })
      );

      try {
        createDatabaseClient({
          database: parsed.database,
          schema: parsed.schema,
          poolFactory: () => {
            throw new Error("raw-factory-marker");
          }
        });
      } catch (err) {
        expect(err).toBeInstanceOf(RooqxError);
        expect((err as Error).message).not.toContain("raw-");
        expect((err as { cause?: unknown }).cause).toBeUndefined();
      }

      let endCalls = 0;
      try {
        createDatabaseClient({
          database: parsed.database,
          schema: parsed.schema,
          poolFactory: () =>
            ({
              on() {
                throw new Error("raw-pool-on-marker");
              },
              connect: async () => {
                throw new Error("unused");
              },
              query: async () => ({ rows: [] }),
              end() {
                endCalls += 1;
                throw new Error("raw-pool-end-marker");
              }
            }) as unknown as PgPoolLike
        });
        throw new Error("Expected createDatabaseClient to throw");
      } catch (err) {
        expect(endCalls).toBe(1);
        expect(err).toBeInstanceOf(RooqxError);
        expect((err as RooqxError).code).toBe("INTERNAL_ERROR");
        expect((err as Error).message).not.toContain("raw-");
        expect((err as { cause?: unknown }).cause).toBeUndefined();
      }
    });
  });
});
