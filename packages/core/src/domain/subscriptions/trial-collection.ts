import { RooqxError } from "../../foundation/errors";
import { invalid, lockOrder, type CheckoutTx } from "../checkout/orders";
import { settleTrialConversion, type SettlementPolicy, type TrialConversionEvidence } from "../settlement";
import { bindBillingOccurrence, occurrenceMatches, snapshotBillingInput, verifyBillingOrder,
  type BillingTarget, type VerifiedBillingFact } from "./billing";

/** Authoritative observations from one original trial subscription and its first paid period. */
export type TrialCollectionEvidence = TrialConversionEvidence |
  {billing: VerifiedBillingFact; capture?: never; attempt?: never};

/**
 * Apply a verified first collection or record the invoice's pending status. The caller
 * verifies the invoice-to-capture relationship outside the transaction and commits before
 * acknowledging evidence. An invoice alone cannot bind a cardless trial or advance access.
 */
export async function recoverTrialFirstCollection(tx: CheckoutTx, input: BillingTarget,
  supplied: TrialCollectionEvidence, routing: SettlementPolicy) {
  if (supplied.capture) {
    if (!supplied.attempt) invalid();
    return {kind: "capture" as const, ...await settleTrialConversion(tx, input, supplied, routing)};
  }
  const {target, fact} = snapshotBillingInput(input, supplied.billing);
  await lockOrder(tx, target);
  const trial = await tx.db.selectFrom("subscriptions").select(["trial_start", "trial_end", "paid_from", "account_id", "remote_id"])
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("id", "=", target.subscriptionId).executeTakeFirst();
  if (!trial?.trial_start || !trial.trial_end || trial.trial_start >= trial.trial_end ||
      fact.periodStart < trial.trial_end) invalid();
  const existing = await tx.db.selectFrom("billing_occurrences").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("order_id", "=", target.orderId).executeTakeFirst();
  if (existing) {
    if (!occurrenceMatches(existing, target, fact)) throw new RooqxError("IDEMPOTENCY_CONFLICT");
    if (existing.collection_state === "paid" || existing.collection_state === "review") {
      if (existing.collection_state === "paid" && trial.remote_id !== fact.remoteSubscriptionId) invalid();
      await verifyBillingOrder(tx, target, fact);
      return {kind: "bill" as const, bill: existing};
    }
  }
  if (trial.remote_id === null || trial.paid_from) {
    await verifyBillingOrder(tx, target, fact);
    return {kind: "awaiting_capture" as const};
  }
  return {kind: "bill" as const, bill: await bindBillingOccurrence(tx, target, fact)};
}
