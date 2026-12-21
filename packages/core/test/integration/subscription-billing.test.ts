import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { bindProviderCustomer, resolveCustomer } from "../../src/domain/customers";
import { approveRevision, createOrder, openCheckout, type CheckoutTx } from "../../src/domain/checkout/orders";
import { bindBillingAttempt, bindBillingOccurrence, persistPlanRevision, readSubscriberPlan,
  settleBillingAttempt, type BillingTarget, type VerifiedBillingFact, type PlanRevision } from "../../src/domain/subscriptions";
import { settleOccurrenceObservation, type VerifiedObservation } from "../../src/domain/settlement";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { insert, install, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";

const schema = "subscription_billing_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;
const policy = {destination: "synthetic-subscription-store", assignee: "synthetic-reviewer"};
const jan = new Date("2028-01-31T00:00:00Z"), feb = new Date("2028-02-29T00:00:00Z"), mar = new Date("2028-03-31T00:00:00Z");
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{id: string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({connectionString: h.databaseUrl, max: 16, options: `-c role=${roles.runtime}`});
  removals = trackPoolRemovals(pool);
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: pool, schema}));
});
afterAll(() => closeSuiteResources({label: "subscription-billing", database: db, pool, removals, harness: h}));

async function transact<T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

async function fixture(environment: "test" | "live" = "test", suppliedProject = projectId) {
  const scope = {projectId: suppliedProject, environment};
  const identity = {externalId: id()};
  const owner = await transact(tx => resolveCustomer(tx, scope, identity, {scope, identity}));
  const binding = {...scope, accountId: id(), provider: "stripe" as const, merchantRef: id()};
  await insert(h.client, schema, "merchant_provider_accounts", {id: binding.accountId, project_id: scope.projectId,
    environment, provider: binding.provider, merchant_ref: binding.merchantRef, verified_at: new Date()});
  const remoteCustomerId = id(), remoteSubscriptionId = id(), subscriptionId = id();
  await transact(tx => bindProviderCustomer(tx, owner, binding, remoteCustomerId, {customer: owner, binding, remoteId: remoteCustomerId}));
  const terms = {projectId: scope.projectId, environment, accountId: binding.accountId, providerPlanId: "9007199254740993",
    planKey: "pro", revision: 1, amountMinor: 100n, currency: "USD", interval: "month", productRevision: "product-v1", features: ["read"]};
  const plan = await transact(tx => persistPlanRevision(tx, terms));
  // Lifecycle binding is deliberately fixture-only: Task 025 never creates or migrates subscriptions.
  await insert(h.client, schema, "subscriptions", {id: subscriptionId, project_id: scope.projectId, environment,
    customer_id: owner.customerId, account_id: binding.accountId, plan_key: plan.planKey, plan_revision_id: plan.id,
    remote_id: remoteSubscriptionId, trial_terms: JSON.stringify({days: 7}), trial_start: new Date("2028-01-24T00:00:00Z"),
    trial_end: jan, auto_renew: true, state: "active"});
  const trialId = id();
  await insert(h.client, schema, "trial_claims", {id: trialId, project_id: scope.projectId, environment,
    customer_id: owner.customerId, plan_key: plan.planKey, subscription_id: subscriptionId});
  return {owner, binding, plan, terms, subscriptionId, remoteCustomerId, remoteSubscriptionId, trialId};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function bill(f: Fixture, plan: PlanRevision = f.plan, start = jan, end = feb,
  invoiceRef = id(), collection: VerifiedBillingFact["collection"] = "pending") {
  const orderId = await transact(tx => createOrder(tx, f.owner, id()));
  const order = {...f.owner, orderId};
  const revisionId = await transact(tx => approveRevision(tx, order, {mode: "subscription", amountMinor: plan.amountMinor,
    currency: plan.currency, terms: {planKey: plan.planKey, planRevisionId: plan.id, planRevision: plan.revision,
      productRevision: plan.productRevision, features: plan.features, billingInterval: plan.interval}}));
  const target: BillingTarget = {...order, revisionId, subscriptionId: f.subscriptionId, planRevisionId: plan.id,
    ...(plan.id !== f.plan.id ? {changePolicy: "period_boundary" as const} : {})};
  const fact: VerifiedBillingFact = {source: "lookup", binding: f.binding, customerId: f.owner.customerId, orderId, revisionId,
    remoteCustomerId: f.remoteCustomerId, remoteSubscriptionId: f.remoteSubscriptionId, providerPlanId: plan.providerPlanId,
    invoiceRef, amountMinor: plan.amountMinor, currency: plan.currency, periodStart: start, periodEnd: end, collection};
  return {target, fact};
}
type Bill = Awaited<ReturnType<typeof bill>>;
async function attempt(b: Bill, session = true) {
  const sessionId = session ? await transact(tx => openCheckout(tx, b.target, b.target.revisionId, new Date(Date.now() + 3600_000))) : undefined;
  const reference = id();
  const evidence = {reference, ...(sessionId ? {sessionId} : {})};
  const attemptId = await transact(tx => bindBillingAttempt(tx, b.target, b.fact, evidence));
  return {attemptId, evidence};
}
function observation(b: Bill, reference: string, kind: "capture" | "failure" = "capture"): VerifiedObservation {
  const base = {binding: b.fact.binding, customerId: b.target.customerId, remoteCustomerId: b.fact.remoteCustomerId,
    reference, revisionId: b.target.revisionId, mode: "subscription" as const, amountMinor: b.fact.amountMinor,
    currency: b.fact.currency, factKey: id(), source: "lookup" as const, correlationId: id(), generation: "0"};
  return kind === "capture" ? {...base, kind, captureId: id(), capturedAt: new Date()} : {...base, kind};
}
async function persisted(f: Fixture) {
  return transact(async tx => {
    const owner = f.owner;
    const rows = await tx.db.selectFrom("billing_occurrences").selectAll().where("project_id", "=", owner.projectId)
      .where("environment", "=", owner.environment).where("customer_id", "=", owner.customerId).execute();
    const payments = await tx.db.selectFrom("payments").selectAll().where("customer_id", "=", owner.customerId).execute();
    const cases = await tx.db.selectFrom("adjustment_cases").selectAll().where("customer_id", "=", owner.customerId).execute();
    const subscription = await tx.db.selectFrom("subscriptions").selectAll().where("id", "=", f.subscriptionId).executeTakeFirstOrThrow();
    const trials = await tx.db.selectFrom("trial_claims").selectAll().where("subscription_id", "=", f.subscriptionId).execute();
    const receipts = await tx.db.selectFrom("purchase_receipts").selectAll().where("customer_id", "=", owner.customerId).execute();
    const grants = await tx.db.selectFrom("entitlement_grants").selectAll().where("customer_id", "=", owner.customerId).execute();
    return {rows, payments, cases, subscription, trials, receipts, grants};
  });
}

/** Force overlapping transactions on distinct backends without timing-dependent sleeps. */
async function race<T>(left: (tx: CheckoutTx) => Promise<T>, right: (tx: CheckoutTx) => Promise<T>) {
  let arrivals = 0;
  const pids: number[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => {release = resolve;});
  async function worker(tx: CheckoutTx, work: (tx: CheckoutTx) => Promise<T>) {
    pids.push((await sql<{pid: number}>`select pg_backend_pid() as pid`.execute(tx.db)).rows[0]!.pid);
    if (++arrivals === 2) release();
    await barrier;
    return work(tx);
  }
  const results = await Promise.allSettled([transact(tx => worker(tx, left)), transact(tx => worker(tx, right))]);
  expect(new Set(pids).size).toBe(2);
  return results;
}

test("immutable plan natural identities converge and changed terms conflict", async () => {
  const f = await fixture();
  const next = {...f.terms, providerPlanId: "9007199254740994", revision: 2, features: ["read", "export"], amountMinor: 200n};
  const results = await race(tx => persistPlanRevision(tx, next), tx => persistPlanRevision(tx, {...next, features: ["export", "read"]}));
  expect(results[0].status).toBe("fulfilled");
  expect(results[1].status).toBe("fulfilled");
  expect(results[0]).toEqual(results[1]);
  for (const change of [{features: ["different"]}, {currency: "EUR"}, {providerPlanId: "replacement"},
    {revision: 3}, {productRevision: "product-v2"}]) {
    await expect(transact(tx => persistPlanRevision(tx, {...next, ...change}))).rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  }
  expect(await transact(tx => tx.db.selectFrom("provider_plans").selectAll().where("account_id", "=", f.binding.accountId).execute())).toHaveLength(2);
});

test("old subscriber retains exact price, feature set, trial history and actual leap-day period", async () => {
  const f = await fixture();
  await transact(tx => persistPlanRevision(tx, {...f.terms, revision: 2, providerPlanId: id(), amountMinor: 200n, features: ["read", "export"], productRevision: "product-v2"}));
  const old = await transact(tx => readSubscriberPlan(tx, f.owner, f.subscriptionId));
  expect(old.id).toBe(f.plan.id);
  expect(old.amountMinor).toBe(100n);
  expect(old.features).toEqual(["read"]);
  const b = await bill(f);
  await transact(tx => bindBillingOccurrence(tx, b.target, b.fact));
  const a = await attempt(b);
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, observation(b, a.evidence.reference), policy));
  const state = await persisted(f);
  expect(state.rows).toHaveLength(1);
  expect(state.rows[0]).toMatchObject({plan_revision_id: f.plan.id, period_start: jan, period_end: feb, collection_state: "paid"});
  expect(state.payments[0]).toMatchObject({amount_minor: "100", currency: "USD", status: "succeeded"});
  expect(state.subscription).toMatchObject({plan_revision_id: f.plan.id, trial_start: new Date("2028-01-24T00:00:00Z"), trial_end: jan, paid_through: null});
  expect(state.trials.map(t => t.id)).toEqual([f.trialId]);
});

test("reverse bill delivery, success replay and stale failure never regress confirmed collection", async () => {
  const f = await fixture(), first = await bill(f), later = await bill(f, f.plan, feb, mar);
  const secondAttempt = await attempt(later), firstAttempt = await attempt(first);
  const success = observation(later, secondAttempt.evidence.reference);
  await transact(tx => settleBillingAttempt(tx, later.target, secondAttempt.attemptId, success, policy));
  await transact(tx => settleBillingAttempt(tx, first.target, firstAttempt.attemptId, observation(first, firstAttempt.evidence.reference, "failure"), policy));
  await transact(tx => bindBillingOccurrence(tx, first.target, {...first.fact, collection: "failed"}));
  await transact(tx => settleBillingAttempt(tx, later.target, secondAttempt.attemptId, success, policy));
  await transact(tx => settleBillingAttempt(tx, later.target, secondAttempt.attemptId, observation(later, secondAttempt.evidence.reference, "failure"), policy));
  await transact(tx => bindBillingOccurrence(tx, later.target, {...later.fact, collection: "failed"}));
  await transact(tx => settleBillingAttempt(tx, first.target, firstAttempt.attemptId, observation(first, firstAttempt.evidence.reference), policy));
  const state = await persisted(f);
  expect(state.rows).toHaveLength(2);
  expect(state.rows.map(r => r.collection_state)).toEqual(["paid", "paid"]);
  expect(state.payments.filter(p => p.status === "succeeded")).toHaveLength(2);
  expect(state.cases.filter(c => c.case_ref.startsWith("billing-period:"))).toHaveLength(0);
  expect(state.subscription.paid_through).toBeNull();
});

test("concurrent exact invoice insert converges and changed invoice payload or order conflicts", async () => {
  const f = await fixture(), b = await bill(f, f.plan, jan, feb, "9007199254740993");
  const results = await race(tx => bindBillingOccurrence(tx, b.target, b.fact), tx => bindBillingOccurrence(tx, b.target, b.fact));
  expect(results[0].status).toBe("fulfilled");
  expect(results[1].status).toBe("fulfilled");
  expect(results[0]).toEqual(results[1]);
  const second = await bill(f, f.plan, jan, feb, b.fact.invoiceRef);
  await expect(transact(tx => bindBillingOccurrence(tx, second.target, second.fact))).rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  await expect(transact(tx => bindBillingOccurrence(tx, b.target, {...b.fact, periodEnd: mar}))).rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  await expect(transact(tx => bindBillingOccurrence(tx, b.target, {...b.fact, invoiceRef: "9007199254740994"}))).rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  expect((await persisted(f)).rows.map(r => r.invoice_ref)).toEqual(["9007199254740993"]);
});

test("foreign customer, mode, account, subscription, plan and order revision cannot be substituted", async () => {
  const f = await fixture(), foreign = await fixture(), b = await bill(f), other = await bill(foreign);
  const wrong = [
    {...b.fact, binding: foreign.binding}, {...b.fact, remoteCustomerId: foreign.remoteCustomerId},
    {...b.fact, remoteSubscriptionId: foreign.remoteSubscriptionId}, {...b.fact, providerPlanId: "wrong"},
    {...b.fact, currency: "EUR"}, {...b.fact, amountMinor: 101n}, {...b.fact, revisionId: other.target.revisionId},
    {...b.fact, orderId: other.target.orderId}, {...b.fact, periodEnd: jan}, {...b.fact, periodStart: new Date(NaN)},
    {...b.fact, binding: {...b.fact.binding, environment: "live" as const}},
    {...b.fact, binding: {...b.fact.binding, projectId: id()}}, {...b.fact, binding: {...b.fact.binding, merchantRef: id()}}
  ];
  for (const fact of wrong) await expect(transact(tx => bindBillingOccurrence(tx, b.target, fact))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(transact(tx => bindBillingOccurrence(tx, {...b.target, planRevisionId: foreign.plan.id}, b.fact))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(transact(tx => bindBillingOccurrence(tx, {...b.target, subscriptionId: foreign.subscriptionId}, b.fact))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  expect((await persisted(f)).rows).toHaveLength(0);
});

test("same invoice and opaque plan identifiers are independent across merchant account and mode", async () => {
  const f = await fixture(), other = await fixture(), live = await fixture("live");
  const invoices = await Promise.all([f, other, live].map(x => bill(x, x.plan, jan, feb, "9007199254740993")));
  const rows = await Promise.all(invoices.map(b => transact(tx => bindBillingOccurrence(tx, b.target, b.fact))));
  expect(new Set(rows.map(r => r.id)).size).toBe(3);
  expect(rows.map(r => r.invoice_ref)).toEqual(["9007199254740993", "9007199254740993", "9007199254740993"]);
});

test("distinct captures of one bill create durable review, not duplicate coverage", async () => {
  const f = await fixture(), b = await bill(f), a = await attempt(b);
  const one = observation(b, a.evidence.reference), two = observation(b, a.evidence.reference);
  const results = await race(tx => settleBillingAttempt(tx, b.target, a.attemptId, one, policy),
    tx => settleBillingAttempt(tx, b.target, a.attemptId, two, policy));
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, two, policy));
  const state = await persisted(f);
  expect(state.rows).toHaveLength(1);
  expect(state.rows[0]!.collection_state).toBe("review");
  expect(state.payments.filter(p => p.status === "succeeded")).toHaveLength(2);
  expect(state.cases.filter(c => c.case_ref.startsWith("billing-period:"))).toHaveLength(2);
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.subscription.paid_through).toBeNull();
});

test("racing paid upgrade facts preserve both captures with explicit unresolved selection", async () => {
  const f = await fixture();
  const p2 = await transact(tx => persistPlanRevision(tx, {...f.terms, revision: 2, providerPlanId: id(), amountMinor: 200n, features: ["read", "export"]}));
  const p3 = await transact(tx => persistPlanRevision(tx, {...f.terms, revision: 3, providerPlanId: id(), amountMinor: 300n, features: ["read", "admin"]}));
  const a = await bill(f, p2), b = await bill(f, p3), aa = await attempt(a), bb = await attempt(b);
  const results = await race(tx => settleBillingAttempt(tx, a.target, aa.attemptId, observation(a, aa.evidence.reference), policy),
    tx => settleBillingAttempt(tx, b.target, bb.attemptId, observation(b, bb.evidence.reference), policy));
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const state = await persisted(f);
  expect(state.rows.map(r => r.collection_state)).toEqual(["review", "review"]);
  expect(state.payments.filter(p => p.status === "succeeded").map(p => p.amount_minor).sort()).toEqual(["200", "300"]);
  expect(state.cases.filter(c => c.case_ref.startsWith("billing-period:"))).toHaveLength(2);
  expect(state.subscription.plan_revision_id).toBe(f.plan.id);
  expect(state.subscription.paid_through).toBeNull();
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
});

test("rollback removes bill and candidate; exact retry commits only one occurrence and attempt", async () => {
  const f = await fixture(), b = await bill(f), evidence = {reference: id()};
  await expect(transact(async tx => {
    await bindBillingAttempt(tx, b.target, b.fact, evidence);
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  expect((await persisted(f)).rows).toHaveLength(0);
  expect((await persisted(f)).payments).toHaveLength(0);
  const first = await transact(tx => bindBillingAttempt(tx, b.target, b.fact, evidence));
  expect(await transact(tx => bindBillingAttempt(tx, b.target, b.fact, evidence))).toBe(first);
  const state = await persisted(f);
  expect(state.rows).toHaveLength(1);
  expect(state.payments).toHaveLength(1);
});

test("verified sessionless renewal persists capture without checkout; exact concurrent replay converges", async () => {
  const f = await fixture(), b = await bill(f), a = await attempt(b, false);
  // Simulate a newer verifier generation without dispatching a provider request.
  await transact(tx => tx.db.updateTable("provider_transactions").set({generation: "1"}).where("id", "=", a.attemptId).execute());
  const fact = {...observation(b, a.evidence.reference), generation: "1"};
  const results = await race(tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy),
    tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy));
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(results[0]).toEqual(results[1]);
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy));
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId,
    observation(b, a.evidence.reference, "failure"), policy));
  const state = await persisted(f);
  expect(state.rows).toHaveLength(1);
  expect(state.rows[0]!.collection_state).toBe("paid");
  expect(state.payments).toHaveLength(1);
  expect(state.payments[0]).toMatchObject({status: "succeeded", capture_id: fact.kind === "capture" ? fact.captureId : null});
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.subscription.paid_through).toBeNull();
  const stored = await transact(async tx => ({
    sessions: await tx.db.selectFrom("checkout_sessions").select("id").where("order_id", "=", b.target.orderId).execute(),
    attempt: await tx.db.selectFrom("provider_transactions").selectAll().where("id", "=", a.attemptId).executeTakeFirstOrThrow(),
    events: await tx.db.selectFrom("payment_events").selectAll().where("payment_id", "=", state.payments[0]!.id).execute()
  }));
  expect(stored.sessions).toHaveLength(0);
  expect(stored.attempt).toMatchObject({session_id: null, occurrence_id: state.rows[0]!.id, state: "succeeded"});
  expect(stored.events).toHaveLength(2);
});

test("checkout-bound renewal still records the verified capture", async () => {
  const f = await fixture(), b = await bill(f), a = await attempt(b, true);
  const fact = observation(b, a.evidence.reference);
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy));
  const state = await persisted(f);
  expect(state.rows[0]!.collection_state).toBe("paid");
  expect(state.payments[0]).toMatchObject({status: "succeeded", capture_id: fact.kind === "capture" ? fact.captureId : null});
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
});

test("sessionless distinct captures require durable review while adjacent periods remain separate", async () => {
  const f = await fixture(), b = await bill(f), next = await bill(f, f.plan, feb, mar);
  const a = await attempt(b, false), n = await attempt(next, false);
  const one = observation(b, a.evidence.reference), two = observation(b, a.evidence.reference);
  await transact(tx => settleBillingAttempt(tx, next.target, n.attemptId, observation(next, n.evidence.reference), policy));
  const results = await race(tx => settleBillingAttempt(tx, b.target, a.attemptId, one, policy),
    tx => settleBillingAttempt(tx, b.target, a.attemptId, two, policy));
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, two, policy));
  const state = await persisted(f);
  expect(state.rows.find(r => r.order_id === b.target.orderId)?.collection_state).toBe("review");
  expect(state.rows.find(r => r.order_id === next.target.orderId)?.collection_state).toBe("paid");
  expect(state.payments.filter(p => p.status === "succeeded")).toHaveLength(3);
  expect(new Set(state.payments.map(p => p.capture_id)).size).toBe(3);
  expect(state.cases.filter(c => c.case_ref.startsWith("billing-period:"))).toHaveLength(2);
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.subscription.paid_through).toBeNull();
});

test("sessionless wrong local occurrence or foreign verified reference cannot claim a capture", async () => {
  const f = await fixture(), foreign = await fixture(), b = await bill(f), other = await bill(foreign);
  const a = await attempt(b, false), o = await attempt(other, false);
  const fact = observation(b, a.evidence.reference);
  const occurrence = (await persisted(f)).rows[0]!;
  const occurrenceTarget = {...b.target, occurrenceId: occurrence.id, attemptId: a.attemptId};
  await expect(transact(tx => settleOccurrenceObservation(tx, {...occurrenceTarget, occurrenceId: id()}, fact, policy))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(transact(tx => settleOccurrenceObservation(tx, {...occurrenceTarget, planRevisionId: foreign.plan.id}, fact, policy))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(transact(tx => settleBillingAttempt(tx, b.target, o.attemptId, fact, policy))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(transact(tx => settleBillingAttempt(tx, {...b.target, subscriptionId: foreign.subscriptionId}, a.attemptId, fact, policy))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  const mismatch = await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, {...fact, reference: o.evidence.reference}, policy));
  expect(mismatch.settlement.disposition).toBe("quarantined");
  const state = await persisted(f);
  expect(state.payments.every(p => p.capture_id === null && p.status !== "succeeded")).toBe(true);
  expect(state.rows[0]!.collection_state).toBe("pending");
  expect((await persisted(foreign)).payments[0]).toMatchObject({status: "pending", capture_id: null});
  expect(state.cases.some(c => c.kind === "target_ownership_mismatch")).toBe(true);
});

test("sessionless capture and collection roll back atomically and retry once", async () => {
  const f = await fixture(), b = await bill(f), a = await attempt(b, false);
  const fact = observation(b, a.evidence.reference);
  await expect(transact(async tx => {
    const settled = await settleBillingAttempt(tx, b.target, a.attemptId, fact, policy);
    expect(settled.collection.state).toBe("paid");
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  const before = await persisted(f);
  expect(before.rows[0]!.collection_state).toBe("pending");
  expect(before.payments).toHaveLength(1);
  expect(before.payments[0]).toMatchObject({status: "pending", capture_id: null});
  expect(before.cases).toHaveLength(0);
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy));
  await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy));
  const after = await persisted(f);
  expect(after.rows[0]!.collection_state).toBe("paid");
  expect(after.payments).toHaveLength(1);
  expect(after.payments[0]).toMatchObject({status: "succeeded", capture_id: fact.kind === "capture" ? fact.captureId : null});
  expect(after.receipts).toHaveLength(0);
  expect(after.grants).toHaveLength(0);
  expect(after.subscription.paid_through).toBeNull();
});


test("sessionless mismatched amount is retained for review, not confirmed coverage", async () => {
  const f = await fixture(), b = await bill(f), a = await attempt(b, false);
  const fact = {...observation(b, a.evidence.reference), amountMinor: 101n};
  const result = await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, fact, policy));
  expect(result.settlement.disposition).toBe("quarantined");
  const state = await persisted(f);
  expect(state.rows[0]!.collection_state).toBe("review");
  expect(state.payments.filter(p => p.status === "succeeded")).toHaveLength(0);
  expect(state.payments.find(p => p.status === "quarantined")).toMatchObject({amount_minor: "101", capture_id: fact.kind === "capture" ? fact.captureId : null});
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.subscription.paid_through).toBeNull();
});

test("subscription checkout dispatch remains unsupported before any attempt is created", async () => {
  const f = await fixture(), b = await bill(f);
  const sessionId = await transact(tx => openCheckout(tx, b.target, b.target.revisionId, new Date(Date.now() + 3600_000)));
  await expect(transact(tx => claimCheckout(tx, {...b.target, sessionId, binding: f.binding, credentialVersion: 1})))
    .rejects.toMatchObject({code: "UNSUPPORTED_CAPABILITY"});
  const rows = await transact(tx => tx.db.selectFrom("provider_transactions").select("id").where("order_id", "=", b.target.orderId).execute());
  expect(rows).toHaveLength(0);
  expect((await persisted(f)).payments).toHaveLength(0);
});
