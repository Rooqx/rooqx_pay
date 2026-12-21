import type { CanonicalMoney } from "../../foundation/money";
import type { BillingFact } from "../../infra/providers/contract";
import { invalid, lockOrder, snapshotDate, type CheckoutTx } from "../checkout/orders";
import { settleRenewalPayment, type SettlementPolicy, type VerifiedObservation } from "../settlement";
import { bindBillingAttempt, bindBillingOccurrence, snapshotBillingInput, type BillingTarget, type VerifiedBillingFact } from "./billing";
import { resolveEffectiveCoverage } from "./plans";
import { resolveExpectedItemId } from "./trials";
import { settleBillingAttempt } from "./settle-bill";
import { recoverTrialFirstCollection } from "./trial-collection";
import { recordTrialEvent } from "./trial-records";
import { opaqueIdentity } from "./terms";

/** Verified renewal evidence: capture, failure, or invoice-only pending update. */
export type RenewalEvidence =
  | {
      kind: "capture";
      billing: VerifiedBillingFact;
      capture: Extract<VerifiedObservation, { kind: "capture" }>;
      attempt: { reference: string; sessionId?: string };
      itemIds?: readonly string[];
      effectiveAt?: Date;
    }
  | {
      kind: "failure";
      billing: VerifiedBillingFact;
      attempt?: { reference: string; sessionId?: string };
      failure?: Extract<VerifiedObservation, { kind: "failure" }>;
      effectiveAt: Date;
    }
  | {
      kind: "invoice";
      billing: VerifiedBillingFact;
      effectiveAt: Date;
    };

/**
 * Applies authoritative renewal evidence for one authorized subscription bill.
 * Unconverted trials are routed through Task 026's `recoverTrialFirstCollection`.
 * Stale failure evidence from an earlier period is recorded without demoting newer paid coverage.
 */
export async function applyRenewalEvidence(
  tx: CheckoutTx,
  input: BillingTarget,
  evidence: RenewalEvidence,
  policy: SettlementPolicy,
) {
  const target = { ...input };
  await lockOrder(tx, target);
  const sub = await tx.db
    .selectFrom("subscriptions")
    .selectAll()
    .where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId)
    .where("id", "=", target.subscriptionId)
    .executeTakeFirst();
  if (!sub) invalid();

  // First collection after a trial always stays on the reviewed conversion path.
  if (sub.state === "trialing" && sub.paid_from === null && sub.paid_through === null) {
    if (evidence.kind === "capture") {
      return recoverTrialFirstCollection(
        tx,
        target,
        { billing: evidence.billing, capture: evidence.capture, attempt: evidence.attempt },
        policy,
      );
    }
    return recoverTrialFirstCollection(tx, target, { billing: evidence.billing }, policy);
  }

  if (evidence.kind === "capture") {
    return {
      kind: "capture" as const,
      ...(await settleRenewalPayment(
        tx,
        target,
        {
          billing: evidence.billing,
          capture: evidence.capture,
          attempt: evidence.attempt,
          ...(evidence.itemIds !== undefined ? { itemIds: evidence.itemIds } : {}),
          ...(evidence.effectiveAt !== undefined ? { effectiveAt: evidence.effectiveAt } : {}),
        },
        policy,
      )),
    };
  }

  const effectiveAt = snapshotDate(evidence.effectiveAt);
  if (evidence.kind === "invoice") {
    const bill = await bindBillingOccurrence(tx, target, evidence.billing);
    const now = await tx.readClockTimestamp();
    if (
      sub.state === "active" &&
      sub.paid_through !== null &&
      now >= sub.paid_through &&
      sub.renewal_state === null &&
      bill.collection_state === "pending"
    ) {
      await tx.db
        .updateTable("subscriptions")
        .set({ renewal_state: "pending" })
        .where("id", "=", sub.id)
        .execute();
    }
    return { kind: "invoice" as const, bill };
  }

  // Verified renewal failure: validate binding/source/item identity before touching any bill or subscription.
  const { fact: billingFact } = snapshotBillingInput(target, evidence.billing);
  if (sub.account_id === null || sub.remote_id === null) invalid();
  if (billingFact.binding.accountId !== sub.account_id || billingFact.remoteSubscriptionId !== sub.remote_id) invalid();
  if (evidence.failure !== undefined && evidence.attempt === undefined) invalid();
  if (evidence.failure !== undefined) {
    if (evidence.failure.kind !== "failure" || evidence.failure.source === "webhook") invalid();
  } else if (billingFact.source === "webhook" as string) {
    invalid();
  }

  const expectedItemId = await resolveExpectedItemId(tx, sub);
  if (expectedItemId !== undefined) {
    if (billingFact.remoteItemId !== undefined && billingFact.remoteItemId !== expectedItemId) invalid();
    if (evidence.failure?.remoteItemId !== undefined && evidence.failure.remoteItemId !== expectedItemId) invalid();
  }
  if (
    billingFact.remoteItemId !== undefined &&
    evidence.failure?.remoteItemId !== undefined &&
    billingFact.remoteItemId !== evidence.failure.remoteItemId
  ) {
    invalid();
  }

  let billId: string;
  if (evidence.attempt && evidence.failure) {
    // Bind as pending until settlement confirms this failure belongs to the active authorized attempt.
    const pendingFact: VerifiedBillingFact = { ...billingFact, collection: "pending" };
    const attemptId = await bindBillingAttempt(tx, target, pendingFact, evidence.attempt);
    const settled = await settleBillingAttempt(tx, target, attemptId, evidence.failure, policy);
    const row = await tx.db
      .selectFrom("billing_occurrences")
      .select("id")
      .where("project_id", "=", target.projectId)
      .where("environment", "=", target.environment)
      .where("order_id", "=", target.orderId)
      .executeTakeFirstOrThrow();
    billId = row.id;

    // Quarantined, ignored (e.g. stale generation), fulfilled, or surplus results must never
    // demote a legitimate subscription or end its grace window; audit cases remain preserved.
    if (settled.settlement.disposition !== "failed") {
      return {
        kind: "failure" as const,
        occurrenceId: billId,
        stale: true,
        disposition: settled.settlement.disposition,
        caseId: settled.settlement.caseId,
      };
    }

    await tx.db
      .updateTable("billing_occurrences")
      .set({ collection_state: "failed" })
      .where("id", "=", billId)
      .where("collection_state", "=", "pending")
      .execute();
  } else {
    const preNow = await tx.readClockTimestamp();
    const preEff = await resolveEffectiveCoverage(tx, target, sub, preNow);
    const overlapping = await tx.db
      .selectFrom("billing_occurrences")
      .select("id")
      .where("project_id", "=", target.projectId)
      .where("environment", "=", target.environment)
      .where("subscription_id", "=", sub.id)
      .where("order_id", "!=", target.orderId)
      .where("collection_state", "=", "paid")
      .where("period_start", "<", billingFact.periodEnd)
      .where("period_end", ">", billingFact.periodStart)
      .executeTakeFirst();
    const canBindFailed =
      sub.state !== "canceled" &&
      sub.state !== "expired" &&
      sub.state !== "paused" &&
      !overlapping &&
      (preEff.paidThrough === null ||
        (billingFact.periodStart.getTime() >= preEff.paidThrough.getTime() &&
          billingFact.periodEnd.getTime() > preEff.paidThrough.getTime()));
    const fact: VerifiedBillingFact = { ...billingFact, collection: canBindFailed ? "failed" : "pending" };
    billId = (await bindBillingOccurrence(tx, target, fact)).id;
  }

  const lockedSub = await tx.db
    .selectFrom("subscriptions")
    .selectAll()
    .where("id", "=", sub.id)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const now = await tx.readClockTimestamp();
  const eff = await resolveEffectiveCoverage(tx, target, lockedSub, now);
  const overlappingPaid = await tx.db
    .selectFrom("billing_occurrences")
    .select("id")
    .where("project_id", "=", target.projectId)
    .where("environment", "=", target.environment)
    .where("subscription_id", "=", lockedSub.id)
    .where("order_id", "!=", target.orderId)
    .where("collection_state", "=", "paid")
    .where("period_start", "<", billingFact.periodEnd)
    .where("period_end", ">", billingFact.periodStart)
    .executeTakeFirst();

  // Only a current, non-overlapping failure past the effective paid boundary may transition to past_due.
  const periodValidForDemotion =
    lockedSub.state !== "canceled" &&
    lockedSub.state !== "expired" &&
    lockedSub.state !== "paused" &&
    !overlappingPaid &&
    (eff.paidThrough === null ||
      (billingFact.periodStart.getTime() >= eff.paidThrough.getTime() &&
        billingFact.periodEnd.getTime() > eff.paidThrough.getTime())) &&
    (billingFact.periodStart.getTime() <= now.getTime() ||
      (eff.paidThrough !== null &&
        billingFact.periodStart.getTime() === eff.paidThrough.getTime() &&
        now.getTime() >= eff.paidThrough.getTime()));
  const isStaleForCurrentPeriod = !periodValidForDemotion;

  // Record each distinct failed attempt fact regardless of arrival order, keeping effective time distinct.
  const failureKey = "renewal:failed:" + billId + (evidence.attempt ? ":" + evidence.attempt.reference : "");
  const correlationId = evidence.failure?.correlationId ?? target.orderId;

  if (!isStaleForCurrentPeriod) {
    // Transition to past_due without moving paid_from/paid_through or resetting any grace anchor.
    await tx.db
      .updateTable("subscriptions")
      .set({
        state: "past_due",
        renewal_state: "failed",
        last_error_code: "renewal_failed",
        next_reconcile_at: new Date(now.getTime() + 5 * 60_000),
      })
      .where("id", "=", lockedSub.id)
      .execute();
  }

  await recordTrialEvent(tx, target, lockedSub.id, {
    key: failureKey,
    kind: "renewal_failed",
    source: "lookup",
    at: now,
    correlationId,
    destination: isStaleForCurrentPeriod ? undefined : policy.destination,
    facts: {
      occurrenceId: billId,
      invoiceRef: billingFact.invoiceRef,
      periodStart: billingFact.periodStart.toISOString(),
      periodEnd: billingFact.periodEnd.toISOString(),
      effectiveAt: effectiveAt.toISOString(),
      stale: isStaleForCurrentPeriod,
      applied: !isStaleForCurrentPeriod,
    },
  });

  return {
    kind: "failure" as const,
    occurrenceId: billId,
    stale: isStaleForCurrentPeriod,
    disposition: isStaleForCurrentPeriod ? ("ignored" as const) : ("failed" as const),
    caseId: null,
  };
}

/** Expected scoped Paystack identities for verifying failed attempts and missed renewal successes. */
export interface PaystackRenewalExpectation {
  readonly merchantRef: string;
  readonly environment: "test" | "live";
  readonly apiVersion: string;
  readonly invoiceCode: string;
  readonly subscriptionCode: string;
  readonly customerCode: string;
  readonly planCode: string;
  readonly amount: CanonicalMoney;
}

/**
 * Verifies normalized Paystack renewal facts against the original invoice, subscription,
 * customer, plan, amount, currency and mode before entering domain renewal logic (RFC-005 F13).
 */
export function verifyPaystackRenewalEvidence(
  fact: Extract<BillingFact, { kind: "renewal" | "payment" }>,
  expected: PaystackRenewalExpectation,
):
  | { kind: "failed"; invoiceCode: string; subscriptionCode: string; effectiveAt: Date }
  | { kind: "paid"; invoiceCode: string; subscriptionCode: string; captureId: string; effectiveAt: Date } {
  const { evidence } = fact;
  if (
    evidence.provider !== "paystack" ||
    evidence.merchantRef !== expected.merchantRef ||
    evidence.environment !== expected.environment ||
    evidence.apiVersion !== expected.apiVersion
  ) {
    invalid();
  }
  opaqueIdentity(expected.invoiceCode);
  opaqueIdentity(expected.subscriptionCode);
  opaqueIdentity(expected.customerCode);
  opaqueIdentity(expected.planCode);

  if (
    evidence.ids.invoice !== expected.invoiceCode ||
    evidence.ids.subscription !== expected.subscriptionCode ||
    (evidence.ids.customer !== undefined && evidence.ids.customer !== expected.customerCode) ||
    (evidence.ids.plan !== undefined && evidence.ids.plan !== expected.planCode)
  ) {
    invalid();
  }

  if (fact.kind === "renewal") {
    if (
      fact.collection !== "failed" ||
      fact.invoiceId !== expected.invoiceCode ||
      fact.subscriptionId !== expected.subscriptionCode ||
      evidence.outcome !== "rejected"
    ) {
      invalid();
    }
    return {
      kind: "failed",
      invoiceCode: expected.invoiceCode,
      subscriptionCode: expected.subscriptionCode,
      effectiveAt: new Date(evidence.effectiveAt),
    };
  }

  const captureId = evidence.ids.charge ?? evidence.ids.payment ?? evidence.ids.transaction;
  if (
    evidence.source !== "api_read" ||
    evidence.outcome !== "verified_success" ||
    !captureId ||
    !evidence.amount ||
    evidence.amount.currency !== expected.amount.currency ||
    evidence.amount.amountMinor !== expected.amount.amountMinor
  ) {
    invalid();
  }
  return {
    kind: "paid",
    invoiceCode: expected.invoiceCode,
    subscriptionCode: expected.subscriptionCode,
    captureId,
    effectiveAt: new Date(evidence.effectiveAt),
  };
}
