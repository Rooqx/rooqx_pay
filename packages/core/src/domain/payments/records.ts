import { generateUuidV7 } from "../../infra/database/uuid";
import { sql, type Selectable } from "kysely";
import type { PaymentsTable, ProviderTransactionsTable } from "../../infra/database/schema";
import { scopeColumns, type CheckoutTx, type OrderScope } from "../checkout/orders";

export type Payment = Selectable<PaymentsTable>;
export type Attempt = Selectable<ProviderTransactionsTable>;

/** Locks existing payments before the attempt lock, by immutable ID. */
export async function lockAttemptPayments(tx: CheckoutTx, scope: OrderScope, attemptId: string): Promise<Payment[]> {
  return tx.db.selectFrom("payments").selectAll().where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).where("customer_id", "=", scope.customerId)
    .where("order_id", "=", scope.orderId).where("attempt_id", "=", attemptId)
    .orderBy("id").forUpdate().execute();
}

/** Appends a minimal immutable fact. Caller owns the payment lock and the fact namespace. */
export async function appendFact(tx: CheckoutTx, payment: Payment, input: {
  key: string; kind: string; source: string; at: Date; correlationId: string;
  facts: Record<string, unknown>; caseId?: string;
}): Promise<void> {
  await tx.db.insertInto("payment_events").values({
    id: generateUuidV7(), project_id: payment.project_id, environment: payment.environment,
    customer_id: payment.customer_id, account_id: payment.account_id, payment_id: payment.id,
    fact_key: input.key, kind: input.kind, source: input.source, observed_at: input.at,
    correlation_id: input.correlationId, facts: JSON.stringify(input.facts), case_id: input.caseId ?? null
  }).execute();
}

/** Creates a candidate without recognizing any funds. */
export async function preparePayment(tx: CheckoutTx, scope: OrderScope, attempt: Attempt,
  amountMinor: string, currency: string): Promise<Payment> {
  return tx.db.insertInto("payments").values({id: generateUuidV7(), ...scopeColumns(scope),
    order_id: scope.orderId, revision_id: attempt.revision_id, account_id: attempt.account_id,
    attempt_id: attempt.id, amount_minor: amountMinor, currency, status: "pending",
    refund_status: "none", dispute_status: "none"}).returningAll().executeTakeFirstOrThrow();
}

type RemoteIdentities = {
  remoteSessionId?: string | undefined;
  remoteIntentId?: string | undefined;
  remoteItemId?: string | undefined;
};

/**
 * Serializes binding of each observed remote object within the original merchant.
 * Call after locking the attempt, before checking or assigning any remote IDs.
 * Both initializer and settlement must use this lock with privately owned IDs through the write.
 * Other attempts are read, never locked.
 */
export async function remoteIdentityConflict(tx: CheckoutTx, attempt: Attempt, ids: RemoteIdentities): Promise<boolean> {
  const pairs = [
    ["remote_session_id", ids.remoteSessionId],
    ["remote_intent_id", ids.remoteIntentId],
    ["remote_item_id", ids.remoteItemId]
  ] as const;
  const known = pairs.filter((pair): pair is readonly [typeof pair[0], string] => pair[1] !== undefined);
  // Customer and order locks do not serialize different customers of the same merchant.
  // Sorted transaction-scoped advisory locks close the check/bind race without locking another order.
  const keys = known.map(([field, value]) => JSON.stringify(["rqxp:remote", tx.schema, attempt.project_id,
    attempt.environment, attempt.account_id, field, value])).sort();
  for (const key of keys) await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx.db);
  for (const [column, value] of known) {
    if (attempt[column] !== null && attempt[column] !== value) return true;
    const others = await tx.db.selectFrom("provider_transactions").select(["id", "customer_id", "occurrence_id"])
      .where("project_id", "=", attempt.project_id).where("environment", "=", attempt.environment)
      .where("account_id", "=", attempt.account_id).where(column, "=", value)
      .where("id", "!=", attempt.id).execute();
    if (others.length === 0) continue;
    // A recurring subscription item (e.g. Stripe si_...) repeats across renewals and retry attempts
    // of the same subscription. Reject sharing across checkout sessions, customers, or subscriptions.
    if (column !== "remote_item_id" || attempt.occurrence_id === null) return true;
    const ownOcc = await tx.db.selectFrom("billing_occurrences").select("subscription_id")
      .where("project_id", "=", attempt.project_id).where("environment", "=", attempt.environment)
      .where("customer_id", "=", attempt.customer_id).where("account_id", "=", attempt.account_id)
      .where("id", "=", attempt.occurrence_id).executeTakeFirst();
    if (!ownOcc) return true;
    for (const other of others) {
      if (other.customer_id !== attempt.customer_id || other.occurrence_id === null) return true;
      const otherOcc = await tx.db.selectFrom("billing_occurrences").select("subscription_id")
        .where("project_id", "=", attempt.project_id).where("environment", "=", attempt.environment)
        .where("customer_id", "=", other.customer_id).where("account_id", "=", attempt.account_id)
        .where("id", "=", other.occurrence_id).executeTakeFirst();
      if (!otherOcc || otherOcc.subscription_id !== ownOcc.subscription_id) return true;
    }
  }
  return false;
}

/** Returns only previously unbound object IDs after a successful scoped conflict check. */
export function newRemoteBindings(attempt: Attempt, ids: RemoteIdentities) {
  return {
    ...(attempt.remote_session_id === null && ids.remoteSessionId !== undefined ? {remote_session_id: ids.remoteSessionId} : {}),
    ...(attempt.remote_intent_id === null && ids.remoteIntentId !== undefined ? {remote_intent_id: ids.remoteIntentId} : {}),
    ...(attempt.remote_item_id === null && ids.remoteItemId !== undefined ? {remote_item_id: ids.remoteItemId} : {})
  };
}

/**
 * Serializes ordinary fact and capture identities across orders of one merchant.
 * Settlement takes these sorted locks after any remote-object locks, then reads
 * ownership without locking a different order. Unique constraints remain the final guard.
 */
export async function captureIdentityConflict(tx: CheckoutTx, attempt: Attempt, factKey: string,
  captureId?: string): Promise<boolean> {
  const keys = [["fact", factKey], ...(captureId === undefined ? [] : [["capture", captureId]])]
    .map(pair => JSON.stringify(["rqxp:settlement", tx.schema, attempt.project_id,
      attempt.environment, attempt.account_id, ...pair])).sort();
  for (const key of keys) await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(tx.db);
  if (captureId === undefined) return false;
  const owner = await tx.db.selectFrom("payments").select("attempt_id")
    .where("project_id", "=", attempt.project_id).where("environment", "=", attempt.environment)
    .where("account_id", "=", attempt.account_id).where("capture_id", "=", captureId).executeTakeFirst();
  return owner !== undefined && owner.attempt_id !== attempt.id;
}
