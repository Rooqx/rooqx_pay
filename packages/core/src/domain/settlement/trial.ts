import type { Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { SubscriptionsTable } from "../../infra/database/schema";
import { assertUuidV7 } from "../../infra/database/uuid";
import { sameBinding } from "../../infra/vault/eligibility";
import { hasReceipt, invalid, lockCheckout, lockOrder, snapshotDate, type CheckoutTx } from "../checkout/orders";
import { lockAttemptPayments, captureIdentityConflict, remoteIdentityConflict } from "../payments/records";
import { readPlanRevision } from "../subscriptions/plans";
import { opaqueIdentity } from "../subscriptions/terms";
import { prepareBillingAttempt, snapshotBillingInput, storeBillingOccurrence, verifyBillingOrder,
  type BillingTarget, type VerifiedBillingFact } from "../subscriptions/billing";
import { lockTrialProviderIdentity, recordTrialEvent } from "../subscriptions/trial-records";
import { readNativeTrial } from "../subscriptions/trials";
import type { ObservationTarget, OccurrenceObservationTarget, SettlementPolicy, VerifiedObservation } from "./types";

type Capture = Extract<VerifiedObservation, {kind: "capture"}>;
type Subscription = Selectable<SubscriptionsTable>;

/** Trusted first-collection evidence. The verifier matches the invoice, individual subscription and capture. */
export interface TrialConversionEvidence {
  billing: VerifiedBillingFact;
  capture: Capture;
  attempt: {reference: string; sessionId?: string};
}

export interface TrialSettlement {
  target: BillingTarget;
  bill: VerifiedBillingFact;
  occurrenceId: string | null;
  bindingMatches: boolean;
  firstBinding: boolean;
  accountingLink: boolean;
  subscription: Subscription;
}

/** Under customer lock, a first paid selection can only occupy a still-eligible trial slot. */
export function trialCanActivate(sub: Subscription, bill: VerifiedBillingFact, capturedAt: Date, now: Date) {
  return sub.state === "trialing" && sub.paid_from === null && sub.paid_through === null &&
    sub.cancel_at === null && sub.revoked_at === null && sub.trial_start !== null && sub.trial_end !== null &&
    sub.trial_start < sub.trial_end && sub.trial_end <= bill.periodStart &&
    bill.periodStart <= now && now < bill.periodEnd && sub.trial_end <= capturedAt && capturedAt <= now;
}

export function trialSettlementIdentity(conversion: TrialSettlement) {
  const {target, bill, occurrenceId} = conversion;
  return {subscriptionId: target.subscriptionId, planRevisionId: target.planRevisionId,
    invoiceRef: bill.invoiceRef, remoteSubscriptionId: bill.remoteSubscriptionId, providerPlanId: bill.providerPlanId,
    remoteItemId: bill.remoteItemId ?? null, periodStart: bill.periodStart.toISOString(),
    periodEnd: bill.periodEnd.toISOString(), occurrenceId};
}

/**
 * Validate the authorized order, frozen plan and permanent trial claim. Same-account losing
 * invoices may attach to the local trial for review. An incompatible account must retain its
 * original checkout attempt because its invoice cannot reference the winning subscription.
 */
export async function prepareTrialSettlement(tx: CheckoutTx, input: BillingTarget, supplied: TrialConversionEvidence) {
  const {target, fact: bill} = snapshotBillingInput(input, supplied.billing);
  const capture = {...supplied.capture, binding: {...supplied.capture.binding}, capturedAt: snapshotDate(supplied.capture.capturedAt)};
  const {reference, sessionId} = supplied.attempt;
  opaqueIdentity(reference);
  if (capture.kind !== "capture" || capture.source === "webhook" || capture.reference !== reference ||
      capture.mode !== "subscription" || !sameBinding(capture.binding, bill.binding) ||
      capture.revisionId !== target.revisionId || capture.customerId !== target.customerId ||
      capture.remoteCustomerId !== bill.remoteCustomerId) invalid();
  if (sessionId !== undefined) assertUuidV7(sessionId);
  const order = await lockOrder(tx, target);
  const session = sessionId === undefined ? null : (await lockCheckout(tx, {...target, sessionId})).session;
  if (session && session.revision_id !== target.revisionId) invalid();
  const {plan, accountId, revision} = await verifyBillingOrder(tx, target, bill);
  const subscription = await tx.db.selectFrom("subscriptions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("id", "=", target.subscriptionId).executeTakeFirst();
  if (!subscription || subscription.plan_key !== plan.planKey || !subscription.trial_start || !subscription.trial_end) invalid();
  const claim = await tx.db.selectFrom("trial_claims").select("id")
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("subscription_id", "=", subscription.id)
    .where("plan_key", "=", plan.planKey).executeTakeFirst();
  if (!claim) invalid();

  const terms = subscription.trial_terms;
  const local = terms && typeof terms === "object" && !Array.isArray(terms) && terms.version === 1 && terms.kind === "cardless";
  // The cardless quote remains the original comparison point even after a different approved
  // revision wins. An older competing charge must still be accounted for under its own order.
  const originalRevisionId = local ? terms.planRevisionId : subscription.plan_revision_id;
  const originalAccountId = local ? terms.accountId : subscription.account_id;
  if (typeof originalRevisionId !== "string" || typeof originalAccountId !== "string") invalid();
  if (plan.id !== originalRevisionId) {
    const original = await readPlanRevision(tx, target, originalAccountId, plan.planKey, originalRevisionId);
    if (target.changePolicy !== "period_boundary" || plan.revision <= original.revision) invalid();
  }

  const candidate = await tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("account_id", "=", accountId).where("reference", "=", reference).executeTakeFirst();
  if (candidate && (candidate.customer_id !== target.customerId || candidate.order_id !== target.orderId ||
      candidate.revision_id !== target.revisionId || candidate.session_id !== (sessionId ?? null) ||
      candidate.request_hash !== revision.terms_hash)) throw new RooqxError("IDEMPOTENCY_CONFLICT");

  const prior = candidate && await tx.db.selectFrom("payment_events as e")
    .innerJoin("payments as p", join => join.onRef("p.project_id", "=", "e.project_id")
      .onRef("p.environment", "=", "e.environment").onRef("p.id", "=", "e.payment_id"))
    .select("e.facts").where("e.project_id", "=", target.projectId).where("e.environment", "=", target.environment)
    .where("e.account_id", "=", accountId).where("e.fact_key", "=", capture.factKey)
    .where("p.attempt_id", "=", candidate.id).executeTakeFirst();
  const audited = prior && prior.facts;
  const previous = audited && typeof audited === "object" && !Array.isArray(audited) ? audited.conversion : null;
  const checkoutOnlyReplay = previous && typeof previous === "object" && !Array.isArray(previous) && previous.occurrenceId === null;

  let firstBinding = false;
  let accountingLink = false;
  let remoteSelected = false;
  if (subscription.remote_id === null && local && !checkoutOnlyReplay &&
      (subscription.account_id === null || subscription.account_id === accountId)) {
    // An existing checkout's payment and attempt locks precede the subscription lock.
    // For a new sessionless bill the attempt and payment rows do not exist yet.
    if (candidate) {
      await lockAttemptPayments(tx, target, candidate.id);
      const locked = await tx.db.selectFrom("provider_transactions").selectAll().where("id", "=", candidate.id)
        .forUpdate().executeTakeFirstOrThrow();
      if (await remoteIdentityConflict(tx, locked, capture) ||
          await captureIdentityConflict(tx, locked, capture.factKey, capture.captureId)) invalid();
    }
    await lockTrialProviderIdentity(tx, target, accountId, bill.remoteSubscriptionId);
    const remoteOwner = await tx.db.selectFrom("subscriptions").select("id")
      .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
      .where("account_id", "=", accountId).where("remote_id", "=", bill.remoteSubscriptionId).executeTakeFirst();
    if (remoteOwner) invalid();
    if (!order.cancelled_at && order.hold_reason === null && !await hasReceipt(tx, target) &&
        capture.amountMinor === plan.amountMinor && capture.currency === plan.currency &&
        trialCanActivate(subscription, bill, capture.capturedAt, await tx.readClockTimestamp())) {
      // Defer the individual subscription binding until the receipt wins. Bills need the
      // account FK now, but neither a losing receipt nor a quarantined capture selects a remote ID.
      remoteSelected = true;
    }
    if (subscription.account_id === null && (remoteSelected || (sessionId === undefined && accountId === originalAccountId))) {
      // An ineligible original-account capture uses the frozen quote for its accounting
      // parent. Its actual invoice and purchased revision still have their own immutable bill.
      await tx.db.updateTable("subscriptions").set({account_id: accountId,
        plan_revision_id: remoteSelected ? plan.id : originalRevisionId})
        .where("id", "=", subscription.id).where("account_id", "is", null).returning("id").executeTakeFirstOrThrow();
      accountingLink = true;
    }
    firstBinding = remoteSelected && (accountingLink || subscription.account_id === accountId);
  }

  const billCanAttach = !checkoutOnlyReplay && (accountingLink || subscription.account_id === accountId);
  const native = terms && typeof terms === "object" && !Array.isArray(terms) && terms.version === 1 && terms.kind === "card-first";
  const itemMatches = !native || readNativeTrial(terms).itemId === bill.remoteItemId;
  const bindingMatches = firstBinding || (billCanAttach && subscription.remote_id === bill.remoteSubscriptionId && itemMatches);
  const occurrence = billCanAttach
    ? await storeBillingOccurrence(tx, target, bill, plan.planKey, !bindingMatches || plan.id !== originalRevisionId)
    : null;
  const conversion: TrialSettlement = {target, bill, occurrenceId: occurrence?.id ?? null, bindingMatches, firstBinding, accountingLink, subscription};

  let route: ObservationTarget | OccurrenceObservationTarget;
  if (sessionId !== undefined && candidate && candidate.occurrence_id === null) {
    route = {...target, sessionId, attemptId: candidate.id};
  } else {
    if (!occurrence || (candidate && candidate.occurrence_id !== occurrence.id)) invalid();
    const attemptId = await prepareBillingAttempt(tx, target, occurrence, {reference, ...(sessionId ? {sessionId} : {})});
    route = sessionId === undefined ? {...target, occurrenceId: occurrence.id, attemptId} : {...target, sessionId, attemptId};
  }
  return {route, capture, conversion};
}

/** Commit the selected paid period and its subscription event after winning the receipt insert. */
export async function activateTrial(tx: CheckoutTx, conversion: TrialSettlement,
  receiptId: string, capture: Capture, policy: SettlementPolicy, now: Date, resolvedCaseId?: string) {
  const {subscription, target, bill, occurrenceId} = conversion;
  if (!occurrenceId) invalid();
  await tx.db.updateTable("subscriptions").set({state: "active", paid_from: bill.periodStart, paid_through: bill.periodEnd,
    ...(conversion.firstBinding ? {remote_id: bill.remoteSubscriptionId} : {}),
    next_reconcile_at: bill.periodEnd, renewal_state: null}).where("id", "=", subscription.id).execute();
  await tx.db.updateTable("billing_occurrences").set({collection_state: "paid"}).where("id", "=", occurrenceId).execute();
  const identity = trialSettlementIdentity(conversion);
  await recordTrialEvent(tx, target, subscription.id, {key: "trial:converted:" + subscription.id,
    kind: "trial_converted", at: now, correlationId: capture.correlationId, source: "lookup",
    destination: policy.destination, facts: {...identity, receiptId, resolvedCaseId: resolvedCaseId ?? null},
    deliveryFacts: {planRevisionId: target.planRevisionId, occurrenceId, receiptId,
      ...(resolvedCaseId ? {resolvedCaseId} : {}),
      periodStart: identity.periodStart, periodEnd: identity.periodEnd}});
}
