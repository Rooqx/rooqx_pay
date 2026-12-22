import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Pool } from "pg";
import { createInitialMigration } from "../../src/infra/database/migrations/001_init";
import { defineMigration, validateMigrationSequence } from "../../src/infra/database/migrations/history";
import { createMigrationAuthority, runMigrations, deriveMigrationLockKey, type MigrationRunResult } from "../../src/infra/database/migrations/runner";
import type { PgPoolLike, PgQueryConfig, PgQueryResult } from "../../src/infra/database/client";
import { generateUuidV7, isUuidV7 } from "../../src/infra/database/uuid";
import { financialGraph, insert, insertGraph, install, ownerPool, provision, roles, hasInstallerLockPair, type InstallerLockRow, type Row } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";

let h: PostgresHarness;
let project: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h,"rooqx_pay",true);
  project = (await h.client.query<{id: string}>("SELECT id FROM rooqx_pay.projects")).rows[0]!.id;
});
afterAll(async () => { await h?.stop(); });

test.each(["rooqx_pay", "tenant_pay"])("T09: complete catalog, ownership, history identity and stable default seed in %s", async schema => {
  await install(h, schema,true);
  const source = readFileSync(new URL("../../src/infra/database/migrations/001_init.sql", import.meta.url), "utf8");
  const tables = [...source.matchAll(/CREATE TABLE \{\{schema\}\}\.(\w+)/g)].map(m => m[1]!).sort();
  const actual = await h.client.query<{relname: string; owner: string}>(`SELECT c.relname, r.rolname AS owner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_roles r ON r.oid=c.relowner WHERE n.nspname=$1 AND c.relkind='r' ORDER BY c.relname`, [schema]);
  expect(actual.rows.map(r => r.relname)).toEqual([...tables, "rqxp_schema_migrations"].sort());
  expect(actual.rows.every(r => r.owner === roles.owner)).toBe(true);
  const triggers = await h.client.query<{tgname: string}>(`SELECT t.tgname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND NOT t.tgisinternal`, [schema]);
  expect(triggers.rows.filter(r => r.tgname === "protect_history")).toHaveLength(9);
  expect(triggers.rows.filter(r => r.tgname === "protect_binding")).toHaveLength(4);
  const indexes = await h.client.query<{indexname: string; indexdef: string}>("SELECT indexname, indexdef FROM pg_catalog.pg_indexes WHERE schemaname=$1", [schema]);
  for (const name of ["current_credential", "one_subscription_slot", "one_open_checkout_attempt"]) expect(indexes.rows.find(r => r.indexname === name)?.indexdef).toContain("WHERE");
  const inspect = () => h.client.query<{id: string; slug: string; oid: number; checksum: string}>(`SELECT p.*, c.oid, m.checksum FROM "${schema}".projects p CROSS JOIN "${schema}".rqxp_schema_migrations m JOIN pg_catalog.pg_class c ON c.oid='"${schema}".rqxp_schema_migrations'::regclass`);
  const before = await inspect();
  expect(before.rows).toHaveLength(1);
  expect(before.rows[0]!.slug).toBe("default");
  expect(isUuidV7(before.rows[0]!.id)).toBe(true);
  expect(before.rows[0]!.checksum).toBe(createInitialMigration(roles).checksum);
  await install(h, schema,true);
  expect((await inspect()).rows).toEqual(before.rows);
});

test("T09: checksum drift prevents any new effects", async () => {
  const pool = ownerPool(h), authority = createMigrationAuthority({pool});
  try {
    const original = validateMigrationSequence([createInitialMigration(roles)])[0]!;
    const drift = defineMigration({version: 1, name: "001_init", steps: [...original.steps, "SELECT 1"]});
    const later = defineMigration({version: 2, name: "002_marker", steps: ["CREATE TABLE {{schema}}.must_not_exist (id integer)"]});
    await expect(runMigrations({authority, migrations: [drift, later]})).rejects.toMatchObject({code: "VALIDATION_ERROR"});
    expect((await h.client.query("SELECT to_regclass('rooqx_pay.must_not_exist') AS found")).rows[0].found).toBeNull();
    expect((await h.client.query("SELECT count(*) FROM rooqx_pay.rqxp_schema_migrations")).rows[0].count).toBe("1");
  } finally { await authority.close(); await pool.end(); }
});

const ownershipCases = [
  ["order_revisions", "customer_id"], ["checkout_sessions", "customer_id"],
  ["subscriptions", "account_id"], ["billing_occurrences", "customer_id"], ["billing_occurrences", "account_id"],
  ["provider_transactions", "customer_id"], ["provider_transactions", "account_id"],
  ["payments", "customer_id"], ["payments", "account_id"],
  ["purchase_receipts", "customer_id"], ["entitlement_grants", "customer_id"],
  ["refunds", "customer_id"], ["refunds", "account_id"],
  ["adjustment_cases", "customer_id"], ["payment_events", "customer_id"], ["subscription_events", "customer_id"],
  ["credit_ledger_entries", "customer_id"], ["refund_assessments", "customer_id"]
] as const;

test.each(ownershipCases)("T07: %s.%s rejects another existing owner with no partial graph", async (table, column) => {
  await h.client.query("BEGIN");
  try {
    const control = financialGraph(project);
    await insertGraph(h.client, "rooqx_pay", control);
    await h.client.query("ROLLBACK");
    await h.client.query("BEGIN");
    const candidate = financialGraph(project);
    const row = candidate.rows.find(([t]) => t === table)![1];
    row[column] = column === "account_id" ? candidate.otherAccount : candidate.otherCustomer;
    for (const [name, value] of candidate.rows) {
      if (name === table) {
        await expect(insert(h.client, "rooqx_pay", name, value)).rejects.toMatchObject({code: "23503"});
        break;
      }
      await insert(h.client, "rooqx_pay", name, value);
    }
    await h.client.query("ROLLBACK");
    expect((await h.client.query("SELECT id FROM rooqx_pay.customers WHERE id=$1", [candidate.customer])).rowCount).toBe(0);
  } finally { await h.client.query("ROLLBACK"); }
});

test.each(["checkout_sessions", "provider_transactions", "payments", "refunds", "entitlement_grants", "subscriptions", "credit_ledger_entries", "refund_assessments"])("T07: %s rejects test-to-live relationships", async table => {
  await h.client.query("BEGIN");
  try {
    await insertGraph(h.client, "rooqx_pay", financialGraph(project, "live"));
    const graph = financialGraph(project);
    const target = graph.rows.find(([t]) => t === table)![1];
    target.environment = "live";
    await expect(insertGraph(h.client, "rooqx_pay", graph)).rejects.toMatchObject({code: "23503"});
  } finally { await h.client.query("ROLLBACK"); }
});

test("T07: payment/refund and purchased bucket references cannot cross two valid graphs", async () => {
  await h.client.query("BEGIN");
  try {
    const a = financialGraph(project), b = financialGraph(project);
    await insertGraph(h.client, "rooqx_pay", a);
    await insertGraph(h.client, "rooqx_pay", b);
    for (const [table, column, foreign] of [["payment_events", "refund_id", b.refund], ["refund_assessments", "bucket_id", b.bucket], ["entitlement_grants", "receipt_id", b.receipt]] as const) {
      const row: Row = {...a.rows.find(([t]) => t === table)![1], id: generateUuidV7()};
      if (table === "payment_events") row.fact_key = generateUuidV7();
      if (table === "entitlement_grants") row.feature_key = generateUuidV7();
      // Remove competing identity uniqueness as a possible reason for rejecting the candidate.
      if (table === "refund_assessments") {
        const refund = {...a.rows.find(([t]) => t === "refunds")![1], id: generateUuidV7(), business_key: generateUuidV7(), provider_ref: generateUuidV7()};
        await insert(h.client, "rooqx_pay", "refunds", refund);
        row.refund_id = refund.id;
      }
      row[column] = foreign;
      await h.client.query("SAVEPOINT negative");
      await expect(insert(h.client, "rooqx_pay", table, row)).rejects.toMatchObject({code: "23503"});
      await h.client.query("ROLLBACK TO SAVEPOINT negative");
    }
  } finally { await h.client.query("ROLLBACK"); }
});

test("T07: nullable bindings, all partial uniqueness predicates, amount checks and project root", async () => {
  await h.client.query("BEGIN");
  try {
    const g = financialGraph(project);
    await insertGraph(h.client, "rooqx_pay", g);
    const fail = async (fn: () => Promise<unknown>, code: string) => {
      await h.client.query("SAVEPOINT negative");
      await expect(fn()).rejects.toMatchObject({code});
      await h.client.query("ROLLBACK TO SAVEPOINT negative");
    };
    await h.client.query("UPDATE rooqx_pay.subscriptions SET remote_id='9007199254740993' WHERE id=$1", [g.subscription]);
    expect((await h.client.query("SELECT remote_id FROM rooqx_pay.subscriptions WHERE id=$1", [g.subscription])).rows[0].remote_id).toBe("9007199254740993");
    await fail(() => h.client.query("UPDATE rooqx_pay.subscriptions SET remote_id='9007199254740992' WHERE id=$1", [g.subscription]), "23514");
    for (const table of ["subscriptions", "provider_transactions", "encrypted_secrets"]) {
      const row: Row = {...g.rows.find(([t]) => t === table)![1], id: generateUuidV7()};
      if (table === "subscriptions") row.remote_id = null;
      if (table === "provider_transactions") row.reference = generateUuidV7();
      if (table === "encrypted_secrets") {
        row.version = 2; row.nonce = Buffer.alloc(12, 42);
        await insert(h.client, "rooqx_pay", "credential_versions", {...g.rows.find(([t]) => t === "credential_versions")![1], id: generateUuidV7(), version: 2});
      }
      await fail(() => insert(h.client, "rooqx_pay", table, row), "23505");
      // Leaving the occupied predicate permits a second historical record with the same scope.
      if (table === "subscriptions") row.state = "canceled";
      if (table === "provider_transactions") row.state = "unpayable";
      if (table === "encrypted_secrets") row.state = "retiring";
      await insert(h.client, "rooqx_pay", table, row);
    }
    await fail(() => h.client.query("UPDATE rooqx_pay.payments SET fee_minor=1 WHERE id=$1", [g.payment]), "23514");
    await fail(() => h.client.query("UPDATE rooqx_pay.credit_buckets SET remaining_units=-1 WHERE id=$1", [g.bucket]), "23514");
    await fail(() => insert(h.client, "rooqx_pay", "projects", {id: generateUuidV7(), slug: "default"}), "23505");
    await fail(() => insert(h.client, "rooqx_pay", "projects", {id: generateUuidV7(), slug: "other"}), "23514");
    const row: Row = {...g.rows.find(([t]) => t === "orders")![1], id: generateUuidV7(), external_ref: generateUuidV7(), project_id: generateUuidV7()};
    await fail(() => insert(h.client, "rooqx_pay", "orders", row), "23503");
    expect((await h.client.query("SELECT amount_minor FROM rooqx_pay.payments WHERE id=$1", [g.payment])).rows[0].amount_minor).toBe("9007199254740993");
  } finally { await h.client.query("ROLLBACK"); }
});

function barrier() {
  let release!: () => void;
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve, reject) => { release = resolve; timer = setTimeout(() => reject(new Error("Installer barrier timed out")), 10_000); });
  void promise.catch(() => undefined);
  return {promise, release() { clearTimeout(timer); release(); }};
}

interface InstallerObservation {
  pid?: number;
  failures: string[];
}

function observedPool(pool: Pool, observation: InstallerObservation, schema: string, pauses: {
  afterProjects?: () => Promise<void>;
  afterLock?: () => Promise<void>;
} = {}): PgPoolLike {
  return {
    async connect() {
      const client = await pool.connect();
      const recordFailure = (error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") observation.failures.push(error.code);
      };
      client.on("error", recordFailure);
      try {
        const identity = await client.query<{pid: number; role: string}>("SELECT pg_backend_pid() AS pid, current_user AS role");
        observation.pid = identity.rows[0]!.pid;
        expect(identity.rows[0]!.role).toBe(roles.owner);
      } catch (error) {
        client.off("error", recordFailure);
        client.release(true);
        throw error;
      }
      return {
        async query<Row>(config: PgQueryConfig): Promise<PgQueryResult<Row>> {
          const result = await client.query({...config, values: [...(config.values ?? [])]}).catch(error => {
            recordFailure(error);
            throw error;
          });
          if (config.text.startsWith(`CREATE TABLE "${schema}".projects`)) await pauses.afterProjects?.();
          if (config.text.includes("pg_catalog.pg_advisory_xact_lock(")) await pauses.afterLock?.();
          return {rows: result.rows as Row[], rowCount: result.rowCount, command: result.command};
        },
        release(error) { client.off("error", recordFailure); client.release(error); },
        on(event, listener) { if (event === "error") client.on("error", listener); },
        off(event, listener) { if (event === "error") client.off("error", listener); }
      };
    },
    query: pool.query.bind(pool)
  };
}

async function waitForWaiter(databaseOid: string, key: bigint, holder: InstallerObservation, waiter: InstallerObservation): Promise<void> {
  const unsigned = BigInt.asUintN(64, key);
  const classid = (unsigned >> 32n).toString(), objid = (unsigned & 0xffff_ffffn).toString();
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    if (holder.pid !== undefined && waiter.pid !== undefined) {
      const result = await h.client.query<InstallerLockRow>(`SELECT l.database::text AS database_oid,
        l.classid::text, l.objid::text, l.objsubid, l.pid, l.granted, a.wait_event, a.wait_event_type
        FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid=l.pid
        WHERE l.locktype='advisory' AND l.database=$1::oid AND l.classid=$2::oid AND l.objid=$3::oid
          AND l.objsubid=1 AND l.pid=ANY($4::int[])`, [databaseOid, classid, objid, [holder.pid, waiter.pid]]);
      if (hasInstallerLockPair(result.rows, databaseOid, key, holder.pid, waiter.pid)) return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("No contention between the exact installer backends on the expected lock key");
}

async function waitForBackendExit(pid: number, observation: InstallerObservation): Promise<void> {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const result = await h.client.query("SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid=$1", [pid]);
    if (result.rowCount === 0 && observation.failures.includes("57P01")) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Interrupted fixture backend did not exit");
}

test.each([false, true])("T09: independent concurrent installers, interrupt after real DDL: %s", async interrupt => {
  const schema = interrupt ? "crash_pay" : "race_pay";
  const poolA = ownerPool(h), poolB = ownerPool(h);
  const ready = barrier(), resume = barrier(), bLocked = barrier(), bResume = barrier();
  const backendA: InstallerObservation = {failures: []}, backendB: InstallerObservation = {failures: []};
  const authorityA = createMigrationAuthority({pool: observedPool(poolA, backendA, schema, {
    // This barrier proves A performed transactional DDL while still holding the migration lock.
    afterProjects: async () => { ready.release(); await resume.promise; }
  }), schema});
  const authorityB = createMigrationAuthority({pool: observedPool(poolB, backendB, schema, interrupt ? {
    // Pause before B's bootstrap so its new schema cannot hide A's rollback.
    afterLock: async () => { bLocked.release(); await bResume.promise; }
  } : {}), schema});
  const migration = createInitialMigration(roles);
  let a: Promise<MigrationRunResult> | undefined, b: Promise<MigrationRunResult> | undefined;
  try {
    const db = (await h.client.query<{name: string; oid: string}>("SELECT datname AS name, oid::text FROM pg_catalog.pg_database WHERE datname=current_database()")).rows[0]!;
    const key = deriveMigrationLockKey(db.name, schema);
    a = runMigrations({authority: authorityA, migrations: [migration]});
    const observedA = a.then(value => ({kind: "result" as const, value}), error => ({kind: "error" as const, error}));
    await ready.promise;
    b = runMigrations({authority: authorityB, migrations: [migration], lockTimeoutMs: 10_000});
    const observedB = b.then(value => ({kind: "result" as const, value}), error => ({kind: "error" as const, error}));
    await waitForWaiter(db.oid, key, backendA, backendB);
    expect(backendA.pid).not.toBe(backendB.pid);
    if (interrupt) {
      const terminated = await h.client.query<{terminated: boolean}>("SELECT pg_catalog.pg_terminate_backend($1) AS terminated", [backendA.pid!]);
      expect(terminated.rows[0]!.terminated).toBe(true);
      await waitForBackendExit(backendA.pid!, backendA);
      await bLocked.promise;
      // B owns the released lock but has not created any objects; absence now proves A rolled back.
      expect((await h.client.query("SELECT to_regnamespace($1) AS namespace", [schema])).rows[0].namespace).toBeNull();
      const released = await h.client.query("SELECT 1 FROM pg_catalog.pg_locks WHERE pid=$1 AND locktype='advisory'", [backendA.pid!]);
      expect(released.rowCount).toBe(0);
      expect(backendA.failures).toContain("57P01");
      bResume.release();
    }
    resume.release();
    const resultA = await observedA, resultB = await observedB;
    if (interrupt) {
      expect(resultA.kind).toBe("error");
      if (resultA.kind !== "error") throw new Error("Interrupted installer unexpectedly completed");
      expect(resultA.error).toMatchObject({code: "VALIDATION_ERROR"});
    } else {
      expect(resultA.kind).toBe("result");
      if (resultA.kind !== "result" || resultA.value.status !== "applied") throw new Error("First installer failed");
      expect(resultA.value.backendPid).toBe(backendA.pid);
      expect(resultA.value.applied.map(m => m.version)).toEqual([1]);
      expect(resultA.value.alreadyApplied).toEqual([]);
      expect(backendA.failures).toEqual([]);
    }
    expect(resultB.kind).toBe("result");
    if (resultB.kind !== "result" || resultB.value.status !== "applied") throw new Error("Waiting installer failed");
    expect(resultB.value.applied.map(m => m.version)).toEqual(interrupt ? [1] : []);
    expect(resultB.value.alreadyApplied.map(m => m.version)).toEqual(interrupt ? [] : [1]);
    expect(resultB.value.backendPid).toBe(backendB.pid);
    expect(backendB.failures).toEqual([]);
    const inspect = () => h.client.query<{id: string; checksum: string}>(`SELECT p.id,m.checksum FROM "${schema}".projects p CROSS JOIN "${schema}".rqxp_schema_migrations m`);
    const before = await inspect();
    expect(before.rows).toHaveLength(1);
    expect(isUuidV7(before.rows[0]!.id)).toBe(true);
    expect(before.rows[0]!.checksum).toBe(migration.checksum);
    const freshPool = ownerPool(h), fresh = createMigrationAuthority({pool: freshPool, schema});
    try {
      const repeat = await runMigrations({authority: fresh, migrations: [migration]});
      if (repeat.status !== "applied") throw new Error("Fresh installer failed");
      expect(repeat.backendPid).not.toBe(backendA.pid);
      expect(repeat.backendPid).not.toBe(backendB.pid);
      expect(repeat.applied).toEqual([]);
      expect(repeat.alreadyApplied.map(m => ({version: m.version, checksum: m.checksum}))).toEqual([{version: 1, checksum: migration.checksum}]);
    } finally { await fresh.close(); await freshPool.end(); }
    expect((await inspect()).rows).toEqual(before.rows);
  } finally {
    ready.release(); resume.release(); bLocked.release(); bResume.release();
    await Promise.allSettled([a, b]);
    await authorityA.close(); await authorityB.close();
    await Promise.all([poolA.end(), poolB.end()]);
  }
});

test("T07: opaque nullable capture/refund bindings are account-scoped and bind atomically", async () => {
  await h.client.query("BEGIN");
  try {
    const g = financialGraph(project);
    await insertGraph(h.client, "rooqx_pay", g);
    const payment2 = generateUuidV7(), refund2 = generateUuidV7();
    await insert(h.client, "rooqx_pay", "payments", {...g.rows.find(([t]) => t === "payments")![1], id: payment2});
    await insert(h.client, "rooqx_pay", "refunds", {...g.rows.find(([t]) => t === "refunds")![1], id: refund2, business_key: generateUuidV7(), provider_ref: generateUuidV7()});
    for (const [table, column, first, second] of [["payments", "capture_id", g.payment, payment2], ["refunds", "remote_id", g.refund, refund2]] as const) {
      await h.client.query(`UPDATE rooqx_pay.${table} SET ${column}=$1 WHERE id=$2`, ["9007199254740993", first]);
      await h.client.query("SAVEPOINT duplicate_binding");
      await expect(h.client.query(`UPDATE rooqx_pay.${table} SET ${column}=$1 WHERE id=$2`, ["9007199254740993", second])).rejects.toMatchObject({code: "23505"});
      await h.client.query("ROLLBACK TO SAVEPOINT duplicate_binding");
      expect((await h.client.query(`SELECT ${column} AS binding FROM rooqx_pay.${table} WHERE id=$1`, [second])).rows[0].binding).toBeNull();
      await h.client.query(`UPDATE rooqx_pay.${table} SET ${column}=$1 WHERE id=$2`, ["9007199254740992", second]);
    }
    const local = generateUuidV7();
    const planKey = g.rows.find(([t]) => t === "provider_plans")![1].plan_key;
    await insert(h.client, "rooqx_pay", "subscriptions", {id: local, project_id: project, environment: "test", customer_id: g.otherCustomer, plan_key: planKey, trial_terms: "{}", auto_renew: false, state: "trialing"});
    await h.client.query("SAVEPOINT bad_merchant");
    await expect(h.client.query("UPDATE rooqx_pay.subscriptions SET account_id=$1,plan_revision_id=$2 WHERE id=$3", [g.otherAccount, g.plan, local])).rejects.toMatchObject({code: "23503"});
    await h.client.query("ROLLBACK TO SAVEPOINT bad_merchant");
    expect((await h.client.query("SELECT account_id, plan_revision_id FROM rooqx_pay.subscriptions WHERE id=$1", [local])).rows[0]).toEqual({account_id: null, plan_revision_id: null});
    await h.client.query("UPDATE rooqx_pay.subscriptions SET account_id=$1,plan_revision_id=$2,remote_id='opaque' WHERE id=$3", [g.account, g.plan, local]);
  } finally { await h.client.query("ROLLBACK"); }
});
