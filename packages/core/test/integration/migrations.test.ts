import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { RooqxError, canRetrySameOperation, toSafeError } from "../../src/foundation/errors";
import {
  MIGRATION_HISTORY_TABLE,
  createMigrationAuthority,
  defineMigration,
  deriveMigrationLockKey,
  runMigrations,
  type MigrationAuthority
} from "../../src/infra/database/migrations/runner";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "./postgres";

const DEFAULT_BARRIER_TIMEOUT_MS = 10_000;

interface BoundedBarrier<T = void> {
  wait(timeoutMs?: number): Promise<T>;
  resolve(value: T): void;
  abort(reason: unknown): void;
}

function createBoundedBarrier<T = void>(
  label: string,
  defaultTimeoutMs = DEFAULT_BARRIER_TIMEOUT_MS
): BoundedBarrier<T> {
  let state:
    | { readonly kind: "pending" }
    | { readonly kind: "resolved"; readonly value: T }
    | { readonly kind: "aborted"; readonly reason: unknown } = { kind: "pending" };

  const waiters = new Set<{
    resolve: (value: T) => void;
    reject: (reason: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  function settleAll(
    action: (waiter: { resolve: (value: T) => void; reject: (reason: unknown) => void }) => void
  ): void {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      action(waiter);
    }
    waiters.clear();
  }

  return {
    wait(timeoutMs = defaultTimeoutMs): Promise<T> {
      if (state.kind === "resolved") {
        return Promise.resolve(state.value);
      }
      if (state.kind === "aborted") {
        return Promise.reject(state.reason);
      }
      return new Promise<T>((resolve, reject) => {
        const waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error(`Bounded barrier "${label}" timed out after ${String(timeoutMs)}ms.`));
          }, timeoutMs)
        };
        waiters.add(waiter);
      });
    },
    resolve(value: T): void {
      if (state.kind !== "pending") {
        return;
      }
      state = { kind: "resolved", value };
      settleAll((w) => w.resolve(value));
    },
    abort(reason: unknown): void {
      if (state.kind !== "pending") {
        return;
      }
      state = { kind: "aborted", reason };
      settleAll((w) => w.reject(reason));
    }
  };
}

function splitAdvisoryLockKey(lockKey: bigint): { readonly classid: string; readonly objid: string } {
  const unsigned = BigInt.asUintN(64, lockKey);
  const classid = ((unsigned >> 32n) & 0xffff_ffffn).toString();
  const objid = (unsigned & 0xffff_ffffn).toString();
  return { classid, objid };
}

async function waitForAdvisoryContention(
  harness: PostgresHarness,
  lockKey: bigint,
  holderPid: number,
  timeoutMs = 10_000
): Promise<{ readonly waiterPid: number; readonly waiterQuery: string }> {
  const { classid, objid } = splitAdvisoryLockKey(lockKey);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const res = await harness.client.query<{
      waiter_pid: number;
      waiter_query: string | null;
      wait_event_type: string | null;
      wait_event: string | null;
    }>(
      `SELECT
        l.pid AS waiter_pid,
        a.query AS waiter_query,
        a.wait_event_type,
        a.wait_event
       FROM pg_catalog.pg_locks l
       INNER JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory'
         AND l.classid = $1::oid
         AND l.objid = $2::oid
         AND l.objsubid = 1
         AND l.granted = false
         AND l.pid <> $3`,
      [classid, objid, holderPid]
    );

    const row = res.rows[0];
    if (row !== undefined && row.wait_event_type === "Lock" && row.wait_event === "advisory") {
      return {
        waiterPid: row.waiter_pid,
        waiterQuery: row.waiter_query ?? ""
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  throw new Error("Timed out waiting for observable advisory lock contention in pg_locks.");
}

async function waitForBackendExit(
  harness: PostgresHarness,
  pid: number,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await harness.client.query<{ pid: number }>(
      "SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid = $1",
      [pid]
    );
    if (res.rows.length === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for backend pid ${String(pid)} to exit.`);
}

let harness: PostgresHarness | undefined;
let databaseName = "";
const authoritiesToClose: MigrationAuthority[] = [];
const poolsToClose: Pool[] = [];

function trackAuthority(authority: MigrationAuthority): MigrationAuthority {
  authoritiesToClose.push(authority);
  return authority;
}

beforeAll(async () => {
  harness = await startPostgres();
  const res = await harness.client.query<{ db: string }>("SELECT current_database() AS db");
  databaseName = res.rows[0]!.db;
});

afterAll(async () => {
  const teardownErrors: unknown[] = [];

  for (const authority of authoritiesToClose) {
    if (!authority.isClosed()) {
      try {
        await authority.close();
      } catch (err) {
        teardownErrors.push(err);
      }
    }
  }
  for (const pool of poolsToClose) {
    if (!pool.ended) {
      try {
        await pool.end();
      } catch (err) {
        teardownErrors.push(err);
      }
    }
  }
  if (harness !== undefined) {
    try {
      await harness.stop();
    } catch (err) {
      teardownErrors.push(err);
    }
  }

  if (teardownErrors.length === 1) {
    throw teardownErrors[0];
  }
  if (teardownErrors.length > 1) {
    throw new AggregateError(teardownErrors, "PostgreSQL migration integration teardown failed.");
  }
});

test("serializes two independent installers on an empty default schema before metadata access, creates one history entry and one seed, and attaches triggers", async () => {
  if (!harness) throw new Error("Harness not started");

  const authA = trackAuthority(createMigrationAuthority({ connectionUrl: harness.databaseUrl }));
  const authB = trackAuthority(createMigrationAuthority({ connectionUrl: harness.databaseUrl }));

  const holderReady = createBoundedBarrier<number>("empty-race:holder-ready");
  const releaseHolder = createBoundedBarrier("empty-race:release-holder");
  const seedId = generateUuidV7();
  let v1Executions = 0;

  const m1 = defineMigration({
    version: 1,
    name: "001_test_fixture",
    steps: [
      `CREATE TABLE {{schema}}."fixture_projects" (
        id uuid PRIMARY KEY,
        slug text UNIQUE NOT NULL CHECK (slug = 'default')
      )`,
      `CREATE TABLE {{schema}}."fixture_events" (
        id uuid PRIMARY KEY,
        note text NOT NULL
      )`,
      `CREATE OR REPLACE FUNCTION {{schema}}.protect_fixture_history()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        RAISE EXCEPTION 'immutable fixture history';
      END;
      $$`,
      `CREATE TRIGGER trg_protect_fixture_events
      BEFORE UPDATE OR DELETE ON {{schema}}."fixture_events"
      FOR EACH ROW EXECUTE FUNCTION {{schema}}.protect_fixture_history()`,
      {
        sql: `INSERT INTO {{schema}}."fixture_projects" (id, slug) VALUES ($1::uuid, $2)`,
        async parameters(ctx) {
          try {
            v1Executions += 1;
            const pid = await ctx.readBackendPid();
            expect(pid).toBe(ctx.backendPid);
            holderReady.resolve(pid);
            await releaseHolder.wait();
            return [seedId, "default"];
          } catch (error) {
            holderReady.abort(error);
            throw error;
          }
        }
      },
      {
        sql: `INSERT INTO {{schema}}."fixture_events" (id, note) VALUES ($1::uuid, $2)`,
        parameters: () => [generateUuidV7(), "seeded"]
      }
    ]
  });

  const expectedLockKey = deriveMigrationLockKey(databaseName, "rooqx_pay");
  const { classid, objid } = splitAdvisoryLockKey(expectedLockKey);

  const runA = runMigrations({ authority: authA, migrations: [m1], operationId: "install-a" });
  let runB: ReturnType<typeof runMigrations> | undefined;

  try {
    const holderPid = await holderReady.wait();

    // Confirm holder holds the exact 64-bit advisory lock and uncommitted DDL stays invisible outside.
    const holderLocks = await harness.client.query<{ pid: number; granted: boolean }>(
      `SELECT pid, granted FROM pg_catalog.pg_locks
       WHERE locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid AND objsubid = 1`,
      [classid, objid]
    );
    expect(holderLocks.rows).toEqual([{ pid: holderPid, granted: true }]);

    const nsBeforeCommit = await harness.client.query<{ nspname: string }>(
      "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = 'rooqx_pay'"
    );
    expect(nsBeforeCommit.rows).toHaveLength(0);

    // Launch independent installer B while A holds the advisory lock.
    runB = runMigrations({ authority: authB, migrations: [m1], operationId: "install-b" });

    // Prove B is blocked on pg_advisory_xact_lock BEFORE schema/history access.
    const contention = await waitForAdvisoryContention(harness, expectedLockKey, holderPid);
    expect(contention.waiterPid).not.toBe(holderPid);
    expect(contention.waiterQuery).toContain("pg_advisory_xact_lock");

    releaseHolder.resolve();

    const [resA, resB] = await Promise.all([runA, runB]);
    expect(resA.status).toBe("applied");
    expect(resB.status).toBe("applied");
    if (resA.status !== "applied" || resB.status !== "applied") {
      throw new Error("Expected both installers to succeed");
    }

    expect(v1Executions).toBe(1);
    expect(resA.backendPid).toBe(holderPid);
    expect(resB.backendPid).toBe(contention.waiterPid);
    expect(resA.lockKey).toBe(expectedLockKey);
    expect(resB.lockKey).toBe(expectedLockKey);
    expect(resA.applied).toHaveLength(1);
    expect(resA.alreadyApplied).toHaveLength(0);
    expect(resB.applied).toHaveLength(0);
    expect(resB.alreadyApplied).toHaveLength(1);

    const historyRows = await harness.client.query<{
      version: number;
      name: string;
      checksum: string;
    }>(
      `SELECT version, name, checksum FROM "rooqx_pay"."${MIGRATION_HISTORY_TABLE}" ORDER BY version ASC`
    );
    expect(historyRows.rows).toEqual([
      { version: 1, name: "001_test_fixture", checksum: m1.checksum }
    ]);

    const seedRows = await harness.client.query<{ id: string; slug: string }>(
      'SELECT id, slug FROM "rooqx_pay"."fixture_projects"'
    );
    expect(seedRows.rows).toEqual([{ id: seedId, slug: "default" }]);

    await expect(
      harness.client.query(`UPDATE "rooqx_pay"."fixture_events" SET note = 'tampered'`)
    ).rejects.toThrow();

    const publicPrivs = await harness.client.query<{ has_schema: boolean; has_table: boolean }>(
      `SELECT
        pg_catalog.has_schema_privilege('public', 'rooqx_pay', 'USAGE, CREATE') AS has_schema,
        pg_catalog.has_table_privilege('public', '"rooqx_pay"."rqxp_schema_migrations"', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS has_table`
    );
    expect(publicPrivs.rows[0]).toEqual({ has_schema: false, has_table: false });

    const repeatRes = await runMigrations({ authority: authA, migrations: [m1] });
    expect(repeatRes.status).toBe("applied");
    if (repeatRes.status !== "applied") throw new Error("Expected applied");
    expect(repeatRes.applied).toEqual([]);
    expect(repeatRes.alreadyApplied).toHaveLength(1);
  } finally {
    const abortErr = new Error("empty-race cleanup");
    holderReady.abort(abortErr);
    releaseHolder.abort(abortErr);
    await Promise.allSettled([runA, ...(runB !== undefined ? [runB] : [])]);
  }
});

test("isolates non-default schema installations without leaking session search_path and serializes later migrations", async () => {
  if (!harness) throw new Error("Harness not started");

  const customSchema = "billing_custom_009";
  const singleConnPool = new Pool({ connectionString: harness.databaseUrl, max: 1 });
  poolsToClose.push(singleConnPool);

  const beforeSearchPath = await singleConnPool.query<{ search_path: string }>("SHOW search_path");
  const beforePid = await singleConnPool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

  const borrowedAuth = trackAuthority(
    createMigrationAuthority({ pool: singleConnPool, schema: customSchema })
  );
  const urlAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: customSchema })
  );

  const m1 = defineMigration({
    version: 1,
    name: "001_custom_init",
    steps: [
      `CREATE TABLE {{schema}}."accounts" (id uuid PRIMARY KEY, label text NOT NULL)`,
      "SET LOCAL search_path = public",
      {
        sql: `INSERT INTO {{schema}}."accounts" (id, label) VALUES ($1::uuid, pg_catalog.array_to_string(pg_catalog.current_schemas(false), ','))`,
        parameters: () => [generateUuidV7()]
      }
    ]
  });

  const firstRes = await runMigrations({ authority: borrowedAuth, migrations: [m1] });
  expect(firstRes.status).toBe("applied");
  if (firstRes.status !== "applied") throw new Error("Expected applied");
  expect(firstRes.schema).toBe(customSchema);
  expect(firstRes.lockKey).not.toBe(deriveMigrationLockKey(databaseName, "rooqx_pay"));

  const afterSearchPath = await singleConnPool.query<{ search_path: string }>("SHOW search_path");
  const afterPid = await singleConnPool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  expect(afterSearchPath.rows[0]?.search_path).toBe(beforeSearchPath.rows[0]?.search_path);
  expect(beforePid.rows[0]?.pid).toBe(firstRes.backendPid);
  expect(afterPid.rows[0]?.pid).toBe(firstRes.backendPid);
  const observed = await singleConnPool.query<{ label: string }>(
    `SELECT label FROM "${customSchema}"."accounts"`
  );
  expect(observed.rows).toEqual([{ label: `pg_catalog,${customSchema}` }]);

  const v2Started = createBoundedBarrier<number>("later-race:v2-started");
  const releaseV2 = createBoundedBarrier("later-race:release-v2");
  let v2Executions = 0;

  const m2 = defineMigration({
    version: 2,
    name: "002_add_events",
    steps: [
      {
        sql: `CREATE TABLE {{schema}}."events" (id uuid PRIMARY KEY, created_at timestamptz NOT NULL)`,
        async parameters(ctx) {
          try {
            v2Executions += 1;
            const pid = await ctx.readBackendPid();
            v2Started.resolve(pid);
            await releaseV2.wait();
            return [];
          } catch (error) {
            v2Started.abort(error);
            throw error;
          }
        }
      }
    ]
  });

  const expectedLockKey = deriveMigrationLockKey(databaseName, customSchema);
  const run1 = runMigrations({ authority: urlAuth, migrations: [m1, m2] });
  let run2: ReturnType<typeof runMigrations> | undefined;

  try {
    const holderPid = await v2Started.wait();
    run2 = runMigrations({ authority: borrowedAuth, migrations: [m1, m2] });

    await waitForAdvisoryContention(harness, expectedLockKey, holderPid);
    releaseV2.resolve();

    const [res1, res2] = await Promise.all([run1, run2]);
    expect(res1.status).toBe("applied");
    expect(res2.status).toBe("applied");
    if (res1.status !== "applied" || res2.status !== "applied") {
      throw new Error("Expected both later migration callers to succeed");
    }

    expect(v2Executions).toBe(1);
    expect(res1.applied.map((r) => r.version)).toEqual([2]);
    expect(res2.applied).toEqual([]);
    expect(res2.alreadyApplied.map((r) => r.version)).toEqual([1, 2]);
  } finally {
    const abortErr = new Error("later-race cleanup");
    v2Started.abort(abortErr);
    releaseV2.abort(abortErr);
    await Promise.allSettled([run1, ...(run2 !== undefined ? [run2] : [])]);
  }
});

test("rolls back completely and releases advisory lock when holder backend is terminated before commit or when step 2 fails (C1)", async () => {
  if (!harness) throw new Error("Harness not started");

  // 1. Real backend termination before commit rolls back cleanly and releases lock.
  const interruptedSchema = "interrupted_009";
  const authHolder = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: interruptedSchema })
  );
  const authRetry = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: interruptedSchema })
  );

  const beforeCommit = createBoundedBarrier<number>("interrupt:before-commit");
  const afterKillSignal = createBoundedBarrier("interrupt:after-kill");
  const seedId = generateUuidV7();

  const m1Faulty = defineMigration({
    version: 1,
    name: "001_interruptible",
    steps: [
      `CREATE TABLE {{schema}}."items" (id uuid PRIMARY KEY, label text NOT NULL)`,
      {
        sql: `INSERT INTO {{schema}}."items" (id, label) VALUES ($1::uuid, $2)`,
        parameters: () => [seedId, "seed"]
      },
      {
        sql: "SELECT 1",
        async parameters(ctx) {
          try {
            const pid = await ctx.readBackendPid();
            beforeCommit.resolve(pid);
            await afterKillSignal.wait();
            return [];
          } catch (error) {
            beforeCommit.abort(error);
            throw error;
          }
        }
      }
    ]
  });

  const holderPromise = runMigrations({ authority: authHolder, migrations: [m1Faulty] });

  try {
    const holderPid = await beforeCommit.wait();
    const termRes = await harness.client.query<{ terminated: boolean }>(
      "SELECT pg_catalog.pg_terminate_backend($1) AS terminated",
      [holderPid]
    );
    expect(termRes.rows[0]?.terminated).toBe(true);
    await waitForBackendExit(harness, holderPid);
    afterKillSignal.resolve();

    await expect(holderPromise).rejects.toThrowError(RooqxError);

    const nsRows = await harness.client.query<{ nspname: string }>(
      "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1",
      [interruptedSchema]
    );
    expect(nsRows.rows).toHaveLength(0);

    const { classid, objid } = splitAdvisoryLockKey(
      deriveMigrationLockKey(databaseName, interruptedSchema)
    );
    const lingeringLocks = await harness.client.query<{ pid: number }>(
      `SELECT pid FROM pg_catalog.pg_locks
       WHERE locktype = 'advisory' AND classid = $1::oid AND objid = $2::oid AND objsubid = 1`,
      [classid, objid]
    );
    expect(lingeringLocks.rows).toHaveLength(0);

    const m1Clean = defineMigration({
      version: 1,
      name: "001_interruptible",
      steps: [
        `CREATE TABLE {{schema}}."items" (id uuid PRIMARY KEY, label text NOT NULL)`,
        {
          sql: `INSERT INTO {{schema}}."items" (id, label) VALUES ($1::uuid, $2)`,
          parameters: () => [seedId, "seed"]
        },
        "SELECT 1"
      ]
    });
    expect(m1Clean.checksum).toBe(m1Faulty.checksum);

    const retryRes = await runMigrations({ authority: authRetry, migrations: [m1Clean] });
    expect(retryRes.status).toBe("applied");
    if (retryRes.status !== "applied") throw new Error("Expected retry to succeed");
    expect(retryRes.applied).toHaveLength(1);

    const items = await harness.client.query<{ id: string }>(
      `SELECT id FROM "${interruptedSchema}"."items"`
    );
    expect(items.rows).toEqual([{ id: seedId }]);
  } finally {
    const abortErr = new Error("interrupt cleanup");
    beforeCommit.abort(abortErr);
    afterKillSignal.abort(abortErr);
    await Promise.allSettled([holderPromise]);
  }

  // 2. C1: Failure in step 2 after fixture DDL rolls back everything with no history row.
  const partialSchema = "partial_rollback_009";
  const partialAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: partialSchema })
  );
  const mPartial = defineMigration({
    version: 1,
    name: "001_partial_fail",
    steps: [
      `CREATE TABLE {{schema}}."created_first" (id integer PRIMARY KEY)`,
      `INSERT INTO {{schema}}."created_first" (id) VALUES (1)`,
      `INSERT INTO {{schema}}."missing_table" (id) VALUES (1)`
    ]
  });
  await expect(
    runMigrations({ authority: partialAuth, migrations: [mPartial] })
  ).rejects.toThrowError(RooqxError);

  const partialNs = await harness.client.query<{ nspname: string }>(
    "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname = $1",
    [partialSchema]
  );
  expect(partialNs.rows).toHaveLength(0);
});

test("C2 & C3: rejects CRLF/LF literal drift and changed SQL with same description, and rolls back when a trigger mutates recorded checksum", async () => {
  if (!harness) throw new Error("Harness not started");

  // 1. C2: CRLF vs LF inside quoted multiline value rejects drift before v2 runs.
  const mlSchema = "multiline_009";
  const mlAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: mlSchema })
  );
  const mLf = defineMigration({
    version: 1,
    name: "001_ml",
    description: "multiline note",
    steps: [
      `CREATE TABLE {{schema}}."notes" (id integer PRIMARY KEY, body text NOT NULL)`,
      `INSERT INTO {{schema}}."notes" (id, body) VALUES (1, 'line1\nline2')`
    ]
  });
  const mCrlf = defineMigration({
    version: 1,
    name: "001_ml",
    description: "multiline note",
    steps: [
      `CREATE TABLE {{schema}}."notes" (id integer PRIMARY KEY, body text NOT NULL)`,
      `INSERT INTO {{schema}}."notes" (id, body) VALUES (1, 'line1\r\nline2')`
    ]
  });
  const mChangedSqlSameDesc = defineMigration({
    version: 1,
    name: "001_ml",
    description: "multiline note",
    steps: [
      `CREATE TABLE {{schema}}."notes" (id integer PRIMARY KEY, body text NOT NULL)`,
      `INSERT INTO {{schema}}."notes" (id, body) VALUES (1, 'changed')`
    ]
  });
  const m2Never = defineMigration({
    version: 2,
    name: "002_never_applied",
    steps: [`CREATE TABLE {{schema}}."t2" (id integer PRIMARY KEY)`]
  });

  const installedMl = await runMigrations({ authority: mlAuth, migrations: [mLf] });
  expect(installedMl.status).toBe("applied");

  await expect(
    runMigrations({ authority: mlAuth, migrations: [mCrlf, m2Never] })
  ).rejects.toThrowError(RooqxError);

  await expect(
    runMigrations({ authority: mlAuth, migrations: [mChangedSqlSameDesc, m2Never] })
  ).rejects.toThrowError(RooqxError);

  const t2Check = await harness.client.query<{ relname: string }>(
    `SELECT c.relname FROM pg_catalog.pg_class c
     INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = 't2'`,
    [mlSchema]
  );
  expect(t2Check.rows).toHaveLength(0);

  // 2. C3: Test-only BEFORE INSERT trigger mutating history checksum rolls back BOTH fixture work and history.
  const triggerSchema = "tamper_history_009";
  await harness.client.query(`CREATE SCHEMA "${triggerSchema}"`);
  await harness.client.query(`REVOKE ALL ON SCHEMA "${triggerSchema}" FROM PUBLIC`);
  await harness.client.query(`
    CREATE TABLE "${triggerSchema}"."${MIGRATION_HISTORY_TABLE}" (
      version integer PRIMARY KEY CHECK (version > 0),
      name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,127}$'),
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
    )
  `);
  await harness.client.query(
    `REVOKE ALL ON TABLE "${triggerSchema}"."${MIGRATION_HISTORY_TABLE}" FROM PUBLIC`
  );
  await harness.client.query(`
    CREATE OR REPLACE FUNCTION "${triggerSchema}".corrupt_checksum()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.checksum := repeat('f', 64);
      RETURN NEW;
    END;
    $$
  `);
  await harness.client.query(`
    CREATE TRIGGER trg_corrupt_checksum
    BEFORE INSERT ON "${triggerSchema}"."${MIGRATION_HISTORY_TABLE}"
    FOR EACH ROW EXECUTE FUNCTION "${triggerSchema}".corrupt_checksum()
  `);

  const triggerAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: triggerSchema })
  );
  const mTriggerTest = defineMigration({
    version: 1,
    name: "001_should_rollback",
    steps: [`CREATE TABLE "${triggerSchema}"."fixture_should_vanish" (id integer PRIMARY KEY)`]
  });

  let caught: unknown;
  try {
    await runMigrations({ authority: triggerAuth, migrations: [mTriggerTest] });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RooqxError);
  expect(toSafeError(caught).code).toBe("INTERNAL_ERROR");

  const vanishedTable = await harness.client.query<{ relname: string }>(
    `SELECT c.relname FROM pg_catalog.pg_class c
     INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = 'fixture_should_vanish'`,
    [triggerSchema]
  );
  expect(vanishedTable.rows).toHaveLength(0);

  const historyAfterRollback = await harness.client.query<{ version: number }>(
    `SELECT version FROM "${triggerSchema}"."${MIGRATION_HISTORY_TABLE}"`
  );
  expect(historyAfterRollback.rows).toHaveLength(0);
});

test("C4 & C5: fails conservatively on real blocked lock timeout, repairs PUBLIC grant drift while preserving role grants, and rejects non-owner history write grants", async () => {
  if (!harness) throw new Error("Harness not started");

  // 1. C4: Real blocked acquisition fails conservatively with sanitized INTERNAL_ERROR, then retry succeeds once released.
  const timeoutSchema = "timeout_009";
  const timeoutHolderAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: timeoutSchema })
  );
  const timeoutWaiterAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: timeoutSchema })
  );

  const lockHeld = createBoundedBarrier("timeout:lock-held");
  const releaseLock = createBoundedBarrier("timeout:release-lock");
  const mTimeout = defineMigration({
    version: 1,
    name: "001_timeout",
    steps: [
      `CREATE TABLE {{schema}}."items" (id integer PRIMARY KEY)`,
      {
        sql: "SELECT 1",
        async parameters() {
          try {
            lockHeld.resolve();
            await releaseLock.wait();
            return [];
          } catch (error) {
            lockHeld.abort(error);
            throw error;
          }
        }
      }
    ]
  });

  const holderRun = runMigrations({ authority: timeoutHolderAuth, migrations: [mTimeout] });
  try {
    await lockHeld.wait();

    let waiterErr: unknown;
    try {
      await runMigrations({
        authority: timeoutWaiterAuth,
        migrations: [mTimeout],
        lockTimeoutMs: 250,
        statementTimeoutMs: 2_000,
        operationId: "timeout-check"
      });
    } catch (err) {
      waiterErr = err;
    }
    expect(waiterErr).toBeInstanceOf(RooqxError);
    expect(canRetrySameOperation(waiterErr)).toBe(false);
    expect(toSafeError(waiterErr).code).toBe("INTERNAL_ERROR");

    releaseLock.resolve();
    const holderResult = await holderRun;
    expect(holderResult.status).toBe("applied");

    const postReleaseRetry = await runMigrations({
      authority: timeoutWaiterAuth,
      migrations: [mTimeout]
    });
    expect(postReleaseRetry.status).toBe("applied");
    if (postReleaseRetry.status !== "applied") throw new Error("Expected applied");
    expect(postReleaseRetry.applied).toEqual([]);
    expect(postReleaseRetry.alreadyApplied).toHaveLength(1);
  } finally {
    const abortErr = new Error("timeout-test cleanup");
    lockHeld.abort(abortErr);
    releaseLock.abort(abortErr);
    await Promise.allSettled([holderRun]);
  }

  // 2. C5: Repair stale PUBLIC grant drift between runs while preserving legitimate non-owner role grants.
  const privSchema = "priv_drift_009";
  const privAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: privSchema })
  );
  const mPriv1 = defineMigration({
    version: 1,
    name: "001_priv_fixture",
    steps: [
      `CREATE TABLE {{schema}}."catalog" (id integer PRIMARY KEY, label text NOT NULL)`,
      `INSERT INTO {{schema}}."catalog" (id, label) VALUES (1, 'alpha')`
    ]
  });
  const mPriv2 = defineMigration({
    version: 2,
    name: "002_after_bad_grant",
    steps: [`CREATE TABLE {{schema}}."should_not_exist" (id integer PRIMARY KEY)`]
  });

  const privRun1 = await runMigrations({ authority: privAuth, migrations: [mPriv1] });
  expect(privRun1.status).toBe("applied");

  await harness.client.query(`CREATE ROLE legit_app_009 NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  await harness.client.query(`CREATE ROLE unpriv_009 NOSUPERUSER NOCREATEDB NOCREATEROLE`);

  // Grant legitimate app read access AND inject stale PUBLIC drift.
  await harness.client.query(`GRANT USAGE ON SCHEMA "${privSchema}" TO legit_app_009`);
  await harness.client.query(`GRANT SELECT ON TABLE "${privSchema}"."catalog" TO legit_app_009`);
  await harness.client.query(`GRANT USAGE, CREATE ON SCHEMA "${privSchema}" TO PUBLIC`);
  await harness.client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "${privSchema}"."${MIGRATION_HISTORY_TABLE}" TO PUBLIC`
  );

  // Run 2 must repair PUBLIC revocations transactionally under the lock.
  const privRun2 = await runMigrations({ authority: privAuth, migrations: [mPriv1] });
  expect(privRun2.status).toBe("applied");

  // Verify protections with REAL non-owner PostgreSQL role sessions.
  const unprivSession = await harness.connect();
  const legitSession = await harness.connect();
  try {
    await unprivSession.query("SET ROLE unpriv_009");
    await expect(
      unprivSession.query(`CREATE TABLE "${privSchema}"."evil" (id integer)`)
    ).rejects.toThrow();
    await expect(
      unprivSession.query(`SELECT * FROM "${privSchema}"."${MIGRATION_HISTORY_TABLE}"`)
    ).rejects.toThrow();
    await expect(
      unprivSession.query(
        `INSERT INTO "${privSchema}"."${MIGRATION_HISTORY_TABLE}" (version, name, checksum) VALUES (2, 'bad', repeat('a', 64))`
      )
    ).rejects.toThrow();

    await legitSession.query("SET ROLE legit_app_009");
    const legitRead = await legitSession.query<{ label: string }>(
      `SELECT label FROM "${privSchema}"."catalog"`
    );
    expect(legitRead.rows).toEqual([{ label: "alpha" }]);
    await expect(
      legitSession.query(`CREATE TABLE "${privSchema}"."evil2" (id integer)`)
    ).rejects.toThrow();
    await expect(
      legitSession.query(`SELECT * FROM "${privSchema}"."${MIGRATION_HISTORY_TABLE}"`)
    ).rejects.toThrow();
  } finally {
    await unprivSession.query("RESET ROLE").catch(() => {});
    await legitSession.query("RESET ROLE").catch(() => {});
    await harness.close(unprivSession);
    await harness.close(legitSession);
  }

  // Explicit non-owner write privilege on history table must fail closed before running v2.
  await harness.client.query(
    `GRANT UPDATE ON TABLE "${privSchema}"."${MIGRATION_HISTORY_TABLE}" TO unpriv_009`
  );
  await expect(
    runMigrations({ authority: privAuth, migrations: [mPriv1, mPriv2] })
  ).rejects.toThrowError(RooqxError);

  const shouldNotExist = await harness.client.query<{ relname: string }>(
    `SELECT c.relname FROM pg_catalog.pg_class c
     INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = 'should_not_exist'`,
    [privSchema]
  );
  expect(shouldNotExist.rows).toHaveLength(0);

  // 3. Wrong owner and malformed history fail closed.
  const foreignSchema = "foreign_owner_009";
  await harness.client.query(`CREATE ROLE other_owner_009 NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  await harness.client.query(`CREATE SCHEMA "${foreignSchema}" AUTHORIZATION other_owner_009`);
  const foreignAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: foreignSchema })
  );
  await expect(
    runMigrations({
      authority: foreignAuth,
      migrations: [defineMigration({ version: 1, name: "001_x", steps: ["SELECT 1"] })]
    })
  ).rejects.toThrowError(RooqxError);

  const malformedSchema = "malformed_history_009";
  await harness.client.query(`CREATE SCHEMA "${malformedSchema}"`);
  await harness.client.query(
    `CREATE TABLE "${malformedSchema}"."${MIGRATION_HISTORY_TABLE}" (version integer, bad_col text)`
  );
  const malformedAuth = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema: malformedSchema })
  );
  await expect(
    runMigrations({
      authority: malformedAuth,
      migrations: [defineMigration({ version: 1, name: "001_x", steps: ["SELECT 1"] })]
    })
  ).rejects.toThrowError(RooqxError);
});

test("C5a: rejects effective direct and PUBLIC column-only writes while preserving explicit read-only access", async () => {
  if (!harness) throw new Error("Harness not started");
  const schema = "column_acl_009";
  const history = `"${schema}"."${MIGRATION_HISTORY_TABLE}"`;
  const authority = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema })
  );
  const m1 = defineMigration({ version: 1, name: "001_acl", steps: ["SELECT 1"] });
  const m2 = defineMigration({
    version: 2,
    name: "002_acl",
    steps: ['CREATE TABLE {{schema}}."must_not_exist" (id integer PRIMARY KEY)']
  });
  expect((await runMigrations({ authority, migrations: [m1] })).status).toBe("applied");

  await harness.client.query("CREATE ROLE column_writer_009 NOSUPERUSER NOCREATEDB NOCREATEROLE");
  await harness.client.query("CREATE ROLE column_reader_009 NOSUPERUSER NOCREATEDB NOCREATEROLE");
  await harness.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO column_writer_009, column_reader_009`);
  await harness.client.query(`GRANT SELECT (checksum) ON TABLE ${history} TO column_reader_009`);

  const session = await harness.connect();
  try {
    for (const grantee of ["column_writer_009", "PUBLIC"]) {
      await harness.client.query(`GRANT UPDATE (checksum) ON TABLE ${history} TO ${grantee}`);
      await session.query("SET ROLE column_writer_009");
      const effective = await session.query<{ schema_usage: boolean; column_update: boolean; table_update: boolean }>(
        `SELECT pg_catalog.has_schema_privilege(current_user, $1, 'USAGE') AS schema_usage,
                pg_catalog.has_column_privilege(current_user, $2, 'checksum', 'UPDATE') AS column_update,
                pg_catalog.has_table_privilege(current_user, $2, 'UPDATE') AS table_update`,
        [schema, history]
      );
      expect(effective.rows).toEqual([{ schema_usage: true, column_update: true, table_update: false }]);

      // Demonstrate an actual column-only write as the non-owner, then undo the probe.
      await session.query("BEGIN");
      try {
        const probe = await session.query(`UPDATE ${history} SET checksum = repeat('a', 64)`);
        expect(probe.rowCount).toBe(1);
      } finally {
        await session.query("ROLLBACK");
      }
      await session.query("RESET ROLE");

      await expect(runMigrations({ authority, migrations: [m1, m2] }))
        .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      const rows = await harness.client.query(`SELECT version, checksum FROM ${history} ORDER BY version`);
      expect(rows.rows).toEqual([{ version: 1, checksum: m1.checksum }]);
      const missing = await harness.client.query<{ relation: string | null }>(
        "SELECT pg_catalog.to_regclass($1) AS relation", [`"${schema}"."must_not_exist"`]
      );
      expect(missing.rows).toEqual([{ relation: null }]);

      await harness.client.query(`REVOKE UPDATE (checksum) ON TABLE ${history} FROM ${grantee}`);
    }

    // An explicit read-only column grant is not drift and remains effective after another run.
    expect((await runMigrations({ authority, migrations: [m1] })).status).toBe("applied");
    await session.query("SET ROLE column_reader_009");
    expect((await session.query(`SELECT checksum FROM ${history}`)).rows)
      .toEqual([{ checksum: m1.checksum }]);
    await expect(session.query(`UPDATE ${history} SET checksum = repeat('b', 64)`))
      .rejects.toMatchObject({ code: "42501" });
  } finally {
    await session.query("RESET ROLE").catch(() => {});
    await harness.close(session);
  }
  expect((await runMigrations({ authority, migrations: [m1, m2] })).status).toBe("applied");
});


test("C5b: rolls back grants introduced by pending steps before recording history", async () => {
  if (!harness) throw new Error("Harness not started");
  const schema = "post_step_acl_009";
  const history = `"${schema}"."${MIGRATION_HISTORY_TABLE}"`;
  const marker = `"${schema}"."marker"`;
  const authority = trackAuthority(
    createMigrationAuthority({ connectionUrl: harness.databaseUrl, schema })
  );
  const m1 = defineMigration({ version: 1, name: "001_safe", steps: ["SELECT 1"] });
  expect((await runMigrations({ authority, migrations: [m1] })).status).toBe("applied");

  await harness.client.query("CREATE ROLE post_step_writer_009 NOSUPERUSER NOCREATEDB NOCREATEROLE");
  await harness.client.query(`GRANT USAGE ON SCHEMA "${schema}" TO post_step_writer_009`);

  const session = await harness.connect();
  try {
    await session.query("SET ROLE post_step_writer_009");
    const expectNoWrite = async () => {
      const privileges = await session.query<{
        schema_usage: boolean; table_update: boolean; column_update: boolean
      }>(
        `SELECT pg_catalog.has_schema_privilege(current_user, $1, 'USAGE') AS schema_usage,
                pg_catalog.has_table_privilege(current_user, $2, 'UPDATE') AS table_update,
                pg_catalog.has_column_privilege(current_user, $2, 'checksum', 'UPDATE') AS column_update`,
        [schema, history]
      );
      expect(privileges.rows).toEqual([{ schema_usage: true, table_update: false, column_update: false }]);
      await expect(session.query(`UPDATE ${history} SET checksum = repeat('a', 64)`))
        .rejects.toMatchObject({ code: "42501" });
    };
    await expectNoWrite();

    for (const grant of [
      "GRANT UPDATE ON ALL TABLES IN SCHEMA {{schema}} TO post_step_writer_009",
      `GRANT UPDATE (checksum) ON {{schema}}."${MIGRATION_HISTORY_TABLE}" TO post_step_writer_009`
    ]) {
      const unsafe = defineMigration({
        version: 2,
        name: "002_unsafe",
        steps: ['CREATE TABLE {{schema}}."marker" (id integer PRIMARY KEY)', grant]
      });
      await expect(runMigrations({ authority, migrations: [m1, unsafe] }))
        .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      expect((await harness.client.query(`SELECT version, checksum FROM ${history} ORDER BY version`)).rows)
        .toEqual([{ version: 1, checksum: m1.checksum }]);
      expect((await harness.client.query("SELECT pg_catalog.to_regclass($1) AS relation", [marker])).rows)
        .toEqual([{ relation: null }]);
      await expectNoWrite();
    }

    const safe = defineMigration({
      version: 2,
      name: "002_safe",
      steps: [
        'CREATE TABLE {{schema}}."marker" (id integer PRIMARY KEY)',
        `GRANT SELECT ON {{schema}}."${MIGRATION_HISTORY_TABLE}" TO post_step_writer_009`
      ]
    });
    const retry = await runMigrations({ authority, migrations: [m1, safe] });
    expect(retry.status).toBe("applied");
    if (retry.status !== "applied") throw new Error("Expected applied");
    expect(retry.applied.map(row => row.version)).toEqual([2]);
    expect((await session.query(`SELECT version, checksum FROM ${history} ORDER BY version`)).rows)
      .toEqual([{ version: 1, checksum: m1.checksum }, { version: 2, checksum: safe.checksum }]);
    await expectNoWrite();
    expect((await harness.client.query("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present", [marker])).rows)
      .toEqual([{ present: true }]);
  } finally {
    await session.query("RESET ROLE").catch(() => {});
    await harness.close(session);
  }
});
