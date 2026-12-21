import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { parseConfig } from "../../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { runTransaction } from "../../../src/infra/database/transaction";
import type { MerchantBinding } from "../../../src/infra/vault/eligibility";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { resolveCustomer, bindProviderCustomer } from "../../../src/domain/customers";
import { approveRevision, createOrder, openCheckout, type CheckoutTx } from "../../../src/domain/checkout/orders";
import { claimCheckout, type StartResult } from "../../../src/domain/checkout/attempts";
import { settleObservation, type VerifiedObservation } from "../../../src/domain/settlement";
import { pollHooks, replayHook, type HookDelivery } from "../../../src/orchestration/hooks";
import { reserveRefund, claimRefund, observeRefund } from "../../../src/domain/refunds";
import { install, provision, roles, insert } from "../initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "../postgres";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "../pool-cleanup";

const schema = "hook_test";
let h: PostgresHarness;
let pool: Pool;
let removals: PoolRemovals | undefined;
let db: DatabaseClient<DatabaseSchema>;
let projectId: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{id: string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({connectionString: h.databaseUrl, max: 32, options: `-c role=${roles.runtime}`});
  await h.client.query("create table host_receipts (delivery_key uuid primary key, event_key text not null)");
  await h.client.query("create table host_effects (delivery_key uuid primary key references host_receipts)");
  removals = trackPoolRemovals(pool);
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: pool, schema}));
});
beforeEach(async () => { await h.client.query(`delete from ${schema}.hook_deliveries`); });
afterAll(() => closeSuiteResources({ label: "hooks", database: db, pool, removals, harness: h }));

async function transact<T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}
async function now(): Promise<Date> {
  return (await h.client.query<{now: Date}>("select clock_timestamp() as now")).rows[0]!.now;
}
const policy = {destination: "synthetic-store", assignee: "synthetic-reviewer"};
const expires = async () => new Date((await now()).getTime() + 120_000);

async function fixture(mode: "payment" | "credits" = "payment", existingBinding?: MerchantBinding) {
  const scope = {projectId, environment: "test" as const};
  const identity = {externalId: id()};
  const customer = await transact(tx => resolveCustomer(tx, scope, identity, {scope, identity}));
  const binding = existingBinding ?? {...scope, accountId: id(), provider: "stripe" as const, merchantRef: id()};
  if (!existingBinding) {
    await insert(h.client, schema, "merchant_provider_accounts", {id: binding.accountId,
    project_id: projectId, environment: "test", provider: binding.provider, merchant_ref: binding.merchantRef,
    verified_at: await now()});
  await insert(h.client, schema, "credential_versions", {id: id(), project_id: projectId, environment: "test",
    account_id: binding.accountId, purpose: "api", version: 1, source: "environment", activated_at: await now()});
  }
  const remoteCustomerId = id();
  await transact(tx => bindProviderCustomer(tx, customer, binding, remoteCustomerId,
    {customer, binding, remoteId: remoteCustomerId}));
  const orderId = await transact(tx => createOrder(tx, customer, id()));
  const order = {...customer, orderId};
  const terms = mode === "payment" ? {features: ["download"]} : {units: "250"};
  const revisionId = await transact(tx => approveRevision(tx, order, {mode, amountMinor: 100n, currency: "USD", terms}));
  const expiry = await expires();
  const sessionId = await transact(tx => openCheckout(tx, order, revisionId, expiry));
  return {...order, sessionId, revisionId, binding, credentialVersion: 1, remoteCustomerId, mode};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Dispatch = Extract<StartResult, {kind: "dispatch"}>;
async function start(f: Fixture): Promise<Dispatch> {
  const r = await transact(tx => claimCheckout(tx, f));
  if (r.kind !== "dispatch") throw new Error("Expected dispatch owner");
  return r;
}

async function capture(f: Fixture, dispatch: Dispatch): Promise<VerifiedObservation & {kind: "capture"}> {
  return {kind: "capture", captureId: id(), capturedAt: await now(), binding: f.binding,
    customerId: f.customerId, remoteCustomerId: f.remoteCustomerId, reference: dispatch.reference,
    revisionId: f.revisionId, mode: f.mode, amountMinor: 100n, currency: "USD", factKey: id(),
    source: "lookup", correlationId: id(), generation: dispatch.claim.generation};
}

async function waitFor(predicate: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Checkout lock barrier timed out");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function counts(f: Fixture) {
  return transact(async tx => {
    const payments = await tx.db.selectFrom("payments").selectAll().where("order_id", "=", f.orderId).execute();
    const receipts = await tx.db.selectFrom("purchase_receipts").selectAll().where("order_id", "=", f.orderId).execute();
    const cases = await tx.db.selectFrom("adjustment_cases").selectAll().where("customer_id", "=", f.customerId).execute();
    const grants = await tx.db.selectFrom("entitlement_grants").selectAll().where("customer_id", "=", f.customerId).execute();
    const lots = await tx.db.selectFrom("credit_buckets").selectAll().where("customer_id", "=", f.customerId).execute();
    const ledger = await tx.db.selectFrom("credit_ledger_entries").selectAll().where("customer_id", "=", f.customerId).execute();
    const events = await tx.db.selectFrom("payment_events").selectAll().where("customer_id", "=", f.customerId).execute();
    const outbox = await tx.db.selectFrom("hook_deliveries").selectAll()
      .where(sql<string>`envelope->>'customerId'`, "=", f.customerId).execute();
    return {payments, receipts, cases, grants, lots, ledger, events, outbox};
  });
}


const options = () => ({projectId, environment: "test" as const, limit: 10,
  deadline: Date.now() + 60_000, signal: new AbortController().signal});

test("T17 recovers committed settlement without a dispatch hint or Redis", async () => {
  const f = await fixture(), a = await start(f), fact = await capture(f, a);
  await transact(tx => settleObservation(tx, a.claim, fact, policy));
  const before = (await counts(f)).outbox[0]!;
  expect(before.state).toBe("pending");
  const seen: HookDelivery[] = [];
  const result = await pollHooks(db, options(), new Map([[policy.destination, async d => { seen.push(d); }]]));
  expect(result.delivered).toBe(1);
  expect(seen).toMatchObject([{deliveryKey: before.delivery_key, receiptId: before.receipt_id}]);
  expect((await counts(f)).outbox[0]!.state).toBe("delivered");
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise, resolve};
}

async function settled() {
  const f = await fixture(), a = await start(f), fact = await capture(f, a);
  const result = await transact(tx => settleObservation(tx, a.claim, fact, policy));
  return {f, a, fact, result, hook: (await counts(f)).outbox[0]!};
}
async function due(id: string) {
  await h.client.query(`update ${schema}.hook_deliveries set next_reconcile_at=clock_timestamp()-interval '1 second' where id=$1`, [id]);
}
async function expire(id: string) {
  await h.client.query(`update ${schema}.hook_deliveries set lease_until=clock_timestamp()-interval '1 second' where id=$1`, [id]);
}

test("T17 host commits receipt and effect atomically; lost ACK retries same delivery once locally", async () => {
  const {hook, f} = await settled();
  let calls = 0;
  const handlers = new Map([[policy.destination, async (d: HookDelivery) => {
    calls++;
    const host = await h.connect();
    try {
      await host.query("begin");
      const r = await host.query("insert into host_receipts values ($1,$2) on conflict do nothing returning delivery_key",
        [d.deliveryKey, d.eventKey]);
      if (r.rowCount === 1) await host.query("insert into host_effects values ($1)", [d.deliveryKey]);
      await host.query("commit");
    } catch (err) { await host.query("rollback"); throw err; }
    finally { await h.close(host); }
    if (calls === 1) throw new Error("synthetic secret after host commit");
  }]]);
  expect((await pollHooks(db, options(), handlers)).failed).toBe(1);
  const failed = (await counts(f)).outbox[0]!;
  expect(failed.last_error_code).toBe("callback_failed");
  expect(failed.next_reconcile_at!.getTime() - failed.last_admitted_at!.getTime()).toBeGreaterThanOrEqual(4000);
  expect((await pollHooks(db, options(), handlers)).claimed).toBe(0);
  await due(hook.id);
  expect((await pollHooks(db, options(), handlers)).delivered).toBe(1);
  expect(calls).toBe(2);
  for (const table of ["host_receipts", "host_effects"]) {
    expect((await h.client.query(`select * from ${table} where delivery_key=$1`, [hook.delivery_key])).rowCount).toBe(1);
  }
});

test("concurrent pollers skip active claims and expired generations cannot acknowledge newer work", async () => {
  const {hook, f} = await settled();
  const entered = latch(), release = latch();
  const old = pollHooks(db, {...options(), limit: 1}, new Map([[policy.destination, async () => {
    entered.resolve(); await release.promise;
  }]]));
  try {
    await entered.promise;
    expect((await pollHooks(db, options(), new Map())).claimed).toBe(0);
    const first = (await counts(f)).outbox[0]!;
    await expire(hook.id);
    expect((await pollHooks(db, options(), new Map([[policy.destination, async () => {}]]))).delivered).toBe(1);
    const second = (await counts(f)).outbox[0]!;
    expect(BigInt(second.generation)).toBe(BigInt(first.generation) + 1n);
  } finally { release.resolve(); }
  expect((await old).stale).toBe(1);
  expect((await counts(f)).outbox[0]!.state).toBe("delivered");
});

test("poisoned destinations retry five times, dead-letter visibly, and audited replay preserves identity", async () => {
  const {hook, f} = await settled();
  const good = await settled();
  await h.client.query(`update ${schema}.hook_deliveries set destination='unconfigured' where id=$1`, [hook.id]);
  const handlers = new Map([[policy.destination, async () => {}]]);
  const first = await pollHooks(db, options(), handlers);
  expect([first.failed, first.delivered]).toEqual([1, 1]);
  for (let i = 2; i <= 5; i++) {
    await due(hook.id);
    await pollHooks(db, options(), handlers);
  }
  const dead = (await counts(f)).outbox[0]!;
  expect(dead).toMatchObject({state: "dead_letter", attempts: 5, last_error_code: "destination_unavailable",
    delivery_key: hook.delivery_key, receipt_id: hook.receipt_id, next_reconcile_at: null});
  const replay = {...options(), deliveryKey: hook.delivery_key, actorRef: "synthetic-operator", correlationId: id()};
  expect(await replayHook(db, {...replay, environment: "live"})).toBe(false);
  expect(await replayHook(db, {...replay, projectId: id()})).toBe(false);
  expect(await replayHook(db, replay)).toBe(true);
  expect(await replayHook(db, replay)).toBe(false);
  expect((await h.client.query(`select * from ${schema}.audit_logs where resource_ref=$1 and action='hook.replay'`, [hook.delivery_key])).rowCount).toBe(1);
  expect((await pollHooks(db, options(), new Map([["unconfigured", async d => {
    expect(d.deliveryKey).toBe(hook.delivery_key);
    expect(d.receiptId).toBe(hook.receipt_id);
  }]]))).delivered).toBe(1);
  expect((await counts(good.f)).outbox[0]!.state).toBe("delivered");
});

test("T10 webhook, return and cron race at the existing settlement boundary; one event and delivery", async () => {
  const f = await fixture(), a = await start(f), fact = await capture(f, a);
  const blocker = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`, [f.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = Promise.all((["webhook", "lookup", "reconciliation"] as const).map(source =>
      transact(tx => settleObservation(tx, a.claim, {...fact, source, correlationId: id()}, policy))));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
  } finally { await blocker.query("rollback"); blocker.release(); }
  await pending;
  const s = await counts(f);
  expect([s.receipts.length, s.grants.length, s.events.length, s.outbox.length]).toEqual([1, 1, 1, 1]);
  expect(s.outbox[0]!.receipt_id).toBe(s.receipts[0]!.id);
  expect(s.outbox[0]!.destination).toBe(policy.destination);
});

test("settlement rollback includes receipt, grant, event and hook; retry produces original effect once", async () => {
  const f = await fixture(), a = await start(f), fact = await capture(f, a);
  await expect(transact(async tx => {
    await settleObservation(tx, a.claim, fact, policy);
    throw new Error("synthetic rollback");
  })).rejects.toThrow();
  const s = await counts(f);
  expect([s.receipts.length, s.grants.length, s.events.length, s.outbox.length]).toEqual([0, 0, 0, 0]);
  await transact(tx => settleObservation(tx, a.claim, fact, policy));
  expect((await counts(f)).outbox).toHaveLength(1);
});

test("refund observation rollback and replay retain one non-purchase delivery", async () => {
  const {f, result} = await settled();
  const request = {projectId, environment: f.environment, customerId: f.customerId, paymentId: result.paymentId, businessKey: id(), amountMinor: 25n,
    currency: "USD", actorRef: "synthetic", destination: policy.destination};
  const refund = await transact(tx => reserveRefund(tx, request));
  const claim = await transact(tx => claimRefund(tx, request, refund.id));
  const evidence = {...claim.lease!, factKey: id(), outcome: "succeeded" as const, accountId: refund.account_id,
    captureId: claim.captureId, reference: refund.provider_ref, amountMinor: 25n, currency: "USD", actorRef: request.actorRef};
  await expect(transact(async tx => {
    await observeRefund(tx, request, refund.id, evidence);
    throw new Error("synthetic rollback");
  })).rejects.toThrow();
  expect((await counts(f)).outbox).toHaveLength(1);
  await transact(tx => observeRefund(tx, request, refund.id, evidence));
  await transact(tx => observeRefund(tx, request, refund.id, evidence));
  const all = (await counts(f)).outbox;
  expect(all).toHaveLength(2);
  const row = all.find(r => r.receipt_id === null)!;
  expect(row.destination).toBe(policy.destination);
  expect(row.envelope).toMatchObject({kind: "onRefundSucceeded", refundId: refund.id});
  expect(row.delivery_key).not.toBe(all.find(r => r.receipt_id !== null)!.delivery_key);
});

test("scope, limit, expired fifth claims and cancellation are bounded", async () => {
  const {hook} = await settled(), other = await settled();
  await h.client.query(`update ${schema}.hook_deliveries set state='claimed', attempts=5, lease_owner=$2,
    lease_until=clock_timestamp()-interval '1 second' where id=$1`, [hook.id, id()]);
  const delivery = new Map([[policy.destination, async () => {}]]);
  expect((await pollHooks(db, {...options(), environment: "live"}, delivery)).claimed).toBe(0);
  expect((await pollHooks(db, {...options(), projectId: id()}, delivery)).claimed).toBe(0);
  expect((await pollHooks(db, {...options(), deadline: Date.now()}, delivery)).claimed).toBe(0);
  expect((await pollHooks(db, {...options(), signal: AbortSignal.abort()}, delivery)).claimed).toBe(0);
  const r = await pollHooks(db, {...options(), limit: 1}, delivery);
  expect(r.claimed + r.deadLetter).toBe(1);
  await pollHooks(db, options(), delivery);
  expect((await h.client.query(`select state from ${schema}.hook_deliveries where id=$1`, [hook.id])).rows[0].state).toBe("dead_letter");
  expect((await counts(other.f)).outbox[0]!.state).toBe("delivered");
});

test("timeout aborts the callback and a late success cannot acknowledge the failed delivery", async () => {
  const {f} = await settled();
  const release = latch(), finished = latch();
  let callbackSignal: AbortSignal | undefined;
  const handlers = new Map([[policy.destination, async (_d: HookDelivery, signal: AbortSignal) => {
    callbackSignal = signal;
    await release.promise;
    finished.resolve();
  }]]);
  try {
    expect((await pollHooks(db, options(), handlers)).failed).toBe(1);
    expect(callbackSignal?.aborted).toBe(true);
    expect((await counts(f)).outbox[0]!.last_error_code).toBe("callback_timeout");
  } finally { release.resolve(); }
  await finished.promise;
  expect((await counts(f)).outbox[0]!.state).toBe("failed");
});

test("a completion after lease expiration is stale even before another owner claims", async () => {
  const {hook, f} = await settled();
  const r = await pollHooks(db, {...options(), limit: 1}, new Map([[policy.destination, async () => {
    await expire(hook.id);
  }]]));
  expect(r.stale).toBe(1);
  expect((await counts(f)).outbox[0]!.state).toBe("claimed");
  expect((await pollHooks(db, options(), new Map([[policy.destination, async () => {}]]))).delivered).toBe(1);
});

test("same event in two named destinations keeps distinct delivery identity and test cannot dispatch live", async () => {
  const {hook, f} = await settled();
  const sibling = id(), live = id();
  const common = {project_id: projectId, event_key: hook.event_key, envelope: JSON.stringify(hook.envelope),
    state: "pending", next_reconcile_at: new Date(0)};
  // The existing producer exposes one destination. A synthetic second destination exercises the existing unique constraint.
  await insert(h.client, schema, "hook_deliveries", {...common, id: id(), environment: "test",
    destination: "second", delivery_key: sibling, receipt_id: hook.receipt_id});
  await insert(h.client, schema, "hook_deliveries", {...common, id: id(), environment: "live",
    destination: policy.destination, delivery_key: live, receipt_id: null});
  const seen: string[] = [];
  const handler = async (d: HookDelivery) => { seen.push(d.deliveryKey); };
  expect((await pollHooks(db, options(), new Map([[policy.destination, handler], ["second", handler]]))).delivered).toBe(2);
  expect(seen.sort()).toEqual([hook.delivery_key, sibling].sort());
  expect((await counts(f)).outbox.find(r => r.delivery_key === live)!.state).toBe("pending");
  expect((await pollHooks(db, {...options(), environment: "live"}, new Map([[policy.destination, handler]]))).delivered).toBe(1);
  expect(seen).toContain(live);
});

test("completion lock waits are bounded by a short database timeout and leave work recoverable", async () => {
  const {hook, f} = await settled();
  const entered = latch(), release = latch();
  const pending = pollHooks(db, options(), new Map([[policy.destination, async () => {
    entered.resolve(); await release.promise;
  }]])).then(() => "returned", () => "rejected");
  const blocker = await pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await entered.promise;
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.hook_deliveries where id=$1 for update`, [hook.id]);
    release.resolve();
    const result = await Promise.race([pending, new Promise<string>(resolve => {
      timer = setTimeout(() => resolve("blocked"), 2500);
    })]);
    expect(result).toBe("rejected");
  } finally {
    clearTimeout(timer);
    release.resolve();
    await blocker.query("rollback"); blocker.release();
    await pending;
  }
  expect((await counts(f)).outbox[0]!.state).toBe("claimed");
  await expire(hook.id);
  expect((await pollHooks(db, options(), new Map([[policy.destination, async () => {}]]))).delivered).toBe(1);
});

test("cancellation during claim commit does not consume an undispatched attempt", async () => {
  const {hook, f} = await settled();
  const controller = new AbortController();
  // Hold the claim UPDATE inside PostgreSQL until the test cancels the worker.
  await h.client.query(`create function ${schema}.pause_claim() returns trigger language plpgsql as
    $$ begin if new.state='claimed' then perform pg_advisory_xact_lock(21021); end if; return new; end $$`);
  await h.client.query(`create trigger pause_claim before update on ${schema}.hook_deliveries
    for each row execute function ${schema}.pause_claim()`);
  const blocker = await h.connect();
  let pending: Promise<unknown> | undefined;
  let calls = 0;
  try {
    await blocker.query("begin");
    await blocker.query("select pg_advisory_xact_lock(21021)");
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = pollHooks(db, {...options(), signal: controller.signal}, new Map([[policy.destination, async () => { calls++; }]]));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
    controller.abort();
  } finally { await blocker.query("rollback"); await h.close(blocker); }
  try {
    await pending;
    expect(calls).toBe(0);
    expect((await counts(f)).outbox[0]).toMatchObject({state: "pending", attempts: 0, delivery_key: hook.delivery_key});
  } finally {
    await h.client.query(`drop trigger pause_claim on ${schema}.hook_deliveries`);
    await h.client.query(`drop function ${schema}.pause_claim()`);
  }
});

test("T17 interruption after host commit allows an expired claim to recover one host effect", async () => {
  const {hook, f} = await settled();
  const committed = latch(), release = latch();
  let calls = 0;
  const handler = async (d: HookDelivery) => {
    calls++;
    const host = await h.connect();
    try {
      await host.query("begin");
      const r = await host.query("insert into host_receipts values ($1,$2) on conflict do nothing returning delivery_key",
        [d.deliveryKey, d.eventKey]);
      if (r.rowCount === 1) await host.query("insert into host_effects values ($1)", [d.deliveryKey]);
      await host.query("commit");
    } catch (err) { await host.query("rollback"); throw err; }
    finally { await h.close(host); }
    if (calls === 1) { committed.resolve(); await release.promise; }
  };
  const handlers = new Map([[policy.destination, handler]]);
  const first = pollHooks(db, {...options(), limit: 1}, handlers);
  try {
    await committed.promise;
    await expire(hook.id);
    expect((await pollHooks(db, options(), handlers)).delivered).toBe(1);
  } finally { release.resolve(); }
  expect((await first).stale).toBe(1);
  expect(calls).toBe(2);
  expect((await h.client.query("select * from host_effects where delivery_key=$1", [hook.delivery_key])).rowCount).toBe(1);
  expect((await counts(f)).outbox[0]!.state).toBe("delivered");
});

test("T17 lost queue signal after committed settlement recovers one host effect with the original identity", async () => {
  const f = await fixture(), a = await start(f), fact = await capture(f, a);
  const committed = await runTransaction(db, async tx => {
    const result = await settleObservation(tx, a.claim, fact, policy);
    const row = await tx.db.selectFrom("hook_deliveries").select("delivery_key")
      .where("project_id", "=", projectId).where("environment", "=", "test")
      .where("receipt_id", "=", result.receiptId).executeTakeFirstOrThrow();
    return {projectId, environment: "test" as const, deliveryKey: row.delivery_key};
  });
  expect(committed.status).toBe("committed");
  const hook = (await counts(f)).outbox[0]!;
  const {signalCommittedHook} = await import("../../../src/orchestration/hooks");
  expect(await signalCommittedHook(committed,
    async () => { throw new Error("synthetic Redis unavailable"); })).toBe("unavailable");
  expect((await counts(f)).outbox[0]!.state).toBe("pending");
  const handler = async (d: HookDelivery) => {
    expect(d.receiptId).toBe(hook.receipt_id);
    const host = await h.connect();
    try {
      await host.query("begin");
      const r = await host.query("insert into host_receipts values ($1,$2) on conflict do nothing returning delivery_key",
        [d.deliveryKey, d.eventKey]);
      if (r.rowCount === 1) await host.query("insert into host_effects values ($1)", [d.deliveryKey]);
      await host.query("commit");
    } catch (err) { await host.query("rollback"); throw err; }
    finally { await h.close(host); }
  };
  const handlers = new Map([[policy.destination, handler]]);
  expect((await pollHooks(db, options(), handlers)).delivered).toBe(1);
  expect((await pollHooks(db, options(), handlers)).claimed).toBe(0);
  expect((await h.client.query("select * from host_effects where delivery_key=$1", [hook.delivery_key])).rowCount).toBe(1);
});

test("T17 targeted worker and poller race without claiming another job; pause retains backlog", async () => {
  const first = await settled(), second = await settled();
  const seen: string[] = [];
  const entered = latch(), release = latch();
  const handlers = new Map([[policy.destination, async (d: HookDelivery) => {
    seen.push(d.deliveryKey);
    if (d.deliveryKey === second.hook.delivery_key) { entered.resolve(); await release.promise; }
  }]]);
  const target = {...options(), deliveryKey: second.hook.delivery_key};
  expect((await pollHooks(db, {...target, paused: true}, handlers)).claimed).toBe(0);
  expect((await pollHooks(db, {...options(), paused: true}, handlers)).claimed).toBe(0);
  expect((await pollHooks(db, {...target, environment: "live"}, handlers)).claimed).toBe(0);
  expect((await pollHooks(db, {...target, projectId: id()}, handlers)).claimed).toBe(0);
  const worker = pollHooks(db, target, handlers);
  try {
    await entered.promise;
    expect((await pollHooks(db, target, handlers)).claimed).toBe(0);
    expect((await pollHooks(db, options(), handlers)).delivered).toBe(1);
    expect((await counts(first.f)).outbox[0]!.state).toBe("delivered");
  } finally { release.resolve(); }
  expect((await worker).delivered).toBe(1);
  expect((await pollHooks(db, target, handlers)).claimed).toBe(0);
  expect(seen).toEqual([second.hook.delivery_key, first.hook.delivery_key]);
});

/** Optional real-peer proof uses a fresh loopback Redis child, never a host REDIS_URL. */
async function isolatedRedis() {
  const {createServer} = await import("node:net");
  const {spawn} = await import("node:child_process");
  const {mkdtemp, rm} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "rqxp-redis-"));
  const socket = createServer();
  await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Redis port allocation failed");
  const port = address.port;
  await new Promise<void>((resolve, reject) => socket.close(err => err ? reject(err) : resolve()));
  let child: ReturnType<typeof spawn> | undefined;
  let ended: Promise<void> | undefined;
  const stop = async () => {
    if (!child) return;
    child.kill("SIGTERM");
    await ended;
    child = undefined;
  };
  const start = async () => {
    child = spawn("redis-server", ["--bind", "127.0.0.1", "--port", String(port), "--save", "",
      "--appendonly", "no", "--dir", root, "--maxmemory-policy", "noeviction"], {stdio: ["ignore", "pipe", "ignore"]});
    let failure: Error | undefined;
    ended = new Promise(resolve => {
      child!.once("error", e => {failure = e; resolve();});
      child!.once("exit", () => resolve());
    });
    let ready = false;
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer = (buffer + chunk.toString()).slice(-4096);
      if (buffer.includes("Ready to accept connections")) ready = true;
    });
    await waitFor(async () => {
      if (failure || child!.exitCode !== null) throw new Error("Disposable Redis failed to start");
      return ready;
    });
  };
  try { await start(); }
  catch (err) { await stop(); await rm(root,{recursive:true,force:true}); throw err; }
  return {url: `redis://127.0.0.1:${port}`, start, stop,
    async close() { try {await stop();} finally {await rm(root,{recursive:true,force:true});} }};
}

test.runIf(process.env.RQXP_REAL_BULLMQ === "1")("T17 real BullMQ hints race polling, survive Redis outage and leave PostgreSQL authoritative", async () => {
  const {bullmq} = await import("../../../src/infra/queue/bullmq");
  const entered = latch(), release = latch();
  const first = await settled();
  const redis = await isolatedRedis();
  const seen: string[] = [];
  let hold = true;
  let paused = false;
  const pausedDispatch = latch();
  const handlers = new Map([[policy.destination, async (d: HookDelivery) => {
    seen.push(d.deliveryKey);
    const host = await h.connect();
    try {
      await host.query("begin");
      const r = await host.query("insert into host_receipts values ($1,$2) on conflict do nothing returning delivery_key",
        [d.deliveryKey, d.eventKey]);
      if (r.rowCount === 1) await host.query("insert into host_effects values ($1)", [d.deliveryKey]);
      await host.query("commit");
    } catch (err) { await host.query("rollback"); throw err; }
    finally { await h.close(host); }
    if (hold) { hold = false; entered.resolve(); await release.promise; }
  }]]);
  const adapter = bullmq({enabled: true, projectId, environment: "test", redisUrl: redis.url,
    dispatch: async (signal, deadline, abort) => {
      const wasPaused = paused;
      const result = await pollHooks(db, {...signal, deadline, signal: abort, limit: 1, paused: wasPaused}, handlers);
      if (wasPaused) pausedDispatch.resolve();
      return result;
    }});
  const signal = (hook: typeof first.hook) => ({projectId, environment: "test" as const, deliveryKey: hook.delivery_key});
  try {
    expect(await adapter.start()).toBe("started");
    // Redis startup is asynchronous. Retry only hints; PostgreSQL remains the authority.
    await waitFor(async () => await adapter.enqueue(signal(first.hook)) === "queued");
    await entered.promise;
    expect((await pollHooks(db, options(), handlers)).claimed).toBe(0);
    expect((await counts(first.f)).outbox[0]!.state).toBe("claimed");
    // Inject a lost ACK by expiring the lease after the host transaction committed.
    await expire(first.hook.id);
    expect((await pollHooks(db, options(), handlers)).delivered).toBe(1);
    release.resolve();
    await waitFor(async () => await adapter.enqueue(signal(first.hook)) === "queued");
    await redis.stop();
    const second = await settled();
    expect(await adapter.enqueue(signal(second.hook))).toBe("unavailable");
    expect((await pollHooks(db, options(), handlers)).delivered).toBe(1);
    expect((await counts(second.f)).outbox[0]!.state).toBe("delivered");
    await redis.start();
    paused = true;
    const third = await settled();
    await waitFor(async () => await adapter.enqueue(signal(third.hook)) === "queued");
    await pausedDispatch.promise;
    expect((await pollHooks(db, {...options(), paused}, handlers)).claimed).toBe(0);
    expect((await counts(third.f)).outbox[0]!.state).toBe("pending");
    expect(seen).not.toContain(third.hook.delivery_key);
    paused = false;
    await waitFor(async () => await adapter.enqueue(signal(third.hook)) === "queued");
    await waitFor(async () => (await counts(third.f)).outbox[0]!.state === "delivered");
    for (const item of [first, second, third]) {
      expect((await h.client.query("select * from host_effects where delivery_key=$1", [item.hook.delivery_key])).rowCount).toBe(1);
      expect((await counts(item.f)).outbox[0]!.receipt_id).toBe(item.hook.receipt_id);
    }
    expect(seen.filter(key => key === first.hook.delivery_key)).toHaveLength(2);
    // Shutdown while disconnected must release both the worker and producer connections.
    await redis.stop();
    const closingAt = Date.now();
    await adapter.close();
    expect(Date.now() - closingAt).toBeLessThan(12000);
  } finally {release.resolve(); await adapter.close(); await redis.close();}
});

test("T17 targeted retries honor PostgreSQL due time, dead-letter state and audited replay", async () => {
  const {hook, f} = await settled();
  const target = {...options(), deliveryKey: hook.delivery_key};
  const failure = new Map([[policy.destination, async () => {throw new Error("synthetic callback failure");}]]);
  expect((await pollHooks(db, target, failure)).failed).toBe(1);
  expect((await pollHooks(db, target, failure)).claimed).toBe(0);
  for (let attempt = 2; attempt <= 5; attempt++) {
    await due(hook.id);
    await pollHooks(db, target, failure);
  }
  expect((await counts(f)).outbox[0]).toMatchObject({state: "dead_letter", attempts: 5});
  expect((await pollHooks(db, target, failure)).claimed).toBe(0);
  expect(await replayHook(db, {...target, actorRef: "synthetic-operator", correlationId: id()})).toBe(true);
  let invoked = 0;
  const handlers = new Map([[policy.destination, async (d: HookDelivery) => {
    invoked++;
    expect(d.deliveryKey).toBe(hook.delivery_key);
    expect(d.receiptId).toBe(hook.receipt_id);
  }]]);
  expect((await pollHooks(db, target, handlers)).delivered).toBe(1);
  expect((await pollHooks(db, options(), handlers)).claimed).toBe(0);
  expect(invoked).toBe(1);
});

test("T17 scoped runtime polls committed deliveries, respects pause and shuts down admission", async () => {
  const { createHookRuntime } = await import("../../../src/orchestration/hooks/runtime");
  const f = await fixture();
  const d = await start(f);
  const fact=await capture(f,d);
  await transact(tx => settleObservation(tx,{...f,attemptId:d.claim.attemptId},fact,policy));
  const effect = new Set<string>();
  let paused = true;
  const runtime = createHookRuntime(db,{projectId,environment:"test"},
    new Map([[policy.destination,async delivery=>{effect.add(delivery.deliveryKey); }]]),()=>paused);
  try {
    expect(await runtime.start()).toBe("disabled");
    expect((await runtime.poll(options())).delivered).toBe(0);
    expect(effect.size).toBe(0);
    paused=false;
    expect((await runtime.poll(options())).delivered).toBe(1);
    expect(effect.size).toBe(1);
    expect((await runtime.poll(options())).delivered).toBe(0);
  } finally {await runtime.close();}
  expect((await runtime.poll(options())).delivered).toBe(0);
});

test.runIf(process.env.RQXP_REAL_BULLMQ === "1")("Coordinator real queue runtime", async () => {
  const { createHookRuntime } = await import("../../../src/orchestration/hooks/runtime");
  const f = await fixture();
  const d = await start(f);
  const fact=await capture(f,d);
  await transact(tx => settleObservation(tx,{...f,attemptId:d.claim.attemptId},fact,policy));
  const effect = new Set<string>();
  let paused = true;
  const redis=await isolatedRedis();
  const runtime = createHookRuntime(db,{projectId,environment:"test"},
    new Map([[policy.destination,async delivery=>{effect.add(delivery.deliveryKey); }]]),()=>paused,redis.url);
  try {
    expect(await runtime.start()).toBe("started");
    const hint=()=>runtime.signalDue(Date.now()+5000,new AbortController().signal);
    expect(await hint()).toBe("disabled");
    paused=false;
    await waitFor(async()=>await hint()==="queued");
    await waitFor(async()=> (await counts(f)).outbox[0]?.state==="delivered");
    expect(effect.size).toBe(1);
    await redis.stop();
    const next=await settled();
    expect(await hint()).toBe("unavailable");
    expect((await runtime.poll(options())).delivered).toBe(1);
    expect((await counts(next.f)).outbox[0]!.state).toBe("delivered");
    expect(effect.size).toBe(2);
  }finally{await runtime.close();await redis.close()}
  expect((await runtime.poll(options())).delivered).toBe(0);
},30000);

test.runIf(process.env.RQXP_REAL_BULLMQ === "1")("T17 composed Slice 2 runtime signals committed hooks, pauses and recovers from Redis outage",async()=>{
  const {slice2Runtime}=await import("../../../src/interfaces/http/webhooks/runtime");
  const first=await fixture(),second=await fixture(),third=await fixture();
  const fixtures=[first,second,third];
  const starts=await Promise.all(fixtures.map(start));
  const facts=await Promise.all(fixtures.map((f,i)=>capture(f,starts[i]!)));
  for(const d of starts) await h.client.query(`update ${schema}.provider_transactions set remote_intent_id=$1 where id=$2`,["pi_"+d.claim.attemptId.replaceAll("-",""),d.claim.attemptId]);
  const redis=await isolatedRedis();
  let paused=true;
  const effects=new Set<string>();
  const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const runtime=slice2Runtime(db,first,{policy,paused:()=>paused,redisUrl:redis.url,otherMoney:noop,subscriptions:noop,cleanup:noop,
    readNonPayment:async()=>({kind:"review"}),
    resolvePayment:async terms=>{
      const i=starts.findIndex(d=>d.claim.attemptId===terms.target.attemptId);
      if(i<0) throw new Error("Unrelated fixture");
      const fact=facts[i]!,scope={provider:"stripe",merchantRef:terms.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
      return {scope,region:"US",method:"card",verifyPayment:async()=>({observations:[{...scope,resource:"payment",schemaVersion:1,source:"api_read",
        reference:terms.reference,observedAt:Date.now(),effectiveAt:fact.capturedAt.getTime(),ids:{charge:fact.captureId,payment:fact.captureId,
          customer:fact.remoteCustomerId!,intent:terms.remoteIntentId!},outcome:"verified_success",reason:"confirmed",nextAction:"none",amount:terms.amount}]})};
    },
    destinations:new Map([[policy.destination,async delivery=>{
      // This represents an independent durable host effect, not a claim before the SQL commit.
      expect((await h.client.query(`select id from ${schema}.purchase_receipts where id=$1`,[delivery.receiptId])).rowCount).toBe(1);
      const host=await h.connect();
      try {
        await host.query("begin");
        const r=await host.query("insert into host_receipts values ($1,$2) on conflict do nothing returning delivery_key",[delivery.deliveryKey,delivery.eventKey]);
        if(r.rowCount===1) await host.query("insert into host_effects values ($1)",[delivery.deliveryKey]);
        await host.query("commit");effects.add(delivery.deliveryKey);
      } finally {await h.close(host);}
    }]])});
  const observe=(i:number)=>runtime.observe(starts[i]!.claim,Date.now()+15000,new AbortController().signal);
  const sweep=()=>runtime.sweep({deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});
  try {
    expect(await runtime.start()).toBe("started");
    expect(await observe(0)).toBe("applied");
    expect((await counts(first)).outbox[0]!.state).toBe("pending");
    expect(effects.size).toBe(0);
    paused=false;
    expect(await observe(1)).toBe("applied");
    await waitFor(async()=>(await counts(first)).outbox[0]!.state==="delivered");
    // The third payment is intentionally not due for cron until the explicit outage read.
    await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=clock_timestamp()+interval '1 hour' where id=$1`,[starts[2]!.claim.attemptId]);
    await h.client.query(`update ${schema}.payments set next_reconcile_at=clock_timestamp()+interval '1 hour' where attempt_id=$1`,[starts[2]!.claim.attemptId]);
    await sweep();
    expect((await counts(second)).outbox[0]!.state).toBe("delivered");
    await redis.stop();
    expect(await observe(2)).toBe("applied");
    await sweep();
    const hook=(await counts(third)).outbox[0]!;
    expect(hook.state).toBe("delivered");
    expect(effects.size).toBe(3);
    expect((await h.client.query("select count(*)::int count from host_effects where delivery_key=any($1)",[[...effects]])).rows[0].count).toBe(3);
    await runtime.close();
    await sweep();
    expect(effects.size).toBe(3);
  } finally {await runtime.close();await redis.close();}
},40000);
