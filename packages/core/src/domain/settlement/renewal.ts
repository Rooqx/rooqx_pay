import type { Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { SubscriptionsTable } from "../../infra/database/schema";
import { assertUuidV7 } from "../../infra/database/uuid";
import { sameBinding } from "../../infra/vault/eligibility";
import { invalid, lockCheckout, lockOrder, snapshotDate, type CheckoutTx } from "../checkout/orders";
import { readSubscriberPlan } from "../subscriptions/plans";
import { resolveExpectedItemId } from "../subscriptions/trials";
import { opaqueIdentity } from "../subscriptions/terms";
import { prepareBillingAttempt, snapshotBillingInput, storeBillingOccurrence, verifyBillingOrder,
  type BillingTarget, type VerifiedBillingFact } from "../subscriptions/billing";
import { recordTrialEvent } from "../subscriptions/trial-records";
import type { ObservationTarget, OccurrenceObservationTarget, SettlementPolicy, VerifiedObservation } from "./types";

type Capture = Extract<VerifiedObservation, { kind: "capture" }>;
type Subscription = Selectable<SubscriptionsTable>;

/** Local effect identity for adopting an ordinary capture placeholder as verified renewal coverage. */
export const RENEWAL_ADOPTION_PREFIX = "renewal-adoption:";

/** Verified renewal evidence from an authoritative provider lookup or reconciliation. */
export interface RenewalSettlementEvidence {
  billing: VerifiedBillingFact;
  capture: Capture;
  attempt: { reference: string; sessionId?: string };
  /** Recurring item IDs observed on the provider subscription; more than one fails closed. */
  itemIds?: readonly string[];
  /** Effective instant from provider evidence; defaults to capture time when omitted. */
  effectiveAt?: Date;
}

/** Validated renewal context carried through canonical settlement into atomic activation. */
export interface RenewalSettlement {
  target: BillingTarget;
  bill: VerifiedBillingFact;
  occurrenceId: string | null;
  bindingMatches: boolean;
  subscription: Subscription;
  activePlanId: string;
  overlapsOtherBill: boolean;
  effectiveAt: Date;
}

/**
 * Checks whether a verified renewal capture may advance coverage on a locked subscription.
 * Adjacent and reverse-order non-overlapping periods are eligible; cancelled, revoked,
 * paused, or overlapping periods leave the capture intact in durable review.
 */
export function renewalCanActivate(
  sub: Subscription,
  bill: VerifiedBillingFact,
  capturedAt: Date,
  now: Date,
): boolean {
  if (sub.state !== "active" && sub.state !== "past_due") return false;
  if (sub.revoked_at !== null) return false;
  if (sub.cancel_at !== null && bill.periodEnd > sub.cancel_at) return false;
  if (bill.periodStart >= bill.periodEnd || capturedAt > now) return false;
  if (sub.paid_from !== null && sub.paid_through !== null) {
    // Reject only overlapping intervals; adjacent (end == start) and earlier gaps stay eligible.
    if (bill.periodStart < sub.paid_through && bill.periodEnd > sub.paid_from) return false;
  }
  return true;
}

export function renewalSettlementIdentity(renewal: RenewalSettlement) {
  const { target, bill, occurrenceId } = renewal;
  return {
    subscriptionId: target.subscriptionId,
    planRevisionId: target.planRevisionId,
    invoiceRef: bill.invoiceRef,
    remoteSubscriptionId: bill.remoteSubscriptionId,
    providerPlanId: bill.providerPlanId,
    remoteItemId: bill.remoteItemId ?? null,
    periodStart: bill.periodStart.toISOString(),
    periodEnd: bill.periodEnd.toISOString(),
    occurrenceId,
  };
}

/** Returns a recorded explicit renewal adoption without rewriting the earlier provider fact. */
export async function readRenewalAdoption(
  tx: CheckoutTx,
  payment: { id: string; project_id: string; environment: "test" | "live"; account_id: string },
  renewal: RenewalSettlement,
) {
  const event = await tx.db
    .selectFrom("payment_events")
    .select("facts")
    .where("project_id", "=", payment.project_id)
    .where("environment", "=", payment.environment)
    .where("account_id", "=", payment.account_id)
    .where("payment_id", "=", payment.id)
    .where("fact_key", "=", RENEWAL_ADOPTION_PREFIX + payment.id)
    .executeTakeFirst();
  if (!event) return undefined;
  const data = event.facts as unknown as {
    renewal: ReturnType<typeof renewalSettlementIdentity>;
    result: { disposition: "fulfilled" | "surplus" | "quarantined" | "failed" | "ignored"; paymentId: string; receiptId: string | null; caseId: string | null };
  };
  if (
    Object.entries(renewalSettlementIdentity(renewal)).some(
      ([key, value]) => data.renewal[key as keyof typeof data.renewal] !== value,
    )
  ) {
    throw new RooqxError("IDEMPOTENCY_CONFLICT");
  }
  return data.result;
}

/**
 * Validates an authorized renewal bill, grandfathered active revision, recurring item binding,
 * and cross-account boundaries before entering canonical settlement.
 * Unconverted trials are rejected so first collection always flows through Task 026.
 */
export async function prepareRenewalSettlement(
  tx: CheckoutTx,
  input: BillingTarget,
  supplied: RenewalSettlementEvidence,
) {
  const { target, fact: bill } = snapshotBillingInput(input, supplied.billing);
  const capture = {
    ...supplied.capture,
    binding: { ...supplied.capture.binding },
    capturedAt: snapshotDate(supplied.capture.capturedAt),
  };
  const effectiveAt = supplied.effectiveAt ? snapshotDate(supplied.effectiveAt) : capture.capturedAt;
  const { reference, sessionId } = supplied.attempt;
  opaqueIdentity(reference);
  if (
    capture.kind !== "capture" ||
    capture.source === "webhook" ||
    capture.reference !== reference ||
    capture.mode !== "subscription" ||
    !sameBinding(capture.binding, bill.binding) ||
    capture.revisionId !== target.revisionId ||
    capture.customerId !== target.customerId ||
    capture.remoteCustomerId !== bill.remoteCustomerId
  ) {
    invalid();
  }
  if (sessionId !== undefined) assertUuidV7(sessionId);

  const order = await lockOrder(tx, target);
  void order;
  const session = sessionId === undefined ? null : (await lockCheckout(tx, { ...target, sessionId })).session;
  if (session && session.revision_id !== target.revisionId) invalid();

  const { plan, accountId, revision } = await verifyBillingOrder(tx, target, bill);
  const subscription = await tx.db
    .selectFrom("subscriptions")
    .selectAll()
    .where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId)
    .where("id", "=", target.subscriptionId)
    .executeTakeFirst();
  if (!subscription || subscription.plan_key !== plan.planKey || !subscription.account_id || !subscription.plan_revision_id) {
    invalid();
  }
  // Unconverted trials must route through recoverTrialFirstCollection to preserve trial claims.
  if (subscription.state === "trialing" && subscription.paid_from === null && subscription.paid_through === null) {
    invalid();
  }

  const sameAccount = subscription.account_id === accountId;
  // Cross-account sessionless renewals cannot attach to the original subscription's account FK.
  if (!sameAccount && sessionId === undefined) invalid();

  const activePlan = await readSubscriberPlan(tx, target, subscription.id);
  const revisionChanged = plan.id !== activePlan.id;
  if (sameAccount && revisionChanged) {
    // Reject downgrades and unapproved mid-cycle substitutions before binding.
    if (target.changePolicy !== "period_boundary" || plan.revision <= activePlan.revision) invalid();
  }

  const candidate = await tx.db
    .selectFrom("provider_transactions")
    .selectAll()
    .where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment)
    .where("account_id", "=", accountId)
    .where("reference", "=", reference)
    .executeTakeFirst();
  if (
    candidate &&
    (candidate.customer_id !== target.customerId ||
      candidate.order_id !== target.orderId ||
      candidate.revision_id !== target.revisionId ||
      candidate.session_id !== (sessionId ?? null) ||
      candidate.request_hash !== revision.terms_hash)
  ) {
    throw new RooqxError("IDEMPOTENCY_CONFLICT");
  }

  // Verify recurring item identity and reject ambiguous multi-item Stripe subscriptions.
  const expectedItemId = sameAccount ? await resolveExpectedItemId(tx, subscription) : undefined;
  const itemIdsValid =
    supplied.itemIds === undefined ||
    (supplied.itemIds.length === 1 &&
      (expectedItemId === undefined || supplied.itemIds[0] === expectedItemId) &&
      (bill.remoteItemId === undefined || supplied.itemIds[0] === bill.remoteItemId) &&
      (capture.remoteItemId === undefined || supplied.itemIds[0] === capture.remoteItemId));
  const itemMatches =
    itemIdsValid &&
    (expectedItemId === undefined ||
      ((bill.remoteItemId === undefined || bill.remoteItemId === expectedItemId) &&
        (capture.remoteItemId === undefined || capture.remoteItemId === expectedItemId))) &&
    (bill.remoteItemId === undefined || capture.remoteItemId === undefined || bill.remoteItemId === capture.remoteItemId);

  const overlappingBills = await tx.db
    .selectFrom("billing_occurrences")
    .select("id")
    .where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId)
    .where("plan_key", "=", plan.planKey)
    .where("order_id", "!=", target.orderId)
    .where("collection_state", "in", ["paid", "review"])
    .where("period_start", "<", bill.periodEnd)
    .where("period_end", ">", bill.periodStart)
    .execute();
  const overlapsOtherBill = overlappingBills.length > 0;

  const bindingMatches =
    sameAccount &&
    !revisionChanged &&
    subscription.remote_id === bill.remoteSubscriptionId &&
    itemMatches &&
    !overlapsOtherBill;

  const occurrence = sameAccount
    ? await storeBillingOccurrence(tx, target, bill, plan.planKey, !bindingMatches)
    : null;

  const renewal: RenewalSettlement = {
    target,
    bill,
    occurrenceId: occurrence?.id ?? null,
    bindingMatches,
    subscription,
    activePlanId: activePlan.id,
    overlapsOtherBill,
    effectiveAt,
  };

  let route: ObservationTarget | OccurrenceObservationTarget;
  if (sessionId !== undefined && candidate && candidate.occurrence_id === null) {
    route = { ...target, sessionId, attemptId: candidate.id };
  } else {
    if (!occurrence || (candidate && candidate.occurrence_id !== occurrence.id)) invalid();
    const attemptId = await prepareBillingAttempt(tx, target, occurrence, {
      reference,
      ...(sessionId ? { sessionId } : {}),
    });
    route =
      sessionId === undefined
        ? { ...target, occurrenceId: occurrence.id, attemptId }
        : { ...target, sessionId, attemptId };
  }

  return { route, capture, renewal };
}

/**
 * Atomically records a verified renewal after winning the receipt insert.
 * Reverse-order earlier bills mark their occurrence paid without regressing paid_from/paid_through.
 * Acquires the subscription lock strictly after payment/attempt/case locks (RFC-001 F08).
 */
export async function activateRenewal(
  tx: CheckoutTx,
  renewal: RenewalSettlement,
  receiptId: string,
  capture: Capture,
  policy: SettlementPolicy,
  now: Date,
  resolvedCaseId?: string,
) {
  const { target, bill, occurrenceId, effectiveAt } = renewal;
  if (!occurrenceId) invalid();
  const lockedSub = await tx.db
    .selectFrom("subscriptions")
    .selectAll()
    .where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId)
    .where("id", "=", target.subscriptionId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (!renewalCanActivate(lockedSub, bill, capture.capturedAt, now)) invalid();

  // Only promote the subscription's active window once the paid period has actually started.
  // Early/advance payments stay paid on their occurrence and wake local promotion at period_start
  // without interrupting the currently earned interval or applying future features early.
  const isEarly = bill.periodStart.getTime() > now.getTime();
  const advancesWindow =
    !isEarly &&
    (lockedSub.paid_through === null || bill.periodEnd.getTime() > lockedSub.paid_through.getTime());
  if (advancesWindow) {
    const nextCheck = lockedSub.cancel_at ?? bill.periodEnd;
    await tx.db
      .updateTable("subscriptions")
      .set({
        state: "active",
        paid_from: bill.periodStart,
        paid_through: bill.periodEnd,
        renewal_state: null,
        next_reconcile_at: nextCheck,
        last_error_code: null,
      })
      .where("id", "=", lockedSub.id)
      .execute();
  } else if (isEarly) {
    const candidates = [
      lockedSub.next_reconcile_at,
      lockedSub.paid_through,
      bill.periodStart,
      lockedSub.cancel_at,
    ].filter((d): d is Date => d !== null);
    const earliest = new Date(Math.min(...candidates.map((d) => d.getTime())));
    await tx.db
      .updateTable("subscriptions")
      .set({ next_reconcile_at: earliest })
      .where("id", "=", lockedSub.id)
      .execute();
  }
  await tx.db
    .updateTable("billing_occurrences")
    .set({ collection_state: "paid" })
    .where("id", "=", occurrenceId)
    .execute();

  const identity = renewalSettlementIdentity(renewal);
  await recordTrialEvent(tx, target, lockedSub.id, {
    key: "renewal:paid:" + occurrenceId,
    kind: "renewal_paid",
    at: now,
    correlationId: capture.correlationId,
    source: "lookup",
    destination: policy.destination,
    facts: {
      ...identity,
      receiptId,
      resolvedCaseId: resolvedCaseId ?? null,
      effectiveAt: effectiveAt.toISOString(),
      advancedCoverage: advancesWindow,
      early: isEarly,
    },
    deliveryFacts: {
      planRevisionId: target.planRevisionId,
      occurrenceId,
      receiptId,
      ...(resolvedCaseId ? { resolvedCaseId } : {}),
      periodStart: identity.periodStart,
      periodEnd: identity.periodEnd,
      effectiveAt: effectiveAt.toISOString(),
      advancedCoverage: advancesWindow,
      early: isEarly,
    },
  });
}
