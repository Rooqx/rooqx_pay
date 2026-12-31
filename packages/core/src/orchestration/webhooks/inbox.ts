import {inboxPartition,repairJobKey,type CheckoutRecoveryOwner} from "../reconciliation/ownership";
import { missingDateTurn } from "../../infra/database/queue-turn";
import { sql, type Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { decodePgInt8, encodePgInt8 } from "../../infra/database/codecs";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema, WebhookEventsTable } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../infra/database/transaction";
import { generateUuidV7 } from "../../infra/database/uuid";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import { envelopeSchema, type InboxEnvelope } from "./evidence";

export type InboxDatabase = DatabaseClient<DatabaseSchema>;
export type InboxTx = DatabaseTransaction<DatabaseSchema>;
export type InboxRow = Selectable<WebhookEventsTable>;
export type InboxScope = Pick<MerchantBinding, "projectId" | "environment"> & { accountId?: string; checkoutOwner?:CheckoutRecoveryOwner };

/** Return only a positively committed value; ambiguous commit must be retried by delivery identity. */
export async function committed<T>(db: InboxDatabase, work: (tx: InboxTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

/** Store a scoped delivery before acknowledging it. Missing IDs are intentionally never deduplicated. */
export async function persistDelivery(db: InboxDatabase, binding: MerchantBinding, digest: string, supplied: InboxEnvelope): Promise<void> {
  const envelope = envelopeSchema.parse(supplied);
  const b = { ...binding };
  if (!/^[a-f0-9]{64}$/.test(digest) || envelope.provider !== b.provider || envelope.merchantRef !== b.merchantRef ||
      (b.provider !== "stripe" && envelope.eventId !== null) ||
      (envelope.classification === "unsupported" ? !envelope.review || envelope.hints.length !== 0 ||
        b.provider === "flutterwave" || (b.provider === "stripe" && envelope.eventId === null) : envelope.hints.length !== 1) ||
      envelope.hints.some(h => h.environment !== b.environment || h.merchantRef !== b.merchantRef || h.provider !== b.provider ||
        h.apiVersion !== envelope.apiVersion)) throw new RooqxError("VALIDATION_ERROR");
  await committed(db, async tx => {
    const account = await tx.db.selectFrom("merchant_provider_accounts").select("id")
      .where("project_id", "=", b.projectId).where("environment", "=", b.environment).where("id", "=", b.accountId)
      .where("provider", "=", b.provider).where("merchant_ref", "=", b.merchantRef).executeTakeFirst();
    if (!account) throw new RooqxError("VALIDATION_ERROR");
    const now = await tx.readClockTimestamp();
    const row = { id: generateUuidV7(), project_id: b.projectId, environment: b.environment, account_id: b.accountId,
      event_id: envelope.eventId, resource_ref: envelope.hints[0]?.reference ?? null, kind: envelope.hints[0]?.resource ?? "unknown",
      payload_digest: digest, envelope: JSON.stringify(envelope), ignore_reason: null, state: envelope.review ? "review" as const : "pending" as const,
      lease_owner: null, lease_until: null, next_reconcile_at: envelope.review ? null : now, last_admitted_at: null,
      last_error_code: envelope.classification === "unsupported" ? "unsupported_event" : envelope.review ? "unclassified_event" : null };
    const inserted = await tx.db.insertInto("webhook_events").values(row)
      .onConflict(c => c.columns(["project_id", "environment", "account_id", "event_id"]).doNothing())
      .returning("id").executeTakeFirst();
    if (inserted || envelope.eventId === null) return;
    const original = await tx.db.selectFrom("webhook_events").selectAll()
      .where("project_id", "=", b.projectId).where("environment", "=", b.environment).where("account_id", "=", b.accountId)
      .where("event_id", "=", envelope.eventId).forUpdate().executeTakeFirstOrThrow();
    if (original.payload_digest === digest) return;
    // A provider reusing an event ID is not an identical duplicate. Lock the original
    // to serialize contradictions; the alternate envelope retains the original ID in JSON.
    const alternate = await tx.db.selectFrom("webhook_events").select("id")
      .where("project_id", "=", b.projectId).where("environment", "=", b.environment).where("account_id", "=", b.accountId)
      .where("event_id", "is", null).where("payload_digest", "=", digest)
      .where(sql<string>`envelope->>'eventId'`, "=", envelope.eventId).executeTakeFirst();
    if (!alternate) await tx.db.insertInto("webhook_events").values({ ...row, event_id: null, state: "review",
      next_reconcile_at: null, last_error_code: "delivery_collision" }).execute();
    // An in-flight original must not complete after contradictory evidence was admitted.
    if (original.state !== "processed") await tx.db.updateTable("webhook_events").set({ state: "review", lease_owner: null,
      lease_until: null, next_reconcile_at: null, last_error_code: "delivery_collision" })
      .where("id", "=", original.id).where("project_id", "=", b.projectId).where("environment", "=", b.environment).execute();
  });
}

/** Previous scheduling metadata allows a fenced release when no read started. */
export type InboxClaim = InboxRow & { checkoutOwner?:CheckoutRecoveryOwner; previous: Pick<InboxRow, "state" | "attempts" | "last_admitted_at" | "next_reconcile_at" | "lease_until"> };

/** Admit one due row under a short, DB-clock lease; no network work runs under the lock. */
export async function claimInbox(db: InboxDatabase, scope: InboxScope): Promise<InboxClaim | undefined> {
  return committed(db, async tx => {
    const missing = await missingDateTurn(tx, scope, "repair:due:inbox:" + (scope.checkoutOwner?repairJobKey(scope.checkoutOwner):scope.accountId ?? "all"));
    const candidate = await tx.db.selectFrom("webhook_events").selectAll()
      .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
      .$if(scope.accountId !== undefined, q => q.where("account_id", "=", scope.accountId!))
      .where(inboxPartition("webhook_events",scope.checkoutOwner))
      .where(eb => eb.or([
        eb.and([eb("state", "in", ["pending", "failed"]), eb.or([eb("next_reconcile_at", "is", null), eb("next_reconcile_at", "<=", sql<Date>`clock_timestamp()`)])]),
        eb.and([eb("state", "=", "claimed"), eb.or([eb("lease_until", "is", null), eb("lease_until", "<=", sql<Date>`clock_timestamp()`)])])
      ]))// Alternate missing and dated work; expired claims use their lease deadline.
      .orderBy(sql`( (CASE WHEN state='claimed' THEN lease_until ELSE next_reconcile_at END) IS NULL ) <> ${missing}`)
      // An unsent contended row retains its due age but moves behind independent due work.
      .orderBy(sql`greatest(coalesce(CASE WHEN state='claimed' THEN lease_until ELSE next_reconcile_at END,created_at),
        coalesce(last_admitted_at,created_at))`).orderBy("id").limit(1).forUpdate().skipLocked().executeTakeFirst();
    if (!candidate) return;
    const now = await tx.readClockTimestamp();
    const claimed = await tx.db.updateTable("webhook_events").set({ state: "claimed", generation: encodePgInt8(decodePgInt8(candidate.generation) + 1n),
      lease_owner: generateUuidV7(), lease_until: new Date(now.getTime() + 60_000),
      attempts: candidate.attempts + 1, last_admitted_at: now })
      .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment).where("id", "=", candidate.id)
      .returningAll().executeTakeFirstOrThrow();
    return { ...claimed, ...(scope.checkoutOwner?{checkoutOwner:scope.checkoutOwner}:{}), previous: { state: candidate.state, attempts: candidate.attempts,
      last_admitted_at: candidate.last_admitted_at, next_reconcile_at: candidate.next_reconcile_at, lease_until: candidate.lease_until } };
  });
}

/** Release a claim that never started work; preserve due time and attempt count.
 * Keep the incremented generation so an expired previous owner cannot regain authority.
 */
export async function releaseUnsentInbox(db: InboxDatabase, claim: InboxClaim, reason: "deadline" | "contention" = "deadline"): Promise<boolean> {
  return committed(db, async tx => {
    const previous = claim.previous;
    const updated = await tx.db.updateTable("webhook_events").set({
      state: previous.state === "claimed" ? "failed" : previous.state,
      lease_owner: null, lease_until: null, attempts: previous.attempts,
      // Persist rotation across worker restarts without consuming retry allowance or changing health age.
      last_admitted_at: reason === "contention" ? sql<Date>`clock_timestamp()` : previous.last_admitted_at,
      next_reconcile_at: previous.state === "claimed" ? previous.lease_until : previous.next_reconcile_at
    }).where("project_id", "=", claim.project_id).where("environment", "=", claim.environment)
      .where("account_id", "=", claim.account_id).where("id", "=", claim.id).where("state", "=", "claimed")
      .where("generation", "=", claim.generation).where("lease_owner", "=", claim.lease_owner)
      .where("lease_until", ">", sql<Date>`clock_timestamp()`)
      .where(inboxPartition("webhook_events",claim.checkoutOwner)).returning("id").executeTakeFirst();
    return updated !== undefined;
  });
}

export type Completion = "processed" | "ignored" | "retry" | "review";
/** Finalize only a live generation; apply local domain changes in the same transaction as completion. */
export async function completeInbox(db: InboxDatabase, claim: InboxRow & {checkoutOwner?:CheckoutRecoveryOwner}, apply: (tx: InboxTx) => Promise<Completion>, canCommit: () => boolean = () => true): Promise<Completion | "stale"> {
  return committed(db, tx => completeInboxTx(tx, claim, apply, canCommit));
}

/** Complete the inbox under an additional caller-owned resource/job fence in the same transaction. */
export async function completeInboxTx(tx: InboxTx, claim: InboxRow & {checkoutOwner?:CheckoutRecoveryOwner}, apply: (tx: InboxTx) => Promise<Completion>,
  canCommit: () => boolean): Promise<Completion | "stale"> {
  const current = await tx.db.selectFrom("webhook_events").selectAll()
    .where("project_id", "=", claim.project_id).where("environment", "=", claim.environment)
    .where("account_id", "=", claim.account_id).where("id", "=", claim.id).where(inboxPartition("webhook_events",claim.checkoutOwner)).forUpdate().executeTakeFirst();
  const now = await tx.readClockTimestamp();
  if (!current || current.state !== "claimed" || current.generation !== claim.generation ||
      !current.lease_owner || current.lease_owner !== claim.lease_owner || !current.lease_until || current.lease_until <= now) return "stale";
  if (!canCommit()) throw new RooqxError("OUTCOME_UNKNOWN");
  let result = await apply(tx);
  // Do not commit domain effects if the lease expired during a lock wait in the coordinator.
  if (await tx.readClockTimestamp() >= current.lease_until || !canCommit()) throw new RooqxError("OUTCOME_UNKNOWN");
  const checkpoints = [5, 20, 80, 360, 1440, 2880, 4320].map(minutes => current.created_at.getTime() + minutes * 60_000);
  const next = checkpoints.find(at => at > now.getTime());
  if (result === "retry" && next === undefined) result = "review";
  const updated = await tx.db.updateTable("webhook_events").set({
    state: result === "retry" ? "failed" : result, lease_until: null, lease_owner: null,
    next_reconcile_at: result === "retry" ? new Date(next!) : null,
    ignore_reason: result === "ignored" ? "known_irrelevant" : null,
    last_error_code: result === "retry" ? "unresolved" : result === "review" ? "verification_required" : null
  }).where("project_id", "=", claim.project_id).where("environment", "=", claim.environment).where("id", "=", claim.id).executeTakeFirst();
  // A suppressed update or a trigger/lock wait past expiry cannot acknowledge domain effects.
  if (updated.numUpdatedRows !== 1n || await tx.readClockTimestamp() >= current.lease_until || !canCommit()) {
    throw new RooqxError("OUTCOME_UNKNOWN");
  }
  return result;
}
