import { sql } from "kysely";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import { createDatabaseClientFromConfig, type DatabaseClient, type PgPoolLike, type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 } from "../../src/infra/database/uuid";
import {
  claimCommand, completeLocalCommand, completeRecoveredCommand, preparePossibleSend, releaseCommand, renewCommand,
  type ClaimResult, type CommandChecks, type CommandLease, type CommandRequest
} from "../../src/orchestration/idempotency/commands";
import { asRole, install, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";

type Tx = DatabaseTransaction<DatabaseSchema>;
type Db = DatabaseClient<DatabaseSchema>;
const schema = "command_test";
let h: PostgresHarness;
let project: string;
let a: Db;
let b: Db;
let aPool: Pool;
let bPool: Pool;

function runtimePool(): Pool {
  return new Pool({ connectionString: h.databaseUrl, max: 1, options: `-c role=${roles.runtime}` });
}

function client(pool: Pool | PgPoolLike): Db {
  return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
}

beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  project = (await h.client.query<{ id: string }>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  // These two tables exist only in this disposable suite, not in the installed application.
  await h.client.query(`CREATE TABLE ${schema}.fixture_balance (owner_scope text PRIMARY KEY, units integer NOT NULL CHECK (units >= 0));
    CREATE TABLE ${schema}.fixture_effect (id uuid PRIMARY KEY, owner_scope text NOT NULL, expires_at timestamptz);
    GRANT SELECT, INSERT, UPDATE ON ${schema}.fixture_balance, ${schema}.fixture_effect TO "${roles.runtime}"`);
  aPool = runtimePool();
  bPool = runtimePool();
  a = client(aPool);
  b = client(bPool);
  for (const pool of [aPool, bPool]) {
    expect((await pool.query("SELECT current_user AS role")).rows[0].role).toBe(roles.runtime);
  }
  expect((await aPool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid)
    .not.toBe((await bPool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
});

afterAll(async () => {
  await Promise.allSettled([a?.close(), b?.close()]);
  await Promise.allSettled([aPool?.end(), bPool?.end()]);
  await h?.stop();
});

function request(ownerScope = generateUuidV7()): CommandRequest {
  return { projectId: project, environment: "live", ownerScope, operationKind: "fixture.debit",
    keys: { explicit: generateUuidV7() }, intent: { terms: { units: "10", snapshot: { price: "100", currency: "USD" } } } };
}

function checks(r: CommandRequest, actorRef = "staff-a", authorized = true): CommandChecks {
  return {
    async authorize() { return authorized ? { scope: { ...r }, actorRef } : null; },
    async validateReplay(tx, scope, result) {
      const record = (await sql<{ expires_at: Date | null }>`
        SELECT expires_at FROM fixture_effect WHERE id = ${result.resourceId} AND owner_scope = ${scope.ownerScope}
      `.execute(tx.db)).rows[0];
      if (record === undefined) return "missing";
      return record.expires_at !== null && record.expires_at <= await tx.readClockTimestamp() ? "expired" : "available";
    }
  };
}

async function committed<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

function leaseOf(result: ClaimResult, kind: "execute" | "recover" = "execute"): CommandLease {
  expect(result.kind).toBe(kind);
  if (result.kind !== "execute" && result.kind !== "recover") throw new Error("Expected a lease");
  return result.lease;
}

async function claim(db: Db, r: CommandRequest, c = checks(r)): Promise<ClaimResult> {
  return committed(db, tx => claimCommand(tx, r, c));
}

async function expire(lease: CommandLease): Promise<void> {
  // Advance the fixture deadline instead of sleeping for a real minute.
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [lease.commandId]);
}

async function effect(tx: Tx, lease: CommandLease, id: string, expiresAt: Date | null = null): Promise<string> {
  await sql`INSERT INTO fixture_effect (id, owner_scope, expires_at) VALUES (${id}, ${lease.ownerScope}, ${expiresAt})`.execute(tx.db);
  return id;
}

async function countEffects(ownerScope: string): Promise<number> {
  return Number((await h.client.query(`SELECT count(*) FROM ${schema}.fixture_effect WHERE owner_scope=$1`, [ownerScope])).rows[0].count);
}

test("required identity, source disagreement and authorization fail before admitting work", async () => {
  const r = request();
  await expect(claim(a, { ...r, keys: {} })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REQUIRED" });
  await expect(claim(a, { ...r, keys: { explicit: "one", header: "two" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(claim(a, { ...r, ownerScope: "bad owner" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(claim(a, r, checks(r, "other", false))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect((await h.client.query(`SELECT count(*) FROM ${schema}.idempotency_keys WHERE owner_scope=$1`, [r.ownerScope])).rows[0].count).toBe("0");
});

test("two authorized actors replay the same immutable operation; different owner, mode, kind and keys stay separate", async () => {
  const r = request();
  const lease = leaseOf(await claim(a, r));
  const result = await committed(a, tx => completeLocalCommand(tx, lease, (t, id) => effect(t, lease, id)));
  const replay = await claim(b, r, checks(r, "staff-b"));
  expect(replay).toEqual({ kind: "replay", commandId: lease.commandId, result });
  await expect(claim(b, r, checks({ ...r, ownerScope: generateUuidV7() }, "unrelated"))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  const changed = await claim(b, { ...r, intent: { terms: { units: "10", snapshot: { price: "101", currency: "USD" } } } });
  expect(changed).toMatchObject({ kind: "blocked", error: { code: "IDEMPOTENCY_CONFLICT" } });
  for (const independent of [
    { ...r, keys: { explicit: generateUuidV7() } }, { ...r, ownerScope: generateUuidV7() },
    { ...r, environment: "test" as const }, { ...r, operationKind: "fixture.other" }
  ]) {
    expect(leaseOf(await claim(b, independent)).commandId).not.toBe(lease.commandId);
  }
  const actors = await h.client.query(`SELECT actor_ref FROM ${schema}.audit_logs WHERE command_ref=$1 AND action='command.replay'`, [lease.commandId]);
  expect(actors.rows.map(row => row.actor_ref)).toEqual(["staff-b"]);
  expect(await countEffects(r.ownerScope)).toBe(1);
});

test("concurrent independent admissions serialize on the unique identity and elect one owner", async () => {
  const r = request();
  let admit!: () => void;
  const admitted = new Promise<void>(resolve => { admit = resolve; });
  let unblock!: () => void;
  const release = new Promise<void>(resolve => { unblock = resolve; });
  const first = committed(a, async tx => {
    const result = await claimCommand(tx, r, checks(r));
    admit();
    await release;
    return result;
  });
  let second: Promise<ClaimResult> | undefined;
  try {
    // The first transaction deliberately retains its uncommitted unique entry.
    await Promise.race([admitted, first]);
    const pid = (await bPool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    second = claim(b, r, checks(r, "staff-b"));
    const deadline = Date.now() + 5_000;
    let waiting = false;
    while (Date.now() < deadline) {
      const row = (await h.client.query("SELECT cardinality(pg_blocking_pids($1)) AS blockers", [pid])).rows[0];
      if (row.blockers > 0) { waiting = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);
    unblock();
    const [one, two] = await Promise.all([first, second]);
    expect(one.kind).toBe("execute");
    expect(two).toMatchObject({ kind: "blocked", error: { code: "IDEMPOTENCY_IN_PROGRESS" } });
  } finally {
    unblock();
    await Promise.allSettled([first, ...(second === undefined ? [] : [second])]);
  }
});

test("60-second renewal and fenced recovery: stale sender cannot renew, complete or release", async () => {
  const r = request();
  const first = leaseOf(await claim(a, r));
  await committed(a, tx => renewCommand(tx, first));
  const renewed = (await h.client.query(`SELECT extract(epoch FROM lease_until-clock_timestamp()) AS seconds FROM ${schema}.idempotency_keys WHERE id=$1`, [first.commandId])).rows[0].seconds;
  expect(Number(renewed)).toBeGreaterThan(55);
  expect(Number(renewed)).toBeLessThanOrEqual(60);
  const resourceId = await committed(a, tx => preparePossibleSend(tx, first, (t, id) => effect(t, first, id)));
  await expire(first);
  const recovered = await claim(b, r, checks(r, "staff-b"));
  const successor = leaseOf(recovered, "recover");
  expect(recovered).toMatchObject({ resourceId });
  expect(BigInt(successor.generation)).toBe(BigInt(first.generation) + 1n);
  await expect(committed(a, tx => renewCommand(tx, first))).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
  await expect(committed(a, tx => releaseCommand(tx, first))).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
  await expect(committed(a, tx => completeRecoveredCommand(tx, first, async () => "not_applied"))).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
  await expect(committed(b, tx => completeLocalCommand(tx, successor, async () => generateUuidV7()))).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  const outcome = await committed(b, tx => completeRecoveredCommand(tx, successor, async (_t, id) => {
    expect(id).toBe(resourceId);
    return "applied";
  }));
  await expect(committed(a, tx => completeRecoveredCommand(tx, first, async () => "not_applied"))).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
  await expect(committed(a, tx => releaseCommand(tx, first))).rejects.toMatchObject({ code: "IDEMPOTENCY_IN_PROGRESS" });
  expect(await claim(a, r)).toMatchObject({ kind: "replay", result: outcome });
  expect(await countEffects(r.ownerScope)).toBe(1);
});

test("actual COMMIT with lost acknowledgement, reclaim before completion and cache eviction preserve one local effect", async () => {
  const r = request();
  const original = leaseOf(await claim(a, r));
  await expire(original);
  const lease = leaseOf(await claim(b, r));
  expect(BigInt(lease.generation)).toBe(BigInt(original.generation) + 1n);
  const pool = runtimePool();
  // Fault injection forwards every statement to real PostgreSQL, then drops only the COMMIT reply.
  const faultPool: PgPoolLike = {
    query: () => { throw new Error("use checked-out connection"); },
    async connect() {
      const c = await pool.connect();
      return {
        async query<Row>(config: PgQueryConfig) {
          const q = await c.query({ text: config.text, values: [...(config.values ?? [])], ...(config.types === undefined ? {} : { types: config.types }) });
          if (config.text === "COMMIT") throw Object.assign(new Error("synthetic lost COMMIT reply"), { code: "ECONNRESET" });
          return { command: q.command, rows: q.rows as Row[], rowCount: q.rowCount };
        },
        release: error => c.release(error)
      };
    }
  };
  const faultClient = client(faultPool);
  try {
    const lost = await runTransaction(faultClient, { operationId: lease.commandId }, tx =>
      completeLocalCommand(tx, lease, (t, id) => effect(t, lease, id)));
    expect(lost).toMatchObject({ status: "outcome_unknown", operationId: lease.commandId });
  } finally {
    await faultClient.close();
    await pool.end();
  }
  expect(await countEffects(r.ownerScope)).toBe(1);
  const replay = await claim(a, r);
  expect(replay).toEqual({ kind: "replay", commandId: lease.commandId, result: { resourceId: lease.commandId, outcome: "applied" } });
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET cache_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [lease.commandId]);
  await asRole(h, roles.cleanup, c => c.query(`SELECT ${schema}.cleanup_expired()`));
  expect((await h.client.query(`SELECT safe_response FROM ${schema}.idempotency_keys WHERE id=$1`, [lease.commandId])).rows[0].safe_response).toBeNull();
  expect(await claim(b, r)).toEqual(replay);
  expect(await countEffects(r.ownerScope)).toBe(1);
});

test("known local rollback and insufficient fixture balance can retry the same identity after top-up", async () => {
  const r = request();
  const first = leaseOf(await claim(a, r));
  await h.client.query(`INSERT INTO ${schema}.fixture_balance VALUES ($1,0)`, [r.ownerScope]);
  await expect(committed(a, tx => completeLocalCommand(tx, first, async (t, id) => {
    await effect(t, first, id);
    const debit = await sql`UPDATE fixture_balance SET units=units-10 WHERE owner_scope=${r.ownerScope} AND units>=10 RETURNING units`.execute(t.db);
    if (debit.rows.length === 0) throw new RooqxError("TRANSACTION_ROLLBACK");
    return id;
  }))).rejects.toMatchObject({ code: "TRANSACTION_ROLLBACK" });
  expect(await countEffects(r.ownerScope)).toBe(0);
  await committed(a, tx => releaseCommand(tx, first));
  await h.client.query(`UPDATE ${schema}.fixture_balance SET units=10 WHERE owner_scope=$1`, [r.ownerScope]);
  const next = leaseOf(await claim(b, r));
  expect(next.commandId).toBe(first.commandId);
  await committed(b, tx => completeLocalCommand(tx, next, async (t, id) => {
    await sql`UPDATE fixture_balance SET units=units-10 WHERE owner_scope=${r.ownerScope} AND units>=10`.execute(t.db);
    return effect(t, next, id);
  }));
  expect(await countEffects(r.ownerScope)).toBe(1);
  expect((await h.client.query(`SELECT units FROM ${schema}.fixture_balance WHERE owner_scope=$1`, [r.ownerScope])).rows[0].units).toBe(0);
});

test("missing binding after possible send stays unresolved", async () => {
  const broken = request();
  const lease = leaseOf(await claim(a, broken));
  // Model prior inconsistent durable state using the privileged fixture connection.
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET state='pending', lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [lease.commandId]);
  expect(await claim(b, broken)).toMatchObject({ kind: "blocked", error: { code: "OUTCOME_UNKNOWN" } });
  expect(await claim(a, broken)).toMatchObject({ kind: "blocked", error: { code: "OUTCOME_UNKNOWN" } });
  expect((await h.client.query(`SELECT state,resource_id FROM ${schema}.idempotency_keys WHERE id=$1`, [lease.commandId])).rows[0]).toEqual({ state: "review", resource_id: null });

});

test("revalidates the real scoped checkout session after expiry; never persists a capability", async () => {
  const r = { ...request(), operationKind: "checkout.create" };
  const lease = leaseOf(await claim(a, r));
  const scope = { project_id: r.projectId, environment: r.environment };
  const order = generateUuidV7(), revision = generateUuidV7();
  const resource = await committed(a, tx => completeLocalCommand(tx, lease, async (t, id) => {
    await t.db.insertInto("customers").values({ ...scope, id: r.ownerScope, external_id: r.ownerScope }).execute();
    await t.db.insertInto("orders").values({ ...scope, id: order, customer_id: r.ownerScope, external_ref: order }).execute();
    await t.db.insertInto("order_revisions").values({
      ...scope, id: revision, customer_id: r.ownerScope, order_id: order, amount_minor: "100", currency: "USD",
      revision: 1, mode: "payment", terms: "{}", terms_hash: "synthetic"
    }).execute();
    await t.db.insertInto("checkout_sessions").values({
      ...scope, id, customer_id: r.ownerScope, order_id: order, revision_id: revision,
      expires_at: new Date(0), state: "open"
    }).execute();
    return id;
  }));
  const scopedChecks: CommandChecks = {
    ...checks(r),
    async validateReplay(tx, authorized, result) {
      const session = await tx.db.selectFrom("checkout_sessions").select(["expires_at", "state"])
        .where("id", "=", result.resourceId).where("project_id", "=", authorized.projectId)
        .where("environment", "=", authorized.environment).where("customer_id", "=", authorized.ownerScope)
        .forUpdate().executeTakeFirst();
      if (!session) return "missing";
      return session.state !== "open" || session.expires_at <= await tx.readClockTimestamp() ? "expired" : "available";
    }
  };
  expect(await claim(b, r, scopedChecks)).toMatchObject({ kind: "blocked", error: { code: "SESSION_EXPIRED" } });
  const saved = (await h.client.query(`SELECT safe_response FROM ${schema}.idempotency_keys WHERE id=$1`, [lease.commandId])).rows[0].safe_response;
  expect(saved).toEqual(resource);
});

test("saved normalization version fails closed and runtime cannot replace identity or erase history", async () => {
  const r = request();
  const lease = leaseOf(await claim(a, r));
  await expect(aPool.query(`UPDATE ${schema}.idempotency_keys SET request_hash='replacement' WHERE id=$1`, [lease.commandId])).rejects.toMatchObject({ code: "42501" });
  await expect(aPool.query(`DELETE FROM ${schema}.idempotency_keys WHERE id=$1`, [lease.commandId])).rejects.toMatchObject({ code: "42501" });
  await expect(aPool.query(`UPDATE ${schema}.audit_logs SET actor_ref='replacement' WHERE command_ref=$1`, [lease.commandId])).rejects.toMatchObject({ code: "42501" });
  await h.client.query(`UPDATE ${schema}.idempotency_keys SET hash_version=99 WHERE id=$1`, [lease.commandId]);
  await expect(claim(b, r)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect((await h.client.query(`SELECT generation,hash_version FROM ${schema}.idempotency_keys WHERE id=$1`, [lease.commandId])).rows[0]).toEqual({ generation: lease.generation, hash_version: 99 });
});
