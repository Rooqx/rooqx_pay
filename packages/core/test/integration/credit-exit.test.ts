import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { balance, grant, reconcileLots, spend } from "../../src/domain/credits/ledger";
import { claimCommand, completeLocalCommand, releaseCommand, renewCommand,
  type ClaimResult, type CommandChecks, type CommandLease, type CommandRequest } from "../../src/orchestration/idempotency/commands";
import { asRole, install, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";

const schema = "credit_exit";
let h: PostgresHarness;
let projectId: string;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
type Tx = DatabaseTransaction<DatabaseSchema>;
async function committed<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}
function lease(result: ClaimResult): CommandLease {
  expect(result.kind).toBe("execute");
  if (result.kind !== "execute") throw new Error("Expected local work claim");
  return result.lease;
}
function checks(request: CommandRequest, authorized = true): CommandChecks {
  return {
    authorize: async () => authorized ? { scope: request, actorRef: "synthetic-reviewer" } : null,
    async validateReplay(tx, scope, result) {
      const row = await tx.db.selectFrom("credit_ledger_entries").select("id")
        .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
        .where("customer_id", "=", scope.ownerScope)
        .where(request.operationKind === "credits.grant" ? "bucket_id" : "group_id", "=", result.resourceId)
        .executeTakeFirst();
      return row ? "available" : "missing";
    }
  };
}
const claim = (r: CommandRequest) => committed(tx => claimCommand(tx, r, checks(r)));
async function expire(l: CommandLease) {
  // Deterministically pass the lease deadline; no wall-clock minute is skipped in production.
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [l.commandId]);
}
async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  expect(await exited).toEqual([null, "SIGKILL"]);
}
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{ id: string }>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({ connectionString: h.databaseUrl, options: `-c role=${roles.runtime}`, max: 2 });
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
  expect((await pool.query("SELECT current_user AS role")).rows[0].role).toBe(roles.runtime);
});
afterAll(async () => { await db?.close(); await pool?.end(); await h?.stop(); });

for (const kind of ["grant", "spend"] as const) for (const boundary of ["beforeCommit", "afterCommit"] as const) {
  test(`T02: SIGKILL ${kind} ${boundary}, reclaim, stale fencing and cache eviction preserve one credit effect`, async () => {
    const customerId = id();
    await h.client.query(`INSERT INTO ${schema}.customers(id,project_id,environment,external_id) VALUES($1::uuid,$2,'test',$1::text)`, [customerId, projectId]);
    const scope = { projectId, environment: "test" as const, customerId };
    if (kind === "spend") for (const units of [3n, 7n]) {
      // Give the three-unit lot a nearer expiry so allocation never depends on random UUID order.
      await committed(tx => grant(tx, { ...scope, groupId: id(), reason: "synthetic-seed" }, units, units === 3n ? new Date("2100-01-01") : null));
    }
    const r: CommandRequest = { projectId, environment: "test", ownerScope: customerId,
      operationKind: `credits.${kind}`, keys: { explicit: "synthetic-stable-command" }, intent: { terms: { units: "8" } } };
    const original = lease(await claim(r));
    expect(await claim(r)).toMatchObject({ kind: "blocked", error: { code: "IDEMPOTENCY_IN_PROGRESS" } });
    await expire(original);
    const successor = lease(await claim(r));
    expect(successor.commandId).toBe(original.commandId);
    expect(BigInt(successor.generation)).toBe(BigInt(original.generation) + 1n);
    for (const attempt of [
      (tx: Tx) => renewCommand(tx, original), (tx: Tx) => releaseCommand(tx, original),
      (tx: Tx) => completeLocalCommand(tx, original, async () => { throw new Error("Stale work ran"); })
    ]) await expect(committed<unknown>(attempt)).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });

    const child = fork(fileURLToPath(new URL("./exit-fixtures/credit-worker.ts", import.meta.url)), [], {
      execArgv: ["--import", fileURLToPath(new URL("./exit-fixtures/loader.mjs", import.meta.url))],
      stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    let diagnostic = "";
    child.stderr?.on("data", chunk => { diagnostic += String(chunk); });
    try {
      const reached = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Credit worker boundary timed out")), 10_000);
        child.once("message", message => { clearTimeout(timer); resolve(message); });
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error(`Worker exited before boundary: ${diagnostic}`)); });
      });
      child.send({ databaseUrl: h.databaseUrl, role: roles.runtime, schema, lease: successor, kind, boundary });
      expect(await reached).toEqual({ boundary });
      // An independent connection sees both the financial effect and command completion, or neither.
      const before = (await h.client.query(`SELECT state FROM ${schema}.idempotency_keys WHERE id=$1`, [successor.commandId])).rows[0];
      expect(before.state).toBe(boundary === "afterCommit" ? "completed" : "claimed");
      const visible = (await h.client.query(`SELECT count(*)::text AS count FROM ${schema}.credit_ledger_entries WHERE group_id=$1`, [successor.commandId])).rows[0];
      expect(visible.count).toBe(boundary === "beforeCommit" ? "0" : kind === "grant" ? "1" : "2");
    } finally { await kill(child); }

    if (boundary === "beforeCommit") {
      await expire(successor);
      const next = lease(await claim(r));
      expect(BigInt(next.generation)).toBe(BigInt(successor.generation) + 1n);
      await committed(tx => completeLocalCommand(tx, next, async (t, groupId) => {
        const command = { ...scope, groupId, reason: "synthetic-exit" };
        if (kind === "grant") return grant(t, command, 8n);
        const result = await spend(t, command, 8n);
        expect(result.status).toBe("applied");
        return groupId;
      }));
    }
    const replay = await claim(r);
    expect(replay).toMatchObject({ kind: "replay", commandId: original.commandId, result: { outcome: "applied" } });
    // Simulate elapsed cache retention, then use the actual restricted cleanup function.
    await h.client.query(`UPDATE ${schema}.idempotency_keys SET cache_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [original.commandId]);
    await asRole(h, roles.cleanup, c => c.query(`SELECT ${schema}.cleanup_expired()`));
    const evicted = (await h.client.query(`SELECT safe_response,cache_until < clock_timestamp() AS expired FROM ${schema}.idempotency_keys WHERE id=$1`, [original.commandId])).rows[0];
    expect(evicted).toEqual({ safe_response: null, expired: true });
    expect(await claim(r)).toEqual(replay);
    await expect(committed(tx => claimCommand(tx, r, checks(r, false)))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await claim({ ...r, intent: { terms: { units: "9" } } })).toMatchObject({ kind: "blocked", error: { code: "IDEMPOTENCY_CONFLICT" } });
    await expect(committed(tx => releaseCommand(tx, successor))).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
    expect(await committed(tx => balance(tx, scope))).toEqual({ available: kind === "grant" ? 8n : 2n, held: 0n, expired: 0n });
    const postings = (await h.client.query(`SELECT group_id,delta::text FROM ${schema}.credit_ledger_entries WHERE group_id=$1 ORDER BY sequence_no`, [original.commandId])).rows;
    expect(postings.map(p => p.delta)).toEqual(kind === "grant" ? ["8"] : ["-3", "-5"]);
    for (const lot of await committed(tx => reconcileLots(tx, scope))) {
      expect(lot.hasPostings).toBe(true);
      expect(lot.remaining).toBe(lot.posted);
      expect(lot.remaining).toBeGreaterThanOrEqual(0n);
    }
    console.info(JSON.stringify({ scenario: "T02", kind, boundary, signal: "SIGKILL", groups: [...new Set(postings.map(p => p.group_id))].length, deltas: postings.map(p => p.delta), cache: "evicted", replay: "stable" }));
  });
}
