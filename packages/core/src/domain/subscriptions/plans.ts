import type { Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { parseMinorUnitsString } from "../../foundation/money";
import { encodePgInt8 } from "../../infra/database/codecs";
import type { ProviderPlansTable } from "../../infra/database/schema";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { invalid, type CheckoutTx } from "../checkout/orders";
import type { CustomerRef, CustomerScope } from "../customers";
import { snapshotPlan, type PlanTerms } from "./terms";

export type PlanRevision = ReturnType<typeof snapshotPlan> & {id: string};

/** Revalidate persisted immutable terms before using them for a bill or access calculation. */
export function decodePlan(row: Selectable<ProviderPlansTable>): PlanRevision {
  const doc = row.features;
  if (doc === null || typeof doc !== "object" || Array.isArray(doc) || doc.version !== 1 ||
      Object.keys(doc).length !== 3 || !Array.isArray(doc.features) ||
      !doc.features.every((value): value is string => typeof value === "string") ||
      (typeof doc.productRevision !== "string" && typeof doc.productRevision !== "number")) invalid();
  const plan = snapshotPlan({projectId: row.project_id, environment: row.environment, accountId: row.account_id,
    providerPlanId: row.provider_plan_id, planKey: row.plan_key, revision: row.revision,
    amountMinor: parseMinorUnitsString(row.amount_minor), currency: row.currency, interval: row.billing_interval,
    productRevision: doc.productRevision, features: doc.features});
  if (plan.hash !== row.terms_hash) invalid();
  return {...plan, id: row.id};
}

/**
 * Register server-approved terms after provider plan identity has been verified outside the caller's
 * transaction. Both natural identities are unique; exact retries return the winner, never update it.
 * Conflicting price, features, product revision or identity must be resolved as a new plan revision.
 */
export async function persistPlanRevision(tx: CheckoutTx, input: PlanTerms): Promise<PlanRevision> {
  const plan = snapshotPlan(input);
  const scope = {project_id: plan.projectId, environment: plan.environment, account_id: plan.accountId};
  const account = await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id", "=", scope.project_id).where("environment", "=", scope.environment)
    .where("id", "=", scope.account_id).where("verified_at", "is not", null).executeTakeFirst();
  if (!account) invalid();
  await tx.db.insertInto("provider_plans").values({id: generateUuidV7(), ...scope,
    provider_plan_id: plan.providerPlanId, plan_key: plan.planKey, revision: plan.revision,
    amount_minor: encodePgInt8(plan.amountMinor), currency: plan.currency, billing_interval: plan.interval,
    features: plan.featureDocument, terms_hash: plan.hash}).onConflict(c => c.doNothing()).execute();
  // Read in a new statement after the unique-index wait. Either identity may have been claimed.
  const rows = await tx.db.selectFrom("provider_plans").selectAll()
    .where("project_id", "=", scope.project_id).where("environment", "=", scope.environment)
    .where("account_id", "=", scope.account_id).where(eb => eb.or([
      eb("provider_plan_id", "=", plan.providerPlanId),
      eb.and([eb("plan_key", "=", plan.planKey), eb("revision", "=", plan.revision)])
    ])).execute();
  if (rows.length !== 1 || rows[0]!.terms_hash !== plan.hash) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  const stored = decodePlan(rows[0]!);
  if (stored.hash !== plan.hash) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  return stored;
}

/** Read by exact immutable revision, never by latest price. Caller supplies authorized scope. */
export async function readPlanRevision(tx: CheckoutTx, scope: CustomerScope, accountId: string,
  planKey: string, revisionId: string): Promise<PlanRevision> {
  for (const id of [scope.projectId, accountId, revisionId]) assertUuidV7(id);
  if (scope.environment !== "test" && scope.environment !== "live") invalid();
  const row = await tx.db.selectFrom("provider_plans").selectAll().where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).where("account_id", "=", accountId)
    .where("plan_key", "=", planKey).where("id", "=", revisionId).executeTakeFirst();
  if (!row) invalid();
  return decodePlan(row);
}

/** Effective receipt-backed coverage interval and plan revision at one database instant. */
export interface EffectiveCoverage {
  readonly paidFrom: Date | null;
  readonly paidThrough: Date | null;
  readonly planRevisionId: string;
}

/**
 * Resolves the effective paid interval and approved plan revision at `now` without ever
 * selecting a future early-paid period before its start or bridging unpaid gaps.
 */
export async function resolveEffectiveCoverage(
  tx: CheckoutTx,
  owner: CustomerRef,
  sub: {
    id: string;
    account_id: string | null;
    plan_key: string;
    plan_revision_id: string | null;
    paid_from: Date | null;
    paid_through: Date | null;
    cancel_at?: Date | null;
  },
  now: Date,
): Promise<EffectiveCoverage> {
  if (sub.account_id === null || sub.plan_revision_id === null) invalid();
  const rows = await tx.db
    .selectFrom("billing_occurrences as b")
    .innerJoin("purchase_receipts as r", (join) =>
      join
        .onRef("r.project_id", "=", "b.project_id")
        .onRef("r.environment", "=", "b.environment")
        .onRef("r.order_id", "=", "b.order_id")
        .onRef("r.customer_id", "=", "b.customer_id"),
    )
    .select(["b.period_start", "b.period_end", "b.plan_revision_id"])
    .where("b.project_id", "=", owner.projectId)
    .where("b.environment", "=", owner.environment)
    .where("b.customer_id", "=", owner.customerId)
    .where("b.subscription_id", "=", sub.id)
    .where("b.account_id", "=", sub.account_id)
    .where("b.plan_key", "=", sub.plan_key)
    .where("b.collection_state", "=", "paid")
    .where("b.period_start", "<=", now)
    .orderBy("b.period_end", "desc")
    .orderBy("b.period_start", "desc")
    .execute();

  const started = rows.filter(
    (r) => r.period_start < r.period_end && (sub.cancel_at == null || r.period_start < sub.cancel_at),
  );
  // Active receipt-backed occurrence covering `now` takes authority immediately at its boundary.
  const coveringNow = started.filter((r) => r.period_start <= now && now < r.period_end);
  if (coveringNow.length > 1) invalid();
  if (coveringNow[0]) {
    return {
      paidFrom: coveringNow[0].period_start,
      paidThrough: coveringNow[0].period_end,
      planRevisionId: coveringNow[0].plan_revision_id,
    };
  }

  // Preserve the subscription's currently earned paid interval while `now` is inside it.
  if (sub.paid_from && sub.paid_through && sub.paid_from <= now && now < sub.paid_through) {
    const exact = started.filter(
      (r) =>
        r.period_start.getTime() === sub.paid_from!.getTime() &&
        r.period_end.getTime() === sub.paid_through!.getTime(),
    );
    if (exact.length > 1) invalid();
    return {
      paidFrom: sub.paid_from,
      paidThrough: sub.paid_through,
      planRevisionId: exact[0]?.plan_revision_id ?? sub.plan_revision_id,
    };
  }

  // Past current coverage (grace or gap): advance only to already-started paid occurrences, never future ones.
  const latestStarted = started[0];
  if (latestStarted && (sub.paid_through === null || latestStarted.period_end > sub.paid_through)) {
    return {
      paidFrom: latestStarted.period_start,
      paidThrough: latestStarted.period_end,
      planRevisionId: latestStarted.plan_revision_id,
    };
  }
  if (sub.paid_from && sub.paid_through) {
    const exact = started.filter(
      (r) =>
        r.period_start.getTime() === sub.paid_from!.getTime() &&
        r.period_end.getTime() === sub.paid_through!.getTime(),
    );
    if (exact.length > 1) invalid();
    return {
      paidFrom: sub.paid_from,
      paidThrough: sub.paid_through,
      planRevisionId: exact[0]?.plan_revision_id ?? sub.plan_revision_id,
    };
  }
  return {
    paidFrom: sub.paid_from,
    paidThrough: sub.paid_through,
    planRevisionId: sub.plan_revision_id,
  };
}

/** Resolve a subscriber's own bound plan without modifying trial or coverage history. */
export async function readSubscriberPlan(tx: CheckoutTx, owner: CustomerRef, subscriptionId: string): Promise<PlanRevision> {
  for (const id of [owner.projectId, owner.customerId, subscriptionId]) assertUuidV7(id);
  if (owner.environment !== "test" && owner.environment !== "live") invalid();
  const row = await tx.db
    .selectFrom("subscriptions")
    .select(["id", "account_id", "plan_key", "plan_revision_id", "paid_from", "paid_through", "cancel_at"])
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId)
    .where("id", "=", subscriptionId)
    .executeTakeFirst();
  if (!row || row.account_id === null || row.plan_revision_id === null) invalid();
  const now = await tx.readClockTimestamp();
  const effective = await resolveEffectiveCoverage(tx, owner, row, now);
  return readPlanRevision(tx, owner, row.account_id, row.plan_key, effective.planRevisionId);
}
