import { sql } from "kysely";
import { Pool, types as pgTypes } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import {
  MAX_PG_BIGINT,
  MAX_SAFE_PUBLIC_MINOR,
  MIN_PG_BIGINT
} from "../../src/foundation/money";
import {
  createDatabaseClientFromConfig,
  type DatabaseClient
} from "../../src/infra/database/client";
import {
  PG_TYPE_OIDS,
  decodeNullablePgInt8,
  decodeNullablePgNumericIntegral,
  decodePgInt8,
  decodePgNumericIntegral,
  encodeNullablePgInt8,
  encodePgInt8
} from "../../src/infra/database/codecs";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "./postgres";

interface IntegrationDb {
  ledger_entries: {
    id: string;
    group_key: string;
    amount_minor: string;
    optional_minor: string | null;
  };
  counters: {
    id: number;
    val: number;
  };
}

const TEST_SCHEMA = "rqxp_test_008";
const DEFAULT_BARRIER_TIMEOUT_MS = 5_000;

interface BoundedBarrier<T = void> {
  wait(timeoutMs?: number): Promise<T>;
  resolve(value: T): void;
  abort(reason: unknown): void;
}

/**
 * Synchronization barrier with mandatory deadlines and explicit abort propagation so a failing
 * peer or assertion never leaves a transaction callback or checked-out connection stranded.
 */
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

  function settleAll(action: (waiter: { resolve: (value: T) => void; reject: (reason: unknown) => void }) => void): void {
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

async function waitForBackendLockWait(
  harness: PostgresHarness,
  pid: number,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await harness.client.query<{ wait_event_type: string | null }>(
      "SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1",
      [pid]
    );
    if (res.rows[0]?.wait_event_type === "Lock") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for PostgreSQL backend pid ${String(pid)} to enter Lock wait.`);
}

let harness: PostgresHarness | undefined;
let urlClient: DatabaseClient<IntegrationDb> | undefined;
let observerClient: DatabaseClient<IntegrationDb> | undefined;
const extraPoolsToClose: Pool[] = [];
const extraClientsToClose: Array<DatabaseClient<IntegrationDb>> = [];

beforeAll(async () => {
  harness = await startPostgres();

  await harness.client.query(`CREATE SCHEMA "${TEST_SCHEMA}"`);
  await harness.client.query(`
    CREATE TABLE "${TEST_SCHEMA}".ledger_entries (
      id uuid PRIMARY KEY,
      group_key text NOT NULL,
      amount_minor bigint NOT NULL,
      optional_minor bigint
    )
  `);
  await harness.client.query(`
    CREATE TABLE "${TEST_SCHEMA}".counters (
      id integer PRIMARY KEY,
      val integer NOT NULL
    )
  `);

  const configA = parseConfig({
    environment: "test",
    deployment: "local",
    database: harness.databaseUrl,
    schema: TEST_SCHEMA
  });
  const configB = parseConfig({
    environment: "test",
    deployment: "local",
    database: harness.databaseUrl,
    schema: TEST_SCHEMA
  });

  urlClient = createDatabaseClientFromConfig<IntegrationDb>(configA, {
    maxConnections: 4,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    queryTimeoutMillis: 10_000,
    statementTimeoutMillis: 10_000
  });
  observerClient = createDatabaseClientFromConfig<IntegrationDb>(configB, {
    maxConnections: 4
  });
});

afterAll(async () => {
  const teardownErrors: unknown[] = [];

  for (const client of extraClientsToClose) {
    try {
      await client.close();
    } catch (err) {
      teardownErrors.push(err);
    }
  }
  for (const client of [urlClient, observerClient]) {
    if (client !== undefined) {
      try {
        await client.close();
      } catch (err) {
        teardownErrors.push(err);
      }
    }
  }
  for (const pool of extraPoolsToClose) {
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
    throw new AggregateError(teardownErrors, "PostgreSQL integration teardown failed.");
  }
});

test("enforces non-default schema isolation via SET LOCAL without leaking session search_path", async () => {
  if (!harness) throw new Error("Harness not started");
  const singleConnPool = new Pool({ connectionString: harness.databaseUrl, max: 1 });
  extraPoolsToClose.push(singleConnPool);

  const config = parseConfig({
    environment: "test",
    deployment: "local",
    database: singleConnPool,
    schema: TEST_SCHEMA
  });
  const borrowedClient = createDatabaseClientFromConfig<IntegrationDb>(config);
  extraClientsToClose.push(borrowedClient);

  const beforeSearchPath = await singleConnPool.query<{ search_path: string }>("SHOW search_path");

  const entryId = generateUuidV7();
  const txResult = await runTransaction(borrowedClient, async (tx) => {
    const insidePath = await sql<{ search_path: string }>`SHOW search_path`.execute(tx.db);
    await tx.db
      .insertInto("ledger_entries")
      .values({
        id: entryId,
        group_key: "schema-isolation",
        amount_minor: encodePgInt8(100n),
        optional_minor: null
      })
      .execute();
    return insidePath.rows[0]?.search_path;
  });

  expect(txResult.status).toBe("committed");
  if (txResult.status !== "committed") throw new Error("Expected committed");
  expect(txResult.value).toBe(`pg_catalog, ${TEST_SCHEMA}`);

  // Reuse the single pooled connection directly on the host pool and confirm search_path did not leak.
  const afterSearchPath = await singleConnPool.query<{ search_path: string }>("SHOW search_path");
  expect(afterSearchPath.rows[0]?.search_path).toBe(beforeSearchPath.rows[0]?.search_path);
});

test("pins one connection per transaction and isolates uncommitted writes until COMMIT", async () => {
  if (!urlClient || !observerClient) throw new Error("Clients not started");

  const entryId = generateUuidV7();
  const inserted = createBoundedBarrier("commit-visibility:inserted");
  const allowCommit = createBoundedBarrier("commit-visibility:allow-commit");

  const writerPromise = runTransaction(urlClient, async (tx) => {
    try {
      const pidBefore = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx.db);
      const clock = await tx.readClockTimestamp();
      expect(clock).toBeInstanceOf(Date);
      expect(Number.isFinite(clock.getTime())).toBe(true);

      await tx.db
        .insertInto("ledger_entries")
        .values({
          id: entryId,
          group_key: "commit-visibility",
          amount_minor: encodePgInt8(5_000n),
          optional_minor: encodeNullablePgInt8(0n)
        })
        .execute();

      const pidAfter = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx.db);
      expect(pidAfter.rows[0]?.pid).toBe(pidBefore.rows[0]?.pid);

      inserted.resolve();
      await allowCommit.wait();
      return entryId;
    } catch (error) {
      inserted.abort(error);
      throw error;
    }
  });

  try {
    await inserted.wait();

    // Independent session must not see uncommitted row yet.
    const beforeCommit = await observerClient.kysely
      .selectFrom("ledger_entries")
      .select(["id", "amount_minor"])
      .where("id", "=", entryId)
      .execute();
    expect(beforeCommit).toHaveLength(0);

    allowCommit.resolve();
    const committed = await writerPromise;
    expect(committed.status).toBe("committed");

    const afterCommit = await observerClient.kysely
      .selectFrom("ledger_entries")
      .select(["id", "amount_minor", "optional_minor"])
      .where("id", "=", entryId)
      .execute();
    expect(afterCommit).toHaveLength(1);
    expect(decodePgInt8(afterCommit[0]?.amount_minor)).toBe(5_000n);
    expect(decodeNullablePgInt8(afterCommit[0]?.optional_minor)).toBe(0n);
  } finally {
    allowCommit.abort(new Error("commit-visibility cleanup"));
    await Promise.allSettled([writerPromise]);
  }
});

test("C5: aborts bounded barriers on early observer failure without stranding open transactions", async () => {
  if (!urlClient || !observerClient) throw new Error("Clients not started");

  const entryId = generateUuidV7();
  const inserted = createBoundedBarrier("c5-early-failure:inserted", 2_000);
  const allowCommit = createBoundedBarrier("c5-early-failure:allow-commit", 2_000);
  const abortMarker = new Error("simulated observer assertion failure");
  const startedAt = Date.now();

  const writerPromise = runTransaction(urlClient, async (tx) => {
    try {
      await tx.db
        .insertInto("ledger_entries")
        .values({
          id: entryId,
          group_key: "c5-early-failure",
          amount_minor: encodePgInt8(777n),
          optional_minor: null
        })
        .execute();
      inserted.resolve();
      await allowCommit.wait();
      return entryId;
    } catch (error) {
      inserted.abort(error);
      throw error;
    }
  });

  let capturedError: unknown;
  try {
    await inserted.wait();
    throw abortMarker;
  } catch (error) {
    capturedError = error;
  } finally {
    allowCommit.abort(new Error("aborted after early failure"));
    const [writerOutcome] = await Promise.allSettled([writerPromise]);
    expect(writerOutcome.status).toBe("rejected");
  }

  expect(capturedError).toBe(abortMarker);
  // Bounded abort settles immediately instead of waiting for the 2000ms barrier timeout.
  expect(Date.now() - startedAt).toBeLessThan(1_500);

  // Writer rolled back cleanly and urlClient checkout returned cleanly for subsequent queries.
  const rows = await observerClient.kysely
    .selectFrom("ledger_entries")
    .select("id")
    .where("id", "=", entryId)
    .execute();
  expect(rows).toHaveLength(0);

  const followUp = await runTransaction(urlClient, async (tx) => tx.readClockTimestamp());
  expect(followUp.status).toBe("committed");
});

test("rolls back writes cleanly when transaction callback throws a domain RooqxError", async () => {
  if (!urlClient || !observerClient) throw new Error("Clients not started");

  const rolledBackId = generateUuidV7();
  const domainError = new RooqxError("IDEMPOTENCY_CONFLICT");

  await expect(
    runTransaction(urlClient, async (tx) => {
      await tx.db
        .insertInto("ledger_entries")
        .values({
          id: rolledBackId,
          group_key: "rollback-test",
          amount_minor: encodePgInt8(999n),
          optional_minor: null
        })
        .execute();
      throw domainError;
    })
  ).rejects.toBe(domainError);

  const rows = await observerClient.kysely
    .selectFrom("ledger_entries")
    .select("id")
    .where("id", "=", rolledBackId)
    .execute();
  expect(rows).toHaveLength(0);
});

test("enforces row-lock contention (FOR UPDATE) and release across independent sessions", async () => {
  if (!harness || !urlClient || !observerClient) throw new Error("Clients not started");

  await harness.client.query(
    `INSERT INTO "${TEST_SCHEMA}".counters (id, val) VALUES (1, 10) ON CONFLICT (id) DO UPDATE SET val = 10`
  );

  const txALocked = createBoundedBarrier("for-update:txA-locked");
  const txARelease = createBoundedBarrier("for-update:txA-release");
  const txBPidReady = createBoundedBarrier<number>("for-update:txB-pid");

  const txA = runTransaction(urlClient, async (tx) => {
    try {
      const locked = await tx.db
        .selectFrom("counters")
        .select(["id", "val"])
        .where("id", "=", 1)
        .forUpdate()
        .executeTakeFirstOrThrow();
      expect(locked.val).toBe(10);

      txALocked.resolve();
      await txARelease.wait();

      await tx.db.updateTable("counters").set({ val: 25 }).where("id", "=", 1).execute();
      return 25;
    } catch (error) {
      txALocked.abort(error);
      throw error;
    }
  });

  let txB: ReturnType<typeof runTransaction<IntegrationDb, number>> | undefined;
  try {
    await txALocked.wait();

    txB = runTransaction(observerClient, async (tx) => {
      try {
        const pidRes = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx.db);
        txBPidReady.resolve(pidRes.rows[0]!.pid);

        const row = await tx.db
          .selectFrom("counters")
          .select(["id", "val"])
          .where("id", "=", 1)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const updated = row.val + 5;
        await tx.db.updateTable("counters").set({ val: updated }).where("id", "=", 1).execute();
        return updated;
      } catch (error) {
        txBPidReady.abort(error);
        throw error;
      }
    });

    const txBPid = await txBPidReady.wait();
    // Wait deterministically on PostgreSQL pg_stat_activity lock state instead of guessing a timeout.
    await waitForBackendLockWait(harness, txBPid);

    txARelease.resolve();

    const [resA, resB] = await Promise.all([txA, txB]);
    expect(resA).toEqual({ status: "committed", value: 25, attempts: 1, cleanupFailed: false });
    expect(resB).toEqual({ status: "committed", value: 30, attempts: 1, cleanupFailed: false });
  } finally {
    const abortErr = new Error("for-update cleanup");
    txALocked.abort(abortErr);
    txARelease.abort(abortErr);
    txBPidReady.abort(abortErr);
    await Promise.allSettled([txA, ...(txB !== undefined ? [txB] : [])]);
  }
});

test("retries real PostgreSQL 16 SERIALIZABLE (40001) write-skew conflict and recovers", async () => {
  if (!harness || !urlClient || !observerClient) throw new Error("Clients not started");

  await harness.client.query(
    `INSERT INTO "${TEST_SCHEMA}".counters (id, val) VALUES (10, 1), (20, 1)
     ON CONFLICT (id) DO UPDATE SET val = 1`
  );

  const tx1ReadDone = createBoundedBarrier("ssi:tx1-read");
  const tx2Updated = createBoundedBarrier("ssi:tx2-updated");
  const allowTx2Commit = createBoundedBarrier("ssi:allow-tx2-commit");

  let tx1Attempt = 0;
  let tx2Attempt = 0;

  const tx1Promise = runTransaction(
    urlClient,
    { isolationLevel: "serializable", operationId: "ssi-1", baseRetryDelayMs: 5, maxRetryDelayMs: 20 },
    async (tx) => {
      tx1Attempt += 1;
      try {
        await tx.db.selectFrom("counters").select(["id", "val"]).where("id", "in", [10, 20]).execute();
        if (tx1Attempt === 1) {
          tx1ReadDone.resolve();
          await tx2Updated.wait();
        }
        await tx.db.updateTable("counters").set({ val: 2 }).where("id", "=", 10).execute();
        return tx1Attempt;
      } catch (error) {
        if (tx1Attempt === 1) {
          tx1ReadDone.abort(error);
        }
        throw error;
      }
    }
  );

  const tx2Promise = runTransaction(
    observerClient,
    { isolationLevel: "serializable", operationId: "ssi-2", baseRetryDelayMs: 5, maxRetryDelayMs: 20 },
    async (tx) => {
      tx2Attempt += 1;
      try {
        await tx.db.selectFrom("counters").select(["id", "val"]).where("id", "in", [10, 20]).execute();
        if (tx2Attempt === 1) {
          await tx1ReadDone.wait();
        }
        await tx.db.updateTable("counters").set({ val: 3 }).where("id", "=", 20).execute();
        if (tx2Attempt === 1) {
          tx2Updated.resolve();
          await allowTx2Commit.wait();
        }
        return tx2Attempt;
      } catch (error) {
        if (tx2Attempt === 1) {
          tx2Updated.abort(error);
        }
        throw error;
      }
    }
  );

  try {
    // Wait for tx1 to commit first after tx2 has acquired its write lock, forcing SSI 40001 on tx2's commit.
    const res1 = await tx1Promise;
    allowTx2Commit.resolve();
    const res2 = await tx2Promise;
    expect(res1.status).toBe("committed");
    expect(res2.status).toBe("committed");
    if (res1.status !== "committed" || res2.status !== "committed") {
      throw new Error("Expected both SSI transactions to commit after bounded retry");
    }
    expect(Math.max(res1.attempts, res2.attempts)).toBeGreaterThanOrEqual(2);
  } finally {
    const abortErr = new Error("ssi cleanup");
    tx1ReadDone.abort(abortErr);
    tx2Updated.abort(abortErr);
    allowTx2Commit.abort(abortErr);
    await Promise.allSettled([tx1Promise, tx2Promise]);
  }
});

test("retries real PostgreSQL 16 deadlock (40P01) after confirmed rollback and recovers", async () => {
  if (!harness || !urlClient || !observerClient) throw new Error("Clients not started");

  await harness.client.query(
    `INSERT INTO "${TEST_SCHEMA}".counters (id, val) VALUES (30, 100), (40, 200)
     ON CONFLICT (id) DO UPDATE SET val = EXCLUDED.val`
  );

  const tx1Locked30 = createBoundedBarrier("deadlock:tx1-locked-30");
  const tx2Locked40 = createBoundedBarrier("deadlock:tx2-locked-40");
  let tx1Attempt = 0;
  let tx2Attempt = 0;

  const tx1Promise = runTransaction(
    urlClient,
    { operationId: "dl-1", baseRetryDelayMs: 5, maxRetryDelayMs: 25 },
    async (tx) => {
      tx1Attempt += 1;
      try {
        await tx.db.updateTable("counters").set({ val: 101 }).where("id", "=", 30).execute();
        if (tx1Attempt === 1) {
          tx1Locked30.resolve();
          await tx2Locked40.wait();
        }
        await tx.db.updateTable("counters").set({ val: 201 }).where("id", "=", 40).execute();
        return tx1Attempt;
      } catch (error) {
        if (tx1Attempt === 1) {
          tx1Locked30.abort(error);
        }
        throw error;
      }
    }
  );

  const tx2Promise = runTransaction(
    observerClient,
    { operationId: "dl-2", baseRetryDelayMs: 5, maxRetryDelayMs: 25 },
    async (tx) => {
      tx2Attempt += 1;
      try {
        await tx.db.updateTable("counters").set({ val: 202 }).where("id", "=", 40).execute();
        if (tx2Attempt === 1) {
          tx2Locked40.resolve();
          await tx1Locked30.wait();
        }
        await tx.db.updateTable("counters").set({ val: 102 }).where("id", "=", 30).execute();
        return tx2Attempt;
      } catch (error) {
        if (tx2Attempt === 1) {
          tx2Locked40.abort(error);
        }
        throw error;
      }
    }
  );

  try {
    const [res1, res2] = await Promise.all([tx1Promise, tx2Promise]);
    expect(res1.status).toBe("committed");
    expect(res2.status).toBe("committed");
    if (res1.status !== "committed" || res2.status !== "committed") {
      throw new Error("Expected both transactions to commit after deadlock recovery");
    }
    expect(Math.max(res1.attempts, res2.attempts)).toBeGreaterThanOrEqual(2);
  } finally {
    const abortErr = new Error("deadlock cleanup");
    tx1Locked30.abort(abortErr);
    tx2Locked40.abort(abortErr);
    await Promise.allSettled([tx1Promise, tx2Promise]);
  }
});

test("preserves exact PostgreSQL int8 boundaries, SUM(bigint) outside int8, NULL vs 0n, and untouched global pg.types", async () => {
  if (!urlClient) throw new Error("Client not started");

  const globalInt8Before = pgTypes.getTypeParser(PG_TYPE_OIDS.INT8, "text");
  const globalNumericBefore = pgTypes.getTypeParser(PG_TYPE_OIDS.NUMERIC, "text");

  const res = await runTransaction(urlClient, async (tx) => {
    const group = `exact-sum-${generateUuidV7()}`;
    const values = [
      MAX_PG_BIGINT,
      MAX_PG_BIGINT,
      MIN_PG_BIGINT,
      MIN_PG_BIGINT,
      0n,
      MAX_SAFE_PUBLIC_MINOR + 1n
    ];

    for (const amount of values) {
      await tx.db
        .insertInto("ledger_entries")
        .values({
          id: generateUuidV7(),
          group_key: group,
          amount_minor: encodePgInt8(amount),
          optional_minor: amount === 0n ? encodeNullablePgInt8(0n) : encodeNullablePgInt8(null)
        })
        .execute();
    }

    const fetched = await tx.db
      .selectFrom("ledger_entries")
      .select(["amount_minor", "optional_minor"])
      .where("group_key", "=", group)
      .execute();

    const decodedAmounts = fetched.map((r) => decodePgInt8(r.amount_minor));
    const decodedOptionals = fetched.map((r) => decodeNullablePgInt8(r.optional_minor));

    // Sum two MAX_PG_BIGINT rows -> 2^64 - 2, and two MIN_PG_BIGINT rows -> -2^64 (both outside int8).
    const overflowSumRow = await sql<{ total: unknown }>`
      SELECT SUM(amount_minor) AS total
      FROM ledger_entries
      WHERE group_key = ${group} AND amount_minor = ${encodePgInt8(MAX_PG_BIGINT)}
    `.execute(tx.db);

    const negativeOverflowSumRow = await sql<{ total: unknown }>`
      SELECT SUM(amount_minor) AS total
      FROM ledger_entries
      WHERE group_key = ${group} AND amount_minor = ${encodePgInt8(MIN_PG_BIGINT)}
    `.execute(tx.db);

    const emptySumRow = await sql<{ total: unknown }>`
      SELECT SUM(amount_minor) AS total
      FROM ledger_entries
      WHERE group_key = ${"nonexistent-group"}
    `.execute(tx.db);

    const zeroSumRow = await sql<{ total: unknown }>`
      SELECT SUM(amount_minor) AS total
      FROM ledger_entries
      WHERE group_key = ${group} AND amount_minor = '0'
    `.execute(tx.db);

    return {
      decodedAmounts,
      decodedOptionals,
      overflowSum: decodePgNumericIntegral(overflowSumRow.rows[0]?.total),
      negativeOverflowSum: decodePgNumericIntegral(negativeOverflowSumRow.rows[0]?.total),
      emptySum: decodeNullablePgNumericIntegral(emptySumRow.rows[0]?.total),
      zeroSum: decodeNullablePgNumericIntegral(zeroSumRow.rows[0]?.total)
    };
  });

  expect(res.status).toBe("committed");
  if (res.status !== "committed") throw new Error("Expected committed");

  expect(res.value.decodedAmounts).toEqual(
    expect.arrayContaining([MAX_PG_BIGINT, MIN_PG_BIGINT, 0n, MAX_SAFE_PUBLIC_MINOR + 1n])
  );
  expect(res.value.decodedOptionals.filter((v) => v === null)).toHaveLength(5);
  expect(res.value.decodedOptionals.filter((v) => v === 0n)).toHaveLength(1);
  expect(res.value.overflowSum).toBe(MAX_PG_BIGINT * 2n);
  expect(res.value.negativeOverflowSum).toBe(MIN_PG_BIGINT * 2n);
  expect(res.value.emptySum).toBeNull();
  expect(res.value.zeroSum).toBe(0n);

  expect(pgTypes.getTypeParser(PG_TYPE_OIDS.INT8, "text")).toBe(globalInt8Before);
  expect(pgTypes.getTypeParser(PG_TYPE_OIDS.NUMERIC, "text")).toBe(globalNumericBefore);
});

test("keeps an injected pg.Pool open and usable after Rooqx DatabaseClient shutdown", async () => {
  if (!harness) throw new Error("Harness not started");
  const hostPool = new Pool({ connectionString: harness.databaseUrl, max: 2 });
  extraPoolsToClose.push(hostPool);

  try {
    const config = parseConfig({
      environment: "test",
      deployment: "local",
      database: hostPool,
      schema: TEST_SCHEMA
    });
    const client = createDatabaseClientFromConfig<IntegrationDb>(config);

    const txRes = await runTransaction(client, async (tx) => {
      const ts = await tx.readClockTimestamp();
      return ts.getTime();
    });
    expect(txRes.status).toBe("committed");

    await client.close();
    await client.kysely.destroy();
    await client.close();

    expect(client.isClosed()).toBe(true);
    expect(hostPool.ended).toBe(false);

    const hostCheck = await hostPool.query<{ ok: number }>("SELECT 1 AS ok");
    expect(hostCheck.rows[0]?.ok).toBe(1);
  } finally {
    await hostPool.end();
  }
});
