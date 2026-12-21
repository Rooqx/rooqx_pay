import type { Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor } from "../../foundation/money";
import type { BillingOccurrencesTable } from "../../infra/database/schema";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { sameBinding, type MerchantBinding } from "../../infra/vault/eligibility";
import { invalid, lockOrder, readRevision, scopeColumns, validateStoredRevision, type CheckoutTx, type OrderScope } from "../checkout/orders";
import { readPlanRevision, readSubscriberPlan, type PlanRevision } from "./plans";
import { assertPeriodBoundaryChange, opaqueIdentity, snapshotPeriod } from "./terms";
import { preparePayment } from "../payments/records";

export type BillingOccurrence = Selectable<BillingOccurrencesTable>;

/** The authorized local target selected by the billing owner, not from webhook metadata alone. */
export interface BillingTarget extends OrderScope {
  subscriptionId: string;
  revisionId: string;
  planRevisionId: string;
  /** A different revision is admitted only for explicit period-boundary change review. */
  changePolicy?: "period_boundary";
}

/**
 * A normalized invoice from authoritative provider verification. The verifier must bind all IDs
 * to the same original merchant, customer, subscription and bill; a notification is not proof.
 * Paid invoice status does not establish a captured payment (e.g. provider credit or a trial).
 */
export interface VerifiedBillingFact {
  source: "lookup" | "reconciliation" | "review";
  binding: MerchantBinding;
  customerId: string;
  orderId: string;
  revisionId: string;
  remoteCustomerId: string;
  remoteSubscriptionId: string;
  /** Recurring item verified on the provider invoice when converting a native trial. */
  remoteItemId?: string;
  providerPlanId: string;
  invoiceRef: string;
  amountMinor: bigint;
  currency: string;
  periodStart: Date;
  periodEnd: Date;
  collection: "pending" | "failed" | "paid";
}

function conflict(): never { throw new RooqxError("IDEMPOTENCY_CONFLICT"); }

export function snapshotBillingInput(input: BillingTarget, observed: VerifiedBillingFact) {
  const target = {...input};
  const fact = {...observed, binding: {...observed.binding}};
  const period = snapshotPeriod(fact.periodStart, fact.periodEnd);
  for (const id of [target.projectId, target.customerId, target.orderId, target.subscriptionId,
    target.revisionId, target.planRevisionId, fact.binding.accountId]) assertUuidV7(id);
  for (const id of [fact.remoteCustomerId, fact.remoteSubscriptionId, fact.providerPlanId,
    fact.invoiceRef, fact.binding.merchantRef]) opaqueIdentity(id);
  if (fact.remoteItemId !== undefined) opaqueIdentity(fact.remoteItemId);
  assertPositivePrincipalMinor(fact.amountMinor);
  if (!["lookup", "reconciliation", "review"].includes(fact.source) ||
      !["pending", "failed", "paid"].includes(fact.collection) ||
      target.projectId !== fact.binding.projectId || target.environment !== fact.binding.environment ||
      target.customerId !== fact.customerId || target.orderId !== fact.orderId || target.revisionId !== fact.revisionId) invalid();
  if (target.changePolicy !== undefined) assertPeriodBoundaryChange(target.changePolicy);
  return {target, fact: {...fact, periodStart: period.start, periodEnd: period.end}};
}

/** Verify that a frozen order revision exactly matches its immutable subscription plan. */
export function requireMatchingTerms(plan: PlanRevision, revision: Awaited<ReturnType<typeof readRevision>>) {
  const terms = validateStoredRevision(revision);
  if (revision.mode !== "subscription" || revision.amount_minor !== plan.amountMinor.toString() ||
      revision.currency !== plan.currency || terms.planKey !== plan.planKey || terms.planRevisionId !== plan.id ||
      terms.planRevision !== plan.revision || terms.productRevision !== plan.productRevision || terms.billingInterval !== plan.interval ||
      !Array.isArray(terms.features) || JSON.stringify([...terms.features].sort()) !== JSON.stringify(plan.features) ||
      (terms.planId !== undefined && terms.planId !== plan.providerPlanId)) invalid();
}

export function occurrenceMatches(row: BillingOccurrence, target: BillingTarget, fact: VerifiedBillingFact) {
  return row.customer_id === target.customerId && row.order_id === target.orderId && row.revision_id === target.revisionId &&
    row.account_id === fact.binding.accountId && row.subscription_id === target.subscriptionId &&
    row.plan_revision_id === target.planRevisionId && row.invoice_ref === fact.invoiceRef &&
    row.period_start.getTime() === fact.periodStart.getTime() && row.period_end.getTime() === fact.periodEnd.getTime();
}

/**
 * Bind one immutable bill to its original trusted order. Caller owns the transaction, commits before
 * acknowledging evidence, and supplies no provider I/O. Customer then order locks serialize related
 * writers; scoped unique indexes arbitrate invoice/order reuse across different customers.
 * A changed revision is never selected here: verified money for a proposed change stays in review.
 */
export async function bindBillingOccurrence(tx: CheckoutTx, input: BillingTarget,
  observed: VerifiedBillingFact): Promise<BillingOccurrence> {
  const {target, fact} = snapshotBillingInput(input, observed);
  await lockOrder(tx, target);
  const {plan, accountId} = await verifyBillingOrder(tx, target, fact);
  const sub = await tx.db.selectFrom("subscriptions").selectAll().where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment).where("customer_id", "=", target.customerId)
    .where("id", "=", target.subscriptionId).where("account_id", "=", accountId).executeTakeFirst();
  if (!sub || sub.plan_key !== plan.planKey || sub.remote_id !== fact.remoteSubscriptionId ||
      sub.plan_revision_id === null) invalid();
  // Compare against the active paid revision (grandfathered after a conversion upgrade),
  // not the historical provider binding, so legitimate renewals stay on approved terms.
  const active = await readSubscriberPlan(tx, target, sub.id);
  const changed = active.id !== plan.id;
  if (changed) {
    if (target.changePolicy !== "period_boundary") invalid();
    if (plan.revision <= active.revision) invalid();
  }
  return storeBillingOccurrence(tx, target, fact, plan.planKey, changed);
}

/** Validate account, linked customer and immutable order/plan independently of subscription binding. */
export async function verifyBillingOrder(tx: CheckoutTx, target: BillingTarget, fact: VerifiedBillingFact) {
  const revision = await readRevision(tx, target, target.revisionId);
  const account = await tx.db.selectFrom("merchant_provider_accounts").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("id", "=", fact.binding.accountId).executeTakeFirst();
  if (!account || account.verified_at === null || !sameBinding(fact.binding, {projectId: account.project_id,
    environment: account.environment, accountId: account.id, provider: account.provider, merchantRef: account.merchant_ref})) invalid();
  const link = await tx.db.selectFrom("customer_provider_links").select("remote_id")
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("account_id", "=", account.id).executeTakeFirst();
  if (!link || link.remote_id !== fact.remoteCustomerId) invalid();
  const terms = validateStoredRevision(revision);
  if (typeof terms.planKey !== "string") invalid();
  const plan = await readPlanRevision(tx, target, account.id, terms.planKey, target.planRevisionId);
  requireMatchingTerms(plan, revision);
  if (plan.providerPlanId !== fact.providerPlanId || plan.amountMinor !== fact.amountMinor || plan.currency !== fact.currency) invalid();
  return {plan, accountId: account.id, revision};
}

/** Store a verified bill after its caller has authorized attachment to the account and slot. */
export async function storeBillingOccurrence(tx: CheckoutTx, target: BillingTarget, fact: VerifiedBillingFact,
  planKey: string, changed: boolean): Promise<BillingOccurrence> {
  const accountId = fact.binding.accountId;
  const initial = changed ? "review" : fact.collection === "paid" ? "awaiting_capture" : fact.collection;
  await tx.db.insertInto("billing_occurrences").values({id: generateUuidV7(), ...scopeColumns(target),
    order_id: target.orderId, revision_id: target.revisionId, account_id: accountId, subscription_id: target.subscriptionId,
    plan_key: planKey, plan_revision_id: target.planRevisionId, invoice_ref: fact.invoiceRef,
    period_start: fact.periodStart, period_end: fact.periodEnd, collection_state: initial}).onConflict(c => c.doNothing()).execute();
  const rows = await tx.db.selectFrom("billing_occurrences").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where(eb => eb.or([eb("order_id", "=", target.orderId), eb.and([
      eb("account_id", "=", accountId), eb("invoice_ref", "=", fact.invoiceRef)
    ])])).execute();
  if (rows.length !== 1 || !occurrenceMatches(rows[0]!, target, fact)) conflict();
  const row = rows[0]!;
  if (!["pending", "failed", "awaiting_capture", "paid", "review"].includes(row.collection_state)) invalid();
  // A stale failure is not evidence that money already confirmed (or awaiting its capture) vanished.
  const next = row.collection_state === "review" || row.collection_state === "paid" ? row.collection_state :
    changed ? "review" : row.collection_state === "awaiting_capture" || fact.collection === "paid" ? "awaiting_capture" :
    row.collection_state === "failed" || fact.collection === "failed" ? "failed" : "pending";
  if (next === row.collection_state) return row;
  return tx.db.updateTable("billing_occurrences").set({collection_state: next}).where("id", "=", row.id)
    .returningAll().executeTakeFirstOrThrow();
}

/**
 * Associate an already verified collection attempt with its bill. This records a candidate, not
 * a capture or a dispatch authorization. References must identify the real provider attempt, not
 * the invoice. Optional session must be the original local checkout; never fabricate one.
 * Call in the same caller-owned transaction as bill binding, before settlement takes later locks.
 */
export async function bindBillingAttempt(tx: CheckoutTx, input: BillingTarget, observed: VerifiedBillingFact,
  evidence: {reference: string; sessionId?: string}): Promise<string> {
  const target = {...input}, attempt = {...evidence};
  const bill = await bindBillingOccurrence(tx, target, observed);
  return prepareBillingAttempt(tx, target, bill, attempt);
}

/** Prepare a candidate on a verified bill, before acquiring later financial locks. */
export async function prepareBillingAttempt(tx: CheckoutTx, target: BillingTarget, bill: BillingOccurrence,
  {reference, sessionId}: {reference: string; sessionId?: string}): Promise<string> {
  opaqueIdentity(reference);
  if (sessionId !== undefined) assertUuidV7(sessionId);
  if (sessionId !== undefined) {
    const session = await tx.db.selectFrom("checkout_sessions").select("id")
      .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
      .where("customer_id", "=", target.customerId).where("order_id", "=", target.orderId)
      .where("revision_id", "=", target.revisionId).where("id", "=", sessionId).executeTakeFirst();
    if (!session) invalid();
  }
  const revision = await readRevision(tx, target, bill.revision_id);
  const inserted = await tx.db.insertInto("provider_transactions").values({id: generateUuidV7(), ...scopeColumns(target),
    order_id: bill.order_id, revision_id: bill.revision_id, account_id: bill.account_id,
    occurrence_id: bill.id, session_id: sessionId ?? null, plan_key: bill.plan_key, plan_revision_id: bill.plan_revision_id,
    reference, request_hash: revision.terms_hash, state: "uncertain"}).onConflict(c => c.doNothing())
    .returningAll().executeTakeFirst();
  if (inserted) {
    await preparePayment(tx, target, inserted, revision.amount_minor, revision.currency);
    return inserted.id;
  }
  const existing = await tx.db.selectFrom("provider_transactions").selectAll().where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment).where("account_id", "=", bill.account_id)
    .where("reference", "=", reference).executeTakeFirst();
  if (!existing || existing.occurrence_id !== bill.id || existing.session_id !== (sessionId ?? null) ||
      existing.customer_id !== bill.customer_id || existing.order_id !== bill.order_id || existing.revision_id !== bill.revision_id ||
      existing.plan_key !== bill.plan_key || existing.plan_revision_id !== bill.plan_revision_id || existing.request_hash !== revision.terms_hash) conflict();
  return existing.id;
}
