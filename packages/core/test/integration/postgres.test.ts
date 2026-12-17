import { afterAll, beforeAll, expect, test } from "vitest";
import { createDeferred, startPostgres, type PostgresHarness } from "./postgres";

let harness: PostgresHarness | undefined;

beforeAll(async () => {
  harness = await startPostgres();
});

// Always release clients and stop the container, even when a test fails.
afterAll(async () => {
  await harness?.stop();
});

test("harness connects to real PostgreSQL 16", async () => {
  if (!harness) throw new Error("PostgreSQL harness did not start");
  const result = await harness.client.query<{ server_version_num: string }>(
    "SHOW server_version_num"
  );
  expect(Number(result.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(160000);
  expect(Number(result.rows[0]?.server_version_num)).toBeLessThan(170000);
  expect((await harness.client.query("SELECT 1 AS ready")).rows[0]?.ready).toBe(1);
});

test("opens independent client connections with distinct backend IDs", async () => {
  if (!harness) throw new Error("PostgreSQL harness did not start");
  const [clientA, clientB] = await Promise.all([harness.connect(), harness.connect()]);

  try {
    const [resA, resB] = await Promise.all([
      clientA.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"),
      clientB.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ]);
    const pidA = resA.rows[0]?.pid;
    const pidB = resB.rows[0]?.pid;

    expect(typeof pidA).toBe("number");
    expect(typeof pidB).toBe("number");
    expect(pidA).toBeGreaterThan(0);
    expect(pidB).toBeGreaterThan(0);
    expect(pidA).not.toBe(pidB);
  } finally {
    await Promise.allSettled([clientA.end(), clientB.end()]);
  }
});

test("isolates uncommitted writes across independent clients until commit", async () => {
  if (!harness) throw new Error("PostgreSQL harness did not start");

  await harness.client.query(`
    CREATE TABLE IF NOT EXISTS harness_tx_visibility (
      id TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  const rowId = "tx-visibility-probe";
  const expectedValue = "committed-row";
  await harness.client.query("DELETE FROM harness_tx_visibility WHERE id = $1", [rowId]);

  const [writer, reader] = await Promise.all([harness.connect(), harness.connect()]);
  const inserted = createDeferred();
  const checkedBeforeCommit = createDeferred();
  const committed = createDeferred();

  try {
    await Promise.all([
      (async () => {
        try {
          await writer.query("BEGIN");
          await writer.query(
            "INSERT INTO harness_tx_visibility (id, value) VALUES ($1, $2)",
            [rowId, expectedValue]
          );
          inserted.resolve();
          await checkedBeforeCommit.promise;
          await writer.query("COMMIT");
          committed.resolve();
        } catch (error) {
          await writer.query("ROLLBACK").catch(() => undefined);
          inserted.reject(error);
          committed.reject(error);
          throw error;
        }
      })(),
      (async () => {
        try {
          await inserted.promise;
          const beforeCommit = await reader.query<{ value: string }>(
            "SELECT value FROM harness_tx_visibility WHERE id = $1",
            [rowId]
          );
          expect(beforeCommit.rows).toHaveLength(0);
          checkedBeforeCommit.resolve();

          await committed.promise;
          const afterCommit = await reader.query<{ value: string }>(
            "SELECT value FROM harness_tx_visibility WHERE id = $1",
            [rowId]
          );
          expect(afterCommit.rows).toEqual([{ value: expectedValue }]);
        } catch (error) {
          checkedBeforeCommit.reject(error);
          throw error;
        }
      })()
    ]);
  } finally {
    await Promise.allSettled([writer.end(), reader.end()]);
  }
});
