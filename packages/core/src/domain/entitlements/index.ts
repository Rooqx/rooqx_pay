import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import { decodePgNumericIntegral } from "../../infra/database/codecs";
import type { DatabaseSchema, JsonValue } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { invalid, type CheckoutTx } from "../checkout/orders";
import { decisionTime, validateScope } from "../credits/ledger";
import type { CustomerRef } from "../customers";
import { evaluateSubscriptionLifecycle, readPlanRevision, resolveEffectiveCoverage } from "../subscriptions";

const FEATURE = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Internal result: unique sorted boolean features and exact spendable credit units. */
export interface EntitlementList {
  readonly features: readonly string[];
  readonly spendableCredits: bigint;
}

function trialFeatures(terms: JsonValue | null, planKey: string): string[] {
  if (!terms || typeof terms !== "object" || Array.isArray(terms) || terms.version !== 1 ||
      (terms.kind !== "cardless" && terms.kind !== "card-first") || terms.planKey !== planKey ||
      !Array.isArray(terms.features) || !terms.features.every((f): f is string => typeof f === "string" && FEATURE.test(f))) invalid();
  return terms.features;
}

async function resolve(tx: CheckoutTx, owner: CustomerRef): Promise<EntitlementList> {
  // This first SELECT acquires the serializable snapshot and its decision instant.
  // Reading the clock after the customer lock waits could apply a new billing period
  // to old subscription state. Each transaction retry must acquire both again.
  const instant = await decisionTime(tx);
  const now = new Date(instant);
  if (!Number.isFinite(now.getTime())) throw new RooqxError("INTERNAL_ERROR");

  const scoped = {project_id: owner.projectId, environment: owner.environment, customer_id: owner.customerId};
  const customer = await tx.db.selectFrom("customers").select("id")
    .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
    .where("id", "=", owner.customerId).forUpdate().executeTakeFirst();
  if (!customer) invalid();

  // The serializable snapshot prevents observing a receipt before its grants or a refund
  // without its corresponding projection. The customer lock also serializes repair scheduling.
  const features = new Set<string>();

  const grants = await tx.db.selectFrom("entitlement_grants as g")
    .innerJoin("purchase_receipts as r", j => j.onRef("r.project_id", "=", "g.project_id")
      .onRef("r.environment", "=", "g.environment").onRef("r.customer_id", "=", "g.customer_id")
      .onRef("r.id", "=", "g.receipt_id").onRef("r.payment_id", "=", "g.payment_id"))
    .innerJoin("payments as p", j => j.onRef("p.project_id", "=", "r.project_id")
      .onRef("p.environment", "=", "r.environment").onRef("p.customer_id", "=", "r.customer_id")
      .onRef("p.id", "=", "r.payment_id"))
    .innerJoin("orders as o", j => j.onRef("o.project_id", "=", "r.project_id")
      .onRef("o.environment", "=", "r.environment").onRef("o.customer_id", "=", "r.customer_id")
      .onRef("o.id", "=", "r.order_id"))
    .select("g.feature_key")
    .where("g.project_id", "=", scoped.project_id).where("g.environment", "=", scoped.environment)
    .where("g.customer_id", "=", scoped.customer_id)
    .where("g.valid_from", "<=", sql<Date>`${instant}::timestamptz`)
    .where(eb => eb.or([eb("g.valid_until", "is", null), eb("g.valid_until", ">", sql<Date>`${instant}::timestamptz`)]))
    .where(eb => eb.or([eb("g.revoked_at", "is", null), eb("g.revoked_at", ">", sql<Date>`${instant}::timestamptz`)]))
    .where("p.status", "=", "succeeded").where("p.captured_at", "<=", sql<Date>`${instant}::timestamptz`)
    .where("r.issued_at", "<=", sql<Date>`${instant}::timestamptz`)
    .where("p.refund_status", "!=", "full").where("p.dispute_status", "!=", "lost")
    .where("o.hold_reason", "is", null).execute();
  // A partial refund or open dispute is not a final loss. Never revoke a different receipt.
  for (const grant of grants) {
    if (!FEATURE.test(grant.feature_key)) invalid();
    features.add(grant.feature_key);
  }

  const subscriptions = await tx.db.selectFrom("subscriptions").selectAll()
    .where("project_id", "=", scoped.project_id).where("environment", "=", scoped.environment)
    .where("customer_id", "=", scoped.customer_id).orderBy("id").execute();
  for (const sub of subscriptions) {
    const bound = sub.account_id !== null && sub.plan_revision_id !== null;
    const effective = bound && (sub.state === "active" || sub.state === "past_due")
      ? await resolveEffectiveCoverage(tx, owner, sub, now) : null;
    const lifecycle = evaluateSubscriptionLifecycle(effective ?
      {...sub, paid_from: effective.paidFrom, paid_through: effective.paidThrough} : sub,
      now, effective?.planRevisionId ?? sub.plan_revision_id);
    // A clean row may only have an ordinary coverage boundary scheduled. Discover
    // missing evidence immediately there, but never let access checks advance a
    // worker's retry or escalation checkpoint (or override its failure category).
    const firstDiscovery = sub.last_error_code === null && sub.renewal_state === null && sub.lease_owner === null;
    if (lifecycle.missingDates && (sub.next_reconcile_at === null || firstDiscovery)) {
      // Keep an earlier overdue timestamp at full database precision. With no
      // checkpoint, use the existing discovery fallback, capped at decision time.
      await tx.db.updateTable("subscriptions").set({
        next_reconcile_at: sql<Date>`least(coalesce(next_reconcile_at,
          case when state = 'trialing' then trial_end else paid_through end, created_at), ${instant}::timestamptz)`,
        ...(sub.last_error_code === null ? { last_error_code: "missing_dates" } : {})
      }).where("id", "=", sub.id).where("project_id", "=", scoped.project_id)
        .where("environment", "=", scoped.environment).where("customer_id", "=", scoped.customer_id).execute();
    }
    if (!lifecycle.hasAccess) continue;
    // Only persisted unknown/pending collection states justify grace. An unrecognized
    // state must not silently become a new entitlement policy.
    if (lifecycle.inGrace && sub.renewal_state !== null && sub.renewal_state !== "pending") continue;
    if (lifecycle.coverageKind === "trial") {
      for (const feature of trialFeatures(sub.trial_terms, sub.plan_key)) features.add(feature);
    } else {
      // Paid and grace features belong to the effective immutable revision, not today's plan.
      if (!sub.account_id || !lifecycle.activePlanRevisionId) invalid();
      const plan = await readPlanRevision(tx, owner, sub.account_id, sub.plan_key, lifecycle.activePlanRevisionId);
      for (const feature of plan.features) features.add(feature);
    }
  }

  // F06: use the same eligibility predicate as credits/ledger.balance at this decision
  // instant. That owner currently exposes only a separately clocked balance operation.
  const credit = await tx.db.selectFrom("credit_buckets")
    .select(sql<string>`coalesce(sum(remaining_units), 0)::text`.as("available"))
    .where("project_id", "=", scoped.project_id).where("environment", "=", scoped.environment)
    .where("customer_id", "=", scoped.customer_id).where("held_at", "is", null)
    .where(eb => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", sql<Date>`${instant}::timestamptz`)]))
    .executeTakeFirstOrThrow();
  return {features: [...features].sort(), spendableCredits: decodePgNumericIntegral(credit.available)};
}

/** Resolve all valid sources for an already authorized customer. Errors deny access; callers must not reuse stale results. */
export async function list(db: DatabaseClient<DatabaseSchema>, owner: CustomerRef): Promise<EntitlementList> {
  const scope = {...owner};
  validateScope(scope);
  const result = await runTransaction(db, {isolationLevel: "serializable"}, tx => resolve(tx, scope));
  if (result.status !== "committed") throw result.error;
  return result.value;
}

/** Check one local feature using the same authoritative union as list; no provider calls or cache. */
export async function check(db: DatabaseClient<DatabaseSchema>, owner: CustomerRef, featureKey: string): Promise<boolean> {
  if (typeof featureKey !== "string" || !FEATURE.test(featureKey)) invalid();
  return (await list(db, owner)).features.includes(featureKey);
}
