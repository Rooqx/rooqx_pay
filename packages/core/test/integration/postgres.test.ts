import { afterAll, beforeAll, expect, test } from "vitest";
import { startPostgres } from "./postgres";

let harness: Awaited<ReturnType<typeof startPostgres>> | undefined;
beforeAll(async () => { harness = await startPostgres(); });
afterAll(async () => { await harness?.stop(); });

test("harness connects to real PostgreSQL 16", async () => {
  if (!harness) throw new Error("PostgreSQL harness did not start");
  const result = await harness.client.query<{ server_version_num: string }>(
    "SHOW server_version_num"
  );
  expect(Number(result.rows[0]?.server_version_num)).toBeGreaterThanOrEqual(160000);
  expect(Number(result.rows[0]?.server_version_num)).toBeLessThan(170000);
  expect((await harness.client.query("SELECT 1 AS ready")).rows[0]?.ready).toBe(1);
});
