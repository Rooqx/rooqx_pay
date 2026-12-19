import util from "node:util";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseConfig } from "../../../src/foundation/config";
import {
  RooqxError,
  canRetrySameOperation,
  toSafeError
} from "../../../src/foundation/errors";
import { MAX_PG_BIGINT, MIN_PG_BIGINT } from "../../../src/foundation/money";
import {
  createDatabaseClientFromConfig,
  quotePgIdentifier,
  type OwnedPgPoolConfig,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryConfig,
  type PgQueryResult
} from "../../../src/infra/database/client";
import {
  MIGRATION_HISTORY_TABLE,
  assertTransactionalMigrationSql,
  computeMigrationChecksum,
  defineMigration,
  validateMigrationSequence
} from "../../../src/infra/database/migrations/history";
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  deriveMigrationLockKey
} from "../../../src/infra/database/migrations/lock";
import {
  createMigrationAuthority,
  runMigrations,
  type MigrationAuthority,
  type MigrationDefinition,
  type MigrationStepContext
} from "../../../src/infra/database/migrations/runner";

function makePgError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

interface QueryRecord {
  readonly text: string;
  readonly values: readonly unknown[] | undefined;
}

type QueryHandler = (
  sql: string,
  values: readonly unknown[] | undefined,
  callIndex: number
) => PgQueryResult | Promise<PgQueryResult>;

interface FakePgHarness {
  readonly pool: PgPoolLike;
  readonly queries: QueryRecord[];
  readonly releaseCalls: Array<boolean | Error | undefined>;
  getConnectCount(): number;
}

function createFakePgPool(handler: QueryHandler): FakePgHarness {
  const queries: QueryRecord[] = [];
  const releaseCalls: Array<boolean | Error | undefined> = [];
  let connectCount = 0;

  const pool: PgPoolLike = {
    async connect(): Promise<PgPoolClientLike> {
      connectCount += 1;
      return {
        async query<Row = Record<string, unknown>>(
          config: PgQueryConfig
        ): Promise<PgQueryResult<Row>> {
          const callIndex = queries.length;
          queries.push({ text: config.text, values: config.values });
          const res = await handler(config.text, config.values, callIndex);
          return res as PgQueryResult<Row>;
        },
        release(err?: boolean | Error) {
          releaseCalls.push(err);
        }
      };
    },
    async query() {
      return { command: "SELECT", rows: [], rowCount: 0 };
    },
    async end() {}
  };

  return {
    pool,
    queries,
    releaseCalls,
    getConnectCount: () => connectCount
  };
}

interface ValidSchemaStateOptions {
  readonly databaseName?: string;
  readonly currentUser?: string;
  readonly backendPid?: number;
  readonly schemaExists?: boolean;
  readonly schemaOwner?: string;
  readonly schemaPublicHasPriv?: boolean;
  readonly schemaPublicPrivPersists?: boolean;
  readonly historyExists?: boolean;
  readonly historyRelkind?: string;
  readonly historyOwner?: string;
  readonly historyPublicHasPriv?: boolean;
  readonly historyPublicPrivPersists?: boolean;
  readonly historyNonOwnerHasWrite?: boolean;
  readonly historyPublicColumnGrant?: boolean;
  readonly historyNonOwnerColumnWrite?: boolean;
  readonly nonHistoryTableCount?: string;
  readonly historyColumns?: Array<{
    readonly attname: string;
    readonly data_type: string;
    readonly attnotnull: boolean;
    readonly is_single_pk: boolean;
  }>;
  readonly appliedRows?: Array<{
    readonly version: number;
    readonly name: string;
    readonly checksum: string;
    readonly applied_at: Date;
  }>;
  readonly failOnQuery?: (
    sql: string,
    values: readonly unknown[] | undefined
  ) => PgQueryResult | Error | undefined;
}

const VALID_HISTORY_COLUMNS = [
  { attname: "version", data_type: "integer", attnotnull: true, is_single_pk: true },
  { attname: "name", data_type: "text", attnotnull: true, is_single_pk: false },
  { attname: "checksum", data_type: "text", attnotnull: true, is_single_pk: false },
  {
    attname: "applied_at",
    data_type: "timestamp with time zone",
    attnotnull: true,
    is_single_pk: false
  }
];

function createStatefulMigrationPool(options: ValidSchemaStateOptions = {}): FakePgHarness {
  const databaseName = options.databaseName ?? "payments_db";
  const currentUser = options.currentUser ?? "rooqx_migrator";
  const backendPid = options.backendPid ?? 4242;
  let schemaExists = options.schemaExists ?? true;
  const schemaOwner = options.schemaOwner ?? currentUser;
  let schemaPublicHasPriv = options.schemaPublicHasPriv ?? false;
  const schemaPublicPrivPersists = options.schemaPublicPrivPersists ?? false;
  let historyExists = options.historyExists ?? true;
  const historyRelkind = options.historyRelkind ?? "r";
  const historyOwner = options.historyOwner ?? currentUser;
  let historyPublicHasPriv = options.historyPublicHasPriv ?? false;
  const historyPublicPrivPersists = options.historyPublicPrivPersists ?? false;
  const historyNonOwnerHasWrite = options.historyNonOwnerHasWrite ?? false;
  const nonHistoryTableCount = options.nonHistoryTableCount ?? "0";
  const historyColumns = options.historyColumns ?? VALID_HISTORY_COLUMNS;
  const appliedRows = options.appliedRows ?? [];

  return createFakePgPool(async (sql, values) => {
    const customOutcome = options.failOnQuery?.(sql, values);
    if (customOutcome instanceof Error) {
      throw customOutcome;
    }
    if (customOutcome !== undefined) {
      return customOutcome;
    }

    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("BEGIN")) {
      return { command: "BEGIN", rows: [], rowCount: 0 };
    }
    if (normalized.startsWith("SET LOCAL search_path")) {
      return { command: "SET", rows: [], rowCount: 0 };
    }
    if (normalized === "COMMIT") {
      return { command: "COMMIT", rows: [], rowCount: 0 };
    }
    if (normalized === "ROLLBACK") {
      return { command: "ROLLBACK", rows: [], rowCount: 0 };
    }
    if (normalized.includes("pg_catalog.set_config('lock_timeout'")) {
      return {
        command: "SELECT",
        rows: [
          {
            lock_timeout: String(values?.[0] ?? ""),
            statement_timeout: String(values?.[1] ?? "")
          }
        ],
        rowCount: 1
      };
    }
    if (normalized.includes("pg_catalog.current_database()")) {
      return {
        command: "SELECT",
        rows: [{ database_name: databaseName, current_user: currentUser, backend_pid: backendPid }],
        rowCount: 1
      };
    }
    if (normalized.includes("pg_catalog.pg_advisory_xact_lock")) {
      return { command: "SELECT", rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
    }
    if (normalized.includes("FROM pg_catalog.pg_namespace")) {
      if (!schemaExists) {
        return { command: "SELECT", rows: [], rowCount: 0 };
      }
      return {
        command: "SELECT",
        rows: [{ oid: 16384, owner_name: schemaOwner, public_has_priv: schemaPublicHasPriv }],
        rowCount: 1
      };
    }
    if (normalized.startsWith("CREATE SCHEMA")) {
      schemaExists = true;
      schemaPublicHasPriv = true;
      return { command: "CREATE", rows: [], rowCount: 0 };
    }
    if (normalized.startsWith("REVOKE ALL ON SCHEMA")) {
      if (!schemaPublicPrivPersists) {
        schemaPublicHasPriv = false;
      }
      return { command: "REVOKE", rows: [], rowCount: 0 };
    }
    if (normalized.startsWith("REVOKE ALL ON TABLE")) {
      if (!historyPublicPrivPersists) {
        historyPublicHasPriv = false;
      }
      return { command: "REVOKE", rows: [], rowCount: 0 };
    }
    if (normalized.includes("COUNT(*)::text AS rel_count")) {
      return { command: "SELECT", rows: [{ rel_count: nonHistoryTableCount }], rowCount: 1 };
    }
    if (normalized.includes("FROM pg_catalog.pg_class")) {
      if (!historyExists) {
        return { command: "SELECT", rows: [], rowCount: 0 };
      }
      return {
        command: "SELECT",
        rows: [
          {
            oid: 16385,
            relkind: historyRelkind,
            owner_name: historyOwner,
            public_has_priv: historyPublicHasPriv,
            non_owner_has_write: historyNonOwnerHasWrite,
            public_column_grant: sql.includes("a.attacl") && (options.historyPublicColumnGrant ?? false),
            non_owner_column_write: sql.includes("a.attacl") && (options.historyNonOwnerColumnWrite ?? false)
          }
        ],
        rowCount: 1
      };
    }
    if (normalized.includes("FROM pg_catalog.pg_attribute")) {
      return { command: "SELECT", rows: historyColumns, rowCount: historyColumns.length };
    }
    if (normalized.startsWith("CREATE TABLE") && normalized.includes(MIGRATION_HISTORY_TABLE)) {
      historyExists = true;
      historyPublicHasPriv = true;
      return { command: "CREATE", rows: [], rowCount: 0 };
    }
    if (
      normalized.includes("FROM ") &&
      normalized.includes(MIGRATION_HISTORY_TABLE) &&
      normalized.startsWith("SELECT")
    ) {
      return { command: "SELECT", rows: appliedRows, rowCount: appliedRows.length };
    }
    if (normalized.startsWith("INSERT INTO") && normalized.includes(MIGRATION_HISTORY_TABLE)) {
      return {
        command: "INSERT",
        rows: [
          {
            version: values?.[0],
            name: values?.[1],
            checksum: values?.[2],
            applied_at: new Date("2026-12-18T12:00:00.000Z")
          }
        ],
        rowCount: 1
      };
    }
    if (normalized === "SELECT clock_timestamp() AS now") {
      return { command: "SELECT", rows: [{ now: new Date("2026-12-18T12:00:00.000Z") }], rowCount: 1 };
    }
    return { command: "SELECT", rows: [], rowCount: 0 };
  });
}

describe("infra/database/migrations unit suite (RQXP-1C.2 · Correction 02)", () => {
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

  describe("lock.ts — deterministic signed 64-bit advisory lock key", () => {
    test("derives fixed positive and negative signed 64-bit vectors preserving all bits", () => {
      const negativeKey = deriveMigrationLockKey("rooqx_pay", "rooqx_pay");
      expect(negativeKey).toBe(-7898214462368669922n);
      expect(negativeKey < 0n).toBe(true);
      expect(negativeKey >= MIN_PG_BIGINT && negativeKey <= MAX_PG_BIGINT).toBe(true);
      expect(-negativeKey > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);

      const positiveKey = deriveMigrationLockKey("payments_prod", "billing_v1");
      expect(positiveKey).toBe(7922183307929998988n);
      expect(positiveKey > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
      expect(positiveKey <= MAX_PG_BIGINT).toBe(true);

      expect(deriveMigrationLockKey("rooqx_pay", "rooqx_pay")).toBe(negativeKey);
    });

    test("avoids delimiter collisions via unambiguous length-prefixed encoding", () => {
      expect(deriveMigrationLockKey("ab", "c_d")).not.toBe(deriveMigrationLockKey("ab_c", "d"));
      expect(deriveMigrationLockKey("app_a", "schema_b")).not.toBe(
        deriveMigrationLockKey("app_a", "schema_c")
      );
    });

    test("validates schema and database name before deriving lock key", () => {
      for (const badSchema of [
        "public",
        "information_schema",
        "pg_catalog",
        "pg_temp_1",
        "BadCase",
        "1bad",
        ""
      ]) {
        expect(() => deriveMigrationLockKey("payments_db", badSchema)).toThrowError(RooqxError);
      }
      for (const badDb of ["", "db\u0000name", "db\nname", "a".repeat(64)]) {
        expect(() => deriveMigrationLockKey(badDb, "rooqx_pay")).toThrowError(RooqxError);
      }
    });
  });

  describe("authority & schema validation — TLS, quoting, separation, and redaction", () => {
    test("enforces merged schema validation, quotes identifiers, and requires verified TLS for remote URLs", async () => {
      expect(quotePgIdentifier("billing_v1")).toBe('"billing_v1"');

      expect(() =>
        createMigrationAuthority({
          connectionUrl: "postgres://migrator:secret-pass@db.example.invalid:5432/payments_db"
        })
      ).toThrowError(RooqxError);
      expect(() =>
        createMigrationAuthority({
          connectionUrl:
            "postgres://migrator:secret-pass@db.example.invalid:5432/payments_db?sslmode=disable"
        })
      ).toThrowError(RooqxError);

      expect(() =>
        createMigrationAuthority({
          connectionUrl:
            "postgres://migrator:secret-pass@db.example.invalid:5432/payments_db?sslmode=verify-full",
          schema: "public"
        })
      ).toThrowError(RooqxError);

      let capturedPoolConfig: OwnedPgPoolConfig | undefined;
      const authority = createMigrationAuthority({
        connectionUrl:
          "postgres://migrator:ultra-secret-owner-pw@db.example.invalid:5433/payments_db?sslmode=verify-full",
        schema: "billing_v1",
        expectedOwner: "migrator",
        poolFactory(config) {
          capturedPoolConfig = config;
          return createStatefulMigrationPool({
            databaseName: "payments_db",
            currentUser: "migrator"
          }).pool;
        }
      });

      expect(authority.schema).toBe("billing_v1");
      expect(authority.quotedSchema).toBe('"billing_v1"');
      expect(authority.owned).toBe(true);
      expect(capturedPoolConfig).toMatchObject({
        host: "db.example.invalid",
        port: 5433,
        database: "payments_db",
        user: "migrator",
        ssl: { rejectUnauthorized: true },
        max: 1
      });

      const serialized = JSON.stringify(authority);
      const stringified = String(authority);
      const inspected = util.inspect(authority);
      for (const output of [serialized, stringified, inspected]) {
        expect(output).not.toContain("ultra-secret-owner-pw");
        expect(output).not.toContain("migrator");
      }

      await authority.close();
      expect(authority.isClosed()).toBe(true);
    });

    test("rejects forged authorities, proxies, runtime DatabaseClient handles, and closed authorities", async () => {
      const runtimeConfig = parseConfig({
        environment: "test",
        deployment: "local",
        database: "postgres://runtime_user:runtime-pass@127.0.0.1:5432/payments_db"
      });
      const runtimeClient = createDatabaseClientFromConfig(runtimeConfig);

      const m1 = defineMigration({
        version: 1,
        name: "001_init",
        steps: ['CREATE TABLE {{schema}}."t" (id uuid PRIMARY KEY)']
      });

      await expect(
        runMigrations({
          authority: runtimeClient as unknown as MigrationAuthority,
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      await expect(
        runMigrations({
          authority: {
            schema: "rooqx_pay",
            quotedSchema: '"rooqx_pay"',
            owned: false,
            isClosed: () => false,
            close: async () => {},
            toJSON: () => "",
            toString: () => "",
            valueOf: () => ""
          },
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      await expect(
        runMigrations({
          authority: new Proxy({}, {}) as unknown as MigrationAuthority,
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      const fake = createStatefulMigrationPool();
      const authority = createMigrationAuthority({ pool: fake.pool });
      await authority.close();
      await expect(runMigrations({ authority, migrations: [m1] })).rejects.toThrowError(RooqxError);

      await runtimeClient.close();
    });
  });

  describe("history.ts — C1 SQL boundary & C2 exact executable checksums", () => {
    test("C1: rejects all transaction-control statements (including END AND [NO] CHAIN) and unclosed quotes/comments while keeping PL/pgSQL bodies valid", () => {
      for (const badSql of [
        "BEGIN; CREATE TABLE t (id int);",
        "COMMIT;",
        "COMMIT AND CHAIN;",
        "COMMIT AND NO CHAIN;",
        "END;",
        "END AND CHAIN;",
        "END AND NO CHAIN;",
        "END WORK AND CHAIN;",
        "ROLLBACK;",
        "ROLLBACK AND CHAIN;",
        "ABORT AND CHAIN;",
        "START TRANSACTION;",
        "SAVEPOINT sp1;",
        "RELEASE SAVEPOINT sp1;",
        "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
        "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;",
        "VACUUM FULL;",
        "CREATE INDEX CONCURRENTLY idx_x ON t(id);",
        "CREATE UNIQUE INDEX CONCURRENTLY idx_ux ON t(id);",
        "DROP INDEX CONCURRENTLY idx_x;",
        "REINDEX TABLE CONCURRENTLY t;",
        "REINDEX (VERBOSE) TABLE CONCURRENTLY t;",
        "CREATE DATABASE other_db;",
        "ALTER SYSTEM SET work_mem = '64MB';"
      ]) {
        let caught: unknown;
        try {
          assertTransactionalMigrationSql(badSql);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(RooqxError);
        expect(toSafeError(caught).code).toBe("UNSUPPORTED_CAPABILITY");

        // Both plain string and { sql, parameters } step forms reject before any dispatch.
        expect(() =>
          defineMigration({ version: 1, name: "001_bad", steps: [badSql] })
        ).toThrowError(RooqxError);
        expect(() =>
          defineMigration({
            version: 1,
            name: "001_bad_param",
            steps: [{ sql: badSql, parameters: () => [] }]
          })
        ).toThrowError(RooqxError);
      }

      // Unclosed comment/string/identifier/dollar-quote must fail closed.
      for (const unclosed of [
        "/* unclosed comment",
        "SELECT 'unclosed",
        'CREATE TABLE "unclosed (id int)',
        "CREATE FUNCTION f() RETURNS void AS $$ BEGIN NULL;"
      ]) {
        let caught: unknown;
        try {
          assertTransactionalMigrationSql(unclosed);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(RooqxError);
        expect(toSafeError(caught).code).toBe("VALIDATION_ERROR");
      }

      // Valid PL/pgSQL trigger functions containing internal BEGIN ... END remain allowed.
      expect(() =>
        assertTransactionalMigrationSql(`
          -- Protect append-only history
          CREATE OR REPLACE FUNCTION "rooqx_pay".protect_history()
          RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'immutable';
          END;
          $$;
        `)
      ).not.toThrow();
    });

    test.each([["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"]] as const)(
      "C1a: rejects transaction boundary after %s comment before checkout in both step forms",
      async (_label, newline) => {
        const sql = `SELECT 1; -- ordinary comment${newline}END AND CHAIN;`;
        for (const step of [sql, { sql, parameters: () => [] }]) {
          const fake = createStatefulMigrationPool();
          const authority = createMigrationAuthority({ pool: fake.pool });
          await expect(async () => {
            const migration = defineMigration({ version: 1, name: "001_bad", steps: [step] });
            await runMigrations({ authority, migrations: [migration] });
          }).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
          expect(fake.getConnectCount()).toBe(0);
          expect(fake.queries).toEqual([]);
        }
      }
    );

    test.each([
      "PREPARE TRANSACTION 'fixture_009'",
      "PREPARE TRANSACTION'fixture_009'",
      "/* leading */ pRePaRe TrAnSaCtIoN'fixture_009'",
      "-- leading\r\nPREPARE TRANSACTION 'fixture_009'",
      "PREPARE prepared_fixture AS SELECT 1"
    ])("C1c: rejects %s before checkout in both step forms", async (sql) => {
      for (const step of [sql, { sql, parameters: () => [] }]) {
        const fake = createStatefulMigrationPool();
        const authority = createMigrationAuthority({ pool: fake.pool });
        await expect(async () => {
          const migration = defineMigration({ version: 1, name: "001_prepare", steps: [step] });
          await runMigrations({ authority, migrations: [migration] });
        }).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
        expect(fake.getConnectCount()).toBe(0);
        expect(fake.queries).toEqual([]);
      }
    });

    test.each([
      "SET search_path = public",
      "SET SESSION search_path = public",
      "RESET search_path",
      "RESET ALL",
      'SET"search_path" = public',
      'RESET"search_path"',
      "/* leading */ sEt SeSsIoN search_path TO public"
    ])("C1d: rejects %s before checkout in both step forms", async (sql) => {
      for (const step of [sql, { sql, parameters: () => [] }]) {
        const fake = createStatefulMigrationPool();
        const authority = createMigrationAuthority({ pool: fake.pool });
        await expect(async () => {
          const migration = defineMigration({ version: 1, name: "001_session", steps: [step] });
          await runMigrations({ authority, migrations: [migration] });
        }).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
        expect(fake.getConnectCount()).toBe(0);
        expect(fake.queries).toEqual([]);
      }
    });

    test("C1c/C1d: preserves quoted data, identifiers, function bodies and local SET", async () => {
      const steps = [
        "SELECT 'PREPARE TRANSACTION' AS \"RESET\"",
        "CREATE FUNCTION f() RETURNS text LANGUAGE plpgsql AS $$ BEGIN RETURN 'SET SESSION'; END; $$;",
        "SET LOCAL search_path = public",
        { sql: "SET LOCAL search_path TO pg_catalog", parameters: () => [] }
      ];
      const fake = createStatefulMigrationPool();
      const migration = defineMigration({ version: 1, name: "001_local", steps });
      expect((await runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [migration]
      })).status).toBe("applied");
      for (const step of steps) {
        const sql = typeof step === "string" ? step : step.sql;
        expect(fake.queries.some(q => q.text === sql)).toBe(true);
      }
    });

    test("C1a: does not mistake dollar signs inside unquoted identifiers for quoted bodies", () => {
      expect(() => assertTransactionalMigrationSql(
        "SELECT 1 AS alias$tag$; END AND CHAIN; SELECT 2 AS alias$tag$;"
      )).toThrowError(RooqxError);
      expect(() => assertTransactionalMigrationSql("SELECT 1 AS alias$tag$;")).not.toThrow();
    });

    test("C1a: enforces a single statement but permits escape-string quoted delimiters", () => {
      expect(() => assertTransactionalMigrationSql("SELECT 1; SELECT 2;")).toThrowError(RooqxError);
      expect(() => assertTransactionalMigrationSql(String.raw`SELECT E'a\'b; END AND CHAIN';`))
        .not.toThrow();
      expect(() => assertTransactionalMigrationSql(String.raw`SELECT 'a\';`))
        .toThrowError(RooqxError);
    });

    test("C1a: allows comments ending in CR, quoted delimiters and dollar bodies without rewriting bytes", async () => {
      const checksums = new Set<string>();
      const sql = "SELECT 'a; END AND CHAIN\r', $body$; END;$body$; -- ending\r";
      for (const end of ["\n", "\r\n", "\r"]) {
        const text = `-- leading${end}${sql}`;
        expect(() => assertTransactionalMigrationSql(text)).not.toThrow();
        const migration = defineMigration({ version: 1, name: "001_valid", steps: [text] });
        checksums.add(migration.checksum);
        expect(migration.checksum)
          .toBe(computeMigrationChecksum({ version: 1, name: "001_valid", steps: [text] }));
        const fake = createStatefulMigrationPool();
        expect((await runMigrations({
          authority: createMigrationAuthority({ pool: fake.pool }), migrations: [migration]
        })).status).toBe("applied");
        expect(fake.queries.some(q => q.text === text)).toBe(true);
      }
      expect(checksums.size).toBe(3);
    });

    test("C2: hashes exact UTF-8 step SQL bytes (CRLF != LF), detects changed executable SQL with same description, and keeps schema/seed parameters stable", () => {
      const lfSql = "SELECT 'line1\nline2'";
      const crlfSql = "SELECT 'line1\r\nline2'";

      const mLf = defineMigration({ version: 1, name: "001_ml", steps: [lfSql] });
      const mCrlf = defineMigration({ version: 1, name: "001_ml", steps: [crlfSql] });
      expect(mLf.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(mCrlf.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(mLf.checksum).not.toBe(mCrlf.checksum);
      expect(
        computeMigrationChecksum({ version: 1, name: "001_ml", steps: [lfSql] })
      ).toBe(mLf.checksum);

      // Same version, name, and description with different executable SQL must yield different checksums.
      const mSelect1 = defineMigration({
        version: 1,
        name: "001_exec",
        description: "same descriptive text",
        steps: ["SELECT 1"]
      });
      const mSelect2 = defineMigration({
        version: 1,
        name: "001_exec",
        description: "same descriptive text",
        steps: ["SELECT 2"]
      });
      expect(mSelect1.checksum).not.toBe(mSelect2.checksum);

      // Schema placeholder + runtime parameter builder preserve identical checksum across installs.
      const mParamA = defineMigration({
        version: 1,
        name: "001_seed",
        steps: [
          'CREATE TABLE {{schema}}."projects" (id uuid PRIMARY KEY)',
          {
            sql: 'INSERT INTO {{schema}}."projects" (id) VALUES ($1::uuid)',
            parameters: () => ["01950000-0000-7000-8000-000000000001"]
          }
        ]
      });
      const mParamB = defineMigration({
        version: 1,
        name: "001_seed",
        steps: [
          'CREATE TABLE {{schema}}."projects" (id uuid PRIMARY KEY)',
          {
            sql: 'INSERT INTO {{schema}}."projects" (id) VALUES ($1::uuid)',
            parameters: () => ["01950000-0000-7000-8000-000000000002"]
          }
        ]
      });
      expect(mParamA.checksum).toBe(mParamB.checksum);
    });

    test("rejects arbitrary caller objects, gaps, duplicates, and out-of-order sequences", () => {
      const forged = {
        version: 1,
        name: "001_init",
        checksum: "a".repeat(64),
        steps: ["DROP SCHEMA public CASCADE"]
      } as unknown as MigrationDefinition;
      expect(() => validateMigrationSequence([forged])).toThrowError(RooqxError);

      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["SELECT 1"] });
      const m2 = defineMigration({ version: 2, name: "002_next", steps: ["SELECT 2"] });
      const m3 = defineMigration({ version: 3, name: "003_gap", steps: ["SELECT 3"] });
      const m1Dup = defineMigration({ version: 1, name: "001_dup", steps: ["SELECT 1"] });
      const m2SameName = defineMigration({ version: 2, name: "001_init", steps: ["SELECT 2"] });

      expect(() => validateMigrationSequence([])).toThrowError(RooqxError);
      expect(() => validateMigrationSequence([m2])).toThrowError(RooqxError);
      expect(() => validateMigrationSequence([m1, m3])).toThrowError(RooqxError);
      expect(() => validateMigrationSequence([m2, m1])).toThrowError(RooqxError);
      expect(() => validateMigrationSequence([m1, m1Dup])).toThrowError(RooqxError);
      expect(() => validateMigrationSequence([m1, m2SameName])).toThrowError(RooqxError);
    });
  });

  describe("runner.ts — pinned execution, C1–C5 invariants, and outcome safety", () => {
    test("pins one connection, executes narrow guarded context with zero db exposure, and follows exact protocol order", async () => {
      const fake = createStatefulMigrationPool({
        databaseName: "payments_db",
        currentUser: "rooqx_migrator",
        backendPid: 9101,
        schemaExists: false,
        historyExists: false
      });

      const authority = createMigrationAuthority({
        pool: fake.pool,
        schema: "billing_v1",
        expectedDatabaseName: "payments_db",
        expectedOwner: "rooqx_migrator"
      });

      let capturedCtx: MigrationStepContext | undefined;

      const m1 = defineMigration({
        version: 1,
        name: "001_init",
        steps: [
          'CREATE TABLE {{schema}}."projects" (id uuid PRIMARY KEY)',
          {
            sql: 'INSERT INTO {{schema}}."projects" (id) VALUES ($1)',
            async parameters(ctx) {
              capturedCtx = ctx;
              expect(ctx.schema).toBe("billing_v1");
              expect(ctx.quotedSchema).toBe('"billing_v1"');
              expect(ctx.currentUser).toBe("rooqx_migrator");
              expect(ctx.backendPid).toBe(9101);
              expect("db" in (ctx as unknown as Record<string, unknown>)).toBe(false);
              expect("execute" in (ctx as unknown as Record<string, unknown>)).toBe(false);
              expect(await ctx.readBackendPid()).toBe(9101);
              expect(await ctx.readClockTimestamp()).toBeInstanceOf(Date);
              return ["01950000-0000-7000-8000-000000000001"];
            }
          }
        ]
      });

      const result = await runMigrations({
        authority,
        migrations: [m1],
        operationId: "install-001"
      });

      expect(fake.getConnectCount()).toBe(1);
      expect(fake.releaseCalls).toEqual([undefined]);
      expect(result.status).toBe("applied");
      if (result.status !== "applied") throw new Error("Expected applied");

      expect(result.schema).toBe("billing_v1");
      expect(result.databaseName).toBe("payments_db");
      expect(result.lockKey).toBe(deriveMigrationLockKey("payments_db", "billing_v1"));
      expect(result.backendPid).toBe(9101);
      expect(result.operationId).toBe("install-001");
      expect(result.cleanupFailed).toBe(false);
      expect(result.applied).toHaveLength(1);
      expect(result.applied[0]?.checksum).toBe(m1.checksum);

      // Retained context handles fail closed after step finishes (C1).
      expect(capturedCtx).toBeDefined();
      await expect(capturedCtx!.readClockTimestamp()).rejects.toThrowError(RooqxError);
      await expect(capturedCtx!.readBackendPid()).rejects.toThrowError(RooqxError);

      const sqlSequence = fake.queries.map((q) => q.text.replace(/\s+/g, " ").trim());
      const beginIdx = sqlSequence.findIndex((s) => s === "BEGIN ISOLATION LEVEL READ COMMITTED");
      const searchPathIdx = sqlSequence.findIndex((s) =>
        s.startsWith('SET LOCAL search_path = pg_catalog, "billing_v1"')
      );
      const timeoutIdx = sqlSequence.findIndex((s) => s.includes("pg_catalog.set_config('lock_timeout'"));
      const identityIdx = sqlSequence.findIndex((s) => s.includes("pg_catalog.current_database()"));
      const lockIdx = sqlSequence.findIndex((s) => s.includes("pg_catalog.pg_advisory_xact_lock"));
      const nsCheckIdx = sqlSequence.findIndex((s) => s.includes("FROM pg_catalog.pg_namespace"));
      const createSchemaIdx = sqlSequence.findIndex((s) => s.startsWith('CREATE SCHEMA "billing_v1"'));
      const historyCheckIdx = sqlSequence.findIndex((s) => s.includes("FROM pg_catalog.pg_class"));
      const createHistoryIdx = sqlSequence.findIndex((s) =>
        s.includes(`CREATE TABLE "billing_v1"."${MIGRATION_HISTORY_TABLE}"`)
      );
      const readHistoryIdx = sqlSequence.findIndex((s) =>
        s.startsWith(
          `SELECT version, name, checksum, applied_at FROM "billing_v1"."${MIGRATION_HISTORY_TABLE}"`
        )
      );
      const ddlIdx = sqlSequence.findIndex((s) =>
        s.startsWith('CREATE TABLE "billing_v1"."projects"')
      );
      const insertHistoryIdx = sqlSequence.findIndex((s) =>
        s.startsWith(`INSERT INTO "billing_v1"."${MIGRATION_HISTORY_TABLE}"`)
      );
      const commitIdx = sqlSequence.findIndex((s) => s === "COMMIT");

      expect(beginIdx).toBe(0);
      expect(searchPathIdx).toBe(1);
      expect(timeoutIdx).toBe(2);
      expect(identityIdx).toBe(3);
      expect(lockIdx).toBe(4);
      expect(sqlSequence.some((s) => s.includes("pg_advisory_lock("))).toBe(false);
      expect(fake.queries[timeoutIdx]?.values).toEqual([
        `${DEFAULT_LOCK_TIMEOUT_MS}ms`,
        `${DEFAULT_STATEMENT_TIMEOUT_MS}ms`
      ]);
      expect(fake.queries[lockIdx]?.values).toEqual([result.lockKey.toString()]);
      expect(lockIdx).toBeLessThan(nsCheckIdx);
      expect(nsCheckIdx).toBeLessThan(createSchemaIdx);
      expect(createSchemaIdx).toBeLessThan(historyCheckIdx);
      expect(historyCheckIdx).toBeLessThan(createHistoryIdx);
      expect(createHistoryIdx).toBeLessThan(readHistoryIdx);
      expect(readHistoryIdx).toBeLessThan(ddlIdx);
      expect(ddlIdx).toBeLessThan(insertHistoryIdx);
      expect(insertHistoryIdx).toBeLessThan(commitIdx);
    });

    test("C1b: expires each builder's readers before a later builder and restores search_path between steps", async () => {
      const fake = createStatefulMigrationPool();
      let first: MigrationStepContext | undefined;
      let second: MigrationStepContext | undefined;
      let stalePid: unknown;
      let staleClock: unknown;
      let staleDispatches = -1;
      let resetBeforeSecond = false;
      const migration = defineMigration({
        version: 1,
        name: "001_context",
        steps: [
          {
            sql: "SELECT pg_catalog.set_config('search_path', 'public', true)",
            async parameters(ctx) {
              first = ctx;
              expect(await ctx.readBackendPid()).toBe(4242);
              return [];
            }
          },
          {
            sql: "SELECT $1",
            async parameters(ctx) {
              second = ctx;
              resetBeforeSecond = fake.queries.at(-1)?.text ===
                'SET LOCAL search_path = pg_catalog, "rooqx_pay"';
              const before = fake.queries.length;
              stalePid = await first!.readBackendPid().catch((err: unknown) => err);
              staleClock = await first!.readClockTimestamp().catch((err: unknown) => err);
              staleDispatches = fake.queries.length - before;
              expect(await ctx.readBackendPid()).toBe(4242);
              expect(await ctx.readClockTimestamp()).toBeInstanceOf(Date);
              return [1];
            }
          }
        ]
      });
      expect((await runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [migration]
      })).status).toBe("applied");
      expect(stalePid).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(staleClock).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(staleDispatches).toBe(0);
      expect(first).not.toBe(second);
      expect(resetBeforeSecond).toBe(true);
      const completedQueries = fake.queries.length;
      for (const ctx of [first!, second!]) {
        await expect(ctx.readBackendPid()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
        await expect(ctx.readClockTimestamp()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      }
      expect(fake.queries).toHaveLength(completedQueries);
    });

    test("C1b: closes a synchronous builder before its queued microtask can reuse readers", async () => {
      const fake = createStatefulMigrationPool();
      let lateRead: Promise<unknown> | undefined;
      let dispatched = -1;
      const migration = defineMigration({
        version: 1,
        name: "001_sync_builder",
        steps: [{
          sql: "SELECT $1",
          parameters(ctx) {
            queueMicrotask(() => {
              const before = fake.queries.length;
              lateRead = ctx.readBackendPid().catch((err: unknown) => err);
              dispatched = fake.queries.length - before;
            });
            return [1];
          }
        }]
      });
      expect((await runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [migration]
      })).status).toBe("applied");
      expect(await lateRead).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(dispatched).toBe(0);
    });

    test("C1b: expires readers on builder rejection and rolls back without executing its SQL", async () => {
      const fake = createStatefulMigrationPool();
      let retained: MigrationStepContext | undefined;
      const migration = defineMigration({
        version: 1,
        name: "001_failed_builder",
        steps: [{
          sql: "SELECT $1",
          async parameters(ctx) {
            retained = ctx;
            expect(await ctx.readBackendPid()).toBe(4242);
            throw new RooqxError("VALIDATION_ERROR");
          }
        }]
      });
      await expect(runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [migration]
      })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(fake.queries.some(q => q.text === "SELECT $1")).toBe(false);
      expect(fake.queries.at(-1)?.text).toBe("ROLLBACK");
      const before = fake.queries.length;
      await expect(retained!.readBackendPid()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      await expect(retained!.readClockTimestamp()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(fake.queries).toHaveLength(before);
    });

    test("C3: rejects mismatched version, name, or checksum returned by history INSERT RETURNING before committing or advancing", async () => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["CREATE TABLE t1 (id int)"] });
      const m2 = defineMigration({ version: 2, name: "002_next", steps: ["CREATE TABLE t2 (id int)"] });

      const mismatchCases: Array<{
        label: string;
        row: (values: readonly unknown[] | undefined) => Record<string, unknown>;
      }> = [
        {
          label: "wrong version",
          row: (values) => ({
            version: 99,
            name: values?.[1],
            checksum: values?.[2],
            applied_at: new Date("2026-12-18T12:00:00.000Z")
          })
        },
        {
          label: "wrong name",
          row: (values) => ({
            version: values?.[0],
            name: "001_tampered",
            checksum: values?.[2],
            applied_at: new Date("2026-12-18T12:00:00.000Z")
          })
        },
        {
          label: "wrong checksum",
          row: (values) => ({
            version: values?.[0],
            name: values?.[1],
            checksum: "f".repeat(64),
            applied_at: new Date("2026-12-18T12:00:00.000Z")
          })
        }
      ];

      for (const testCase of mismatchCases) {
        const fake = createStatefulMigrationPool({
          failOnQuery(sql, values) {
            if (sql.includes("INSERT INTO") && sql.includes(MIGRATION_HISTORY_TABLE)) {
              return {
                command: "INSERT",
                rows: [testCase.row(values)],
                rowCount: 1
              };
            }
            return undefined;
          }
        });

        let caught: unknown;
        try {
          await runMigrations({
            authority: createMigrationAuthority({ pool: fake.pool }),
            migrations: [m1, m2]
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, testCase.label).toBeInstanceOf(RooqxError);
        expect(toSafeError(caught).code, testCase.label).toBe("INTERNAL_ERROR");
        expect(fake.queries.some((q) => q.text.includes("CREATE TABLE t2")), testCase.label).toBe(
          false
        );
        expect(fake.queries.some((q) => q.text === "ROLLBACK"), testCase.label).toBe(true);
        expect(fake.queries.some((q) => q.text === "COMMIT"), testCase.label).toBe(false);
      }

      // Passing control commits cleanly.
      const okPool = createStatefulMigrationPool();
      const okRes = await runMigrations({
        authority: createMigrationAuthority({ pool: okPool.pool }),
        migrations: [m1, m2]
      });
      expect(okRes.status).toBe("applied");
      if (okRes.status !== "applied") throw new Error("Expected applied");
      expect(okRes.applied.map((r) => r.checksum)).toEqual([m1.checksum, m2.checksum]);
    });

    test("C4: fails conservatively with sanitized INTERNAL_ERROR for 55P03, 42501, 42883, and 57014 on advisory lock instead of mislabeling lock_timeout", async () => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["SELECT 1"] });

      for (const sqlState of ["55P03", "42501", "42883", "57014"]) {
        const fake = createStatefulMigrationPool({
          failOnQuery(sql) {
            if (sql.includes("pg_advisory_xact_lock")) {
              return makePgError(sqlState, `sensitive driver message ${sqlState}`);
            }
            return undefined;
          }
        });

        let caught: unknown;
        try {
          await runMigrations({
            authority: createMigrationAuthority({ pool: fake.pool }),
            migrations: [m1],
            lockTimeoutMs: 250,
            statementTimeoutMs: 500
          });
        } catch (err) {
          caught = err;
        }

        expect(caught, sqlState).toBeInstanceOf(RooqxError);
        expect(canRetrySameOperation(caught), sqlState).toBe(false);
        const safe = toSafeError(caught);
        expect(safe.code, sqlState).toBe("INTERNAL_ERROR");
        expect(safe.message, sqlState).not.toContain(sqlState);
        expect(safe.message, sqlState).not.toContain("sensitive driver message");
        expect(fake.queries.some((q) => q.text === "ROLLBACK"), sqlState).toBe(true);
        expect(fake.releaseCalls, sqlState).toEqual([undefined]);
      }
    });

    test("C5: verifies and repairs stale PUBLIC schema/history grants on reuse and fails closed on non-owner write grants", async () => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["CREATE TABLE t1 (id int)"] });

      // 1. Stale PUBLIC grants on existing schema and history table are repaired transactionally under lock.
      const repairPool = createStatefulMigrationPool({
        schemaExists: true,
        schemaPublicHasPriv: true,
        historyExists: true,
        historyPublicHasPriv: true
      });
      const repaired = await runMigrations({
        authority: createMigrationAuthority({ pool: repairPool.pool }),
        migrations: [m1]
      });
      expect(repaired.status).toBe("applied");
      expect(
        repairPool.queries.some((q) => q.text.startsWith('REVOKE ALL ON SCHEMA "rooqx_pay" FROM PUBLIC'))
      ).toBe(true);
      expect(
        repairPool.queries.some((q) =>
          q.text.startsWith(`REVOKE ALL ON TABLE "rooqx_pay"."${MIGRATION_HISTORY_TABLE}" FROM PUBLIC`)
        )
      ).toBe(true);

      // 2. Persistent PUBLIC schema grant fails closed before running migrations.
      const stuckSchemaPrivPool = createStatefulMigrationPool({
        schemaExists: true,
        schemaPublicHasPriv: true,
        schemaPublicPrivPersists: true
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: stuckSchemaPrivPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);
      expect(stuckSchemaPrivPool.queries.some((q) => q.text.includes("CREATE TABLE t1"))).toBe(false);

      // 3. Persistent PUBLIC history table grant fails closed before running migrations.
      const stuckTablePrivPool = createStatefulMigrationPool({
        schemaExists: true,
        historyExists: true,
        historyPublicHasPriv: true,
        historyPublicPrivPersists: true
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: stuckTablePrivPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);
      expect(stuckTablePrivPool.queries.some((q) => q.text.includes("CREATE TABLE t1"))).toBe(false);

      // 4. Explicit non-owner write privilege on history fails closed before running migrations.
      const nonOwnerWritePool = createStatefulMigrationPool({
        schemaExists: true,
        historyExists: true,
        historyNonOwnerHasWrite: true
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: nonOwnerWritePool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);
      expect(nonOwnerWritePool.queries.some((q) => q.text.includes("CREATE TABLE t1"))).toBe(false);
    });

    test.each([
      [true, "PUBLIC", { historyPublicColumnGrant: true }],
      [true, "direct", { historyNonOwnerColumnWrite: true }],
      [false, "PUBLIC", { historyPublicColumnGrant: true }],
      [false, "direct", { historyNonOwnerColumnWrite: true }],
      [true, "direct after table repair", { historyNonOwnerColumnWrite: true, historyPublicHasPriv: true }]
    ] as const)("C5a: rejects column ACL drift (existing history: %s, %s)", async (historyExists, _kind, drift) => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["SELECT 1"] });
      const m2 = defineMigration({ version: 2, name: "002_next", steps: ["SELECT 2"] });
      const fake = createStatefulMigrationPool({
        historyExists,
        appliedRows: historyExists ? [{
          version: 1, name: m1.name, checksum: m1.checksum, applied_at: new Date("2026-12-18T12:00:00Z")
        }] : [],
        ...drift
      });
      await expect(runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [m1, m2]
      })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(fake.queries.some(q => q.text === "SELECT 1" || q.text === "SELECT 2")).toBe(false);
      expect(fake.queries.some(q => q.text.startsWith("INSERT INTO"))).toBe(false);
      expect(fake.queries.at(-1)?.text).toBe("ROLLBACK");
    });

    test.each([
      ["table write", "GRANT UPDATE ON ALL TABLES IN SCHEMA rooqx_pay TO fixture_role"],
      ["column write", "GRANT UPDATE (checksum) ON rooqx_pay.rqxp_schema_migrations TO fixture_role"],
      ["PUBLIC table", "GRANT SELECT ON rooqx_pay.rqxp_schema_migrations TO PUBLIC"],
      ["PUBLIC column", "GRANT SELECT (checksum) ON rooqx_pay.rqxp_schema_migrations TO PUBLIC"],
      ["PUBLIC schema", "GRANT USAGE ON SCHEMA rooqx_pay TO PUBLIC"],
      ["missing history", "DROP TABLE rooqx_pay.rqxp_schema_migrations"],
      ["replacement history", "ALTER TABLE rooqx_pay.rqxp_schema_migrations RENAME TO old_history"],
      ["missing schema", "DROP SCHEMA rooqx_pay CASCADE"],
      ["replacement schema", "ALTER SCHEMA rooqx_pay RENAME TO old_schema"],
      ["changed owner", "ALTER TABLE rooqx_pay.rqxp_schema_migrations OWNER TO fixture_role"],
      ["changed shape", "ALTER TABLE rooqx_pay.rqxp_schema_migrations ADD COLUMN extra int"]
    ] as const)("C5b: rejects %s after steps, before any history insert", async (kind, sql) => {
      let changed = false;
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["SELECT 1"] });
      const m2 = defineMigration({ version: 2, name: "002_drift", steps: ["CREATE TABLE marker (id int)", sql] });
      const m3 = defineMigration({ version: 3, name: "003_later", steps: ["SELECT 3"] });
      const fake = createStatefulMigrationPool({
        appliedRows: [{ version: 1, name: m1.name, checksum: m1.checksum, applied_at: new Date() }],
        failOnQuery(query) {
          if (query === sql) changed = true;
          if (!changed) return undefined;
          if (query.includes("FROM pg_catalog.pg_namespace")) {
            const rows = kind === "missing schema" ? [] : [{
              oid: kind === "replacement schema" ? 20000 : 16384,
              owner_name: "rooqx_migrator", public_has_priv: kind === "PUBLIC schema"
            }];
            return { command: "SELECT", rows, rowCount: rows.length };
          }
          if (query.includes("FROM pg_catalog.pg_class") && query.includes("a.attacl")) {
            const rows = kind === "missing history" ? [] : [{
              oid: kind === "replacement history" ? 20001 : 16385,
              relkind: "r", owner_name: kind === "changed owner" ? "fixture_role" : "rooqx_migrator",
              public_has_priv: kind === "PUBLIC table", non_owner_has_write: kind === "table write",
              public_column_grant: kind === "PUBLIC column", non_owner_column_write: kind === "column write"
            }];
            return { command: "SELECT", rows, rowCount: rows.length };
          }
          if (kind === "changed shape" && query.includes("FROM pg_catalog.pg_attribute")) {
            return { command: "SELECT", rows: [], rowCount: 0 };
          }
          return undefined;
        }
      });
      await expect(runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [m1, m2, m3]
      })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect(changed).toBe(true);
      expect(fake.queries.some(q => q.text === "SELECT 3")).toBe(false);
      expect(fake.queries.some(q => q.text.startsWith("INSERT INTO"))).toBe(false);
      expect(fake.queries.some(q => q.text.startsWith("REVOKE") || q.text.startsWith("CREATE SCHEMA"))).toBe(false);
      expect(fake.queries.some(q => q.text === "COMMIT")).toBe(false);
      expect(fake.queries.at(-1)?.text).toBe("ROLLBACK");
    });

    test("C5b: verifies once per pending version before recording, not per step or on a no-op", async () => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["SELECT 1", "SELECT 2"] });
      const m2 = defineMigration({ version: 2, name: "002_read", steps: [
        "GRANT SELECT ON rooqx_pay.rqxp_schema_migrations TO fixture_reader"
      ] });
      const fake = createStatefulMigrationPool();
      expect((await runMigrations({
        authority: createMigrationAuthority({ pool: fake.pool }), migrations: [m1, m2]
      })).status).toBe("applied");
      const aclReads = fake.queries.flatMap((q, i) => q.text.includes("AS non_owner_has_write") ? [i] : []);
      const inserts = fake.queries.flatMap((q, i) => q.text.startsWith("INSERT INTO") ? [i] : []);
      expect(aclReads).toHaveLength(3);
      expect(aclReads[1]).toBeGreaterThan(fake.queries.findIndex(q => q.text === "SELECT 2"));
      expect(aclReads[1]).toBeLessThan(inserts[0]!);
      expect(aclReads[2]).toBeGreaterThan(fake.queries.findIndex(q => q.text.startsWith("GRANT SELECT")));
      expect(aclReads[2]).toBeLessThan(inserts[1]!);

      const noOp = createStatefulMigrationPool({ appliedRows: [m1, m2].map(m => ({
        version: m.version, name: m.name, checksum: m.checksum, applied_at: new Date()
      })) });
      expect((await runMigrations({
        authority: createMigrationAuthority({ pool: noOp.pool }), migrations: [m1, m2]
      })).status).toBe("applied");
      expect(noOp.queries.filter(q => q.text.includes("AS non_owner_has_write"))).toHaveLength(1);
      expect(noOp.queries.some(q => q.text.startsWith("INSERT INTO"))).toBe(false);
    });

    test("fails closed on wrong owner, malformed history, checksum drift, and failure after fixture DDL with zero history insert", async () => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["CREATE TABLE t1 (id int)"] });
      const m2 = defineMigration({ version: 2, name: "002_second", steps: ["CREATE TABLE t2 (id int)"] });

      // Wrong schema owner.
      const wrongSchemaOwnerPool = createStatefulMigrationPool({
        currentUser: "rooqx_migrator",
        schemaOwner: "other_user"
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: wrongSchemaOwnerPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      // Wrong history owner.
      const wrongHistoryOwnerPool = createStatefulMigrationPool({
        currentUser: "rooqx_migrator",
        historyOwner: "other_user"
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: wrongHistoryOwnerPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      // View instead of ordinary table.
      const viewHistoryPool = createStatefulMigrationPool({ historyRelkind: "v" });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: viewHistoryPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      // Wrong columns.
      const badColsHistoryPool = createStatefulMigrationPool({
        historyColumns: [
          { attname: "version", data_type: "integer", attnotnull: true, is_single_pk: false },
          { attname: "name", data_type: "text", attnotnull: true, is_single_pk: false }
        ]
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: badColsHistoryPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      // Unmanaged tables when history missing.
      const unmanagedSchemaPool = createStatefulMigrationPool({
        historyExists: false,
        nonHistoryTableCount: "2"
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: unmanagedSchemaPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      // Checksum drift stops before v2.
      const driftedPool = createStatefulMigrationPool({
        appliedRows: [
          {
            version: 1,
            name: "001_init",
            checksum: "f".repeat(64),
            applied_at: new Date("2026-12-18T12:00:00.000Z")
          }
        ]
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: driftedPool.pool }),
          migrations: [m1, m2]
        })
      ).rejects.toThrowError(RooqxError);
      expect(driftedPool.queries.some((q) => q.text.includes("CREATE TABLE t2"))).toBe(false);
      expect(driftedPool.queries.some((q) => q.text === "ROLLBACK")).toBe(true);

      // Unknown history version stops cleanly.
      const unknownHistoryPool = createStatefulMigrationPool({
        appliedRows: [
          {
            version: 1,
            name: "001_init",
            checksum: m1.checksum,
            applied_at: new Date("2026-12-18T12:00:00.000Z")
          },
          {
            version: 2,
            name: "002_unknown",
            checksum: "a".repeat(64),
            applied_at: new Date("2026-12-18T12:01:00.000Z")
          }
        ]
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: unknownHistoryPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);

      // Failure in step 2 after fixture DDL rolls back with zero history insert and no commit.
      const mFailStep2 = defineMigration({
        version: 1,
        name: "001_partial",
        steps: ["CREATE TABLE fixture_ok (id int)", "CREATE TABLE fixture_boom (id int)"]
      });
      const partialFailPool = createStatefulMigrationPool({
        failOnQuery(sql) {
          if (sql.includes("fixture_boom")) {
            return makePgError("42601", "syntax error in step 2");
          }
          return undefined;
        }
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: partialFailPool.pool }),
          migrations: [mFailStep2]
        })
      ).rejects.toThrowError(RooqxError);
      expect(partialFailPool.queries.some((q) => q.text.startsWith("INSERT INTO"))).toBe(false);
      expect(partialFailPool.queries.some((q) => q.text === "COMMIT")).toBe(false);
      expect(partialFailPool.queries.some((q) => q.text === "ROLLBACK")).toBe(true);
    });

    test("is a harmless no-op when all migrations are already applied, validates expectedDatabaseName, discards broken checkouts, and preserves uncertain COMMIT outcomes", async () => {
      const m1 = defineMigration({ version: 1, name: "001_init", steps: ["CREATE TABLE t1 (id int)"] });

      // Harmless repeat.
      const repeatPool = createStatefulMigrationPool({
        appliedRows: [
          {
            version: 1,
            name: "001_init",
            checksum: m1.checksum,
            applied_at: new Date("2026-12-18T10:00:00.000Z")
          }
        ]
      });
      const repeatRes = await runMigrations({
        authority: createMigrationAuthority({ pool: repeatPool.pool }),
        migrations: [m1]
      });
      expect(repeatRes.status).toBe("applied");
      if (repeatRes.status !== "applied") throw new Error("Expected applied");
      expect(repeatRes.applied).toEqual([]);
      expect(repeatRes.alreadyApplied).toHaveLength(1);
      expect(repeatPool.queries.some((q) => q.text.includes("CREATE TABLE t1"))).toBe(false);

      // expectedDatabaseName mismatch stops before acquiring lock.
      const wrongDbPool = createStatefulMigrationPool({ databaseName: "other_db" });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({
            pool: wrongDbPool.pool,
            expectedDatabaseName: "payments_db"
          }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);
      expect(wrongDbPool.queries.some((q) => q.text.includes("pg_advisory_xact_lock"))).toBe(false);

      // Mid-migration connection drop discards checkout without ROLLBACK.
      const dropMidPool = createStatefulMigrationPool({
        failOnQuery(sql) {
          if (sql.includes("CREATE TABLE t1")) {
            return makePgError("57P01", "terminating connection due to administrator command");
          }
          return undefined;
        }
      });
      await expect(
        runMigrations({
          authority: createMigrationAuthority({ pool: dropMidPool.pool }),
          migrations: [m1]
        })
      ).rejects.toThrowError(RooqxError);
      expect(dropMidPool.queries.some((q) => q.text === "ROLLBACK")).toBe(false);
      expect(dropMidPool.releaseCalls).toEqual([true]);

      // Commit-time 40003 returns outcome_unknown without blind retry.
      const dropCommitPool = createStatefulMigrationPool({
        failOnQuery(sql) {
          if (sql === "COMMIT") {
            return makePgError("40003", "statement completion unknown");
          }
          return undefined;
        }
      });
      const uncertain = await runMigrations({
        authority: createMigrationAuthority({ pool: dropCommitPool.pool }),
        migrations: [m1],
        operationId: "op-uncertain"
      });
      expect(uncertain.status).toBe("outcome_unknown");
      if (uncertain.status !== "outcome_unknown") throw new Error("Expected outcome_unknown");
      expect(uncertain.operationId).toBe("op-uncertain");
      expect(canRetrySameOperation(uncertain.error)).toBe(false);
      expect(toSafeError(uncertain.error)).toMatchObject({
        code: "OUTCOME_UNKNOWN",
        outcome: "unknown",
        retryable: false,
        nextAction: "reconcile_operation"
      });
      expect(dropCommitPool.getConnectCount()).toBe(1);
      expect(dropCommitPool.releaseCalls).toEqual([true]);

      // Post-commit release error preserves status: "applied" with cleanupFailed: true.
      const basePool = createStatefulMigrationPool();
      const releaseThrowPool: PgPoolLike = {
        async connect() {
          const client = await basePool.pool.connect();
          return {
            query: client.query.bind(client),
            release() {
              throw new Error("socket close error after COMMIT");
            }
          };
        },
        query: basePool.pool.query.bind(basePool.pool),
        async end() {}
      };
      const appliedWithCleanupErr = await runMigrations({
        authority: createMigrationAuthority({ pool: releaseThrowPool }),
        migrations: [m1]
      });
      expect(appliedWithCleanupErr.status).toBe("applied");
      if (appliedWithCleanupErr.status !== "applied") throw new Error("Expected applied");
      expect(appliedWithCleanupErr.cleanupFailed).toBe(true);
    });
  });
});
