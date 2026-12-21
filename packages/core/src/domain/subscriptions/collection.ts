import { RooqxError } from "../../foundation/errors";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { invalid, lockOrder, scopeColumns, type CheckoutTx, type OrderScope } from "../checkout/orders";
import { opaqueIdentity } from "./terms";
import { readPlanRevision } from "./plans";

export interface CollectionResult {
  state: "pending" | "failed" | "awaiting_capture" | "paid" | "review";
  /** Real capture rows, never a derived count of invoice or attempt successes. */
  paymentIds: string[];
  caseIds: string[];
}

/**
 * Reconcile bill collection against captures already recognized by domain/settlement. Call after
 * settlement commits (or from its transaction before later-class locks), retry on delivery loss.
 * No money, receipt, plan binding or access is changed here. The customer lock serializes all
 * cooperating writers for this plan, including racing bills for different orders. A paid change
 * or overlapping captures remain unresolved; later lifecycle/settlement writers own selection.
 */
export async function reconcileBillingCollection(tx: CheckoutTx, input: OrderScope,
  occurrenceId: string, assignee: string): Promise<CollectionResult> {
  const scope = {...input};
  assertUuidV7(occurrenceId);
  opaqueIdentity(assignee);
  await lockOrder(tx, scope);
  const bill = await tx.db.selectFrom("billing_occurrences").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("order_id", "=", scope.orderId)
    .where("id", "=", occurrenceId).executeTakeFirst();
  if (!bill) invalid();
  // Same local plan and overlapping provider periods, not invoice or attempt IDs, define
  // potential duplicate coverage. Adjacent periods (end == start) never overlap.
  const bills = await tx.db.selectFrom("billing_occurrences").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("plan_key", "=", bill.plan_key)
    .where("period_start", "<", bill.period_end).where("period_end", ">", bill.period_start)
    .orderBy("id").execute();
  const captures = await tx.db.selectFrom("payments as p")
    .innerJoin("provider_transactions as a", "a.id", "p.attempt_id")
    .select(["p.id", "p.amount_minor", "p.currency", "p.status", "p.account_id", "p.capture_id", "p.captured_at",
      "a.occurrence_id", "a.plan_key", "a.plan_revision_id", "p.order_id", "p.revision_id"])
    .where("p.project_id", "=", scope.projectId).where("p.environment", "=", scope.environment)
    .where("p.customer_id", "=", scope.customerId).where("a.occurrence_id", "in", bills.map(b => b.id))
    .where("p.capture_id", "is not", null).where("p.captured_at", "is not", null)
    .orderBy("p.id").execute();
  const own = captures.filter(p => p.occurrence_id === bill.id);
  const winningBills = new Set<string>();
  // An explicit trial conversion can use a pre-existing checkout attempt. Its immutable
  // occurrence link is absent, but the receipt still identifies the selected bill by order.
  const receipts = await tx.db.selectFrom("purchase_receipts").select(["order_id", "payment_id"])
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("order_id", "in", bills.map(b => b.order_id)).execute();
  for (const bill of bills) {
    if (receipts.some(receipt => receipt.order_id === bill.order_id)) winningBills.add(bill.id);
  }
  const bad = new Set<string>();
  for (const p of captures) {
    const b = bills.find(b => b.id === p.occurrence_id)!;
    const plan = await readPlanRevision(tx, scope, b.account_id, b.plan_key, b.plan_revision_id);
    if (p.status !== "succeeded" || p.account_id !== b.account_id || p.order_id !== b.order_id ||
        p.revision_id !== b.revision_id || p.plan_key !== b.plan_key || p.plan_revision_id !== b.plan_revision_id ||
        p.amount_minor !== plan.amountMinor.toString() || p.currency !== plan.currency) bad.add(p.id);
  }
  const overlapping = captures.length > 1 && own.length > 0;
  const review = bill.collection_state === "review" || own.some(p => bad.has(p.id)) || overlapping;
  const caseIds: string[] = [];
  if (review && own.length > 0) {
    // Both sides of a conflict stay accountable. Use the existing supported discrepancy kind,
    // with a separate deterministic case key so replay does not create another exception.
    const affected = (overlapping ? captures : own).filter(p => !receipts.some(receipt => receipt.payment_id === p.id));
    const now = await tx.readClockTimestamp();
    for (const p of affected) {
      const key = "billing-period:" + p.id;
      await tx.db.insertInto("adjustment_cases").values({id: generateUuidV7(), ...scopeColumns(scope),
        account_id: p.account_id, payment_id: p.id, kind: "surplus_payment", case_ref: key,
        amount_minor: p.amount_minor, currency: p.currency, state: "open", assigned_to: assignee,
        deadline: new Date(now.getTime() + 72 * 3600_000), next_reconcile_at: now})
        .onConflict(c => c.columns(["project_id", "environment", "account_id", "kind", "case_ref"]).doNothing()).execute();
      const row = await tx.db.selectFrom("adjustment_cases").select(["id", "payment_id"])
        .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
        .where("account_id", "=", p.account_id).where("kind", "=", "surplus_payment").where("case_ref", "=", key)
        .executeTakeFirstOrThrow();
      if (row.payment_id !== p.id) throw new RooqxError("IDEMPOTENCY_CONFLICT");
      caseIds.push(row.id);
    }
    for (const id of [...new Set(affected.map(p => p.occurrence_id!))].sort()) {
      if (!winningBills.has(id)) await tx.db.updateTable("billing_occurrences")
        .set({collection_state: "review"}).where("id", "=", id).execute();
    }
  }
  let state: CollectionResult["state"];
  if (winningBills.has(bill.id) && bill.collection_state === "paid") state = "paid";
  else if (review) state = "review";
  else if (own.length === 1) state = "paid";
  else if (bill.collection_state === "pending" || bill.collection_state === "failed" || bill.collection_state === "awaiting_capture") state = bill.collection_state;
  else throw new RooqxError("VALIDATION_ERROR");
  if (state !== bill.collection_state) await tx.db.updateTable("billing_occurrences").set({collection_state: state}).where("id", "=", bill.id).execute();
  return {state, paymentIds: own.map(p => p.id), caseIds};
}
