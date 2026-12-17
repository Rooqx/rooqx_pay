import type { Client } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  startPostgres,
  verifyTransactionVisibility,
  type PostgresHarness
} from "./postgres";

let harness: PostgresHarness | undefined;

beforeAll(async () => {
  harness = await startPostgres();
});

// Always release remaining sessions and stop the container, even when a test fails.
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
  let clientA: Client | undefined;
  let clientB: Client | undefined;

  try {
    clientA = await harness.connect();
    clientB = await harness.connect();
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
    // Release sessions via harness.close() so stop() does not close them a second time.
    await Promise.allSettled([
      clientA ? harness.close(clientA) : Promise.resolve(),
      clientB ? harness.close(clientB) : Promise.resolve()
    ]);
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

  await verifyTransactionVisibility(harness, rowId, expectedValue);
});
