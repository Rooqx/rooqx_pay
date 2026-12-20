import { EventEmitter } from "node:events";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import { runTransaction } from "../../src/infra/database/transaction";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { balance, grant, history, publicBalance, reconcileLots, spend, type CreditScope, type CreditTransaction } from "../../src/domain/credits/ledger";
import { assessConfirmedRefund, balanceAt, postPurchasedGrant, setPurchaseHold } from "../../src/domain/credits/purchase";
import { install, provision, roles, insert } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";

let h: PostgresHarness;
let pool: Pool;
let removals: PoolRemovals | undefined;
let db: DatabaseClient<DatabaseSchema>;
let projectId: string;
const schema = "rooqx_pay";
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h);
  projectId = (await h.client.query<{id: string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({connectionString: h.databaseUrl, max: 32, options: `-c role=${roles.runtime}`});
  removals = trackPoolRemovals(pool);
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: pool, schema}));
});
afterAll(() => closeSuiteResources({ label: "credit-lots", database: db, pool, removals, harness: h }));

async function transact<T>(fn: (tx: CreditTransaction) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, fn);
  if (result.status !== "committed") throw result.error;
  return result.value;
}
async function customer(): Promise<CreditScope> {
  const customerId = id();
  await insert(h.client, schema, "customers", {id: customerId, project_id: projectId, environment: "test", external_id: customerId});
  return {projectId, customerId, environment: "test"};
}
const command = (scope: CreditScope) => ({...scope, groupId: id(), reason: "synthetic"});
const now = async (): Promise<Date> => (await h.client.query<{now: Date}>("select clock_timestamp() as now")).rows[0]!.now;
async function waitFor(predicate: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Credit lock barrier timed out");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function reconcile(scope: CreditScope) {
  const result = await h.client.query<{remaining: string; posted: string}>(`
    select b.remaining_units::text as remaining, coalesce(sum(e.delta),0)::text as posted
    from rooqx_pay.credit_buckets b left join rooqx_pay.credit_ledger_entries e
    on (e.project_id,e.environment,e.customer_id,e.bucket_id)=(b.project_id,b.environment,b.customer_id,b.id)
    where b.project_id=$1 and b.environment=$2 and b.customer_id=$3 group by b.id
  `, [scope.projectId,scope.environment,scope.customerId]);
  expect(result.rows.length).toBeGreaterThan(0);
  const internal = await transact(tx => reconcileLots(tx, scope));
  expect(internal).toHaveLength(result.rows.length);
  for (const row of internal) { expect(row.hasPostings).toBe(true); expect(row.posted).toBe(row.remaining); }
  for (const row of result.rows) {
    expect(row.remaining).toBe(row.posted);
    expect(BigInt(row.remaining)).toBeGreaterThanOrEqual(0n);
  }
}

test("T04: one hundred competing ten-unit spends reconcile three lots", async () => {
  const scope = await customer();
  for (const units of [85n, 85n, 80n]) await transact(tx => grant(tx, command(scope), units));
  const blocker = await pool.connect();
  let pending: Promise<Awaited<ReturnType<typeof spend>>[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select id from rooqx_pay.customers where id=$1 for update", [scope.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = Promise.all(Array.from({length: 100}, () => transact(tx => spend(tx, command(scope), 10n))));
    await waitFor(async () => Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
  } finally { await blocker.query("rollback"); blocker.release(); }
  const results = await pending!;
  expect(results.filter(r => r.status === "applied")).toHaveLength(25);
  expect(results.filter(r => r.status === "insufficient")).toHaveLength(75);
  for (const r of results) if (r.status === "applied") expect(r.allocations.reduce((n,a) => n+a.units,0n)).toBe(10n);
  expect(await transact(tx => balance(tx, scope))).toEqual({available: 0n, expired: 0n, held: 0n});
  const entries = (await transact(tx => history(tx, scope, 0n, 100))).entries;
  expect(new Set(entries.map(e => e.id)).size).toBe(entries.length);
  expect(new Set(entries.map(e => e.group_id + e.bucket_id)).size).toBe(entries.length);
  expect(entries.map(e => e.sequence_no)).toEqual(entries.map((_,i) => BigInt(i+1)));
  await reconcile(scope);
});

test("grant, expiry ordering, signed adjustments, history cursor and rollback", async () => {
  const scope = await customer();
  const instant = await now();
  const expires = new Date(instant.getTime() + 60000);
  const perpetual = await transact(tx => grant(tx, command(scope), 10n));
  const a = await transact(tx => grant(tx, command(scope), 3n, expires));
  const b = await transact(tx => grant(tx, command(scope), 3n, expires, "adjust_up"));
  const result = await transact(tx => spend(tx, command(scope), 8n, "adjust_down"));
  expect(result.status).toBe("applied");
  if (result.status === "applied") expect(result.allocations.map(x => x.bucketId)).toEqual([a,b].sort().concat(perpetual));
  const first = await transact(tx => history(tx, scope, 0n, 2));
  const second = await transact(tx => history(tx, scope, first.nextCursor!, 100));
  expect(first.entries.concat(second.entries).map(e => e.delta)).toEqual([10n,3n,3n,-3n,-3n,-2n]);
  await expect(transact(async tx => {
    await spend(tx, command(scope), 1n);
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(await transact(tx => balance(tx, scope))).toMatchObject({available:8n});
  expect(await transact(tx => spend(tx, command(scope), 9n))).toEqual({status:"insufficient", available:8n});
  await expect(transact(tx => spend(tx, command({...scope,environment:"live"}), 1n))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(transact(tx => spend(tx, command({...scope,projectId:id()}), 1n))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const duplicate = command(scope);
  await transact(tx => grant(tx, duplicate, 1n));
  await expect(transact(tx => grant(tx, duplicate, 1n))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  await expect(transact(tx => grant(tx, command(scope), 0n))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(transact(tx => spend(tx, command(scope), -1n))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  await expect(pool.query("update rooqx_pay.credit_ledger_entries set delta=1 where customer_id=$1",[scope.customerId])).rejects.toMatchObject({code:"42501"});
  await reconcile(scope);
});

test("balances beyond JS safe integer range and signed storage total", async () => {
  const scope = await customer();
  const max = 9223372036854775807n;
  await transact(tx => grant(tx, command(scope), max));
  await transact(tx => grant(tx, command(scope), max));
  const totals = await transact(tx => balance(tx, scope));
  expect(totals.available).toBe(2n*max);
  expect(() => publicBalance(totals)).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  await reconcile(scope);
});

test("T05: observes a real lot lock wait before crossing exact expiry", async () => {
  const scope = await customer();
  const before = await now();
  const expires = new Date(before.getTime()+5000);
  const lot = await transact(tx => grant(tx, command(scope), 10n, expires));
  const blocker = await pool.connect();
  let pending: Promise<Awaited<ReturnType<typeof spend>>> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select id from rooqx_pay.credit_buckets where id=$1 for update", [lot]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = transact(tx => spend(tx, command(scope), 10n));
    await waitFor(async () => Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count)>0);
    const during = await now();
    expect(during.getTime()).toBeLessThan(expires.getTime());
    expect(await transactHistoricalWithoutLock(scope, new Date(during.getTime()+1))).toBe(10n);
    await waitFor(async () => (await now()).getTime() >= expires.getTime());
  } finally { await blocker.query("rollback"); blocker.release(); }
  expect(await pending!).toEqual({status:"insufficient", available:0n});
  expect(await transact(tx => balanceAt(tx, scope, expires))).toEqual({available:0n, expired:10n, held:0n});
  expect(await transact(tx => balanceAt(tx, scope, new Date(expires.getTime()-1)))).toEqual({available:10n, expired:0n, held:0n});
  await reconcile(scope);
});

// Independent committed snapshot for the barrier; it must not wait on the spending transaction's customer lock.
async function transactHistoricalWithoutLock(scope: CreditScope, at: Date): Promise<bigint> {
  const row = await h.client.query<{units: string}>(`select coalesce(sum(delta),0)::text as units from rooqx_pay.credit_ledger_entries
    where customer_id=$1 and effective_at <= $2`, [scope.customerId, at]);
  return BigInt(row.rows[0]!.units);
}

async function purchase(scope: CreditScope, principal: bigint, units: bigint, expiresAt: Date | null = null) {
  const account = id(), order = id(), revision = id(), session = id(), attempt = id(), payment = id(), receipt = id(), bucket = id();
  const base = {project_id:scope.projectId,environment:scope.environment};
  const owned = {...base,customer_id:scope.customerId};
  const put = (table:string,row:Record<string,unknown>) => insert(h.client,schema,table,row);
  await put("merchant_provider_accounts",{...base,id:account,provider:"stripe",merchant_ref:account});
  await put("orders",{...owned,id:order,external_ref:order});
  await put("order_revisions",{...owned,id:revision,order_id:order,amount_minor:principal.toString(),currency:"USD",revision:1,mode:"credits",terms:"{}",terms_hash:"synthetic"});
  await put("checkout_sessions",{...owned,id:session,order_id:order,revision_id:revision,expires_at:new Date(Date.now()+60000),state:"open"});
  await put("provider_transactions",{...owned,id:attempt,order_id:order,revision_id:revision,account_id:account,session_id:session,reference:attempt,request_hash:"synthetic",state:"succeeded"});
  await put("payments",{...owned,id:payment,order_id:order,revision_id:revision,account_id:account,attempt_id:attempt,amount_minor:principal.toString(),currency:"USD",refund_status:"none",dispute_status:"none",status:"succeeded",capture_id:payment,captured_at:await now()});
  await put("purchase_receipts",{...owned,id:receipt,order_id:order,payment_id:payment,issued_at:await now()});
  await put("credit_buckets",{...owned,id:bucket,payment_id:payment,receipt_id:receipt,original_units:units.toString(),remaining_units:units.toString(),expires_at:expiresAt});
  await transact(tx => postPurchasedGrant(tx,command(scope),payment));
  async function refund(amount: bigint, reverse = true, status = "succeeded") {
    const refundId = id();
    await put("refunds",{...owned,id:refundId,account_id:account,payment_id:payment,amount_minor:amount.toString(),currency:"USD",business_key:refundId,provider_ref:refundId,reverse_units:reverse,status});
    return refundId;
  }
  const assess = (refundId:string) => transact(tx => assessConfirmedRefund(tx,command(scope),payment,refundId));
  return {payment,bucket,refund,assess};
}

test("F07: out-of-order confirmations, cumulative remainder and replay", async () => {
  const scope = await customer();
  const p = await purchase(scope,3n,100n);
  const a = await p.refund(1n,false,"pending"), b = await p.refund(1n,true,"pending"), c = await p.refund(1n,true,"pending");
  // Confirm the later-created refund first, then the earlier ones; immutable policy is already snapshotted.
  await h.client.query("update rooqx_pay.refunds set status='succeeded' where id=$1",[c]);
  expect(await p.assess(c)).toMatchObject({increment:33n,removed:33n});
  await h.client.query("update rooqx_pay.refunds set status='succeeded' where id=$1",[b]);
  expect(await p.assess(b)).toMatchObject({increment:33n,removed:33n});
  await h.client.query("update rooqx_pay.refunds set status='succeeded' where id=$1",[a]);
  expect(await p.assess(a)).toMatchObject({increment:0n,removed:0n});
  expect(await p.assess(c)).toMatchObject({status:"replayed",increment:33n});
  expect((await transact(tx => history(tx,scope))).entries.map(e=>e.delta)).toEqual([100n,-33n,-33n]);
  await reconcile(scope);
  const scope2 = await customer();
  const q = await purchase(scope2,3n,100n);
  for (const expected of [33n,33n,34n]) expect(await q.assess(await q.refund(1n))).toMatchObject({removed:expected});
  await reconcile(scope2);
});

test("F07: spent deficit, unrelated lot, reversal pause and cross-owner refusal", async () => {
  const scope = await customer();
  const p = await purchase(scope,10000n,100n,new Date(Date.now()+60000));
  await transact(tx => spend(tx,command(scope),80n));
  await transact(tx => grant(tx,command(scope),100n));
  const r = await p.refund(3000n);
  const other = await customer();
  await expect(transact(tx => assessConfirmedRefund(tx,command(other),p.payment,r))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(await p.assess(r)).toMatchObject({increment:30n,removed:20n,spent:10n,expired:0n});
  expect(await p.assess(await p.refund(2000n))).toMatchObject({increment:20n,removed:0n,spent:20n});
  expect(await transact(tx => balance(tx,scope))).toMatchObject({available:100n});
  await h.client.query("update rooqx_pay.refunds set status='reversed' where id=$1",[r]);
  expect(await p.assess(await p.refund(1000n))).toEqual({status:"paused"});
  await reconcile(scope);
});

test("F07: expiry deficits are attributed only once and never post zero", async () => {
  const scope = await customer();
  const p = await purchase(scope,100n,100n,new Date(Date.now()-1000));
  expect(await p.assess(await p.refund(50n))).toMatchObject({increment:50n,removed:0n,expired:50n,spent:0n});
  expect(await p.assess(await p.refund(50n))).toMatchObject({increment:50n,removed:0n,expired:50n,spent:0n});
  expect((await transact(tx => history(tx,scope))).entries.map(e=>e.delta)).toEqual([100n]);
  expect(await transact(tx => balance(tx,scope))).toMatchObject({expired:100n});
  await reconcile(scope);
});

test("F06: hold and release reconstruct immutable eligibility", async () => {
  const scope = await customer();
  const p = await purchase(scope,100n,100n);
  const beforeHold = await now();
  await waitFor(async () => (await now()).getTime()>beforeHold.getTime()+2);
  await transact(tx => setPurchaseHold(tx,command(scope),p.payment,true));
  const afterHold = await now();
  await waitFor(async () => (await now()).getTime()>afterHold.getTime()+1);
  const heldAt = await now();
  expect(await transact(tx => balance(tx,scope))).toMatchObject({held:100n,available:0n});
  expect(await transact(tx => spend(tx,command(scope),1n))).toMatchObject({status:"insufficient"});
  await transact(tx => setPurchaseHold(tx,command(scope),p.payment,false));
  const released = await now();
  await waitFor(async () => (await now()).getTime()>released.getTime()+1);
  expect(await transact(tx => balanceAt(tx,scope,new Date(beforeHold.getTime()+1)))).toMatchObject({held:0n,available:100n});
  expect(await transact(tx => balanceAt(tx,scope,heldAt))).toMatchObject({held:100n,available:0n});
  expect(await transact(async tx => balanceAt(tx,scope,await now()))).toMatchObject({held:0n,available:100n});
  await reconcile(scope);
});

test("T05: concurrent spend against clawback permits only a valid serial outcome", async () => {
  const scope = await customer();
  const p = await purchase(scope,100n,100n);
  const refund = await p.refund(60n);
  const blocker = await pool.connect();
  let debit: Promise<Awaited<ReturnType<typeof spend>>> | undefined;
  let clawback: ReturnType<typeof p.assess> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select id from rooqx_pay.customers where id=$1 for update",[scope.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    debit = transact(tx => spend(tx,command(scope),60n));
    clawback = p.assess(refund);
    await waitFor(async () => Number((await h.client.query("select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%customers%' and pid<>$1", [pid])).rows[0].count)>=2);
  } finally { await blocker.query("rollback"); blocker.release(); }
  const [d,a] = await Promise.all([debit!,clawback!]);
  if (d.status === "applied") expect(a).toMatchObject({removed:40n,spent:20n});
  else expect(a).toMatchObject({removed:60n,spent:0n});
  expect(await transact(tx => balance(tx,scope))).toMatchObject({available:d.status==="applied"?0n:40n});
  await reconcile(scope);
});

test("F07: explicit 40% keep and 60% reverse, plus a one-unit assessment", async () => {
  const scope = await customer();
  const p = await purchase(scope,10000n,100n);
  expect(await p.assess(await p.refund(4000n,false))).toMatchObject({increment:0n,removed:0n});
  expect(await p.assess(await p.refund(6000n))).toMatchObject({increment:60n,removed:60n});
  expect(await transact(tx => balance(tx,scope))).toMatchObject({available:40n});
  const scope2 = await customer();
  const q = await purchase(scope2,10000n,100n);
  expect(await q.assess(await q.refund(100n))).toMatchObject({increment:1n,removed:1n});
  expect(await transact(tx => balance(tx,scope2))).toMatchObject({available:99n});
  await reconcile(scope);
  await reconcile(scope2);
});


test("C1: delayed client removal completes before PostgreSQL stop", async () => {
  vi.useFakeTimers();
  const events = new EventEmitter();
  const tracker = trackPoolRemovals(events);
  const client = {};
  events.emit("connect", client);
  let stopped = false;
  try {
    const closing = closeSuiteResources({ label: "delayed-probe", removals: tracker,
      pool: { async end() {} }, harness: { async stop() { stopped = true; } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    expect(tracker.snapshot()).toEqual({ connected: 1, removed: 0, outstanding: 1 });
    events.emit("remove", client);
    await closing;
    expect(stopped).toBe(true);
    expect(tracker.snapshot()).toEqual({ connected: 1, removed: 1, outstanding: 0 });
    expect(events.listenerCount("connect") + events.listenerCount("remove")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { tracker.dispose(); vi.useRealTimers(); }
});

test.each([1, 2])("C1: %i removals completed before pool.end are already accounted for", async (alreadyRemoved) => {
  const events = new EventEmitter();
  const tracker = trackPoolRemovals(events);
  const early = {}, late = {};
  events.emit("connect", early); events.emit("connect", late);
  events.emit("remove", early);
  if (alreadyRemoved === 2) events.emit("remove", late);
  expect(tracker.snapshot()).toEqual({ connected: 2, removed: alreadyRemoved, outstanding: 2 - alreadyRemoved });
  await closeSuiteResources({ label: "earlier-probe", removals: tracker,
    pool: { async end() { events.emit("remove", late); } },
    harness: { async stop() { expect(tracker.snapshot().outstanding).toBe(0); } } });
  expect(tracker.snapshot()).toEqual({ connected: 2, removed: 2, outstanding: 0 });
  expect(events.listenerCount("connect") + events.listenerCount("remove")).toBe(0);
});

test("C1: a leaked checkout bounds pool.end and removal wait, then still stops the harness", async () => {
  vi.useFakeTimers();
  const events = new EventEmitter();
  const tracker = trackPoolRemovals(events);
  events.emit("connect", {});
  const attempted: string[] = [];
  try {
    const closing = closeSuiteResources({ label: "leak-probe", removals: tracker,
      database: { async close() { attempted.push("database"); } },
      pool: { end() { attempted.push("pool"); return new Promise(() => {}); } },
      harness: { async stop() { attempted.push("harness"); } } }, 10);
    const outcome = closing.catch((error: AggregateError) => error);
    await vi.runAllTimersAsync();
    const error = await outcome;
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof AggregateError)) throw new Error("Expected cleanup rejection");
    expect(error.errors.map((e: Error) => e.message)).toEqual([
      "Cleanup timed out: pool.end", "Cleanup timed out: client removals"
    ]);
    expect(attempted).toEqual(["database", "pool", "harness"]);
    expect(tracker.snapshot().outstanding).toBe(1);
    expect(events.listenerCount("connect") + events.listenerCount("remove")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { tracker.dispose(); vi.useRealTimers(); }
});

test("C1: wrapper, pool and harness errors are all retained without skipping cleanup", async () => {
  const events = new EventEmitter();
  const tracker = trackPoolRemovals(events);
  const attempted: string[] = [];
  const wrapperError = new Error("synthetic wrapper cleanup");
  const poolError = new Error("synthetic pool cleanup");
  const harnessError = new Error("synthetic harness cleanup");
  const error = await closeSuiteResources({ label: "errors-probe", removals: tracker,
    database: { close() { attempted.push("database"); throw wrapperError; } },
    pool: { end() { attempted.push("pool"); throw poolError; } },
    harness: { stop() { attempted.push("harness"); throw harnessError; } }
  }).catch((failure: AggregateError) => failure);
  expect(error).toBeInstanceOf(AggregateError);
  if (!(error instanceof AggregateError)) throw new Error("Expected cleanup rejection");
  expect(error.errors).toEqual([wrapperError, poolError, harnessError]);
  expect(attempted).toEqual(["database", "pool", "harness"]);
  expect(events.listenerCount("connect") + events.listenerCount("remove")).toBe(0);
});

for (const stage of ["before-harness", "after-harness", "after-pool"] as const) {
  test(`C1: partial setup failure ${stage} still closes every acquired resource`, async () => {
    const attempted: string[] = [];
    const events = new EventEmitter();
    const tracker = stage === "after-pool" ? trackPoolRemovals(events) : undefined;
    await closeSuiteResources({ label: `partial-${stage}`, removals: tracker,
      harness: stage === "before-harness" ? undefined : { async stop() { attempted.push("harness"); } },
      pool: stage !== "after-pool" ? undefined : { async end() { attempted.push("pool"); } }
    });
    expect(attempted).toEqual(stage === "before-harness" ? [] : stage === "after-harness" ? ["harness"] : ["pool", "harness"]);
    expect(events.listenerCount("connect") + events.listenerCount("remove")).toBe(0);
  });
}
