import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { decodePgInt8, decodePgNumericIntegral, encodePgInt8 } from "../../infra/database/codecs";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { assessIncrement } from "./assessment";
import { readAdjustmentBaseline } from "../payments/adjustment-baseline";
import { columns, decisionTime, decrease, invalid, lockCustomer, post, requireUnusedGroup, validateCommand, validateScope,
  type CreditCommand, type CreditTransaction, type CreditScope } from "./ledger";

async function lockPayment(tx: CreditTransaction, scope: CreditScope, paymentId: string) {
  assertUuidV7(paymentId);
  const payment = await tx.db.selectFrom("payments").selectAll().where("id", "=", paymentId)
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).forUpdate().executeTakeFirst();
  if (!payment || payment.status !== "succeeded") invalid();
  const revision = await tx.db.selectFrom("order_revisions").select("mode")
    .where("id", "=", payment.revision_id).where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).where("customer_id", "=", scope.customerId)
    .where("order_id", "=", payment.order_id).executeTakeFirst();
  if (revision?.mode !== "credits") invalid();
  return payment;
}

async function lockOriginalLot(tx: CreditTransaction, scope: CreditScope, paymentId: string) {
  const lot = await tx.db.selectFrom("credit_buckets").selectAll().where("payment_id", "=", paymentId)
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).orderBy("id").forUpdate().executeTakeFirst();
  if (!lot || lot.receipt_id === null) invalid();
  return lot;
}

/**
 * Posts the initial grant for an already-created purchased lot. Settlement alone creates the
 * receipt and purchased lot, with customer/payment locks and the grant time set in its transaction.
 * This helper cannot recognize a capture or mint a purchase lot.
 */
export async function postPurchasedGrant(tx: CreditTransaction, command: CreditCommand, paymentId: string): Promise<string> {
  validateCommand(command);
  await lockCustomer(tx, command);
  await lockPayment(tx, command, paymentId);
  const lot = await lockOriginalLot(tx, command, paymentId);
  await requireUnusedGroup(tx, command);
  const existing = await tx.db.selectFrom("credit_ledger_entries").select("id")
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("customer_id", "=", command.customerId).where("bucket_id", "=", lot.id).executeTakeFirst();
  if (existing || lot.remaining_units !== lot.original_units || lot.held_at !== null) invalid();
  const {instant} = await tx.db.selectFrom("credit_buckets")
    .select(sql<string>`created_at::text`.as("instant")).where("id", "=", lot.id).executeTakeFirstOrThrow();
  await post(tx, command, instant, "grant", [{bucketId: lot.id, delta: decodePgInt8(lot.original_units)}]);
  return lot.id;
}

/**
 * Records an authorized eligibility change on the original purchased lot. The dispute owner
 * decides when to hold/release. No balance or financial posting changes. A historical
 * inconsistent assessment throws OUTCOME_UNKNOWN before release so review cannot leak units.
 */
export async function setPurchaseHold(tx: CreditTransaction, command: CreditCommand, paymentId: string, held: boolean): Promise<void> {
  validateCommand(command);
  if (typeof held !== "boolean") invalid();
  await lockCustomer(tx, command);
  const payment = await lockPayment(tx, command, paymentId);
  const lot = await lockOriginalLot(tx, command, paymentId);
  if(!held && await purchaseAssessmentNeedsReview(tx,command,paymentId)) throw new RooqxError("OUTCOME_UNKNOWN");
  const factKey = `credit-hold:${command.groupId}`;
  const prior = await tx.db.selectFrom("payment_events").selectAll()
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("account_id", "=", payment.account_id).where("fact_key", "=", factKey).executeTakeFirst();
  const kind = held ? "credit_hold" : "credit_release";
  if (prior) {
    if (prior.payment_id !== paymentId || prior.customer_id !== command.customerId || prior.kind !== kind) {
      throw new RooqxError("IDEMPOTENCY_CONFLICT");
    }
    return;
  }
  const instant = await decisionTime(tx);
  if ((lot.held_at !== null) !== held) await tx.db.updateTable("credit_buckets").set({held_at: held ? sql<Date>`${instant}::timestamptz` : null})
    .where("id", "=", lot.id).where("project_id", "=", command.projectId)
    .where("environment", "=", command.environment).where("customer_id", "=", command.customerId).execute();
  await tx.db.insertInto("payment_events").values({
    id: generateUuidV7(), ...columns(command), account_id: payment.account_id, payment_id: paymentId,
    refund_id: null, case_id: null, fact_key: factKey, kind, source: "credits",
    correlation_id: command.groupId, observed_at: sql<Date>`${instant}::timestamptz`,
    facts: JSON.stringify({bucketId: lot.id, reason: command.reason})
  }).execute();
}

/** Detects a historical assessment needing repair before a purchase hold can be released.
 * Caller authorizes the payment and holds its customer/payment locks. No history is rewritten.
 */
export async function purchaseAssessmentNeedsReview(tx:CreditTransaction,scope:CreditScope,paymentId:string):Promise<boolean> {
  validateScope(scope);assertUuidV7(paymentId);
  // Purchased lots cannot gain units under the current policy. A real eligible spent
  // shortfall exhausts its lot; surviving units expose the old held-as-spent defect.
  // Compare expiry in PostgreSQL so sub-millisecond boundaries are not rounded by Date.
  const unsafe=await tx.db.selectFrom("refund_assessments as a").innerJoin("credit_buckets as b",join=>join
    .onRef("b.id","=","a.bucket_id").onRef("b.project_id","=","a.project_id").onRef("b.environment","=","a.environment")
    .onRef("b.customer_id","=","a.customer_id").onRef("b.payment_id","=","a.payment_id"))
    .select("a.id").where("a.project_id","=",scope.projectId).where("a.environment","=",scope.environment)
    .where("a.customer_id","=",scope.customerId).where("a.payment_id","=",paymentId)
    .where("b.remaining_units",">","0").where("a.spent",">","0")
    .where(eb=>eb.or([eb("b.expires_at","is",null),eb("b.expires_at",">",eb.ref("a.created_at"))])).executeTakeFirst();
  return unsafe!==undefined;
}

export type AssessmentResult = {readonly status: "paused"} | {
  readonly status: "assessed" | "replayed";
  readonly increment: bigint; readonly removed: bigint; readonly spent: bigint; readonly expired: bigint;
};

/**
 * Assesses an already confirmed eligible refund, using persisted opted-in policy and original lot.
 * The caller owns confirmation, refund capacity, correction of reversals and the outer transaction.
 * Shortfalls are recorded, never treated as failure of the monetary refund.
 */
export async function assessConfirmedRefund(tx: CreditTransaction, command: CreditCommand,
  paymentId: string, refundId: string): Promise<AssessmentResult> {
  validateCommand(command);
  assertUuidV7(refundId);
  await lockCustomer(tx, command);
  const payment = await lockPayment(tx, command, paymentId);
  const refunds = await tx.db.selectFrom("refunds").selectAll().where("payment_id", "=", paymentId)
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("customer_id", "=", command.customerId).orderBy("id").forUpdate().execute();
  const refund = refunds.find(r => r.id === refundId);
  if (!refund || (refund.status !== "succeeded" && refund.status !== "reversed") || refund.currency !== payment.currency || refund.account_id !== payment.account_id) invalid();
  const baseline = await readAdjustmentBaseline(tx, {...command,paymentId});
  const lot = await lockOriginalLot(tx, command, paymentId);
  const prior = await tx.db.selectFrom("refund_assessments").selectAll().where("payment_id", "=", paymentId)
    .where("project_id", "=", command.projectId).where("environment", "=", command.environment)
    .where("customer_id", "=", command.customerId).where("bucket_id", "=", lot.id).execute();
  if(await purchaseAssessmentNeedsReview(tx,command,paymentId)) return {status:"paused"};
  const replay = prior.find(a => a.refund_id === refundId);
  if (replay) return {status: "replayed", increment: decodePgInt8(replay.target_increment),
    removed: decodePgInt8(replay.removed), spent: decodePgInt8(replay.spent), expired: decodePgInt8(replay.expired)};
  // Reversed refunds cannot silently reduce the assessment baseline; a reviewed correction is required.
  if (refunds.some(r => r.status === "reversed") || baseline.uncertain || baseline.correctionPending) return {status: "paused"};
  const confirmed = refunds.filter(r => r.status === "succeeded");
  if (confirmed.some(r => r.currency !== payment.currency || r.account_id !== payment.account_id)) invalid();
  const principal = decodePgInt8(payment.amount_minor);
  const total = confirmed.reduce((sum, r) => sum + decodePgInt8(r.amount_minor), 0n);
  if (total > principal) invalid();
  if (total+baseline.principal>principal) return {status:"paused"};
  const reversed = confirmed.filter(r => r.reverse_units).reduce((sum, r) => sum + decodePgInt8(r.amount_minor), baseline.principal);
  const assessed = prior.reduce((sum, a) => sum + decodePgInt8(a.target_increment), baseline.assessed);
  // A changed or incomplete baseline needs review, never a negative or duplicate clawback.
  if (decodePgInt8(lot.original_units)*reversed/principal<assessed) return {status:"paused"};
  const increment = refund.reverse_units ? assessIncrement(decodePgInt8(lot.original_units), principal, reversed, assessed) : 0n;
  await requireUnusedGroup(tx, command);
  const instant = await decisionTime(tx);
  const expiry = await tx.db.selectFrom("credit_buckets")
    .select(sql<boolean>`coalesce(expires_at <= ${instant}::timestamptz, false)`.as("expired"))
    .where("id", "=", lot.id).executeTakeFirstOrThrow();
  const remaining = decodePgInt8(lot.remaining_units);
  const previouslyExpired = prior.reduce((sum, a) => sum + decodePgInt8(a.expired), baseline.expired);
  const expiredCapacity = remaining > previouslyExpired ? remaining - previouslyExpired : 0n;
  const expired = expiry.expired ? (increment < expiredCapacity ? increment : expiredCapacity) : 0n;
  // A hold prevents spending, not an authorized reversal of this purchase's unspent units.
  // Keep held_at intact so surviving units never become temporarily spendable.
  const removed = !expiry.expired ? (increment < remaining ? increment : remaining) : 0n;
  const spent = increment - expired - removed;
  if (removed > 0n) {
    await decrease(tx, command, lot, removed);
    await post(tx, command, instant, "clawback", [{bucketId: lot.id, delta: -removed}]);
  }
  await tx.db.insertInto("refund_assessments").values({
    id: generateUuidV7(), ...columns(command), refund_id: refundId, payment_id: paymentId, bucket_id: lot.id,
    created_at: sql<Date>`${instant}::timestamptz`, target_increment: encodePgInt8(increment),
    removed: encodePgInt8(removed), spent: encodePgInt8(spent), expired: encodePgInt8(expired)
  }).execute();
  return {status: "assessed", increment, removed, spent, expired};
}

/** Reconstructs exact historical balances from immutable movements and lot eligibility events. */
export async function balanceAt(tx: CreditTransaction, scope: CreditScope, at: Date) {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) invalid();
  await lockCustomer(tx, scope);
  const instant = await decisionTime(tx);
  if (at.getTime() > new Date(instant).getTime()) invalid();
  const lots = await tx.db.selectFrom("credit_buckets as b").select([
    "b.id", "b.payment_id",
    sql<boolean>`coalesce(b.expires_at <= ${at}, false)`.as("expired")
  ]).where("b.project_id", "=", scope.projectId).where("b.environment", "=", scope.environment)
    .where("b.customer_id", "=", scope.customerId).execute();
  const totals = await tx.db.selectFrom("credit_ledger_entries").select("bucket_id")
    .select(sql<string>`sum(delta)::text`.as("units"))
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("effective_at", "<=", at).groupBy("bucket_id").execute();
  const unitsByLot = new Map(totals.map(t => [t.bucket_id, decodePgNumericIntegral(t.units)]));
  const result = {available: 0n, expired: 0n, held: 0n};
  for (const lot of lots) {
    const units = unitsByLot.get(lot.id) ?? 0n;
    if (lot.expired) { result.expired += units; continue; }
    if (lot.payment_id !== null && units > 0n) {
      const event = await tx.db.selectFrom("payment_events").select("kind")
        .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
        .where("customer_id", "=", scope.customerId).where("payment_id", "=", lot.payment_id)
        .where("kind", "in", ["credit_hold", "credit_release"])
        .where(sql<string>`facts->>'bucketId'`, "=", lot.id).where("observed_at", "<=", at)
        .orderBy("observed_at", "desc").orderBy("created_at", "desc").orderBy("id", "desc").executeTakeFirst();
      if (event?.kind === "credit_hold") { result.held += units; continue; }
    }
    result.available += units;
  }
  return result;
}
