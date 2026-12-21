import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig, parseEncryptionKeys } from "../../src/foundation/config";
import { RooqxError } from "../../src/foundation/errors";
import { createCanonicalMoney } from "../../src/foundation/money";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import type { VaultAuthority } from "../../src/infra/vault/cipher";
import { bindProviderCustomer, resolveCustomer } from "../../src/domain/customers";
import { approveRevision, createOrder, openCheckout, type CheckoutTx } from "../../src/domain/checkout/orders";
import {
  applyRenewalEvidence,
  bindBillingAttempt,
  cancelSubscription,
  expireSubscriptionAtBoundary,
  persistPlanRevision,
  protectCancellationToken,
  readSubscriberPlan,
  readSubscriptionLifecycle,
  recordSubscriptionLifecycleState,
  recoverDueSubscriptions,
  recoverPendingCancellation,
  recoverSubscription,
  recoverTrialFirstCollection,
  RENEWAL_GRACE_MS,
  settleBillingAttempt,
  startTrial,
  useCancellationToken,
  verifyPaystackRenewalEvidence,
  type BillingTarget,
  type CancellationServices,
  type PlanRevision,
  type SubscriptionRecoveryServices,
  type VerifiedBillingFact,
} from "../../src/domain/subscriptions";
import { settleRenewalPayment, type VerifiedObservation } from "../../src/domain/settlement";
import { insert, install, provision, roles } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";

const schema = "subscription_lifecycle_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;

const policy = { destination: "synthetic-lifecycle-store", assignee: "synthetic-reviewer" };
const jan = new Date("2028-01-31T00:00:00.000Z");
const feb = new Date("2028-02-29T00:00:00.000Z");
const mar = new Date("2028-03-31T00:00:00.000Z");

beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{ id: string }>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({ connectionString: h.databaseUrl, max: 16, options: `-c role=${roles.runtime}` });
  removals = trackPoolRemovals(pool);
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(
    parseConfig({ environment: "test", deployment: "local", database: pool, schema }),
  );
});

afterAll(() => closeSuiteResources({ label: "subscription-lifecycle", database: db, pool, removals, harness: h }));

async function transact<T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

async function race<T>(left: (tx: CheckoutTx) => Promise<T>, right: (tx: CheckoutTx) => Promise<T>) {
  let arrivals = 0;
  const pids: number[] = [];
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function worker(tx: CheckoutTx, work: (tx: CheckoutTx) => Promise<T>) {
    pids.push((await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx.db)).rows[0]!.pid);
    if (++arrivals === 2) release();
    await barrier;
    return work(tx);
  }
  const results = await Promise.allSettled([transact((tx) => worker(tx, left)), transact((tx) => worker(tx, right))]);
  expect(new Set(pids).size).toBe(2);
  return results;
}

async function activeFixture(options?: {
  provider?: "stripe" | "paystack" | "flutterwave";
  paidFrom?: Date | null;
  paidThrough?: Date | null;
  autoRenew?: boolean;
  planKey?: string;
  currency?: string;
  amountMinor?: bigint;
  features?: string[];
  state?: "active" | "past_due" | "paused" | "trialing";
  trialStart?: Date | null;
  trialEnd?: Date | null;
  remoteItemId?: string;
}) {
  const scope = { projectId, environment: "test" as const };
  const provider = options?.provider ?? "stripe";
  const identity = { externalId: id() };
  const owner = await transact((tx) => resolveCustomer(tx, scope, identity, { scope, identity }));
  const binding = { ...scope, accountId: id(), provider, merchantRef: id() };
  await insert(h.client, schema, "merchant_provider_accounts", {
    id: binding.accountId,
    project_id: scope.projectId,
    environment: scope.environment,
    provider,
    merchant_ref: binding.merchantRef,
    verified_at: new Date(),
  });
  const remoteCustomerId = provider === "paystack" ? "CUS_" + id().replace(/-/g, "").slice(0, 12) : id();
  const remoteSubscriptionId = provider === "paystack" ? "SUB_" + id().replace(/-/g, "").slice(0, 12) : id();
  const subscriptionId = id();
  await transact((tx) =>
    bindProviderCustomer(tx, owner, binding, remoteCustomerId, { customer: owner, binding, remoteId: remoteCustomerId }),
  );
  const terms = {
    projectId: scope.projectId,
    environment: scope.environment,
    accountId: binding.accountId,
    providerPlanId: provider === "paystack" ? "PLN_" + id().replace(/-/g, "").slice(0, 12) : "price_" + id().replace(/-/g, "").slice(0, 12),
    planKey: options?.planKey ?? "pro",
    revision: 1,
    amountMinor: options?.amountMinor ?? 1000n,
    currency: options?.currency ?? "USD",
    interval: "month",
    productRevision: "product-v1",
    features: options?.features ?? ["read"],
  };
  const plan = await transact((tx) => persistPlanRevision(tx, terms));
  const paidFrom = options?.paidFrom === undefined ? jan : options.paidFrom;
  const paidThrough = options?.paidThrough === undefined ? feb : options.paidThrough;
  const remoteItemId = options?.remoteItemId ?? (provider === "stripe" ? "si_" + id().replace(/-/g, "").slice(0, 12) : undefined);
  await insert(h.client, schema, "subscriptions", {
    id: subscriptionId,
    project_id: scope.projectId,
    environment: scope.environment,
    customer_id: owner.customerId,
    account_id: binding.accountId,
    plan_key: plan.planKey,
    plan_revision_id: plan.id,
    remote_id: remoteSubscriptionId,
    trial_terms:
      remoteItemId && provider === "stripe"
        ? JSON.stringify({
            version: 1,
            kind: "card-first",
            originalEnd: (options?.trialEnd ?? jan).toISOString(),
            native: { session: { projectId, environment: "test", customerId: owner.customerId, orderId: id(), sessionId: id() }, remoteId: remoteSubscriptionId, reference: id(), itemId: remoteItemId },
          })
        : JSON.stringify({ days: 7 }),
    trial_start: options?.trialStart === undefined ? new Date("2028-01-24T00:00:00.000Z") : options.trialStart,
    trial_end: options?.trialEnd === undefined ? jan : options.trialEnd,
    paid_from: paidFrom,
    paid_through: paidThrough,
    auto_renew: options?.autoRenew ?? true,
    state: options?.state ?? "active",
  });
  const trialId = id();
  await insert(h.client, schema, "trial_claims", {
    id: trialId,
    project_id: scope.projectId,
    environment: scope.environment,
    customer_id: owner.customerId,
    plan_key: plan.planKey,
    subscription_id: subscriptionId,
  });
  return { owner, binding, plan, terms, subscriptionId, remoteCustomerId, remoteSubscriptionId, trialId, remoteItemId };
}

type Fixture = Awaited<ReturnType<typeof activeFixture>>;

async function makeBill(
  f: Fixture,
  plan: PlanRevision = f.plan,
  start = feb,
  end = mar,
  invoiceRef = f.binding.provider === "paystack" ? "INV_" + id().replace(/-/g, "").slice(0, 12) : id(),
  collection: VerifiedBillingFact["collection"] = "pending",
  remoteItemId = f.remoteItemId,
) {
  const orderId = await transact((tx) => createOrder(tx, f.owner, id()));
  const order = { ...f.owner, orderId };
  const revisionId = await transact((tx) =>
    approveRevision(tx, order, {
      mode: "subscription",
      amountMinor: plan.amountMinor,
      currency: plan.currency,
      terms: {
        planKey: plan.planKey,
        planRevisionId: plan.id,
        planRevision: plan.revision,
        productRevision: plan.productRevision,
        features: plan.features,
        billingInterval: plan.interval,
      },
    }),
  );
  const target: BillingTarget = {
    ...order,
    revisionId,
    subscriptionId: f.subscriptionId,
    planRevisionId: plan.id,
    ...(plan.id !== f.plan.id ? { changePolicy: "period_boundary" as const } : {}),
  };
  const fact: VerifiedBillingFact = {
    source: "lookup",
    binding: f.binding,
    customerId: f.owner.customerId,
    orderId,
    revisionId,
    remoteCustomerId: f.remoteCustomerId,
    remoteSubscriptionId: f.remoteSubscriptionId,
    providerPlanId: plan.providerPlanId,
    invoiceRef,
    amountMinor: plan.amountMinor,
    currency: plan.currency,
    periodStart: start,
    periodEnd: end,
    collection,
    ...(remoteItemId ? { remoteItemId } : {}),
  };
  return { target, fact };
}

type Bill = Awaited<ReturnType<typeof makeBill>>;

function captureObs(
  b: Bill,
  reference: string,
  capturedAt = new Date(Math.min(Date.now(), b.fact.periodStart.getTime() + 1000)),
  overrides: Partial<Extract<VerifiedObservation, { kind: "capture" }>> = {},
): Extract<VerifiedObservation, { kind: "capture" }> {
  return {
    kind: "capture",
    binding: b.fact.binding,
    customerId: b.target.customerId,
    remoteCustomerId: b.fact.remoteCustomerId,
    reference,
    revisionId: b.target.revisionId,
    mode: "subscription",
    amountMinor: b.fact.amountMinor,
    currency: b.fact.currency,
    factKey: id(),
    source: "lookup",
    correlationId: id(),
    generation: "0",
    captureId: id(),
    capturedAt,
    ...(b.fact.remoteItemId ? { remoteItemId: b.fact.remoteItemId } : {}),
    ...overrides,
  };
}

function failureObs(
  b: Bill,
  reference: string,
  overrides: Partial<Extract<VerifiedObservation, { kind: "failure" }>> = {},
): Extract<VerifiedObservation, { kind: "failure" }> {
  return {
    kind: "failure",
    binding: b.fact.binding,
    customerId: b.target.customerId,
    remoteCustomerId: b.fact.remoteCustomerId,
    reference,
    revisionId: b.target.revisionId,
    mode: "subscription",
    amountMinor: b.fact.amountMinor,
    currency: b.fact.currency,
    factKey: id(),
    source: "lookup",
    correlationId: id(),
    generation: "0",
    ...(b.fact.remoteItemId ? { remoteItemId: b.fact.remoteItemId } : {}),
    ...overrides,
  };
}

async function snapshot(f: Fixture) {
  return transact(async (tx) => ({
    occurrences: await tx.db.selectFrom("billing_occurrences").selectAll().where("customer_id", "=", f.owner.customerId).orderBy("period_start").execute(),
    payments: await tx.db.selectFrom("payments").selectAll().where("customer_id", "=", f.owner.customerId).orderBy("id").execute(),
    cases: await tx.db.selectFrom("adjustment_cases").selectAll().where("customer_id", "=", f.owner.customerId).orderBy("id").execute(),
    receipts: await tx.db.selectFrom("purchase_receipts").selectAll().where("customer_id", "=", f.owner.customerId).orderBy("id").execute(),
    events: await tx.db.selectFrom("subscription_events").selectAll().where("subscription_id", "=", f.subscriptionId).orderBy("id").execute(),
    deliveries: await tx.db.selectFrom("hook_deliveries").selectAll().where("project_id", "=", projectId).execute(),
    sub: await tx.db.selectFrom("subscriptions").selectAll().where("id", "=", f.subscriptionId).executeTakeFirstOrThrow(),
    trials: await tx.db.selectFrom("trial_claims").selectAll().where("subscription_id", "=", f.subscriptionId).execute(),
  }));
}

// ---------------------------------------------------------------------------
// T19 · Reverse delivery order, retries, races, rollback & adoption
// ---------------------------------------------------------------------------

test("T19 reverse delivery across distinct invoices keeps latest paid coverage and ignores earlier failure", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 90 * 86_400_000);
  const p0End = new Date(now.getTime() - 60 * 86_400_000);
  const p1End = new Date(now.getTime() - 30 * 86_400_000);
  const p2End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const earlier = await makeBill(f, f.plan, p0End, p1End);
  const later = await makeBill(f, f.plan, p1End, p2End);
  const laterRef = id();
  const earlierRef = id();

  // Later invoice settles first.
  const laterCap = captureObs(later, laterRef, new Date(p1End.getTime() + 1000));
  const laterRes = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      later.target,
      {
        kind: "capture",
        billing: later.fact,
        capture: laterCap,
        attempt: { reference: laterRef },
        effectiveAt: new Date(p1End.getTime() + 1000),
      },
      policy,
    ),
  );
  expect(laterRes).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" }, collection: { state: "paid" } });

  // Earlier invoice failure arrives late — must NOT demote active or revoke later paid period.
  await transact((tx) =>
    applyRenewalEvidence(
      tx,
      earlier.target,
      {
        kind: "failure",
        billing: { ...earlier.fact, collection: "failed" },
        attempt: { reference: earlierRef },
        failure: failureObs(earlier, earlierRef),
        effectiveAt: new Date(p0End.getTime() + 500),
      },
      policy,
    ),
  );

  let s = await snapshot(f);
  expect(s.sub).toMatchObject({ state: "active", paid_from: p1End, paid_through: p2End, renewal_state: null });

  // Earlier invoice later succeeds — gets its own receipt and paid occurrence without regressing paid_through.
  const earlierPaid = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      earlier.target,
      {
        kind: "capture",
        billing: earlier.fact,
        capture: captureObs(earlier, earlierRef, new Date(p0End.getTime() + 2000)),
        attempt: { reference: earlierRef },
        effectiveAt: new Date(p0End.getTime() + 2000),
      },
      policy,
    ),
  );
  expect(earlierPaid).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" }, collection: { state: "paid" } });

  // Replaying later success (same captureId, fresh delivery factKey) is completely idempotent.
  const replayed = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      later.target,
      {
        kind: "capture",
        billing: later.fact,
        capture: { ...laterCap, factKey: id() },
        attempt: { reference: laterRef },
        effectiveAt: new Date(p1End.getTime() + 1000),
      },
      policy,
    ),
  );
  expect(replayed).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" } });

  s = await snapshot(f);
  expect(s.occurrences).toHaveLength(2);
  expect(s.occurrences.map((o) => o.collection_state)).toEqual(["paid", "paid"]);
  expect(s.receipts).toHaveLength(2);
  expect(s.payments.filter((p) => p.status === "succeeded")).toHaveLength(2);
  expect(s.cases).toHaveLength(0);
  expect(s.sub).toMatchObject({ state: "active", paid_from: p1End, paid_through: p2End });
  expect(s.events.map((e) => e.kind)).toContain("renewal_failed");
  expect(s.events.map((e) => e.kind)).toContain("renewal_paid");
  const failedEvt = s.events.find((e) => e.kind === "renewal_failed")!;
  expect((failedEvt.facts as Record<string, unknown>).effectiveAt).toBe(new Date(p0End.getTime() + 500).toISOString());
});

test("T19 retry same bill with a new attempt creates one occurrence and one receipt", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const b = await makeBill(f, f.plan, p0End, p1End);
  const ref1 = id();
  const ref2 = id();

  await transact((tx) =>
    applyRenewalEvidence(
      tx,
      b.target,
      {
        kind: "failure",
        billing: { ...b.fact, collection: "failed" },
        attempt: { reference: ref1 },
        failure: failureObs(b, ref1),
        effectiveAt: new Date(p0End.getTime() + 100),
      },
      policy,
    ),
  );
  let s = await snapshot(f);
  expect(s.sub).toMatchObject({ state: "past_due", renewal_state: "failed", paid_through: p0End });

  const paid = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      b.target,
      {
        kind: "capture",
        billing: b.fact,
        capture: captureObs(b, ref2, now),
        attempt: { reference: ref2 },
        effectiveAt: now,
      },
      policy,
    ),
  );
  expect(paid).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" }, collection: { state: "paid" } });

  s = await snapshot(f);
  expect(s.occurrences).toHaveLength(1);
  expect(s.receipts).toHaveLength(1);
  expect(s.payments.filter((p) => p.status === "failed")).toHaveLength(1);
  expect(s.payments.filter((p) => p.status === "succeeded")).toHaveLength(1);
  expect(s.cases).toHaveLength(0);
  expect(s.sub).toMatchObject({ state: "active", paid_from: p0End, paid_through: p1End, renewal_state: null });
});

test("T19 racing duplicate captures on distinct connections retain both charges with one receipt and rollback leaves no trace", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const b = await makeBill(f, f.plan, p0End, p1End);
  const ref = id();
  const c1 = captureObs(b, ref, now);
  const c2 = captureObs(b, ref, now);

  await expect(
    transact(async (tx) => {
      await settleRenewalPayment(tx, b.target, { billing: b.fact, capture: c1, attempt: { reference: ref } }, policy);
      throw new RooqxError("VALIDATION_ERROR");
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect((await snapshot(f)).receipts).toHaveLength(0);

  const results = await race(
    (tx) => settleRenewalPayment(tx, b.target, { billing: b.fact, capture: c1, attempt: { reference: ref } }, policy),
    (tx) => settleRenewalPayment(tx, b.target, { billing: b.fact, capture: c2, attempt: { reference: ref } }, policy),
  );
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const dispositions = results
    .map((r) => (r.status === "fulfilled" ? r.value.settlement.disposition : null))
    .sort();
  expect(dispositions).toEqual(["fulfilled", "surplus"]);

  const s = await snapshot(f);
  expect(s.occurrences).toHaveLength(1);
  expect(s.receipts).toHaveLength(1);
  expect(s.payments.filter((p) => p.status === "succeeded")).toHaveLength(2);
  expect(s.cases).toHaveLength(1);
  expect(s.cases[0]).toMatchObject({ kind: "surplus_payment", state: "open" });
  expect(s.sub).toMatchObject({ state: "active", paid_from: p0End, paid_through: p1End });
});

test("T19 ordinary settlement placeholder is adopted once by renewal settlement and disputed placeholders are rejected", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const b = await makeBill(f, f.plan, p0End, p1End);
  const ref = id();
  const attemptId = await transact((tx) => bindBillingAttempt(tx, b.target, b.fact, { reference: ref }));
  const cap = captureObs(b, ref, now);

  const ordinary = await transact((tx) => settleBillingAttempt(tx, b.target, attemptId, cap, policy));
  expect(ordinary.settlement.disposition).toBe("surplus");

  const adopted = await transact((tx) =>
    settleRenewalPayment(tx, b.target, { billing: b.fact, capture: cap, attempt: { reference: ref } }, policy),
  );
  expect(adopted.settlement).toMatchObject({ disposition: "fulfilled", caseId: null });
  const s = await snapshot(f);
  expect(s.receipts).toHaveLength(1);
  expect(s.cases[0]).toMatchObject({ state: "resolved", resolution: "renewal_verified" });
  expect(s.sub).toMatchObject({ state: "active", paid_from: p0End, paid_through: p1End });

  // Disputed placeholder must never be adopted.
  const f2 = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const b2 = await makeBill(f2, f2.plan, p0End, p1End);
  const ref2 = id();
  const att2 = await transact((tx) => bindBillingAttempt(tx, b2.target, b2.fact, { reference: ref2 }));
  const cap2 = captureObs(b2, ref2, now);
  const ord2 = await transact((tx) => settleBillingAttempt(tx, b2.target, att2, cap2, policy));
  await transact((tx) =>
    tx.db.updateTable("payments").set({ dispute_status: "open" }).where("id", "=", ord2.settlement.paymentId).execute(),
  );
  await transact((tx) =>
    settleRenewalPayment(tx, b2.target, { billing: b2.fact, capture: cap2, attempt: { reference: ref2 } }, policy),
  );
  const s2 = await snapshot(f2);
  expect(s2.receipts).toHaveLength(0);
  expect(s2.sub.paid_through).toEqual(p0End);
});

// ---------------------------------------------------------------------------
// T21 · Missing dates, grace expiry, paused/action_required, cancellations,
//       lost replies, stale workers, Paystack token Vault & slot release
// ---------------------------------------------------------------------------

test("T21 missing dates, grace expiry, paused and action_required never extend coverage", async () => {
  const fMissing = await activeFixture({ paidFrom: null, paidThrough: null });
  const missingBoundary = await transact((tx) =>
    expireSubscriptionAtBoundary(tx, fMissing.owner, fMissing.subscriptionId, id(), policy.destination),
  );
  expect(missingBoundary).toMatchObject({ outcome: "missing_dates", needsRepair: true });
  const missingSub = (await snapshot(fMissing)).sub;
  expect(missingSub.renewal_state).toBe("missing_dates");
  expect(missingSub.next_reconcile_at).not.toBeNull();
  const missingLife = await transact((tx) => readSubscriptionLifecycle(tx, fMissing.owner, fMissing.subscriptionId));
  expect(missingLife).toMatchObject({ hasAccess: false, missingDates: true, needsRepair: true });

  // Grace expiry: 24h after paid_through transitions to past_due / grace_expired.
  const now = await transact((tx) => tx.readClockTimestamp());
  const oldEnd = new Date(now.getTime() - RENEWAL_GRACE_MS - 1000);
  const oldStart = new Date(oldEnd.getTime() - 30 * 86_400_000);
  const fGrace = await activeFixture({ paidFrom: oldStart, paidThrough: oldEnd });
  const expired = await transact((tx) =>
    expireSubscriptionAtBoundary(tx, fGrace.owner, fGrace.subscriptionId, id(), policy.destination),
  );
  expect(expired).toMatchObject({ outcome: "grace_expired" });
  expect((await snapshot(fGrace)).sub).toMatchObject({ state: "past_due", renewal_state: "grace_expired" });

  // Action-required and paused revoke grace / block access until verified reactivation.
  const fAction = await activeFixture({ paidFrom: oldStart, paidThrough: new Date(now.getTime() - 1000) });
  await transact((tx) =>
    recordSubscriptionLifecycleState(tx, { ...fAction.owner, subscriptionId: fAction.subscriptionId }, {
      kind: "action_required",
      effectiveAt: now,
      source: "lookup",
      factKey: "action:" + id(),
      correlationId: id(),
      destination: policy.destination,
    }),
  );
  expect((await transact((tx) => readSubscriptionLifecycle(tx, fAction.owner, fAction.subscriptionId))).hasAccess).toBe(false);

  const pauseAt = new Date(now.getTime() - 1000);
  await transact((tx) =>
    recordSubscriptionLifecycleState(tx, { ...fAction.owner, subscriptionId: fAction.subscriptionId }, {
      kind: "paused",
      effectiveAt: pauseAt,
      source: "lookup",
      factKey: "pause:" + id(),
      correlationId: id(),
      destination: policy.destination,
    }),
  );
  expect((await snapshot(fAction)).sub.state).toBe("paused");
  // Tied or older reactivation timestamp is conservatively rejected so a pause is never undone.
  const tiedReactivate = await transact((tx) =>
    recordSubscriptionLifecycleState(tx, { ...fAction.owner, subscriptionId: fAction.subscriptionId }, {
      kind: "reactivated",
      effectiveAt: pauseAt,
      periodStart: now,
      periodEnd: new Date(now.getTime() + 30 * 86_400_000),
      source: "lookup",
      factKey: "reactivate-tied:" + id(),
      correlationId: id(),
      destination: policy.destination,
    }),
  );
  expect(tiedReactivate).toMatchObject({ applied: false, state: "paused" });
  const nextEnd = new Date(now.getTime() + 30 * 86_400_000);
  await transact((tx) =>
    recordSubscriptionLifecycleState(tx, { ...fAction.owner, subscriptionId: fAction.subscriptionId }, {
      kind: "reactivated",
      effectiveAt: now,
      periodStart: now,
      periodEnd: nextEnd,
      source: "lookup",
      factKey: "reactivate:" + id(),
      correlationId: id(),
      destination: policy.destination,
    }),
  );
  expect((await snapshot(fAction)).sub).toMatchObject({ state: "active", paid_from: now, paid_through: nextEnd });
});

test("T21 scheduled cancellation defaults to period_end, persists pending before send, expires to terminal slot release without resetting trial eligibility", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 15 * 86_400_000);
  const p0End = new Date(now.getTime() + 1500);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  let sendCount = 0;
  let sawPendingBeforeSend = false;

  const services: CancellationServices = {
    supportsImmediateCancellation: false,
    async send(target) {
      sendCount++;
      const cmd = await transact((tx) =>
        tx.db.selectFrom("idempotency_keys").selectAll().where("id", "=", target.reference).executeTakeFirstOrThrow(),
      );
      sawPendingBeforeSend = cmd.state === "pending" && target.mode === "period_end";
    },
    async verify(target) {
      return {
        kind: "scheduled_stop",
        accountId: target.accountId,
        remoteSubscriptionId: target.remoteSubscriptionId,
        cancelAt: p0End,
        effectiveAt: new Date(),
      };
    },
  };

  // Unsupported immediate cancellation rejects BEFORE dispatch and without persisting pending.
  await expect(
    cancelSubscription(
      db,
      {
        owner: f.owner,
        subscriptionId: f.subscriptionId,
        commandKey: id(),
        correlationId: id(),
        actor: "operator-1",
        reason: "immediate request",
        mode: "immediate",
      },
      services,
    ),
  ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  expect(sendCount).toBe(0);

  // Default mode is period_end.
  const cmdKey = id();
  const res = await cancelSubscription(
    db,
    {
      owner: f.owner,
      subscriptionId: f.subscriptionId,
      commandKey: cmdKey,
      correlationId: id(),
      actor: "operator-1",
      reason: "customer requested stop",
      destination: policy.destination,
    },
    services,
  );
  expect(res).toBe("completed");
  expect(sawPendingBeforeSend).toBe(true);
  expect(sendCount).toBe(1);
  // Exact replay with different actor still converges without resending.
  expect(
    await cancelSubscription(
      db,
      {
        owner: f.owner,
        subscriptionId: f.subscriptionId,
        commandKey: cmdKey,
        correlationId: id(),
        actor: "operator-2",
        reason: "retry check",
        destination: policy.destination,
      },
      services,
    ),
  ).toBe("completed");
  expect(sendCount).toBe(1);

  const scheduled = (await snapshot(f)).sub;
  expect(scheduled).toMatchObject({ auto_renew: false, cancel_at: p0End });
  expect((await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId))).graceEndsAt).toBeNull();

  // Wait for exact cancel_at boundary, then expire -> terminal canceled.
  await expect
    .poll(async () => (await transact((tx) => tx.readClockTimestamp())).getTime(), { timeout: 3000 })
    .toBeGreaterThanOrEqual(p0End.getTime());
  const expired = await transact((tx) =>
    expireSubscriptionAtBoundary(tx, f.owner, f.subscriptionId, id(), policy.destination),
  );
  expect(expired).toMatchObject({ outcome: "canceled" });
  expect((await snapshot(f)).sub.state).toBe("canceled");

  // Terminal subscription releases one_subscription_slot, but trial_claims prevents a fresh trial.
  await expect(
    transact((tx) =>
      startTrial(tx, {
        kind: "cardless",
        owner: f.owner,
        accountId: f.binding.accountId,
        planKey: f.plan.planKey,
        planRevisionId: f.plan.id,
        commandKey: id(),
        correlationId: id(),
        duration: { days: 7 },
      }),
    ),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

  // A new active subscription on the same (customer, plan_key) is now allowed by the partial unique index.
  await insert(h.client, schema, "subscriptions", {
    id: id(),
    project_id: projectId,
    environment: "test",
    customer_id: f.owner.customerId,
    account_id: f.binding.accountId,
    plan_key: f.plan.planKey,
    plan_revision_id: f.plan.id,
    remote_id: id(),
    auto_renew: true,
    state: "active",
    paid_from: p0End,
    paid_through: new Date(p0End.getTime() + 30 * 86_400_000),
  });
});

test("T21 immediate revocation ends access immediately and lost cancel reply recovers by read without resending", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const f = await activeFixture({ paidFrom: new Date(now.getTime() - 1000), paidThrough: new Date(now.getTime() + 30 * 86_400_000) });
  let sendCount = 0;
  let verifyCount = 0;
  let confirmed = false;

  const services: CancellationServices = {
    supportsImmediateCancellation: true,
    async send() {
      sendCount++;
      confirmed = true;
      throw new Error("synthetic lost reply");
    },
    async verify(target) {
      verifyCount++;
      if (!confirmed) return null;
      return {
        kind: "revoked_immediately",
        accountId: target.accountId,
        remoteSubscriptionId: target.remoteSubscriptionId,
        revokedAt: now,
        effectiveAt: now,
      };
    },
  };

  // First call loses reply inside send -> stays pending.
  const first = await cancelSubscription(
    db,
    {
      owner: f.owner,
      subscriptionId: f.subscriptionId,
      commandKey: id(),
      correlationId: id(),
      actor: "operator-1",
      reason: "chargeback revocation",
      mode: "immediate",
      destination: policy.destination,
    },
    { ...services, verify: async () => null },
  );
  expect(first).toBe("pending");
  expect(sendCount).toBe(1);

  // Recovery verifies on the original account without calling send again.
  const recovered = await recoverPendingCancellation(db, f.owner, f.subscriptionId, services);
  expect(recovered).toBe("completed");
  expect(sendCount).toBe(1);
  expect(verifyCount).toBeGreaterThanOrEqual(1);
  const after = (await snapshot(f)).sub;
  expect(after).toMatchObject({ state: "canceled", auto_renew: false, revoked_at: now });
  expect((await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId))).hasAccess).toBe(false);
});

test("T21 cancellation racing renewal capture preserves money and never extends coverage past cancel_at", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const b = await makeBill(f, f.plan, p0End, p1End);
  const ref = id();
  const cap = captureObs(b, ref, now);

  const results = await race<unknown>(
    (tx) =>
      recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
        kind: "scheduled_stop",
        effectiveAt: now,
        cancelAt: p0End,
        source: "lookup",
        factKey: "cancel:" + id(),
        correlationId: id(),
        destination: policy.destination,
      }),
    (tx) => settleRenewalPayment(tx, b.target, { billing: b.fact, capture: cap, attempt: { reference: ref } }, policy),
  );
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const s = await snapshot(f);
  expect(s.sub.cancel_at).toEqual(p0End);
  expect(s.sub.auto_renew).toBe(false);
  expect(s.payments.filter((p) => p.status === "succeeded")).toHaveLength(1);
  // If cancel won first, payment becomes surplus and paid_through stays p0End.
  // If payment won first, paid_through is p1End but cancel_at is still set.
  if (s.receipts.length === 0) {
    expect(s.sub.paid_through).toEqual(p0End);
    expect(s.cases).toHaveLength(1);
  }
});

test("T21 stale recovery worker is fenced out after lease expiry and cannot overwrite newer completion", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const oldEnd = new Date(now.getTime() - 60_000);
  const f = await activeFixture({ paidFrom: new Date(oldEnd.getTime() - 30 * 86_400_000), paidThrough: oldEnd });
  await transact((tx) =>
    tx.db.updateTable("subscriptions").set({ next_reconcile_at: new Date(now.getTime() - 1000) }).where("id", "=", f.subscriptionId).execute(),
  );

  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const barrier = new Promise<void>((r) => {
    release = r;
  });

  const workerA: SubscriptionRecoveryServices = {
    async lookup() {
      entered();
      await barrier;
      return { kind: "unavailable" };
    },
  };
  const workerB: SubscriptionRecoveryServices = {
    async lookup(target) {
      return {
        kind: "lifecycle",
        observation: {
          kind: "paused",
          effectiveAt: now,
          source: "lookup",
          factKey: "workerB-pause:" + target.subscriptionId,
          correlationId: id(),
          destination: policy.destination,
        },
      };
    },
  };

  const runA = recoverSubscription(db, f.owner, f.subscriptionId, workerA, { leaseTtlMs: 300 });
  await started;
  await new Promise((r) => setTimeout(r, 400));
  const resB = await recoverSubscription(db, f.owner, f.subscriptionId, workerB, { leaseTtlMs: 5000 });
  expect(resB).toBe("healed");
  release();
  const resA = await runA;
  expect(resA).toBe("stale");
  const after = (await snapshot(f)).sub;
  expect(after.state).toBe("paused");
  expect(Number(after.generation)).toBeGreaterThanOrEqual(2);
});

test("T21 Paystack cancellation token is encrypted, never leaked into tables, and verified renewal recovers missed success and failure", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({
    provider: "paystack",
    currency: "NGN",
    amountMinor: 500_000n,
    paidFrom: p0Start,
    paidThrough: p0End,
  });

  // Protect synthetic Paystack cancellation token via vault.
  const key = randomBytes(32);
  const salt = randomBytes(32);
  const vault = parseEncryptionKeys({ ENCRYPTION_KEYS: `1:${key.toString("base64")}` });
  const burned = new Set<string>();
  const authority: VaultAuthority = {
    masterStatus: () => "active",
    async reserveNonce(fp, n) {
      const k = fp + ":" + n.toString("hex");
      if (burned.has(k)) return false;
      burned.add(k);
      return true;
    },
    allowsSecret: (ctx) => ctx.purpose === "cancellation-token" && ctx.provider === "paystack",
  };
  const secretToken = "ps_synth_email_token_999888777";
  const tokenCtx = {
    app: "rooqx-test",
    projectId,
    environment: "test" as const,
    accountId: f.binding.accountId,
    merchantRef: f.binding.merchantRef,
    subscriptionId: f.subscriptionId,
    credentialVersion: 1,
  };
  const sealed = await protectCancellationToken(vault, salt, tokenCtx, secretToken, authority);

  await cancelSubscription(
    db,
    {
      owner: f.owner,
      subscriptionId: f.subscriptionId,
      commandKey: id(),
      correlationId: id(),
      actor: "operator-ps",
      reason: "paystack stop",
      mode: "period_end",
      destination: policy.destination,
    },
    {
      supportsImmediateCancellation: false,
      async send() {
        let used = "";
        useCancellationToken(vault, salt, tokenCtx, sealed, authority, (t) => {
          used = t;
        });
        expect(used).toBe(secretToken);
      },
      async verify(target) {
        return {
          kind: "scheduled_stop",
          accountId: target.accountId,
          remoteSubscriptionId: target.remoteSubscriptionId,
          cancelAt: p0End,
          effectiveAt: now,
        };
      },
    },
  );

  // Confirm synthetic token never leaked to any persisted table.
  for (const tbl of ["idempotency_keys", "subscription_events", "hook_deliveries", "audit_logs", "payment_events"]) {
    const found = await h.client.query(`select 1 from ${schema}.${tbl} where row_to_json(${tbl})::text like $1`, [`%${secretToken}%`]);
    expect(found.rowCount).toBe(0);
  }

  // Verify Paystack missed renewal success against original invoice & subscription codes.
  const b = await makeBill(f, f.plan, p0End, p1End);
  const ref = id();
  const checked = verifyPaystackRenewalEvidence(
    {
      kind: "payment",
      evidence: {
        schemaVersion: 1,
        provider: "paystack",
        merchantRef: f.binding.merchantRef,
        environment: "test",
        apiVersion: "2026-12-20",
        reference: ref,
        source: "api_read",
        observedAt: now.getTime(),
        effectiveAt: now.getTime(),
        ids: {
          subscription: f.remoteSubscriptionId,
          invoice: b.fact.invoiceRef,
          customer: f.remoteCustomerId,
          plan: f.plan.providerPlanId,
          payment: "9007199254740995",
          charge: "9007199254740995",
        },
        resource: "payment",
        outcome: "verified_success",
        nextAction: "none",
        reason: "confirmed",
        amount: createCanonicalMoney(500_000n, "NGN"),
        billingPeriod: { start: p0End.getTime(), end: p1End.getTime() },
      },
    },
    {
      merchantRef: f.binding.merchantRef,
      environment: "test",
      apiVersion: "2026-12-20",
      invoiceCode: b.fact.invoiceRef,
      subscriptionCode: f.remoteSubscriptionId,
      customerCode: f.remoteCustomerId,
      planCode: f.plan.providerPlanId,
      amount: createCanonicalMoney(500_000n, "NGN"),
    },
  );
  expect(checked.kind).toBe("paid");
});

test("T21 cross-account sessionless renewal is rejected and bounded sweep processes due subscriptions", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const f = await activeFixture({ paidFrom: new Date(now.getTime() - 60 * 86_400_000), paidThrough: new Date(now.getTime() - 1000) });
  const foreign = await activeFixture();
  const b = await makeBill(f, f.plan, new Date(now.getTime() - 1000), new Date(now.getTime() + 30 * 86_400_000));
  const ref = id();
  await expect(
    transact((tx) =>
      settleRenewalPayment(
        tx,
        b.target,
        {
          billing: { ...b.fact, binding: foreign.binding, remoteCustomerId: foreign.remoteCustomerId },
          capture: captureObs(b, ref, now, { binding: foreign.binding, remoteCustomerId: foreign.remoteCustomerId }),
          attempt: { reference: ref },
        },
        policy,
      ),
    ),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

  await transact((tx) =>
    tx.db.updateTable("subscriptions").set({ next_reconcile_at: new Date(now.getTime() - 1000) }).where("id", "=", f.subscriptionId).execute(),
  );
  const report = await recoverDueSubscriptions(
    db,
    { projectId, environment: "test" },
    {
      async lookup() {
        return { kind: "unavailable" };
      },
    },
    { limit: 5, deadline: Date.now() + 10_000 },
  );
  expect(report.processed).toBeGreaterThanOrEqual(1);
});

// ---------------------------------------------------------------------------
// T22 · Grandfathered revisions, prior paid upgrade, month-end, leap day, gaps
// ---------------------------------------------------------------------------

test("T22 renews grandfathered converted upgrade revision after later price and feature change and preserves month-end/leap-day/gap intervals", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const trialStart = new Date(now.getTime() - 120 * 86_400_000);
  const trialEnd = new Date(now.getTime() - 90 * 86_400_000);
  const convEnd = new Date(now.getTime() + 5 * 86_400_000);
  const histJan = new Date("2024-01-31T00:00:00.000Z");
  const histFeb = new Date("2024-02-29T00:00:00.000Z");
  const histMar = new Date("2024-03-31T00:00:00.000Z");
  const histGapStart = new Date("2024-04-10T00:00:00.000Z");
  const histGapEnd = new Date("2024-05-10T00:00:00.000Z");
  const f = await activeFixture({
    state: "trialing",
    paidFrom: null,
    paidThrough: null,
    trialStart,
    trialEnd,
    amountMinor: 1000n,
    features: ["read"],
  });

  // Publish rev2 (upgraded at conversion) and rev3 (later catalog change).
  const rev2 = await transact((tx) =>
    persistPlanRevision(tx, {
      ...f.terms,
      revision: 2,
      providerPlanId: "price_rev2_" + id().slice(0, 8),
      amountMinor: 2000n,
      features: ["read", "export"],
      productRevision: "product-v2",
    }),
  );
  const convBill = await makeBill(f, rev2, trialEnd, convEnd);
  const convRef = id();
  const convRes = await transact((tx) =>
    recoverTrialFirstCollection(
      tx,
      convBill.target,
      { billing: convBill.fact, capture: captureObs(convBill, convRef, new Date(trialEnd.getTime() + 1000)), attempt: { reference: convRef } },
      policy,
    ),
  );
  expect(convRes).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" } });

  // Publish rev3 after conversion; subscriber must remain on rev2.
  const rev3 = await transact((tx) =>
    persistPlanRevision(tx, {
      ...f.terms,
      revision: 3,
      providerPlanId: "price_rev3_" + id().slice(0, 8),
      amountMinor: 3500n,
      features: ["read", "export", "admin"],
      productRevision: "product-v3",
    }),
  );
  expect((await transact((tx) => readSubscriberPlan(tx, f.owner, f.subscriptionId))).id).toBe(rev2.id);

  // Historical month-end -> leap day -> March 31 -> gap intervals on grandfathered rev2
  // record their exact provider intervals without regressing current [trialEnd, convEnd] coverage.
  const withoutChangePolicy = (t: BillingTarget): BillingTarget => ({
    projectId: t.projectId,
    environment: t.environment,
    customerId: t.customerId,
    orderId: t.orderId,
    subscriptionId: t.subscriptionId,
    revisionId: t.revisionId,
    planRevisionId: t.planRevisionId,
  });
  const febBill = await makeBill(f, rev2, histJan, histFeb);
  const febRef = id();
  await transact((tx) =>
    settleRenewalPayment(
      tx,
      withoutChangePolicy(febBill.target),
      { billing: febBill.fact, capture: captureObs(febBill, febRef, now), attempt: { reference: febRef } },
      policy,
    ),
  );

  // Leap day -> March 31 adjacent renewal on rev2.
  const marBill = await makeBill(f, rev2, histFeb, histMar);
  const marRef = id();
  await transact((tx) =>
    settleRenewalPayment(
      tx,
      withoutChangePolicy(marBill.target),
      { billing: marBill.fact, capture: captureObs(marBill, marRef, now), attempt: { reference: marRef } },
      policy,
    ),
  );

  // Gap period (April 10 .. May 10) persists exact provider interval without backfilling gap.
  const gapBill = await makeBill(f, rev2, histGapStart, histGapEnd);
  const gapRef = id();
  await transact((tx) =>
    settleRenewalPayment(
      tx,
      withoutChangePolicy(gapBill.target),
      { billing: gapBill.fact, capture: captureObs(gapBill, gapRef, now), attempt: { reference: gapRef } },
      policy,
    ),
  );

  // Unapproved rev3 renewal stays in review and cannot override rev2.
  const rev3Bill = await makeBill(f, rev3, convEnd, new Date(convEnd.getTime() + 30 * 86_400_000));
  const rev3Ref = id();
  const rev3Res = await transact((tx) =>
    settleRenewalPayment(
      tx,
      rev3Bill.target,
      { billing: rev3Bill.fact, capture: captureObs(rev3Bill, rev3Ref, now), attempt: { reference: rev3Ref } },
      policy,
    ),
  );
  expect(rev3Res.settlement.disposition).toBe("surplus");

  const s = await snapshot(f);
  expect(s.sub.plan_revision_id).toBe(f.plan.id);
  expect(s.sub.paid_from).toEqual(trialEnd);
  expect(s.sub.paid_through).toEqual(convEnd);
  expect(s.occurrences.filter((o) => o.collection_state === "paid").map((o) => [o.plan_revision_id, o.period_start, o.period_end])).toEqual([
    [rev2.id, histJan, histFeb],
    [rev2.id, histFeb, histMar],
    [rev2.id, histGapStart, histGapEnd],
    [rev2.id, trialEnd, convEnd],
  ]);
  expect((await transact((tx) => readSubscriberPlan(tx, f.owner, f.subscriptionId))).id).toBe(rev2.id);
  expect(s.trials).toHaveLength(1);
});

test("T22 ambiguous Stripe item IDs stay in review without advancing coverage", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End, remoteItemId: "si_expected_1" });
  const b = await makeBill(f, f.plan, p0End, p1End, id(), "pending", "si_expected_1");
  const ref = id();
  const res = await transact((tx) =>
    settleRenewalPayment(
      tx,
      b.target,
      {
        billing: b.fact,
        capture: captureObs(b, ref, now, { remoteItemId: "si_wrong_2" }),
        attempt: { reference: ref },
        itemIds: ["si_expected_1", "si_extra_2"],
      },
      policy,
    ),
  );
  expect(res.settlement.disposition).toBe("surplus");
  expect(res.collection.state).toBe("review");
  const s = await snapshot(f);
  expect(s.receipts).toHaveLength(0);
  expect(s.sub.paid_through).toEqual(p0End);
});

test("T19 repeated renewal failures never reset grace anchor and reject zero-dollar or webhook-sourced capture", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });
  const b = await makeBill(f, f.plan, p0End, p1End);
  const ref1 = id();
  const ref2 = id();

  for (const [ref, offset] of [
    [ref1, 100],
    [ref2, 5000],
  ] as const) {
    await transact((tx) =>
      applyRenewalEvidence(
        tx,
        b.target,
        {
          kind: "failure",
          billing: { ...b.fact, collection: "failed" },
          attempt: { reference: ref },
          failure: failureObs(b, ref),
          effectiveAt: new Date(p0End.getTime() + offset),
        },
        policy,
      ),
    );
  }
  const s = await snapshot(f);
  expect(s.sub).toMatchObject({ state: "past_due", renewal_state: "failed", paid_through: p0End });
  expect(s.events.filter((e) => e.kind === "renewal_failed")).toHaveLength(2);
  expect((await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId))).hasAccess).toBe(false);

  // Zero-dollar billing fact and webhook-sourced capture must both fail closed.
  const refBad = id();
  await expect(
    transact((tx) =>
      settleRenewalPayment(
        tx,
        b.target,
        {
          billing: { ...b.fact, amountMinor: 0n },
          capture: captureObs(b, refBad, now, { amountMinor: 0n }),
          attempt: { reference: refBad },
        },
        policy,
      ),
    ),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(
    transact((tx) =>
      settleRenewalPayment(
        tx,
        b.target,
        {
          billing: b.fact,
          capture: captureObs(b, refBad, now, { source: "webhook" as unknown as "lookup" }),
          attempt: { reference: refBad },
        },
        policy,
      ),
    ),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
});

test("T19/T21 cross-account checkout-bound capture stays in surplus review and unconverted trial delegates to recoverTrialFirstCollection", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 60 * 86_400_000);
  const p0End = new Date(now.getTime() - 1000);
  const p1End = new Date(now.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End });

  // Second verified merchant account belonging to the same project/env.
  const foreignBinding = { projectId, environment: "test" as const, accountId: id(), provider: "stripe" as const, merchantRef: id() };
  await insert(h.client, schema, "merchant_provider_accounts", {
    id: foreignBinding.accountId,
    project_id: projectId,
    environment: "test",
    provider: "stripe",
    merchant_ref: foreignBinding.merchantRef,
    verified_at: new Date(),
  });
  const foreignCustomerId = id();
  await transact((tx) =>
    bindProviderCustomer(tx, f.owner, foreignBinding, foreignCustomerId, {
      customer: f.owner,
      binding: foreignBinding,
      remoteId: foreignCustomerId,
    }),
  );
  const foreignPlan = await transact((tx) =>
    persistPlanRevision(tx, {
      ...f.terms,
      accountId: foreignBinding.accountId,
      providerPlanId: "price_foreign_" + id().slice(0, 8),
    }),
  );
  const b = await makeBill(f, foreignPlan, p0End, p1End);
  const sessionId = await transact((tx) =>
    openCheckout(tx, { ...f.owner, orderId: b.target.orderId }, b.target.revisionId, new Date(now.getTime() + 3_600_000)),
  );
  const revision = await transact((tx) =>
    tx.db.selectFrom("order_revisions").select("terms_hash").where("id", "=", b.target.revisionId).executeTakeFirstOrThrow(),
  );
  const attemptId = id();
  const foreignRef = id();
  await insert(h.client, schema, "provider_transactions", {
    id: attemptId,
    project_id: projectId,
    environment: "test",
    customer_id: f.owner.customerId,
    order_id: b.target.orderId,
    revision_id: b.target.revisionId,
    session_id: sessionId,
    account_id: foreignBinding.accountId,
    reference: foreignRef,
    request_hash: revision.terms_hash,
    state: "uncertain",
  });
  await insert(h.client, schema, "payments", {
    id: id(),
    project_id: projectId,
    environment: "test",
    customer_id: f.owner.customerId,
    order_id: b.target.orderId,
    revision_id: b.target.revisionId,
    attempt_id: attemptId,
    account_id: foreignBinding.accountId,
    amount_minor: foreignPlan.amountMinor.toString(),
    currency: foreignPlan.currency,
    status: "pending",
    refund_status: "none",
    dispute_status: "none",
  });
  const foreignFact: VerifiedBillingFact = {
    ...b.fact,
    binding: foreignBinding,
    remoteCustomerId: foreignCustomerId,
  };
  const crossRes = await transact((tx) =>
    settleRenewalPayment(
      tx,
      b.target,
      {
        billing: foreignFact,
        capture: {
          ...captureObs({ target: b.target, fact: foreignFact }, foreignRef, now),
          remoteCustomerId: foreignCustomerId,
        },
        attempt: { reference: foreignRef, sessionId },
      },
      policy,
    ),
  );
  expect(crossRes.settlement.disposition).toBe("surplus");
  expect(crossRes.collection.state).toBe("review");
  const afterCross = await snapshot(f);
  expect(afterCross.receipts).toHaveLength(0);
  expect(afterCross.payments.filter((p) => p.status === "succeeded")).toHaveLength(1);
  expect(afterCross.sub.paid_through).toEqual(p0End);

  // Unconverted trial routed through applyRenewalEvidence delegates to recoverTrialFirstCollection.
  const trialStart = new Date(now.getTime() - 10 * 86_400_000);
  const trialEnd = new Date(now.getTime() - 1000);
  const fTrial = await activeFixture({ state: "trialing", paidFrom: null, paidThrough: null, trialStart, trialEnd });
  const tb = await makeBill(fTrial, fTrial.plan, trialEnd, p1End);
  const tRef = id();
  const tRes = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      tb.target,
      { kind: "capture", billing: tb.fact, capture: captureObs(tb, tRef, now), attempt: { reference: tRef } },
      policy,
    ),
  );
  expect(tRes).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" } });
  const afterTrial = await snapshot(fTrial);
  expect(afterTrial.sub).toMatchObject({ state: "active", paid_from: trialEnd, paid_through: p1End });
  expect(afterTrial.trials).toHaveLength(1);
});

test("T21 fresh cancel command on an already-canceled provider-backed subscription rejects without calling send", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const f = await activeFixture({ paidFrom: new Date(now.getTime() - 30 * 86_400_000), paidThrough: new Date(now.getTime() - 1000) });
  await transact((tx) =>
    tx.db.updateTable("subscriptions").set({ state: "canceled", auto_renew: false }).where("id", "=", f.subscriptionId).execute(),
  );
  let sendCount = 0;
  await expect(
    cancelSubscription(
      db,
      {
        owner: f.owner,
        subscriptionId: f.subscriptionId,
        commandKey: id(),
        correlationId: id(),
        actor: "operator-1",
        reason: "duplicate cancel",
        mode: "period_end",
      },
      {
        supportsImmediateCancellation: false,
        async send() {
          sendCount++;
        },
        async verify() {
          return null;
        },
      },
    ),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(sendCount).toBe(0);
});

// ---------------------------------------------------------------------------
// Correction 01 permanent order-independent regression tests (Findings 1–5)
// ---------------------------------------------------------------------------

test("C01-F1 early adjacent payment preserves current interval and revision, accounts once, promotes at boundary and never bridges unpaid gaps", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 86_400_000);
  const p1Start = new Date(now.getTime() + 800);
  const p1End = new Date(p1Start.getTime() + 30 * 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p1Start, trialStart: null, trialEnd: null });
  const rev2 = await transact((tx) =>
    persistPlanRevision(tx, {
      ...f.terms,
      revision: 2,
      providerPlanId: "price_c01_r2_" + id().slice(0, 8),
      amountMinor: 2000n,
      features: ["read", "export"],
      productRevision: "product-v2",
    }),
  );

  // Pay upcoming adjacent renewal early on the approved plan before current interval ends.
  const earlyBill = await makeBill(f, f.plan, p1Start, p1End, id(), "paid");
  const earlyRef = id();
  const earlyCap = captureObs(earlyBill, earlyRef, now);
  const settled = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      earlyBill.target,
      { kind: "capture", billing: earlyBill.fact, capture: earlyCap, attempt: { reference: earlyRef }, effectiveAt: now },
      policy,
    ),
  );
  expect(settled).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" } });

  // Unapproved future revision renewal stays in surplus review and cannot apply features early.
  const rev2Bill = await makeBill(f, rev2, p1End, new Date(p1End.getTime() + 30 * 86_400_000), id(), "paid");
  const rev2Ref = id();
  const rev2Res = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      rev2Bill.target,
      { kind: "capture", billing: rev2Bill.fact, capture: captureObs(rev2Bill, rev2Ref, now), attempt: { reference: rev2Ref }, effectiveAt: now },
      policy,
    ),
  );
  expect(rev2Res).toMatchObject({ kind: "capture", settlement: { disposition: "surplus" } });

  // Today: current earned interval and original revision remain effective (no interruption or early features).
  const before = await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId));
  expect(before).toMatchObject({
    hasAccess: true,
    coverageKind: "paid",
    paidFrom: p0Start,
    paidThrough: p1Start,
    activePlanRevisionId: f.plan.id,
  });

  // Replay is idempotent and keeps one receipt.
  await transact((tx) =>
    applyRenewalEvidence(
      tx,
      earlyBill.target,
      { kind: "capture", billing: earlyBill.fact, capture: { ...earlyCap, factKey: id() }, attempt: { reference: earlyRef }, effectiveAt: now },
      policy,
    ),
  );
  expect((await snapshot(f)).receipts).toHaveLength(1);

  // Once the boundary arrives, fresh read (simulating restart) immediately selects the new paid interval.
  await expect
    .poll(async () => (await transact((tx) => tx.readClockTimestamp())).getTime(), { timeout: 3000 })
    .toBeGreaterThanOrEqual(p1Start.getTime());
  const atBoundary = await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId));
  expect(atBoundary).toMatchObject({
    hasAccess: true,
    coverageKind: "paid",
    paidFrom: p1Start,
    paidThrough: p1End,
    activePlanRevisionId: f.plan.id,
  });
  expect((await transact((tx) => readSubscriberPlan(tx, f.owner, f.subscriptionId))).id).toBe(f.plan.id);

  // Unpaid gap before a future paid renewal must NOT grant access during the gap.
  const fGap = await activeFixture({
    paidFrom: new Date(now.getTime() - 2 * 86_400_000),
    paidThrough: new Date(now.getTime() - 36 * 3_600_000),
    trialStart: null,
    trialEnd: null,
  });
  const futureStart = new Date(now.getTime() + 86_400_000);
  const gapBill = await makeBill(fGap, fGap.plan, futureStart, new Date(futureStart.getTime() + 30 * 86_400_000), id(), "paid");
  const gapRef = id();
  await transact((tx) =>
    applyRenewalEvidence(
      tx,
      gapBill.target,
      { kind: "capture", billing: gapBill.fact, capture: captureObs(gapBill, gapRef, now), attempt: { reference: gapRef }, effectiveAt: now },
      policy,
    ),
  );
  const duringGap = await transact((tx) => readSubscriptionLifecycle(tx, fGap.owner, fGap.subscriptionId));
  expect(duringGap).toMatchObject({ hasAccess: false, coverageKind: "none" });
});

test("C01-F2 stale observations persist evidence without overriding newer paid coverage and real current pauses/revocations apply", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const p0Start = new Date(now.getTime() - 86_400_000);
  const p0End = new Date(now.getTime() + 86_400_000);
  const f = await activeFixture({ paidFrom: p0Start, paidThrough: p0End, trialStart: null, trialEnd: null });
  const staleAt = new Date(now.getTime() - 2 * 86_400_000);

  for (const kind of ["paused", "expired", "missing_dates", "action_required", "failed"] as const) {
    const res = await transact((tx) =>
      recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
        kind,
        effectiveAt: staleAt,
        source: "lookup",
        factKey: "stale:" + kind + ":" + id(),
        correlationId: id(),
        destination: policy.destination,
      }),
    );
    expect(res).toMatchObject({ applied: false, state: "active" });
  }
  const life = await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId));
  expect(life).toMatchObject({ state: "active", hasAccess: true, coverageKind: "paid" });
  const s = await snapshot(f);
  // All 5 stale observations are durably audited without emitting false change deliveries.
  expect(s.events).toHaveLength(5);
  expect(s.events.every((e) => (e.facts as Record<string, unknown>).applied === false)).toBe(true);
  expect(s.deliveries.filter((d) => s.events.some((e) => e.fact_key === d.event_key))).toHaveLength(0);

  // Real current pause (effectiveAt >= latestCoverageAt) still suspends access immediately.
  const paused = await transact((tx) =>
    recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
      kind: "paused",
      effectiveAt: now,
      source: "lookup",
      factKey: "real-pause:" + id(),
      correlationId: id(),
    }),
  );
  expect(paused).toMatchObject({ applied: true, state: "paused" });
  expect((await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId))).hasAccess).toBe(false);
});

test("C01-F3 contradictory or future revocation never ends access early and keeps review without resending", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const end = new Date(now.getTime() + 86_400_000);
  const f = await activeFixture({ paidFrom: new Date(now.getTime() - 86_400_000), paidThrough: end, trialStart: null, trialEnd: null });
  let sendCount = 0;

  // period_end request receiving contradictory immediate revocation with future times enters review.
  const cmdKey = id();
  const status = await cancelSubscription(
    db,
    {
      owner: f.owner,
      subscriptionId: f.subscriptionId,
      commandKey: cmdKey,
      correlationId: id(),
      actor: "operator-c01",
      reason: "stop at period end",
      mode: "period_end",
    },
    {
      async send() {
        sendCount++;
      },
      async verify(t) {
        return { kind: "revoked_immediately", accountId: t.accountId, remoteSubscriptionId: t.remoteSubscriptionId, effectiveAt: end, revokedAt: end };
      },
    },
  );
  expect(status).toBe("review");
  expect(sendCount).toBe(1);
  // Replay does not resend.
  expect(
    await cancelSubscription(
      db,
      { owner: f.owner, subscriptionId: f.subscriptionId, commandKey: cmdKey, correlationId: id(), actor: "operator-c01", reason: "replay", mode: "period_end" },
      { async send() { sendCount++; }, async verify() { return null; } },
    ),
  ).toBe("review");
  expect(sendCount).toBe(1);
  expect((await transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId))).hasAccess).toBe(true);

  // Direct future revoked_immediately keeps earned access until revokedAt with zero extra grace.
  const fDirect = await activeFixture({ paidFrom: new Date(now.getTime() - 86_400_000), paidThrough: new Date(now.getTime() + 2 * 86_400_000), trialStart: null, trialEnd: null });
  await transact((tx) =>
    recordSubscriptionLifecycleState(tx, { ...fDirect.owner, subscriptionId: fDirect.subscriptionId }, {
      kind: "revoked_immediately",
      effectiveAt: end,
      revokedAt: end,
      source: "lookup",
      factKey: "future-revoke:" + id(),
      correlationId: id(),
    }),
  );
  const directLife = await transact((tx) => readSubscriptionLifecycle(tx, fDirect.owner, fDirect.subscriptionId));
  expect(directLife).toMatchObject({ state: "active", hasAccess: true, effectiveEnd: end, graceEndsAt: null });

  // Valid current immediate revocation ends access immediately.
  const fNow = await activeFixture({ paidFrom: new Date(now.getTime() - 86_400_000), paidThrough: end, trialStart: null, trialEnd: null });
  const nowRes = await cancelSubscription(
    db,
    { owner: fNow.owner, subscriptionId: fNow.subscriptionId, commandKey: id(), correlationId: id(), actor: "operator-c01", reason: "fraud", mode: "immediate" },
    {
      supportsImmediateCancellation: true,
      async send() {},
      async verify(t) {
        return { kind: "revoked_immediately", accountId: t.accountId, remoteSubscriptionId: t.remoteSubscriptionId, effectiveAt: now, revokedAt: now };
      },
    },
  );
  expect(nowRes).toBe("completed");
  expect((await transact((tx) => readSubscriptionLifecycle(tx, fNow.owner, fNow.subscriptionId))).hasAccess).toBe(false);
});

test("C01-F4 mismatched, stale-generation, wrong-item and wrong-period failures preserve legitimate grace while valid current failure ends it", async () => {
  const now = await transact((tx) => tx.readClockTimestamp());
  const paidEnd = new Date(now.getTime() - 60_000);
  const f = await activeFixture({ paidFrom: new Date(now.getTime() - 86_400_000), paidThrough: paidEnd, trialStart: null, trialEnd: null, remoteItemId: "si_c01_good" });
  const read = () => transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId));
  expect((await read()).inGrace).toBe(true);

  const b = await makeBill(f, f.plan, paidEnd, new Date(now.getTime() + 30 * 86_400_000));
  const refCustomer = id();
  const resCust = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      b.target,
      { kind: "failure", billing: b.fact, attempt: { reference: refCustomer }, failure: { ...failureObs(b, refCustomer), remoteCustomerId: id() }, effectiveAt: now },
      policy,
    ),
  );
  expect(resCust).toMatchObject({ kind: "failure", stale: true, disposition: "quarantined" });
  expect((await read()).inGrace).toBe(true);
  expect((await snapshot(f)).cases.length).toBeGreaterThanOrEqual(1);

  // Wrong reference, wrong item, and stale generation must all leave grace intact.
  const b2 = await makeBill(f, f.plan, paidEnd, new Date(now.getTime() + 30 * 86_400_000));
  const ref2 = id();
  await expect(
    transact((tx) =>
      applyRenewalEvidence(
        tx,
        b2.target,
        { kind: "failure", billing: { ...b2.fact, remoteItemId: "si_wrong" }, attempt: { reference: ref2 }, failure: failureObs(b2, ref2, { remoteItemId: "si_wrong" }), effectiveAt: now },
        policy,
      ),
    ),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  const refRef = id();
  const resRef = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      b2.target,
      { kind: "failure", billing: b2.fact, attempt: { reference: refRef }, failure: failureObs(b2, "wrong_ref_" + id()), effectiveAt: now },
      policy,
    ),
  );
  expect(resRef).toMatchObject({ kind: "failure", stale: true, disposition: "quarantined" });
  const bGen = await makeBill(f, f.plan, paidEnd, new Date(now.getTime() + 30 * 86_400_000));
  const refGen = id();
  const resGen = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      bGen.target,
      { kind: "failure", billing: bGen.fact, attempt: { reference: refGen }, failure: failureObs(bGen, refGen, { generation: "99" }), effectiveAt: now },
      policy,
    ),
  );
  expect(resGen).toMatchObject({ kind: "failure", stale: true, disposition: "ignored" });
  expect((await read()).inGrace).toBe(true);

  // Valid current failure still transitions to past_due and ends grace.
  const bValid = await makeBill(f, f.plan, paidEnd, new Date(now.getTime() + 30 * 86_400_000));
  const refValid = id();
  const resValid = await transact((tx) =>
    applyRenewalEvidence(
      tx,
      bValid.target,
      { kind: "failure", billing: bValid.fact, attempt: { reference: refValid }, failure: failureObs(bValid, refValid), effectiveAt: now },
      policy,
    ),
  );
  expect(resValid).toMatchObject({ kind: "failure", stale: false, disposition: "failed" });
  expect((await read())).toMatchObject({ state: "past_due", inGrace: false, hasAccess: false });
});

test("C01-F5 recovery enforces cooldown under lock, reaches next due subscription, runs local expiry and pending cancels without starvation", async () => {
  const isoSchema = "subscription_c01_f5_" + id().replace(/-/g, "").slice(0, 8);
  await install(h, isoSchema);
  const isoProject = (await h.client.query<{ id: string }>(`select id from ${isoSchema}.projects`)).rows[0]!.id;
  const isoPool = new Pool({ connectionString: h.databaseUrl, max: 6, options: `-c role=${roles.runtime}` });
  const isoDb = createDatabaseClientFromConfig<DatabaseSchema>(
    parseConfig({ environment: "test", deployment: "local", database: isoPool, schema: isoSchema }),
  );
  const isoTx = async <T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> => {
    const r = await runTransaction(isoDb, work);
    if (r.status !== "committed") throw r.error;
    return r.value;
  };
  try {
    const seed = async (days: number, overrides: { nextOffsetMs?: number; paidThroughOffsetMs?: number; cancelAt?: Date } = {}) => {
      const now = await isoTx((tx) => tx.readClockTimestamp());
      const scope = { projectId: isoProject, environment: "test" as const };
      const identity = { externalId: id() };
      const owner = await isoTx((tx) => resolveCustomer(tx, scope, identity, { scope, identity }));
      const binding = { ...scope, accountId: id(), provider: "stripe" as const, merchantRef: id() };
      await insert(h.client, isoSchema, "merchant_provider_accounts", {
        id: binding.accountId,
        project_id: isoProject,
        environment: "test",
        provider: "stripe",
        merchant_ref: binding.merchantRef,
        verified_at: new Date(),
      });
      const plan = await isoTx((tx) =>
        persistPlanRevision(tx, {
          projectId: isoProject,
          environment: "test",
          accountId: binding.accountId,
          providerPlanId: "price_" + id().slice(0, 8),
          planKey: "pro",
          revision: 1,
          amountMinor: 1000n,
          currency: "USD",
          interval: "month",
          productRevision: "v1",
          features: ["read"],
        }),
      );
      const subId = id();
      await insert(h.client, isoSchema, "subscriptions", {
        id: subId,
        project_id: isoProject,
        environment: "test",
        customer_id: owner.customerId,
        account_id: binding.accountId,
        plan_key: plan.planKey,
        plan_revision_id: plan.id,
        remote_id: id(),
        trial_start: new Date(now.getTime() - (days + 7) * 86_400_000),
        trial_end: new Date(now.getTime() - days * 86_400_000),
        paid_from: new Date(now.getTime() - days * 86_400_000),
        paid_through: new Date(now.getTime() + (overrides.paidThroughOffsetMs ?? 86_400_000)),
        cancel_at: overrides.cancelAt ?? null,
        next_reconcile_at: new Date(now.getTime() + (overrides.nextOffsetMs ?? -1000)),
        auto_renew: true,
        state: "active",
      });
      return { owner, subId, binding };
    };

    const first = await seed(30);
    const second = await seed(15);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      await recoverDueSubscriptions(
        isoDb,
        { projectId: isoProject, environment: "test" },
        {
          async lookup(t) {
            seen.push(t.subscriptionId === first.subId ? "A" : t.subscriptionId === second.subId ? "B" : "other");
            return { kind: "rate_limited", retryAfterMs: 60_000 };
          },
        },
        { limit: 1, deadline: Date.now() + 5000 },
      );
    }
    expect(seen).toEqual(["A", "B"]);

    // Direct fresh worker must also respect A's persisted cooldown under lock.
    let directLookups = 0;
    const directRes = await recoverSubscription(
      isoDb,
      first.owner,
      first.subId,
      { async lookup() { directLookups++; return { kind: "unavailable" }; } },
    );
    expect(directRes).toBe("busy");
    expect(directLookups).toBe(0);

    // Local cancellation expiry executes on time even while next_reconcile_at is far in the future.
    const now = await isoTx((tx) => tx.readClockTimestamp());
    const localCancel = await seed(10, { nextOffsetMs: 3_600_000, cancelAt: new Date(now.getTime() - 1000) });
    await recoverDueSubscriptions(
      isoDb,
      { projectId: isoProject, environment: "test" },
      { async lookup() { throw new Error("should not call provider lookup for due local cancel"); } },
      { limit: 5, deadline: Date.now() + 5000 },
    );
    const canceledRow = await isoTx((tx) =>
      tx.db.selectFrom("subscriptions").select("state").where("id", "=", localCancel.subId).executeTakeFirstOrThrow(),
    );
    expect(canceledRow.state).toBe("canceled");

    // Pending cancellation verification runs even while subscription provider lookup is cooling down.
    const cmdId = id();
    await insert(h.client, isoSchema, "idempotency_keys", {
      id: cmdId,
      project_id: isoProject,
      environment: "test",
      owner_scope: first.owner.customerId,
      operation_kind: "subscription.cancel",
      business_key: id(),
      hash_version: 1,
      request_hash: id(),
      resource_id: first.subId,
      state: "pending",
      next_reconcile_at: new Date(now.getTime() - 1000),
      safe_response: JSON.stringify({
        version: 1,
        subscriptionId: first.subId,
        mode: "period_end",
        accountId: first.binding.accountId,
        remoteSubscriptionId: (await isoTx((tx) => tx.db.selectFrom("subscriptions").select("remote_id").where("id", "=", first.subId).executeTakeFirstOrThrow())).remote_id,
        correlationId: id(),
        actor: "operator-c01",
        reason: "pending verify",
        destination: null,
        firstUncertainAt: now.getTime() - 5000,
      }),
    });
    let cancelVerified = 0;
    await recoverDueSubscriptions(
      isoDb,
      { projectId: isoProject, environment: "test" },
      {
        async lookup() { throw new Error("provider lookup is cooling down"); },
        cancellation: {
          async verify(target) {
            cancelVerified++;
            return {
              kind: "scheduled_stop",
              accountId: target.accountId,
              remoteSubscriptionId: target.remoteSubscriptionId,
              cancelAt: new Date(now.getTime() + 86_400_000),
              effectiveAt: now,
            };
          },
        },
      },
      { limit: 5, deadline: Date.now() + 5000 },
    );
    expect(cancelVerified).toBe(1);
    const cmdAfter = await isoTx((tx) =>
      tx.db.selectFrom("idempotency_keys").select("state").where("id", "=", cmdId).executeTakeFirstOrThrow(),
    );
    expect(cmdAfter.state).toBe("completed");
  } finally {
    await isoPool.end();
  }
});

// ---------------------------------------------------------------------------
// Correction 02 permanent paired regression tests
// ---------------------------------------------------------------------------

test.each([true, false])(
  "C02 current pause after early payment applies with futureEffective=%s, survives reread/replay/recovery and resists stale evidence",
  async (future) => {
    const now = await transact((tx) => tx.readClockTimestamp());
    const p0Start = new Date(now.getTime() - 86_400_000);
    const start = new Date(now.getTime() + 86_400_000);
    const p1End = new Date(start.getTime() + 30 * 86_400_000);
    const f = await activeFixture({ paidFrom: p0Start, paidThrough: start, trialStart: null, trialEnd: null });
    const read = () => transact((tx) => readSubscriptionLifecycle(tx, f.owner, f.subscriptionId));
    const b = await makeBill(f, f.plan, start, p1End, id(), "paid");
    const reference = id();
    const earlyEffective = future ? start : now;
    const earlyCap = captureObs(b, reference, now);

    // Record early adjacent renewal with accurate capture, receipt, and effectiveAt.
    const settled = await transact((tx) =>
      applyRenewalEvidence(
        tx,
        b.target,
        { kind: "capture", billing: b.fact, capture: earlyCap, attempt: { reference }, effectiveAt: earlyEffective },
        policy,
      ),
    );
    expect(settled).toMatchObject({ kind: "capture", settlement: { disposition: "fulfilled" } });
    expect((await read())).toMatchObject({ hasAccess: true, coverageKind: "paid", paidFrom: p0Start, paidThrough: start });
    const renewalEvt = (await snapshot(f)).events.find((e) => e.kind === "renewal_paid")!;
    expect((renewalEvt.facts as Record<string, unknown>).effectiveAt).toBe(earlyEffective.toISOString());

    // Real current pause applies regardless of whether the early renewal carried a future effectiveAt.
    const pause = await transact((tx) => tx.readClockTimestamp());
    const pauseKey = "c02-pause:" + id();
    const paused = await transact((tx) =>
      recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
        kind: "paused",
        effectiveAt: pause,
        source: "lookup",
        factKey: pauseKey,
        correlationId: id(),
      }),
    );
    expect(paused).toMatchObject({ applied: true, state: "paused" });
    expect(await read()).toMatchObject({ state: "paused", hasAccess: false, coverageKind: "none" });

    // Stays paused on exact replay, duplicate early renewal delivery, and recovery sweep.
    const replayPause = await transact((tx) =>
      recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
        kind: "paused",
        effectiveAt: pause,
        source: "lookup",
        factKey: pauseKey,
        correlationId: id(),
      }),
    );
    expect(replayPause).toMatchObject({ applied: false, state: "paused" });
    await transact((tx) =>
      applyRenewalEvidence(
        tx,
        b.target,
        { kind: "capture", billing: b.fact, capture: { ...earlyCap, factKey: id() }, attempt: { reference }, effectiveAt: earlyEffective },
        policy,
      ),
    );
    expect((await snapshot(f)).receipts).toHaveLength(1);
    await recoverSubscription(db, f.owner, f.subscriptionId, { async lookup() { return { kind: "none" }; } }, { respectCooldown: false });
    expect(await read()).toMatchObject({ state: "paused", hasAccess: false, coverageKind: "none" });

    // Stale/tied reactivation cannot undo the pause.
    const tied = await transact((tx) =>
      recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
        kind: "reactivated",
        effectiveAt: pause,
        periodStart: p0Start,
        periodEnd: p1End,
        source: "lookup",
        factKey: "c02-tied:" + id(),
        correlationId: id(),
      }),
    );
    expect(tied).toMatchObject({ applied: false, state: "paused" });
    expect(await read()).toMatchObject({ state: "paused", hasAccess: false });

    // A genuinely later reactivation cleanly restores active coverage.
    const reactivateAt = new Date(pause.getTime() + 10);
    await expect
      .poll(async () => (await transact((tx) => tx.readClockTimestamp())).getTime(), { timeout: 2000 })
      .toBeGreaterThanOrEqual(reactivateAt.getTime());
    const reactivated = await transact((tx) =>
      recordSubscriptionLifecycleState(tx, { ...f.owner, subscriptionId: f.subscriptionId }, {
        kind: "reactivated",
        effectiveAt: reactivateAt,
        periodStart: reactivateAt,
        periodEnd: p1End,
        source: "lookup",
        factKey: "c02-react:" + id(),
        correlationId: id(),
      }),
    );
    expect(reactivated).toMatchObject({ applied: true, state: "active" });
    expect(await read()).toMatchObject({ state: "active", hasAccess: true, coverageKind: "paid" });
  },
);
