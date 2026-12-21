import { assertUuidV7 } from "../../infra/database/uuid";
import { invalid, lockOrder, snapshotDate, type CheckoutTx } from "../checkout/orders";
import { settleObservation, settleOccurrenceObservation, type SettlementPolicy, type VerifiedObservation } from "../settlement";
import { reconcileBillingCollection } from "./collection";
import type { BillingTarget } from "./billing";

/**
 * Settle an existing bound bill attempt, then project collection and duplicate review
 * in the same caller-owned transaction. No coverage is advanced. The provider fact must have
 * been verified outside this transaction, including its association with the original invoice.
 */
export async function settleBillingAttempt(tx: CheckoutTx, input: BillingTarget, attemptId: string,
  observed: VerifiedObservation, routing: SettlementPolicy) {
  const target = {...input};
  const fact = observed.kind === "capture" ? {...observed, binding: {...observed.binding}, capturedAt: snapshotDate(observed.capturedAt)} :
    {...observed, binding: {...observed.binding}};
  const policy = {...routing};
  assertUuidV7(attemptId);
  await lockOrder(tx, target);
  const bill = await tx.db.selectFrom("billing_occurrences").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("order_id", "=", target.orderId)
    .where("revision_id", "=", target.revisionId).where("subscription_id", "=", target.subscriptionId)
    .where("plan_revision_id", "=", target.planRevisionId).executeTakeFirst();
  if (!bill) invalid();
  const attempt = await tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("order_id", "=", target.orderId)
    .where("revision_id", "=", bill.revision_id).where("account_id", "=", bill.account_id)
    .where("occurrence_id", "=", bill.id).where("plan_key", "=", bill.plan_key)
    .where("plan_revision_id", "=", bill.plan_revision_id).where("id", "=", attemptId).executeTakeFirst();
  if (!attempt) invalid();
  // Only settlement may recognize captures; do not emulate checkout with a fabricated session.
  const settlement = attempt.session_id === null
    ? await settleOccurrenceObservation(tx, {...target, occurrenceId: bill.id, attemptId}, fact, policy)
    : await settleObservation(tx, {...target, sessionId: attempt.session_id, attemptId}, fact, policy);
  const collection = await reconcileBillingCollection(tx, target, bill.id, policy.assignee);
  return {settlement, collection};
}
