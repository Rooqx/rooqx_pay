import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema, SubscriptionsTable } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { evaluateSubscriptionLifecycle, persistPlanRevision, startTrial, RENEWAL_GRACE_MS } from "../../src/domain/subscriptions";
import { balance, grant } from "../../src/domain/credits/ledger";
import { check, list } from "../../src/domain/entitlements";
import { approveRevision, createOrder, openCheckout, type CheckoutTx } from "../../src/domain/checkout/orders";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { bindProviderCustomer } from "../../src/domain/customers";
import { settleObservation, type VerifiedObservation } from "../../src/domain/settlement";
import { financialGraph, insert, install, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";

const schema = "entitlements_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;

beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{id: string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({connectionString: h.databaseUrl, options: `-c role=${roles.runtime}`});
  removals = trackPoolRemovals(pool);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: pool, schema}));
});
afterAll(() => closeSuiteResources({label: "entitlements", database: db, pool, removals, harness: h}));

async function transact<T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}
async function fixture() {
  const owner = {projectId, environment: "test" as const, customerId: id()};
  const accountId = id();
  const scope = {project_id: projectId, environment: "test"};
  await insert(h.client, schema, "customers", {id: owner.customerId, ...scope, external_id: id()});
  await insert(h.client, schema, "merchant_provider_accounts", {id: accountId, ...scope, provider: "stripe", merchant_ref: id(), verified_at: new Date()});
  const terms = {projectId, environment: owner.environment, accountId, planKey: "pro", providerPlanId: id(), revision: 1,
    amountMinor: 100n, currency: "USD", interval: "month", productRevision: 1, features: ["pro"]};
  const plan = await transact(tx => persistPlanRevision(tx, terms));
  return {owner, accountId, scope, terms, plan};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function sub(f: Fixture, values: Record<string, unknown>) {
  const subscriptionId = id();
  await insert(h.client, schema, "subscriptions", {id: subscriptionId, ...f.scope, customer_id: f.owner.customerId,
    account_id: f.accountId, plan_key: f.plan.planKey, plan_revision_id: f.plan.id, state: "active", auto_renew: true, ...values});
  return subscriptionId;
}
async function updateSub(subscriptionId: string, values: import("kysely").Updateable<SubscriptionsTable>) {
  // Fixture transitions commit independently of reads.
  await transact(tx => tx.db.updateTable("subscriptions").set(values).where("id", "=", subscriptionId).execute());
}

test("T20 cardless trial snapshot grants features, then expires without a sweep or receipt", async () => {
  const f = await fixture();
  const subscriptionId = await transact(tx => startTrial(tx, {owner: f.owner, accountId: f.accountId, planKey: f.plan.planKey,
    planRevisionId: f.plan.id, kind: "cardless", configuredDays: 1, commandKey: id(), correlationId: id()}));
  expect(await check(db, f.owner, "pro")).toBe(true);
  expect(await list(db, f.owner)).toEqual({features: ["pro"], spendableCredits: 0n});
  // The claim's original start is immutable. End the original trial, then use
  // a separate persisted historical trial to exercise unswept time expiry.
  await updateSub(subscriptionId, {state: "expired"});
  const historic = await fixture();
  await sub(historic, {state: "trialing", trial_start: new Date(Date.now()-172800_000),
    trial_end: new Date(Date.now()-86400_000), trial_terms: JSON.stringify({version: 1, kind: "card-first", planKey: "pro", features: ["pro"]})});
  expect(await check(db, historic.owner, "pro")).toBe(false);
  expect(await check(db, f.owner, "pro")).toBe(false);
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where customer_id=$1`, [f.owner.customerId])).rows).toHaveLength(0);
});

test("T21 paid, grace, confirmed failure, missing dates, stop and pause use committed facts", async () => {
  const f = await fixture();
  const now = Date.now();
  const s = await sub(f, {paid_from: new Date(now-3600_000), paid_through: new Date(now+3600_000)});
  expect(await check(db, f.owner, "pro")).toBe(true);
  await updateSub(s, {paid_from: new Date(now-7200_000), paid_through: new Date(now-1000)});
  expect(await check(db, f.owner, "pro")).toBe(true);
  await updateSub(s, {renewal_state: "failed"});
  expect(await check(db, f.owner, "pro")).toBe(false);
  await updateSub(s, {renewal_state: null, paid_from: new Date(now-172800_000), paid_through: new Date(now-86400_000-1000)});
  expect(await check(db, f.owner, "pro")).toBe(false);
  await updateSub(s, {paid_from: null, paid_through: null});
  expect(await check(db, f.owner, "pro")).toBe(false);
  const repair = await transact(tx => tx.db.selectFrom("subscriptions").selectAll().where("id", "=", s).executeTakeFirstOrThrow());
  expect(repair.last_error_code).toBe("missing_dates");
  expect(repair.next_reconcile_at).not.toBeNull();
  await check(db, f.owner, "pro");
  expect((await transact(tx => tx.db.selectFrom("subscriptions").select("next_reconcile_at").where("id", "=", s).executeTakeFirstOrThrow())).next_reconcile_at).toEqual(repair.next_reconcile_at);
  await updateSub(s, {paid_from: new Date(now-3600_000), paid_through: new Date(now+3600_000), renewal_state: null, cancel_at: new Date(now-1000)});
  expect(await check(db, f.owner, "pro")).toBe(false);
  await updateSub(s, {cancel_at: null, state: "paused"});
  expect(await check(db, f.owner, "pro")).toBe(false);
});

test("credits alone never grant a feature and held/expired lots are excluded", async () => {
  const f = await fixture();
  const command = {...f.owner, reason: "synthetic", groupId: id()};
  const held = await transact(tx => grant(tx, command, 11n));
  const expired = await transact(tx => grant(tx, {...command, groupId: id()}, 7n));
  await transact(tx => grant(tx, {...command, groupId: id()}, 5n));
  await h.client.query(`update ${schema}.credit_buckets set held_at=clock_timestamp() where id=$1`, [held]);
  await h.client.query(`update ${schema}.credit_buckets set created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' where id=$1`, [expired]);
  expect(await list(db, f.owner)).toEqual({features: [], spendableCredits: 5n});
  expect((await list(db, f.owner)).spendableCredits).toBe((await transact(tx => balance(tx, f.owner))).available);
  expect(await check(db, f.owner, "pro")).toBe(false);
});

/** Synthetic settled purchase graph, with no subscription side effects. */
async function purchase(f: Fixture, feature = "download", bill?: {subscriptionId: string; revisionId: string; start: Date; end: Date}) {
  const g = financialGraph(projectId);
  for (const [table, row] of g.rows) {
    if (!["orders","order_revisions","checkout_sessions","billing_occurrences","provider_transactions","payments","purchase_receipts","entitlement_grants"].includes(table)) continue;
    if (table === "billing_occurrences" && !bill || table === "entitlement_grants" && bill) continue;
    Object.assign(row, {customer_id: f.owner.customerId});
    if ("account_id" in row) row.account_id = f.accountId;
    if (table === "billing_occurrences" && bill) Object.assign(row, {subscription_id: bill.subscriptionId,
      plan_key: f.plan.planKey, plan_revision_id: bill.revisionId, period_start: bill.start, period_end: bill.end});
    if (table === "provider_transactions") Object.assign(row, {occurrence_id: bill ? g.occurrence : null,
      plan_key: bill ? f.plan.planKey : null, plan_revision_id: bill ? bill.revisionId : null, state: "succeeded"});
    if (table === "order_revisions" && bill) row.mode = "subscription";
    if (table === "payments") Object.assign(row, {status: "succeeded", capture_id: id(), captured_at: new Date()});
    if (table === "entitlement_grants") Object.assign(row, {feature_key: feature});
    await insert(h.client, schema, table, row);
  }
  return g;
}

test("one-time grants are source linked and full refund or loss removes only that source", async () => {
  const f = await fixture();
  const first = await purchase(f);
  const second = await purchase(f);
  const owner = f.owner;
  expect(await list(db, owner)).toEqual({features: ["download"], spendableCredits: 0n});
  // Repeated reads neither duplicate the grant nor issue another receipt.
  expect(await check(db, owner, "download")).toBe(true);
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where customer_id=$1`, [owner.customerId])).rows).toHaveLength(2);
  await h.client.query(`update ${schema}.payments set refund_status='partial' where id=$1`, [first.payment]);
  expect(await check(db, owner, "download")).toBe(true);
  await h.client.query(`update ${schema}.payments set refund_status='full' where id=$1`, [first.payment]);
  expect(await check(db, owner, "download")).toBe(true);
  await h.client.query(`update ${schema}.payments set dispute_status='lost' where id=$1`, [second.payment]);
  expect(await check(db, owner, "download")).toBe(false);
  expect(await list(db, owner)).toEqual({features: [], spendableCredits: 0n});
  const other = await fixture();
  expect(await check(db, other.owner, "download")).toBe(false);
  await expect(check(db, {...owner, environment: "live"}, "download")).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(check(db, {...owner, projectId: id()}, "download")).rejects.toMatchObject({code: "VALIDATION_ERROR"});
});

test("a subscription survives a purchase revocation; an order hold and effective grant revocation deny only that purchase", async () => {
  const f = await fixture(), g = await purchase(f, "pro");
  const now = Date.now();
  const s = await sub(f, {paid_from: new Date(now-3600_000), paid_through: new Date(now+3600_000)});
  await h.client.query(`update ${schema}.orders set hold_reason='synthetic' where id=$1`, [g.order]);
  expect(await check(db, f.owner, "pro")).toBe(true);
  await updateSub(s, {revoked_at: new Date(now-1000)});
  expect(await check(db, f.owner, "pro")).toBe(false);
  await h.client.query(`update ${schema}.orders set hold_reason=null where id=$1`, [g.order]);
  expect(await check(db, f.owner, "pro")).toBe(true);
  await h.client.query(`update ${schema}.entitlement_grants set revoked_at=clock_timestamp() where receipt_id=$1`, [g.receipt]);
  expect(await check(db, f.owner, "pro")).toBe(false);
});

test("T22 effective historical revision wins over early adjacent future payment; unpaid gaps deny", async () => {
  const f = await fixture(), now = Date.now();
  const revision = await transact(tx => persistPlanRevision(tx, {...f.terms, providerPlanId: id(), revision: 2,
    productRevision: 2, features: ["new"]}));
  const end = new Date(now+1500);
  const s = await sub(f, {paid_from: new Date(now-3600_000), paid_through: end, auto_renew: false});
  await purchase(f, "", {subscriptionId: s, revisionId: revision.id, start: end, end: new Date(now+3600_000)});
  expect(await list(db, f.owner)).toMatchObject({features: ["pro"]});
  await expect.poll(async () => (await list(db, f.owner)).features, {timeout: 5000}).toEqual(["new"]);
  await updateSub(s, {state: "paused"});
  expect(await list(db, f.owner)).toMatchObject({features: []});
  const gap = await fixture();
  const gapSub = await sub(gap, {paid_from: new Date(now-172800_000), paid_through: new Date(now-129600_000)});
  await purchase(gap, "", {subscriptionId: gapSub, revisionId: gap.plan.id, start: new Date(now+86400_000), end: new Date(now+172800_000)});
  expect(await check(db, gap.owner, "pro")).toBe(false);
});

test("T20 card-first zero-money trial and delayed first paid collection never grant unbounded access", async () => {
  const f = await fixture(), now = Date.now();
  const s = await sub(f, {state: "trialing", trial_start: new Date(now-3600_000), trial_end: new Date(now+1500),
    trial_terms: JSON.stringify({version: 1, kind: "card-first", planKey: "pro", features: ["pro"]})});
  expect(await check(db, f.owner, "pro")).toBe(true);
  expect((await h.client.query(`select id from ${schema}.purchase_receipts where customer_id=$1`, [f.owner.customerId])).rows).toHaveLength(0);
  await expect.poll(() => check(db, f.owner, "pro"), {timeout: 5000}).toBe(false);
  await updateSub(s, {state: "active", paid_from: new Date(now+1500), paid_through: new Date(now+3600_000)});
  await purchase(f, "", {subscriptionId: s, revisionId: f.plan.id, start: new Date(now+1500), end: new Date(now+3600_000)});
  expect(await check(db, f.owner, "pro")).toBe(true);
});

test("unavailable authoritative database rejects both operations, never serves a cached grant", async () => {
  const f = await fixture();
  await purchase(f);
  expect(await check(db, f.owner, "download")).toBe(true);
  const closedPool = new Pool({connectionString: h.databaseUrl});
  const unavailable = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: closedPool, schema}));
  await closedPool.end();
  await expect(check(unavailable, f.owner, "download")).rejects.toBeDefined();
  await expect(list(unavailable, f.owner)).rejects.toBeDefined();
  await unavailable.close();
});


test("T21 persisted coverage uses inclusive start, final millisecond, exclusive end and anchored grace expiry", async () => {
  const f = await fixture();
  const start = new Date("2028-01-31T00:00:00.000Z"), end = new Date("2028-02-29T00:00:00.000Z");
  const s = await sub(f, {paid_from: start, paid_through: end, auto_renew: false});
  const stored = await transact(tx => tx.db.selectFrom("subscriptions").selectAll().where("id", "=", s).executeTakeFirstOrThrow());
  // The entitlement operation delegates these exact boundary decisions to this owner.
  const evaluate = (at: Date, autoRenew = false) => evaluateSubscriptionLifecycle({...stored, auto_renew: autoRenew}, at, f.plan.id);
  expect(evaluate(new Date(start.getTime()-1)).hasAccess).toBe(false);
  expect(evaluate(start).hasAccess).toBe(true);
  expect(evaluate(new Date(end.getTime()-1)).hasAccess).toBe(true);
  expect(evaluate(end).hasAccess).toBe(false);
  expect(evaluate(end, true).coverageKind).toBe("grace");
  expect(evaluate(new Date(end.getTime()+RENEWAL_GRACE_MS-1), true).hasAccess).toBe(true);
  expect(evaluate(new Date(end.getTime()+RENEWAL_GRACE_MS), true).hasAccess).toBe(false);
});


test("actual settlement replay and two legitimate purchases yield one feature and two receipts", async () => {
  const f = await fixture();
  const account = await transact(tx => tx.db.selectFrom("merchant_provider_accounts").select("merchant_ref")
    .where("id", "=", f.accountId).executeTakeFirstOrThrow());
  const binding = {projectId, environment: "test" as const, accountId: f.accountId, provider: "stripe" as const, merchantRef: account.merchant_ref};
  const remoteCustomerId = id();
  await transact(tx => bindProviderCustomer(tx, f.owner, binding, remoteCustomerId, {customer: f.owner, binding, remoteId: remoteCustomerId}));
  await insert(h.client, schema, "credential_versions", {id: id(), ...f.scope, account_id: f.accountId,
    purpose: "api", version: 1, source: "environment", activated_at: new Date()});
  for (let i = 0; i < 2; i++) {
    const orderId = await transact(tx => createOrder(tx, f.owner, id()));
    const order = {...f.owner, orderId};
    const revisionId = await transact(tx => approveRevision(tx, order, {mode: "payment", amountMinor: 100n,
      currency: "USD", terms: {features: ["download"]}}));
    const sessionId = await transact(tx => openCheckout(tx, order, revisionId, new Date(Date.now()+120_000)));
    const dispatch = await transact(tx => claimCheckout(tx, {...order, sessionId, binding, credentialVersion: 1}));
    if (dispatch.kind !== "dispatch") throw new Error("Expected dispatch");
    const fact: VerifiedObservation = {kind: "capture", captureId: id(), capturedAt: await transact(tx => tx.readClockTimestamp()),
      binding, customerId: f.owner.customerId, remoteCustomerId, reference: dispatch.reference, revisionId,
      mode: "payment", amountMinor: 100n, currency: "USD", factKey: id(), source: "lookup", correlationId: id(), generation: dispatch.claim.generation};
    const policy = {destination: "synthetic", assignee: "synthetic"};
    const first = await transact(tx => settleObservation(tx, dispatch.claim, fact, policy));
    expect(first.disposition).toBe("fulfilled");
    expect(await transact(tx => settleObservation(tx, dispatch.claim, fact, policy))).toEqual(first);
    expect(await list(db, f.owner)).toMatchObject({features: ["download"]});
  }
  const receipts = await transact(tx => tx.db.selectFrom("purchase_receipts").select("payment_id").where("customer_id", "=", f.owner.customerId).execute());
  expect(receipts).toHaveLength(2);
  for (const [i, receipt] of receipts.entries()) {
    await h.client.query(`update ${schema}.payments set refund_status='full' where id=$1`, [receipt.payment_id]);
    expect(await check(db, f.owner, "download")).toBe(i === 0);
  }
});

async function prepaidFixture() {
  const f = await fixture();
  const revision = await transact(tx => persistPlanRevision(tx, {...f.terms, providerPlanId: id(), revision: 2, features: ["future"]}));
  const now = (await h.client.query<{now: Date}>("select clock_timestamp() as now")).rows[0]!.now.getTime();
  const boundary = new Date(now + 3000);
  const subscriptionId = await sub(f, {paid_from: new Date(now-3600_000), paid_through: boundary, auto_renew: false});
  await purchase(f, "", {subscriptionId, revisionId: revision.id, start: boundary, end: new Date(now+3600_000)});
  return {f, subscriptionId, boundary};
}

/** Hold the exact customer row until the database clock crosses the paid boundary. */
async function decisionAcrossBoundary(
  f: Fixture,
  boundary: Date,
  read: () => Promise<boolean>,
  whileBlocked: (blocker: Awaited<ReturnType<PostgresHarness["connect"]>>) => Promise<void>,
): Promise<boolean> {
  const blocker = await h.connect();
  let pending: Promise<PromiseSettledResult<boolean>> | undefined;
  let committed = false;
  try {
    await blocker.query("begin");
    const pid = (await blocker.query<{pid: number}>("select pg_backend_pid() as pid")).rows[0]!.pid;
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`, [f.owner.customerId]);

    // Attach rejection handling immediately, including when a barrier assertion fails.
    pending = read().then<PromiseSettledResult<boolean>, PromiseSettledResult<boolean>>(
      value => ({status: "fulfilled", value}),
      reason => ({status: "rejected", reason}),
    );
    const waiting = async () => (await h.client.query<{n: number}>(
      "select count(*)::int as n from pg_stat_activity where $1=any(pg_blocking_pids(pid)) and wait_event_type='Lock'", [pid],
    )).rows[0]!.n;
    await expect.poll(waiting, {timeout: 2000, interval: 20}).toBeGreaterThan(0);
    expect((await h.client.query<{early: boolean}>("select clock_timestamp() < $1::timestamptz as early", [boundary])).rows[0]!.early).toBe(true);

    await whileBlocked(blocker);

    // Wait for the actual database boundary, not an assumed duration of a client sleep.
    await expect.poll(async () => (await h.client.query<{crossed: boolean}>(
      "select clock_timestamp() >= $1::timestamptz as crossed", [boundary],
    )).rows[0]!.crossed, {timeout: 5000, interval: 20}).toBe(true);
    expect(await waiting()).toBeGreaterThan(0);
    await blocker.query("commit");
    committed = true;
  } finally {
    try {
      if (!committed) await blocker.query("rollback");
    } finally {
      try { await h.close(blocker); }
      finally { await pending; }
    }
  }
  const result = await pending;
  if (!result) throw new Error("Expected a delayed entitlement decision");
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

for (const operation of ["check", "list"] as const) {
  test(`C01 F10: delayed ${operation} never grants a prepaid revision paused before its start`, async () => {
    const {f, subscriptionId, boundary} = await prepaidFixture();
    const read = () => operation === "check"
      ? check(db, f.owner, "future")
      : list(db, f.owner).then(result => result.features.includes("future"));
    expect(await read()).toBe(false);
    expect(await list(db, f.owner)).toMatchObject({features: ["pro"]});
    const during = await decisionAcrossBoundary(f, boundary, read, async () => {
      // A separate session commits the pause without touching the blocked customer row.
      const paused = await pool.query<{early: boolean}>(`update ${schema}.subscriptions
        set state='paused', revoked_at=clock_timestamp() where id=$1
        returning revoked_at < $2::timestamptz as early`, [subscriptionId, boundary]);
      expect(paused.rows).toEqual([{early: true}]);
      const committed = await h.client.query<{state: string; early: boolean}>(`select state,
        revoked_at < $2::timestamptz as early from ${schema}.subscriptions where id=$1`, [subscriptionId, boundary]);
      expect(committed.rows).toEqual([{state: "paused", early: true}]);
      console.info(JSON.stringify({correction: "C01", operation, blocked: true, pauseCommittedBeforeBoundary: true}));
    });
    expect(await read()).toBe(false);
    expect(await list(db, f.owner)).toMatchObject({features: []});
    console.info(JSON.stringify({correction: "C01", operation, crossedWhileBlocked: true, delayedFuture: during}));
    expect(during).toBe(false);
  });
}

test("C01 F10: a serialization retry captures a fresh instant and permits an unpaused prepaid revision", async () => {
  const {f, boundary} = await prepaidFixture();
  expect(await check(db, f.owner, "future")).toBe(false);
  let attempts = 0;
  const acquired = () => { attempts++; };
  pool.on("acquire", acquired);
  let during: boolean;
  try {
    during = await decisionAcrossBoundary(f, boundary, () => check(db, f.owner, "future"), async blocker => {
      // Updating the locked tuple makes the blocked SERIALIZABLE reader retry on commit.
      const changed = await blocker.query(`update ${schema}.customers set contact_ciphertext=$2 where id=$1 returning id`,
        [f.owner.customerId, Buffer.from("synthetic retry control")]);
      expect(changed.rows).toHaveLength(1);
    });
  } finally { pool.off("acquire", acquired); }
  expect(attempts).toBe(2);
  console.info(JSON.stringify({correction: "C01", retryAttempts: attempts, delayedFuture: during}));
  expect(during).toBe(true);
  expect(await list(db, f.owner)).toMatchObject({features: ["future"]});
});

test("C01 F11: partial refund retains sole-source access; final loss leaves independent subscription access", async () => {
  const f = await fixture(), g = await purchase(f, "pro");
  await h.client.query(`update ${schema}.payments set refund_status='partial' where id=$1`, [g.payment]);
  expect(await check(db, f.owner, "pro")).toBe(true);
  expect(await list(db, f.owner)).toMatchObject({features: ["pro"]});
  await h.client.query(`update ${schema}.payments set dispute_status='lost' where id=$1`, [g.payment]);
  expect(await check(db, f.owner, "pro")).toBe(false);
  expect(await list(db, f.owner)).toMatchObject({features: []});
  const now = Date.now();
  await sub(f, {paid_from: new Date(now-60_000), paid_through: new Date(now+60_000)});
  expect(await check(db, f.owner, "pro")).toBe(true);
  expect(await list(db, f.owner)).toMatchObject({features: ["pro"]});
});

// The ordinary coverage checkpoint is not a provider retry. First discovery
// must schedule repair now, even when previously healthy coverage ended later.
for (const state of ["active", "trialing"] as const) {
  test("E1d first missing-date discovery advances only an ordinary " + state + " boundary", async () => {
    const f = await fixture();
    const end = new Date(Date.now() + 3600_000);
    const subscriptionId = await sub(f, {
      state, ...(state === "active" ? {paid_from:null,paid_through:end} : {trial_start:null,trial_end:end}),
      next_reconcile_at:end,
    });
    const snapshot = async () => (await h.client.query(
      `SELECT next_reconcile_at::text AS due, next_reconcile_at<=clock_timestamp() AS ready, last_error_code, renewal_state, generation, attempts, lease_owner, lease_until FROM ${schema}.subscriptions WHERE id=$1`,[subscriptionId])).rows[0];
    const before = await snapshot();
    expect(before.ready).toBe(false);
    expect(await check(db,f.owner,"pro")).toBe(false);
    const scheduled = await snapshot();
    expect(scheduled).toEqual({...before,due:expect.any(String),ready:true,last_error_code:"missing_dates"});
    expect(scheduled.due).not.toBe(before.due);
    for(let n=0;n<3;n++){
      expect(await list(db,f.owner)).toEqual({features:[],spendableCredits:0n});
      expect(await check(db,f.owner,"pro")).toBe(false);
    }
    expect(await snapshot()).toEqual(scheduled);
  });
}

test("E1d missing-date scheduling preserves exact overdue age, error and lease fences", async () => {
  const f = await fixture();
  const s = await sub(f,{paid_from:null,paid_through:null, next_reconcile_at:null});
  const snapshot = async () => (await h.client.query(
    `SELECT next_reconcile_at::text AS due, created_at::text AS created, last_error_code, renewal_state, generation, attempts, lease_owner, lease_until::text AS expiry FROM ${schema}.subscriptions WHERE id=$1`,[s])).rows[0];
  const initial=await snapshot();
  expect(initial.due).toBeNull();
  expect(await list(db,f.owner)).toEqual({features:[],spendableCredits:0n});
  const diagnosed=await snapshot();
  expect(diagnosed).toEqual({...initial,due:initial.created,last_error_code:"missing_dates"});
  // Use a real PostgreSQL microsecond timestamp (JS Date cannot round-trip it).
  await h.client.query(`UPDATE ${schema}.subscriptions SET next_reconcile_at='2020-01-01T00:00:00.123456Z',last_error_code=NULL WHERE id=$1`,[s]);
  const overdue=await snapshot();
  expect(await check(db,f.owner,"pro")).toBe(false);
  expect(await snapshot()).toEqual({...overdue,last_error_code:"missing_dates"});
  await h.client.query(`UPDATE ${schema}.subscriptions SET renewal_state='missing_dates', last_error_code='verification_required', generation=9, attempts=2, lease_owner=$2, lease_until=clock_timestamp()+interval '1 hour' WHERE id=$1`,[s,id()]);
  const held=await snapshot();
  for(let n=0;n<3;n++){
    expect(await check(db,f.owner,"pro")).toBe(false);
    expect((await list(db,f.owner)).features).toEqual([]);
  }
  expect(await snapshot()).toEqual(held);
  // If the checkpoint is genuinely absent, initialize it without replacing
  // the existing failure category, ownership or historical attempt metadata.
  await h.client.query(`UPDATE ${schema}.subscriptions SET next_reconcile_at=NULL WHERE id=$1`,[s]);
  const unscheduled=await snapshot();
  expect(await check(db,f.owner,"pro")).toBe(false);
  expect(await snapshot()).toEqual({...unscheduled,due:unscheduled.created});
});
