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
  recoverTrialFirstCollection, settleBillingAttempt, startTrial, type BillingTarget, type VerifiedBillingFact, type PlanRevision } from "../../src/domain/subscriptions";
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

async function fixture(environment: "test" | "live" = "test", suppliedProject = projectId,
  trialWindow?: {start: Date; end: Date}) {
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
    remote_id: remoteSubscriptionId, trial_terms: JSON.stringify({days: 7}),
    trial_start: trialWindow?.start ?? new Date("2028-01-24T00:00:00Z"),
    trial_end: trialWindow?.end ?? jan, auto_renew: true, state: trialWindow ? "trialing" : "active"});
  const trialId = id();
  await insert(h.client, schema, "trial_claims", {id: trialId, project_id: scope.projectId, environment,
    customer_id: owner.customerId, plan_key: plan.planKey, subscription_id: subscriptionId});
  return {owner, binding, plan, terms, subscriptionId, remoteCustomerId, remoteSubscriptionId, trialId};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function bill(f: Fixture, plan: PlanRevision = f.plan, start = jan, end = feb,
  invoiceRef = id(), collection: VerifiedBillingFact["collection"] = "pending", remoteItemId?: string) {
  const orderId = await transact(tx => createOrder(tx, f.owner, id()));
  const order = {...f.owner, orderId};
  const revisionId = await transact(tx => approveRevision(tx, order, {mode: "subscription", amountMinor: plan.amountMinor,
    currency: plan.currency, terms: {planKey: plan.planKey, planRevisionId: plan.id, planRevision: plan.revision,
      productRevision: plan.productRevision, features: plan.features, billingInterval: plan.interval}}));
  const target: BillingTarget = {...order, revisionId, subscriptionId: f.subscriptionId, planRevisionId: plan.id,
    ...(plan.id !== f.plan.id ? {changePolicy: "period_boundary" as const} : {})};
  const fact: VerifiedBillingFact = {source: "lookup", binding: f.binding, customerId: f.owner.customerId, orderId, revisionId,
    remoteCustomerId: f.remoteCustomerId, remoteSubscriptionId: f.remoteSubscriptionId, providerPlanId: plan.providerPlanId,
    invoiceRef, amountMinor: plan.amountMinor, currency: plan.currency, periodStart: start, periodEnd: end, collection,
    ...(remoteItemId === undefined ? {} : {remoteItemId})};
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

/** Build a verified first-collection input with separately approved order and attempt identities. */
function conversion(b: Bill, evidence: {reference: string; sessionId?: string} = {reference: id()}) {
  const capture = observation(b, evidence.reference);
  if (capture.kind !== "capture") throw new Error("Expected a synthetic capture");
  return {billing: b.fact, capture, attempt: evidence};
}

async function expireTrialAtDatabaseTime(subscriptionId: string) {
  return transact(async tx => {
    const now = await tx.readClockTimestamp();
    await tx.db.updateTable("subscriptions").set({trial_end: now}).where("id", "=", subscriptionId).execute();
    return now;
  });
}

async function cardlessTrial() {
  const f = await fixture();
  const plan = await transact(tx => persistPlanRevision(tx, {...f.terms, planKey: "local", providerPlanId: id()}));
  const subscriptionId = await transact(tx => startTrial(tx, {kind: "cardless", owner: f.owner, accountId: f.binding.accountId,
    planKey: plan.planKey, planRevisionId: plan.id, commandKey: id(), correlationId: id(), duration: {days: 7}}));
  const claim = await transact(tx => tx.db.selectFrom("trial_claims").select("id")
    .where("subscription_id", "=", subscriptionId).executeTakeFirstOrThrow());
  const start = await expireTrialAtDatabaseTime(subscriptionId);
  return {f: {...f, plan, terms: {...f.terms, planKey: plan.planKey}, subscriptionId,
    remoteSubscriptionId: id(), trialId: claim.id}, start};
}

test.each(["prebound", "cardless"] as const)("T23 %s trial serializes competing paid upgrades and preserves the losing capture", async kind => {
  const now = await transact(tx => tx.readClockTimestamp());
  const due = new Date(now.getTime() - 1000);
  const {f, start} = kind === "cardless" ? await cardlessTrial() :
    {f: await fixture("test", projectId, {start: new Date(due.getTime() - 7 * 86400_000), end: due}), start: due};
  const end = new Date(start.getTime() + 30 * 86400_000);
  const before = await persisted(f);
  expect(before.subscription.account_id).toBe(kind === "cardless" ? null : f.binding.accountId);
  const p2 = await transact(tx => persistPlanRevision(tx, {...f.terms, revision: 2, providerPlanId: id(), amountMinor: 200n, features: ["read", "export"]}));
  const p3 = await transact(tx => persistPlanRevision(tx, {...f.terms, revision: 3, providerPlanId: id(), amountMinor: 300n, features: ["read", "admin"]}));
  const a = await bill(f, p2, start, end, id(), "paid");
  const otherRemote = kind === "cardless" ? id() : f.remoteSubscriptionId;
  const b = await bill({...f, remoteSubscriptionId: otherRemote}, p3, start, end, id(), "paid");
  // The prebound control uses genuine checkout sessions. The cardless test exercises
  // sessionless first binding with two independently verified provider resources.
  const aa = conversion(a, kind === "cardless" ? undefined : (await attempt(a)).evidence);
  const bb = conversion(b, kind === "cardless" ? undefined : (await attempt(b)).evidence);
  const first = (tx: CheckoutTx) => recoverTrialFirstCollection(tx, a.target, aa, policy);
  const second = (tx: CheckoutTx) => recoverTrialFirstCollection(tx, b.target, bb, policy);
  await expect(transact(async tx => {
    const result = await first(tx);
    expect(result).toMatchObject({settlement: {disposition: "fulfilled"}});
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  const rolledBack = await persisted(f);
  expect(rolledBack.payments.filter(p => p.capture_id)).toHaveLength(0);
  expect(rolledBack.receipts).toHaveLength(0);
  expect(rolledBack.subscription).toEqual(before.subscription);
  const results = await race(first, second);
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const replayed = await Promise.all([transact(first), transact(second)]);
  const state = await persisted(f);
  expect(state.rows.map(r => r.collection_state).sort()).toEqual(["paid", "review"]);
  expect(state.payments.filter(p => p.status === "succeeded").map(p => p.amount_minor).sort()).toEqual(["200", "300"]);
  expect(state.receipts).toHaveLength(1);
  expect(state.cases).toHaveLength(1);
  expect(state.cases[0]).toMatchObject({kind: "surplus_payment", assigned_to: policy.assignee, state: "open"});
  const [receipt] = state.receipts;
  expect(state.cases[0]!.payment_id).not.toBe(receipt!.payment_id);
  const winner = receipt!.order_id === a.target.orderId ? p2 : p3;
  expect(state.subscription.plan_revision_id).toBe(kind === "prebound" ? f.plan.id : winner.id);
  expect(state.subscription.remote_id).toBe(winner.id === p2.id ? f.remoteSubscriptionId : otherRemote);
  expect((await transact(tx => readSubscriberPlan(tx, f.owner, f.subscriptionId))).id).toBe(winner.id);
  expect(state.trials.map(claim => claim.id)).toEqual([f.trialId]);
  expect(state.subscription).toMatchObject({state: "active", trial_start: before.subscription.trial_start, trial_end: start,
    trial_terms: before.subscription.trial_terms, paid_from: start, paid_through: end});
  expect(replayed.map(r => r.kind === "capture" && r.settlement.disposition).sort()).toEqual(["fulfilled", "surplus"]);
  const audit = await transact(async tx => {
    const slots = await tx.db.selectFrom("subscriptions").select("id").where("customer_id", "=", f.owner.customerId)
      .where("plan_key", "=", f.plan.planKey).where("state", "=", "active").execute();
    const payments = await tx.db.selectFrom("payment_events").select("id").where("customer_id", "=", f.owner.customerId).execute();
    const transitions = await tx.db.selectFrom("subscription_events").select("facts")
      .where("subscription_id", "=", f.subscriptionId).where("kind", "=", "trial_converted").execute();
    const deliveries = await tx.db.selectFrom("hook_deliveries").select("event_key").where("event_key", "in",
      ["case:" + state.cases[0]!.id, "receipt:" + receipt!.id, "trial:converted:" + f.subscriptionId]).execute();
    return {slots, payments, transitions, deliveries};
  });
  expect(audit.slots).toEqual([{id: f.subscriptionId}]);
  expect(audit.payments).toHaveLength(2);
  expect(audit.transitions).toHaveLength(1);
  expect(audit.transitions[0]?.facts).toMatchObject({planRevisionId: winner.id, receiptId: receipt!.id});
  expect(audit.deliveries).toHaveLength(3);
});

test("a real receipt uniqueness conflict retains the second capture and assigned case through rollback and retry", async () => {
  const now = await transact(tx => tx.readClockTimestamp());
  const due = new Date(now.getTime() - 1000);
  const f = await fixture("test", projectId, {start: new Date(due.getTime() - 86400_000), end: due});
  const b = await bill(f, f.plan, due, new Date(due.getTime() + 30 * 86400_000), id(), "paid");
  const prior = conversion(b);
  const a = await attempt(b, false);
  const priorCapture = {...prior.capture, reference: a.evidence.reference};
  const legacy = await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, priorCapture, policy));
  const priorReceipt = id();
  await insert(h.client, schema, "purchase_receipts", {id: priorReceipt, project_id: f.owner.projectId,
    environment: f.owner.environment, customer_id: f.owner.customerId, order_id: b.target.orderId,
    payment_id: legacy.settlement.paymentId, issued_at: now});
  const incoming = conversion(b);
  const convert = (tx: CheckoutTx) => recoverTrialFirstCollection(tx, b.target, incoming, policy);
  await expect(transact(async tx => {
    expect(await convert(tx)).toMatchObject({settlement: {disposition: "surplus"}});
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  expect((await persisted(f)).payments.filter(p => p.capture_id)).toHaveLength(1);
  const committed = await transact(convert);
  expect(await transact(convert)).toEqual(committed);
  const state = await persisted(f);
  expect(state.receipts.map(r => r.id)).toEqual([priorReceipt]);
  expect(state.payments.filter(p => p.capture_id)).toHaveLength(2);
  expect(state.subscription).toMatchObject({state: "trialing", paid_through: null});
  const surplus = await transact(tx => tx.db.selectFrom("payment_events").select(["facts", "case_id"])
    .where("customer_id", "=", f.owner.customerId).where("fact_key", "=", incoming.capture.factKey).executeTakeFirstOrThrow());
  expect(surplus.facts).toMatchObject({reason: "receipt_already_issued"});
  expect(state.cases.find(c => c.id === surplus.case_id)).toMatchObject({assigned_to: policy.assignee, kind: "surplus_payment"});
});

test("a cardless trial binds only when its authorized first capture is independently verified", async () => {
  const {f, start} = await cardlessTrial();
  const end = new Date(start.getTime() + 30 * 86400_000);
  const b = await bill(f, f.plan, start, end, id(), "paid");
  const input = conversion(b);
  expect(await transact(tx => recoverTrialFirstCollection(tx, b.target, {billing: b.fact}, policy)))
    .toEqual({kind: "awaiting_capture"});
  await expect(transact(tx => recoverTrialFirstCollection(tx, b.target,
    {...input, capture: {...input.capture, remoteCustomerId: id()}}, policy))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  const before = await persisted(f);
  expect(before.subscription.account_id).toBeNull();
  expect(before.payments).toHaveLength(0);
  const result = await transact(tx => recoverTrialFirstCollection(tx, b.target, input, policy));
  expect(result).toMatchObject({settlement: {disposition: "fulfilled"}, collection: {state: "paid"}});
  const after = await persisted(f);
  expect(after.subscription).toMatchObject({account_id: f.binding.accountId, plan_revision_id: f.plan.id,
    remote_id: f.remoteSubscriptionId, state: "active", paid_from: start, paid_through: end});
  expect(after.trials.map(c => c.id)).toEqual([f.trialId]);
  expect(after.receipts).toHaveLength(1);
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

test("simultaneous cardless starts converge and a changed command or exhausted claim conflicts", async () => {
  const f = await fixture();
  const identity = {externalId: id()};
  const owner = await transact(tx => resolveCustomer(tx, f.owner, identity, {scope: f.owner, identity}));
  const request = {kind: "cardless" as const, owner, commandKey: id(), accountId: f.binding.accountId,
    planKey: f.plan.planKey, planRevisionId: f.plan.id, duration: {days: 7}, correlationId: id(),
    destination: policy.destination};
  const {startTrial} = await import("../../src/domain/subscriptions");
  for (const duration of [{days: 0}, {days: Infinity}, {end: new Date(NaN)}, {end: new Date(0)}]) {
    await expect(transact(tx => startTrial(tx, {...request, duration}))).rejects.toMatchObject({code: "VALIDATION_ERROR"});
  }
  await expect(transact(tx => startTrial(tx, {...request, owner: {...owner, environment: "live"}})))
    .rejects.toMatchObject({code: "VALIDATION_ERROR"});
  await expect(transact(tx => startTrial(tx, {...request, owner: {...owner, customerId: id()}})))
    .rejects.toMatchObject({code: "VALIDATION_ERROR"});
  expect(await transact(tx => tx.db.selectFrom("trial_claims").select("id").where("customer_id", "=", owner.customerId).execute()))
    .toEqual([]);
  const results = await race(tx => startTrial(tx, request), tx => startTrial(tx, request));
  expect(results[0].status).toBe("fulfilled");
  expect(results[0]).toEqual(results[1]);
  const sub = await transact(tx => tx.db.selectFrom("subscriptions").selectAll()
    .where("customer_id", "=", owner.customerId).executeTakeFirstOrThrow());
  expect(sub.state).toBe("trialing");
  expect(sub.trial_end!.getTime() - sub.trial_start!.getTime()).toBe(7 * 86400_000);
  expect(sub.account_id).toBeNull();
  await expect(transact(tx => startTrial(tx, {...request, duration: {days: 8}})))
    .rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  await transact(tx => tx.db.updateTable("subscriptions").set({state: "expired"}).where("id", "=", sub.id).execute());
  const plan = await transact(tx => persistPlanRevision(tx, {...f.terms, providerPlanId: id(), revision: 2}));
  await expect(transact(tx => startTrial(tx, {...request, commandKey: id(), planRevisionId: plan.id})))
    .rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  const history = await transact(async tx => ({
    claims: await tx.db.selectFrom("trial_claims").selectAll().where("subscription_id", "=", sub.id).execute(),
    events: await tx.db.selectFrom("subscription_events").selectAll().where("subscription_id", "=", sub.id).execute(),
    deliveries: await tx.db.selectFrom("hook_deliveries").selectAll().where("event_key", "=", "trial:started:" + sub.id).execute()
  }));
  expect(history.claims).toHaveLength(1);
  expect(history.events).toHaveLength(1);
  expect(history.deliveries).toHaveLength(1);
});

test("a local extension persists the original interval and converges on an exact command retry", async () => {
  const f = await fixture();
  const identity = {externalId: id()};
  const owner = await transact(tx => resolveCustomer(tx, f.owner, identity, {scope: f.owner, identity}));
  const {startTrial, extendTrial} = await import("../../src/domain/subscriptions");
  const subId = await transact(tx => startTrial(tx, {kind: "cardless", owner, commandKey: id(), accountId: f.binding.accountId,
    planKey: f.plan.planKey, planRevisionId: f.plan.id, configuredDays: 7, correlationId: id()}));
  const before = await transact(tx => tx.db.selectFrom("subscriptions").selectAll().where("id", "=", subId).executeTakeFirstOrThrow());
  const request = {owner, subscriptionId: subId, commandKey: id(), correlationId: id(), actor: "operator-test",
    reason: "service interruption", end: new Date(before.trial_end!.getTime() + 86400_000)};
  const results = await Promise.all([extendTrial(db, request), extendTrial(db, request)]);
  expect(results).toEqual(["completed", "completed"]);
  await expect(extendTrial(db, {...request, reason: "different reason"})).rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  const persisted = await transact(async tx => ({
    sub: await tx.db.selectFrom("subscriptions").selectAll().where("id", "=", subId).executeTakeFirstOrThrow(),
    history: await tx.db.selectFrom("subscription_events").selectAll().where("subscription_id", "=", subId).orderBy("id").execute()
  }));
  expect(persisted.sub.trial_start).toEqual(before.trial_start);
  expect(persisted.sub.trial_terms).toEqual(before.trial_terms);
  expect(persisted.sub.trial_end).toEqual(request.end);
  expect(persisted.history).toHaveLength(2);
  expect(persisted.history[1]?.facts).toMatchObject({actor: request.actor, reason: request.reason, previousEnd: before.trial_end!.toISOString()});
});

async function nativeTrial() {
  const f = await fixture();
  // Use its existing customer and provider link, but a separate plan with a vacant slot.
  const plan = await transact(tx => persistPlanRevision(tx, {...f.terms, planKey: "extra", providerPlanId: "price_synthetic"}));
  const orderId = await transact(tx => createOrder(tx, f.owner, id()));
  const order = {...f.owner, orderId};
  const revisionId = await transact(tx => approveRevision(tx, order, {mode: "subscription", amountMinor: plan.amountMinor,
    currency: plan.currency, terms: {planKey: plan.planKey, planRevisionId: plan.id, planRevision: plan.revision,
      productRevision: plan.productRevision, features: plan.features, billingInterval: plan.interval, trialDays: 7}}));
  const sessionId = await transact(tx => openCheckout(tx, order, revisionId, new Date(Date.now() + 3600_000)));
  const session = {...order, sessionId};
  const attemptId = id(), reference = id(), remoteSessionId = "cs_synthetic", remoteSubscriptionId = "sub_trial_synthetic";
  const start = Math.floor(Date.now() / 1000) * 1000 - 1000;
  const end = new Date(start + 7 * 86400_000);
  await insert(h.client, schema, "credential_versions", {id: id(), project_id: f.owner.projectId, environment: f.owner.environment,
    account_id: f.binding.accountId, purpose: "api", version: 1, source: "vault"});
  const revision = await transact(tx => tx.db.selectFrom("order_revisions").select("terms_hash").where("id", "=", revisionId)
    .executeTakeFirstOrThrow());
  await insert(h.client, schema, "provider_transactions", {id: attemptId, project_id: f.owner.projectId,
    environment: f.owner.environment, customer_id: f.owner.customerId, order_id: orderId, revision_id: revisionId,
    account_id: f.binding.accountId, session_id: sessionId, reference, request_hash: revision.terms_hash,
    remote_session_id: remoteSessionId, credential_version: 1, sent_at: new Date(start), state: "usable"});
  const common = {schemaVersion: 1 as const, provider: "stripe" as const, merchantRef: f.binding.merchantRef,
    environment: f.owner.environment, apiVersion: "2025-03-31.basil", source: "api_read" as const,
    reference, observedAt: start + 500, effectiveAt: start};
  const itemId = "si_trial_synthetic";
  const request = {kind: "card-first" as const, owner: f.owner, accountId: f.binding.accountId, planKey: plan.planKey,
    planRevisionId: plan.id, commandKey: id(), correlationId: id(), destination: policy.destination,
    session, attemptId, end, itemId, checkout: {...common, resource: "payment" as const, outcome: "pending" as const,
      nextAction: "verify" as const, reason: "processing" as const,
      ids: {session: remoteSessionId, subscription: remoteSubscriptionId, customer: f.remoteCustomerId}}};
  const client = await import("../../src/domain/subscriptions");
  const subscriptionId = await transact(tx => client.startTrial(tx, request));
  const evidence = {...common, resource: "subscription" as const, outcome: "verified_success" as const,
    nextAction: "none" as const, reason: "confirmed" as const, billingPeriod: {start, end: end.getTime()},
    ids: {subscription: remoteSubscriptionId, customer: f.remoteCustomerId, item: itemId, plan: plan.providerPlanId}};
  const {stripeTrialFact} = await import("../../src/infra/providers/contract");
  const identities = {customerId: f.remoteCustomerId, subscriptionId: remoteSubscriptionId, planRevision: plan.id, trialEnd: end.getTime()};
  const trial = stripeTrialFact(evidence, {...identities, itemIds: [itemId], status: "trialing"}, {...identities, itemId});
  if (trial.kind !== "trial") throw new Error("Expected synthetic trial evidence");
  const confirmation = {owner: f.owner, session, subscriptionId, correlationId: id()};
  return {f: {...f, subscriptionId, remoteSubscriptionId, plan}, trial, client, confirmation, end, request};
}

test("card-first checkout stays incomplete until original pinned Stripe trial evidence is verified", async () => {
  const {f, trial, client, confirmation, request} = await nativeTrial();
  expect((await persisted(f)).subscription).toMatchObject({state: "incomplete", trial_end: null, paid_through: null});
  for (const evidence of [{...trial.evidence, apiVersion: "2024-06-20"},
    {...trial.evidence, resource: "payment" as const}, {...trial.evidence, environment: "live" as const},
    {...trial.evidence, ids: {...trial.evidence.ids, item: "si_other"}},
    {...trial.evidence, ids: {...trial.evidence.ids, customer: "cus_other"}},
    {...trial.evidence, outcome: "pending" as const, reason: "processing" as const, nextAction: "verify" as const}]) {
    await expect(transact(tx => client.confirmCardFirstTrial(tx, confirmation, {...trial, evidence})))
      .rejects.toMatchObject({code: "VALIDATION_ERROR"});
  }
  const {stripeTrialFact} = await import("../../src/infra/providers/contract");
  expect(() => stripeTrialFact(trial.evidence, {...trial, itemIds: [trial.itemId, "si_ambiguous"], status: "trialing"}, trial)).toThrow();
  expect(() => stripeTrialFact(trial.evidence, {...trial, itemIds: [trial.itemId], status: "paused"}, trial)).toThrow();
  expect((await persisted(f)).subscription.state).toBe("incomplete");
  const results = await race(tx => client.confirmCardFirstTrial(tx, confirmation, trial),
    tx => client.confirmCardFirstTrial(tx, confirmation, trial));
  expect(results).toEqual([{status: "fulfilled", value: f.subscriptionId}, {status: "fulfilled", value: f.subscriptionId}]);
  const after = await persisted(f);
  expect(after.subscription).toMatchObject({state: "trialing", trial_end: request.end, paid_through: null});
  expect(after.payments).toHaveLength(0);
  expect(after.receipts).toHaveLength(0);
  const session = await transact(tx => tx.db.selectFrom("checkout_sessions").select("state").where("id", "=", request.session.sessionId)
    .executeTakeFirstOrThrow());
  expect(session.state).toBe("completed");
});

test("lost native extension replies preserve durable intent and stale verification cannot move coverage", async () => {
  const {f, trial, client, confirmation, end} = await nativeTrial();
  await transact(tx => client.confirmCardFirstTrial(tx, confirmation, trial));
  const request = {owner: f.owner, subscriptionId: f.subscriptionId, commandKey: id(), correlationId: id(),
    actor: "operator-test", reason: "one more day", end: new Date(end.getTime() + 86400_000)};
  let sent = 0;
  let commandId: string | undefined;
  const services: import("../../src/domain/subscriptions").NativeExtensionServices = {
    async send(target) {
      sent++;
      commandId = target.reference;
      // An independent transaction can see the reservation before provider I/O.
      const command = await transact(tx => tx.db.selectFrom("idempotency_keys").selectAll().where("id", "=", target.reference)
        .executeTakeFirstOrThrow());
      expect(command.state).toBe("pending");
      expect(command.resource_id).toBe(f.subscriptionId);
      expect(command.safe_response).toMatchObject({actor: request.actor, reason: request.reason, end: request.end.getTime()});
      expect(target.previousEnd).toBe(end.getTime());
      throw new Error("synthetic response lost");
    },
    async verify(target) {
      expect(target.reference).toBe(commandId);
      const now = await transact(tx => tx.readClockTimestamp());
      return {...trial, trialEnd: target.end, evidence: {...trial.evidence, reference: target.reference, observedAt: now.getTime(),
        billingPeriod: {start: trial.evidence.billingPeriod!.start, end: target.end}}};
    }
  };
  await expect(client.extendTrial(db, request, services)).resolves.toBe("pending");
  expect((await persisted(f)).subscription.trial_end).toEqual(end);
  await expect(client.extendTrial(db, {...request, commandKey: id()}, services)).rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  await expect(client.extendTrial(db, request, {...services, verify: async target => ({...trial, trialEnd: target.end,
    evidence: {...trial.evidence, reference: target.reference}})})).resolves.toBe("pending");
  expect((await persisted(f)).subscription.trial_end).toEqual(end);
  const originalStart = trial.evidence.billingPeriod!.start;
  for (const periodStart of [originalStart + 1, end.getTime() + 3600_000, request.end.getTime(), NaN]) {
    await expect(client.extendTrial(db, request, {...services, async verify(target) {
      const result = await services.verify(target);
      if (!result?.evidence.billingPeriod) throw new Error("Expected a verified period");
      return {...result, evidence: {...result.evidence, billingPeriod: {start: periodStart, end: target.end}}};
    }})).resolves.toBe("pending");
    expect((await persisted(f)).subscription.trial_end).toEqual(end);
  }
  let entered!: () => void, release!: () => void;
  const verifying = new Promise<void>(resolve => {entered = resolve;});
  const barrier = new Promise<void>(resolve => {release = resolve;});
  const older = client.extendTrial(db, request, {...services, async verify(target) {
    entered();
    await barrier;
    return services.verify(target);
  }});
  await verifying;
  try {
    await expect(client.extendTrial(db, request, {...services, verify: async () => null})).resolves.toBe("pending");
  } finally {
    release();
  }
  await expect(older).resolves.toBe("pending");
  expect((await persisted(f)).subscription.trial_end).toEqual(end);
  await expect(client.extendTrial(db, request, services)).resolves.toBe("completed");
  await expect(client.extendTrial(db, request, services)).resolves.toBe("completed");
  await transact(tx => client.confirmCardFirstTrial(tx, confirmation, trial));
  expect(sent).toBe(1);
  expect((await persisted(f)).subscription.trial_end).toEqual(request.end);
});

test("T20 missed first collection activates exact paid coverage once and ignores older failure", async () => {
  const {f, client, confirmation, trial} = await nativeTrial();
  await transact(tx => client.confirmCardFirstTrial(tx, confirmation, trial));
  const end = await expireTrialAtDatabaseTime(f.subscriptionId);
  const paidThrough = new Date(end.getTime() + 30 * 86400_000);
  const b = await bill(f, f.plan, end, paidThrough, id(), "paid", trial.itemId);
  const reference = id();
  const observed = observation(b, reference);
  if (observed.kind !== "capture") throw new Error("Expected a synthetic capture");
  const info = {billing: b.fact, capture: observed, attempt: {reference}};
  await transact(tx => client.recoverTrialFirstCollection(tx, b.target, {billing: {...b.fact, collection: "pending"}}, policy));
  expect((await persisted(f)).payments).toHaveLength(0);
  await transact(tx => client.recoverTrialFirstCollection(tx, b.target, info, policy));
  await transact(tx => client.recoverTrialFirstCollection(tx, b.target, info, policy));
  await transact(tx => client.recoverTrialFirstCollection(tx, b.target, {billing: {...b.fact, collection: "failed"}}, policy));
  const after = await persisted(f);
  expect(after.rows).toHaveLength(1);
  expect(after.rows[0]!.collection_state).toBe("paid");
  expect(after.payments.filter(p => p.capture_id)).toHaveLength(1);
  expect(after.cases).toHaveLength(0);
  expect(after.receipts).toHaveLength(1);
  expect(after.subscription).toMatchObject({state: "active", trial_end: end, paid_from: end, paid_through: paidThrough});
  const transitions = await transact(tx => tx.db.selectFrom("subscription_events").select("kind")
    .where("subscription_id", "=", f.subscriptionId).execute());
  expect(transitions.map(t => t.kind).sort()).toEqual(["trial_converted", "trial_started"]);
});

test("expiry while waiting for the customer lock rejects extension at the database boundary", async () => {
  const f = await fixture();
  const identity = {externalId: id()};
  const owner = await transact(tx => resolveCustomer(tx, f.owner, identity, {scope: f.owner, identity}));
  const {startTrial, extendTrial} = await import("../../src/domain/subscriptions");
  const subId = await transact(tx => startTrial(tx, {kind: "cardless", owner, commandKey: id(), accountId: f.binding.accountId,
    planKey: f.plan.planKey, planRevisionId: f.plan.id, configuredDays: 7, correlationId: id()}));
  const end = await transact(async tx => {
    const due = new Date((await tx.readClockTimestamp()).getTime() + 1500);
    await tx.db.updateTable("subscriptions").set({trial_end: due}).where("id", "=", subId).execute();
    return due;
  });
  const blocker = await pool.connect();
  const commandKey = id();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`, [owner.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = extendTrial(db, {owner, subscriptionId: subId, commandKey, correlationId: id(),
      actor: "operator-test", reason: "crosses the trial expiry boundary", end: new Date(end.getTime() + 86400_000)})
      .catch((error: unknown) => error);
    await expect.poll(async () => (await h.client.query("select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rowCount,
      {timeout: 1200}).toBeGreaterThan(0);
    expect((await transact(tx => tx.readClockTimestamp())).getTime()).toBeLessThan(end.getTime());
    await expect.poll(async () => (await transact(tx => tx.readClockTimestamp())).getTime(), {timeout: 2200})
      .toBeGreaterThanOrEqual(end.getTime());
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
  await expect(pending).resolves.toMatchObject({code: "VALIDATION_ERROR"});
  const stored = await transact(tx => tx.db.selectFrom("subscriptions").select("trial_end")
    .where("id", "=", subId).executeTakeFirstOrThrow());
  expect(stored.trial_end).toEqual(end);
});

test("a competing verified capture on another account keeps its original checkout and case", async () => {
  const {f, start} = await cardlessTrial();
  const end = new Date(start.getTime() + 30 * 86400_000);
  const secondAccount = {...f.binding, accountId: id(), merchantRef: id()};
  await insert(h.client, schema, "merchant_provider_accounts", {id: secondAccount.accountId, project_id: f.owner.projectId,
    environment: f.owner.environment, provider: secondAccount.provider, merchant_ref: secondAccount.merchantRef, verified_at: new Date()});
  const secondCustomer = id();
  await transact(tx => bindProviderCustomer(tx, f.owner, secondAccount, secondCustomer,
    {customer: f.owner, binding: secondAccount, remoteId: secondCustomer}));
  const secondPlan = await transact(tx => persistPlanRevision(tx, {...f.terms, accountId: secondAccount.accountId,
    revision: 2, providerPlanId: id(), amountMinor: 200n}));
  const loser = await bill({...f, binding: secondAccount, remoteCustomerId: secondCustomer, remoteSubscriptionId: id()},
    secondPlan, start, end, id(), "paid");
  const sessionId = await transact(tx => openCheckout(tx, loser.target, loser.target.revisionId, new Date(Date.now() + 3600_000)));
  const loserInput = conversion(loser, {reference: id(), sessionId});
  const revision = await transact(tx => tx.db.selectFrom("order_revisions").select("terms_hash")
    .where("id", "=", loser.target.revisionId).executeTakeFirstOrThrow());
  const attemptId = id();
  await insert(h.client, schema, "provider_transactions", {id: attemptId, project_id: f.owner.projectId,
    environment: f.owner.environment, customer_id: f.owner.customerId, order_id: loser.target.orderId, revision_id: loser.target.revisionId,
    session_id: sessionId, account_id: secondAccount.accountId, reference: loserInput.attempt.reference,
    request_hash: revision.terms_hash, state: "uncertain"});
  await insert(h.client, schema, "payments", {id: id(), project_id: f.owner.projectId,
    environment: f.owner.environment, customer_id: f.owner.customerId, order_id: loser.target.orderId, revision_id: loser.target.revisionId,
    attempt_id: attemptId, account_id: secondAccount.accountId, amount_minor: "200", currency: "USD",
    status: "pending", refund_status: "none", dispute_status: "none"});
  const winner = await bill(f, f.plan, start, end, id(), "paid");
  await transact(tx => recoverTrialFirstCollection(tx, winner.target, conversion(winner), policy));
  // The real database rejects an occurrence under another merchant on the occupied slot.
  await expect(insert(h.client, schema, "billing_occurrences", {id: id(), project_id: f.owner.projectId,
    environment: f.owner.environment, customer_id: f.owner.customerId, order_id: loser.target.orderId,
    revision_id: loser.target.revisionId, account_id: secondAccount.accountId, subscription_id: f.subscriptionId,
    plan_key: f.plan.planKey, plan_revision_id: secondPlan.id, invoice_ref: loser.fact.invoiceRef,
    period_start: start, period_end: end, collection_state: "review"})).rejects.toMatchObject({code: "23503"});
  await expect(transact(tx => recoverTrialFirstCollection(tx, loser.target, conversion(loser), policy)))
    .rejects.toMatchObject({code: "VALIDATION_ERROR"});
  const recover = (tx: CheckoutTx) => recoverTrialFirstCollection(tx, loser.target, loserInput, policy);
  const first = await transact(recover);
  expect(first).toMatchObject({settlement: {disposition: "surplus"}});
  expect(await transact(recover)).toEqual(first);
  const state = await persisted(f);
  expect(state.payments.filter(p => p.capture_id).map(p => p.account_id).sort())
    .toEqual([f.binding.accountId, secondAccount.accountId].sort());
  expect(state.rows).toHaveLength(1);
  expect(state.subscription.account_id).toBe(f.binding.accountId);
  expect(state.cases).toHaveLength(1);
  expect(state.cases[0]).toMatchObject({account_id: secondAccount.accountId, assigned_to: policy.assignee});
  expect(state.receipts).toHaveLength(1);
});

test.each(["wrong item", "wrong amount", "canceled", "historical period"] as const)(
  "verified native capture with %s remains accountable without paid trial activation", async scenario => {
    const {f, client, confirmation, trial} = await nativeTrial();
    await transact(tx => client.confirmCardFirstTrial(tx, confirmation, trial));
    const due = await expireTrialAtDatabaseTime(f.subscriptionId);
    if (scenario === "canceled") {
      await transact(tx => tx.db.updateTable("subscriptions").set({state: "canceled"}).where("id", "=", f.subscriptionId).execute());
    }
    const historical = scenario === "historical period";
    const start = historical ? new Date(due.getTime() - 60_000) : due;
    const end = historical ? new Date(due.getTime() - 1000) : new Date(due.getTime() + 30 * 86400_000);
    const b = await bill(f, f.plan, start, end, id(), "paid", scenario === "wrong item" ? "si_wrong" : trial.itemId);
    const input = conversion(b);
    if (scenario === "wrong amount") input.capture.amountMinor += 1n;
    const result = await transact(tx => recoverTrialFirstCollection(tx, b.target, input, policy));
    expect(result).toMatchObject({settlement: {disposition: scenario === "wrong amount" ? "quarantined" : "surplus"}, collection: {state: "review"}});
    const state = await persisted(f);
    expect(state.payments.filter(p => p.capture_id)).toHaveLength(1);
    expect(state.cases).toHaveLength(1);
    expect(state.receipts).toHaveLength(0);
    expect(state.subscription.paid_through).toBeNull();
  }
);

test.each(["direct first", "ordinary first with same fact", "ordinary first with fresh fact"] as const)(
  "T20 %s converges on one paid trial selection and reconciles only its placeholder", async mode => {
    const {f, client, confirmation, trial} = await nativeTrial();
    await transact(tx => client.confirmCardFirstTrial(tx, confirmation, trial));
    const start = await expireTrialAtDatabaseTime(f.subscriptionId);
    const end = new Date(start.getTime() + 30 * 86400_000);
    const b = await bill(f, f.plan, start, end, id(), "paid", trial.itemId);
    const a = await attempt(b, false);
    const initial = conversion(b, a.evidence);
    const captureOnly = (tx: CheckoutTx) => settleBillingAttempt(tx, b.target, a.attemptId, initial.capture, policy);
    const explicit = mode === "ordinary first with fresh fact"
      ? {...initial, capture: {...initial.capture, factKey: id()}} : initial;
    const convert = (tx: CheckoutTx) => recoverTrialFirstCollection(tx, b.target, explicit, policy);
    let originalAudit;
    let originalCase;
    if (mode !== "direct first") {
      expect(await transact(captureOnly)).toMatchObject({settlement: {disposition: "surplus", receiptId: null}});
      const before = await persisted(f);
      expect(before.subscription).toMatchObject({state: "trialing", paid_through: null});
      expect(before.receipts).toHaveLength(0);
      expect(before.cases).toHaveLength(1);
      originalCase = before.cases[0];
      originalAudit = await transact(tx => tx.db.selectFrom("payment_events").selectAll().where("payment_id", "=", originalCase!.payment_id)
        .where("fact_key", "=", initial.capture.factKey).executeTakeFirstOrThrow());
      expect(originalAudit.facts).toMatchObject({reason: "subscription_coverage_pending"});
      if (mode === "ordinary first with fresh fact") {
        // A later capture-only delivery also points to the case, but cannot be its origin.
        await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, {...initial.capture, factKey: id()}, policy));
      }
    }
    await expect(transact(async tx => {
      expect(await convert(tx)).toMatchObject({settlement: {disposition: "fulfilled"}});
      throw new RooqxError("VALIDATION_ERROR");
    })).rejects.toMatchObject({code: "VALIDATION_ERROR"});
    const rolledBack = await persisted(f);
    expect(rolledBack.receipts).toHaveLength(0);
    expect(rolledBack.subscription.paid_through).toBeNull();
    if (originalCase) expect(rolledBack.cases).toEqual([originalCase]);
    const results = await race(convert, convert);
    expect(results).toEqual([
      {status: "fulfilled", value: expect.objectContaining({settlement: expect.objectContaining({disposition: "fulfilled", caseId: null})})},
      {status: "fulfilled", value: expect.objectContaining({settlement: expect.objectContaining({disposition: "fulfilled", caseId: null})})}
    ]);
    expect(results[0]).toEqual(results[1]);
    await transact(captureOnly);
    const fresh = {...explicit, capture: {...explicit.capture, factKey: id()}};
    expect(await transact(tx => recoverTrialFirstCollection(tx, b.target, fresh, policy)))
      .toMatchObject({settlement: {disposition: "fulfilled", caseId: null}});
    const after = await persisted(f);
    expect(after.subscription).toMatchObject({state: "active", paid_from: start, paid_through: end});
    expect(after.payments.filter(p => p.capture_id)).toHaveLength(1);
    expect(after.receipts).toHaveLength(1);
    expect(after.receipts[0]?.payment_id).toBe(after.payments.find(p => p.capture_id)?.id);
    expect(after.cases.filter(c => c.resolution === null)).toHaveLength(0);
    if (originalCase && originalAudit) {
      expect(after.cases).toEqual([expect.objectContaining({id: originalCase.id, state: "resolved",
        resolution: "trial_conversion_verified", next_reconcile_at: null})]);
      const audit = await transact(tx => tx.db.selectFrom("payment_events").selectAll()
        .where("payment_id", "=", originalCase!.payment_id).execute());
      expect(audit.find(event => event.id === originalAudit!.id)).toEqual(originalAudit);
      expect(audit.filter(event => event.kind === "trial_capture_adopted")).toEqual([expect.objectContaining({case_id: originalCase.id})]);
    } else {
      expect(after.cases).toHaveLength(0);
    }
    const events = await transact(tx => tx.db.selectFrom("subscription_events").selectAll()
      .where("subscription_id", "=", f.subscriptionId).where("kind", "=", "trial_converted").execute());
    const deliveries = await transact(tx => tx.db.selectFrom("hook_deliveries").select("event_key")
      .where("event_key", "in", ["trial:converted:" + f.subscriptionId, "receipt:" + after.receipts[0]!.id]).execute());
    expect(events).toHaveLength(1);
    expect(deliveries).toHaveLength(2);
  }
);

test.each(["resolved placeholder", "disputed money", "duplicate capture", "contract mismatch"] as const)(
  "%s is never adopted as paid trial coverage", async condition => {
    const {f, client, confirmation, trial} = await nativeTrial();
    await transact(tx => client.confirmCardFirstTrial(tx, confirmation, trial));
    const start = await expireTrialAtDatabaseTime(f.subscriptionId);
    const b = await bill(f, f.plan, start, new Date(start.getTime() + 30 * 86400_000), id(), "paid", trial.itemId);
    const a = await attempt(b, false);
    const input = conversion(b, a.evidence);
    if (condition === "contract mismatch") input.capture.amountMinor += 1n;
    const ordinary = await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, input.capture, policy));
    if (condition === "resolved placeholder") {
      await transact(tx => tx.db.updateTable("adjustment_cases").set({state: "resolved", resolution: "operator_review"})
        .where("id", "=", ordinary.settlement.caseId!).execute());
    } else if (condition === "disputed money") {
      await transact(tx => tx.db.updateTable("payments").set({dispute_status: "open"}).where("id", "=", ordinary.settlement.paymentId).execute());
    } else if (condition === "duplicate capture") {
      const second = conversion(b, a.evidence);
      await transact(tx => settleBillingAttempt(tx, b.target, a.attemptId, second.capture, policy));
    }
    const before = await persisted(f);
    await transact(tx => recoverTrialFirstCollection(tx, b.target, input, policy));
    const fresh = {...input, capture: {...input.capture, factKey: id()}};
    await transact(tx => recoverTrialFirstCollection(tx, b.target, fresh, policy));
    const after = await persisted(f);
    expect(after.subscription).toEqual(before.subscription);
    expect(after.receipts).toHaveLength(0);
    expect(after.cases).toEqual(before.cases);
    expect(after.payments.filter(p => p.capture_id)).toEqual(before.payments.filter(p => p.capture_id));
  }
);

test.each(["wrong amount", "late recovery"] as const)(
  "sessionless cardless %s retains real money without selecting a provider subscription", async condition => {
    const {f, start} = await cardlessTrial();
    const before = await persisted(f);
    const end = new Date(start.getTime() + (condition === "late recovery" ? 100 : 30 * 86400_000));
    const b = await bill(f, f.plan, start, end, id(), "paid");
    const input = conversion(b);
    if (condition === "wrong amount") input.capture.amountMinor += 1n;
    else {
      input.capture.capturedAt = new Date(start.getTime() + 50);
      await expect.poll(async () => (await transact(tx => tx.readClockTimestamp())).getTime())
        .toBeGreaterThanOrEqual(end.getTime());
    }
    const verify = (tx: CheckoutTx) => recoverTrialFirstCollection(tx, b.target, input, policy);
    const result = await transact(verify);
    expect(result).toMatchObject({settlement: {receiptId: null, disposition: condition === "wrong amount" ? "quarantined" : "surplus"},
      collection: {state: "review"}});
    expect(await transact(verify)).toEqual(result);
    const held = await persisted(f);
    expect(held.subscription).toMatchObject({state: "trialing", trial_start: before.subscription.trial_start, trial_end: start,
      account_id: f.binding.accountId, plan_revision_id: f.plan.id, remote_id: null, paid_through: null});
    expect(held.rows).toEqual([expect.objectContaining({invoice_ref: b.fact.invoiceRef, collection_state: "review"})]);
    expect(held.payments.filter(p => p.capture_id)).toEqual([expect.objectContaining({capture_id: input.capture.captureId,
      amount_minor: input.capture.amountMinor.toString(), currency: input.capture.currency})]);
    expect(held.receipts).toHaveLength(0);
    expect(held.cases).toEqual([expect.objectContaining({assigned_to: policy.assignee, state: "open"})]);
    const nextRemote = id();
    const next = await bill({...f, remoteSubscriptionId: nextRemote}, f.plan, start,
      new Date(start.getTime() + 30 * 86400_000), id(), "paid");
    const approved = conversion(next);
    expect(await transact(tx => recoverTrialFirstCollection(tx, next.target, approved, policy)))
      .toMatchObject({settlement: {disposition: "fulfilled", caseId: null}});
    expect(await transact(verify)).toEqual(result);
    const after = await persisted(f);
    expect(after.subscription).toMatchObject({state: "active", remote_id: nextRemote, paid_through: next.fact.periodEnd,
      trial_terms: before.subscription.trial_terms});
    expect(after.trials).toEqual(before.trials);
    expect(after.payments.filter(p => p.capture_id)).toHaveLength(2);
    expect(after.cases).toEqual(held.cases);
    expect(after.receipts).toHaveLength(1);
  }
);

test("accounting linkage for an early capture still allows a local trial extension", async () => {
  const {f} = await cardlessTrial();
  const now = await transact(tx => tx.readClockTimestamp());
  const due = new Date(now.getTime() + 86400_000);
  await transact(tx => tx.db.updateTable("subscriptions").set({trial_end: due}).where("id", "=", f.subscriptionId).execute());
  const b = await bill(f, f.plan, due, new Date(due.getTime() + 30 * 86400_000), id(), "paid");
  expect(await transact(tx => recoverTrialFirstCollection(tx, b.target, conversion(b), policy)))
    .toMatchObject({settlement: {disposition: "surplus", receiptId: null}});
  const {extendTrial} = await import("../../src/domain/subscriptions");
  const proposedEnd = new Date(due.getTime() + 86400_000);
  expect(await extendTrial(db, {owner: f.owner, subscriptionId: f.subscriptionId, commandKey: id(),
    correlationId: id(), actor: "operator-test", reason: "local trial extension", end: proposedEnd})).toBe("completed");
  const after = await persisted(f);
  expect(after.subscription).toMatchObject({state: "trialing", remote_id: null, trial_end: proposedEnd, paid_through: null});
  expect(after.payments.filter(p => p.capture_id)).toHaveLength(1);
  expect(after.cases).toHaveLength(1);
});
