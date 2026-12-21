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

/** Resolve a subscriber's own bound plan without modifying trial or coverage history. */
export async function readSubscriberPlan(tx: CheckoutTx, owner: CustomerRef, subscriptionId: string): Promise<PlanRevision> {
  for (const id of [owner.projectId, owner.customerId, subscriptionId]) assertUuidV7(id);
  if (owner.environment !== "test" && owner.environment !== "live") invalid();
  const row = await tx.db.selectFrom("subscriptions").select(["account_id", "plan_key", "plan_revision_id", "paid_from", "paid_through"])
    .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId).where("id", "=", subscriptionId).executeTakeFirst();
  if (!row || row.account_id === null || row.plan_revision_id === null) invalid();
  if (row.paid_from && row.paid_through) {
    // A period-boundary conversion selects the receipt's approved revision without
    // rewriting the subscription's historical provider binding.
    const selected = await tx.db.selectFrom("billing_occurrences as b")
      .innerJoin("purchase_receipts as r", join => join.onRef("r.project_id", "=", "b.project_id")
        .onRef("r.environment", "=", "b.environment").onRef("r.order_id", "=", "b.order_id")
        .onRef("r.customer_id", "=", "b.customer_id"))
      .select("b.plan_revision_id").where("b.project_id", "=", owner.projectId).where("b.environment", "=", owner.environment)
      .where("b.customer_id", "=", owner.customerId).where("b.subscription_id", "=", subscriptionId)
      .where("b.account_id", "=", row.account_id).where("b.plan_key", "=", row.plan_key)
      .where("b.period_start", "=", row.paid_from).where("b.period_end", "=", row.paid_through)
      .where("b.collection_state", "=", "paid").limit(2).execute();
    if (selected.length > 1) invalid();
    if (selected[0]) return readPlanRevision(tx, owner, row.account_id, row.plan_key, selected[0].plan_revision_id);
  }
  return readPlanRevision(tx, owner, row.account_id, row.plan_key, row.plan_revision_id);
}
