import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { invalid, lockCustomer, snapshotDate, type CheckoutTx } from "../checkout/orders";
import type { CustomerRef, CustomerScope } from "../customers";
import {
  finishPendingCancellation,
  reservePendingCancellationRecovery,
  type CancellationServices,
  type CancellationStatus,
} from "./cancellations";
import { expireSubscriptionAtBoundary, recordSubscriptionLifecycleState, type LifecycleStateObservation } from "./lifecycle";
import { applyRenewalEvidence, type RenewalEvidence } from "./renewals";
import { recoverTrialFirstCollection } from "./trial-collection";
import { type BillingTarget } from "./billing";
import type { SettlementPolicy } from "../settlement";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CHECKPOINTS = [5 * MINUTE, 20 * MINUTE, 80 * MINUTE, 6 * HOUR, 24 * HOUR, 48 * HOUR, 72 * HOUR];

/**
 * Computes the next bounded F19 recovery checkpoint in UTC without restarting on wakeups.
 * Skips elapsed offsets, honors `retryAfterMs`, and escalates at 72h without inferring failure.
 */
export function nextSubscriptionCheckpoint(
  firstUncertaintyMs: number,
  nowMs: number,
  retryAfterMs = 0,
): { nextAt: Date; reviewAt: Date; escalate: boolean } {
  if (![firstUncertaintyMs, nowMs, retryAfterMs].every(Number.isSafeInteger) || firstUncertaintyMs > nowMs || retryAfterMs < 0) {
    throw new RangeError("Invalid subscription recovery policy");
  }
  const elapsed = nowMs - firstUncertaintyMs;
  const step = CHECKPOINTS.find((offset) => offset > elapsed);
  const reviewAtMs = firstUncertaintyMs + 72 * HOUR;
  const nextAtMs = Math.max(step === undefined ? nowMs + 24 * HOUR : firstUncertaintyMs + step, nowMs + retryAfterMs);
  return { nextAt: new Date(nextAtMs), reviewAt: new Date(reviewAtMs), escalate: nowMs >= reviewAtMs };
}

/** Opaque generation lease for one subscription recovery attempt. */
export interface SubscriptionLease {
  readonly subscriptionId: string;
  readonly owner: string;
  readonly generation: string;
}

// A valid cardless trial has no provider resource to poll; its local expiry is
// discovered independently, even if a stale provider checkpoint is present.
function isLocalOnlyTrial(sub: { state: string; account_id: string | null; remote_id: string | null; trial_start: Date | null; trial_end: Date | null }): boolean {
  return sub.state === "trialing" && sub.account_id === null && sub.remote_id === null &&
    sub.trial_start !== null && sub.trial_end !== null && sub.trial_start < sub.trial_end;
}

function isProviderEligible(
  sub: { state: string; next_reconcile_at: Date | null; trial_end: Date | null; paid_through: Date | null; created_at: Date },
  now: Date,
): boolean {
  if (!["incomplete", "trialing", "active", "past_due", "paused"].includes(sub.state)) return false;
  if (sub.next_reconcile_at !== null) return sub.next_reconcile_at <= now;
  if (sub.state === "trialing") return (sub.trial_end ?? sub.created_at) <= now;
  if (sub.state === "active" || sub.state === "past_due") return (sub.paid_through ?? sub.created_at) <= now;
  return sub.created_at <= now;
}

/** Atomically claims an expired or unowned subscription recovery lease using database time. */
export async function claimSubscriptionRecovery(
  tx: CheckoutTx,
  owner: CustomerRef,
  subscriptionId: string,
  ttlMs = 90_000,
  options: { respectCooldown?: boolean } = {},
): Promise<SubscriptionLease | null> {
  assertUuidV7(subscriptionId);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3_600_000) invalid();
  await lockCustomer(tx, owner);
  const sub = await tx.db
    .selectFrom("subscriptions")
    .select(["id", "state", "generation", "lease_owner", "lease_until", "attempts", "next_reconcile_at", "trial_start", "trial_end", "paid_through", "created_at", "account_id", "remote_id"])
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId)
    .where("id", "=", subscriptionId)
    .forUpdate()
    .executeTakeFirst();
  if (!sub) return null;
  const now = await tx.readClockTimestamp();
  if (sub.lease_owner !== null && sub.lease_until !== null && sub.lease_until > now) return null;
  if (isLocalOnlyTrial(sub) || ((options.respectCooldown ?? true) && !isProviderEligible(sub, now))) return null;
  const leaseOwner = generateUuidV7();
  const generation = (BigInt(sub.generation) + 1n).toString();
  await tx.db
    .updateTable("subscriptions")
    .set({
      generation,
      lease_owner: leaseOwner,
      lease_until: new Date(now.getTime() + ttlMs),
      last_admitted_at: now,
      attempts: sub.attempts + 1,
    })
    .where("id", "=", sub.id)
    .execute();
  return { subscriptionId: sub.id, owner: leaseOwner, generation };
}

/** Releases a subscription lease only while still owned and unexpired. */
export async function releaseSubscriptionRecovery(
  tx: CheckoutTx,
  owner: CustomerRef,
  lease: SubscriptionLease,
  nextReconcileAt: Date | null,
  errorCode: string | null = null,
): Promise<boolean> {
  const row = await tx.db
    .selectFrom("subscriptions")
    .select(["id", "generation", "lease_owner", "lease_until"])
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId)
    .where("id", "=", lease.subscriptionId)
    .forUpdate()
    .executeTakeFirst();
  const now = await tx.readClockTimestamp();
  if (!row || row.generation !== lease.generation || row.lease_owner !== lease.owner || !row.lease_until || row.lease_until <= now) {
    return false;
  }
  await tx.db
    .updateTable("subscriptions")
    .set({ lease_owner: null, lease_until: null, next_reconcile_at: nextReconcileAt, last_error_code: errorCode })
    .where("id", "=", row.id)
    .execute();
  return true;
}

/** Lookup result returned by provider recovery outside database locks. */
export type SubscriptionLookupOutcome =
  | { kind: "none" | "unavailable" }
  | { kind: "rate_limited"; retryAfterMs: number }
  | { kind: "lifecycle"; observation: LifecycleStateObservation }
  | { kind: "renewal"; target: BillingTarget; evidence: RenewalEvidence; policy: SettlementPolicy };

/** Scoped recovery services passed to single-subscription and bounded-sweep workers. */
export interface SubscriptionRecoveryServices {
  lookup(
    target: CustomerRef & { subscriptionId: string; accountId: string | null; remoteSubscriptionId: string | null },
    budget: { deadline: number; signal?: AbortSignal },
  ): Promise<SubscriptionLookupOutcome>;
  cancellation?: Pick<CancellationServices, "verify">;
  /** True when the latest installed read could not reach transport, including absent capability. */
  admissionDeferred?: () => boolean;
}

/**
 * Route first-collection capture replay and competing captures to the original trial authority.
 * Once a trial converts, its immutable conversion period, not mutable lifecycle state,
 * identifies first-collection work. Later renewal periods use normal renewal settlement.
 */
export async function applyRecoveredBillingEvidence(tx: CheckoutTx, target: BillingTarget, evidence: RenewalEvidence, policy: SettlementPolicy) {
  if (evidence.kind === "capture") {
    await lockCustomer(tx, target);
    const conversion = await tx.db.selectFrom("subscription_events").select("facts")
      .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
      .where("subscription_id", "=", target.subscriptionId).where("customer_id", "=", target.customerId)
      .where("fact_key", "=", "trial:converted:" + target.subscriptionId).executeTakeFirst();
    const facts = conversion?.facts;
    if (facts && typeof facts === "object" && !Array.isArray(facts) &&
        facts.periodStart === snapshotDate(evidence.billing.periodStart).toISOString()) {
      return recoverTrialFirstCollection(tx, target, evidence, policy);
    }
  }
  return applyRenewalEvidence(tx, target, evidence, policy);
}

/** A scheduler can supply its existing job fence; callbacks are database-only. */
type RecoveryCommit = <T>(work: (tx: CheckoutTx) => Promise<T>) => Promise<T>;

async function recoveryCommit<T>(db: DatabaseClient<DatabaseSchema>, fence: RecoveryCommit | undefined, work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  if (fence) return fence(work);
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

/** Recovers a pending `subscription.cancel` command by read-only verification on the original account.
 * An unsent admission defers the same command without spending its provider attempt.
 */
export async function recoverPendingCancellation(
  db: DatabaseClient<DatabaseSchema>,
  owner: CustomerRef,
  subscriptionId: string,
  services: Pick<CancellationServices, "verify">,
  options: { respectCooldown?: boolean; commit?: RecoveryCommit; signal?: AbortSignal; deadline?: number; admissionDeferred?: () => boolean } = {},
): Promise<CancellationStatus | "none" | "deferred"> {
  const reservation = await recoveryCommit(db, options.commit, (tx) => reservePendingCancellationRecovery(tx, owner, subscriptionId, options));
  if (!reservation) return "none";

  let outcome = null;
  let unsent = true;
  try {
    if (!options.signal?.aborted && Date.now() < (options.deadline ?? Infinity)) {
      unsent = false;
      outcome = await services.verify({ ...reservation.target });
    }
  } catch {
    outcome = null;
  }
  if (!unsent) unsent = options.admissionDeferred?.() === true;
  return recoveryCommit(db, options.commit, async tx => {
    const command = await tx.db.selectFrom("idempotency_keys")
      .select(["state", "generation", "lease_owner", "lease_until", "attempts"])
      .where("project_id", "=", owner.projectId).where("environment", "=", owner.environment)
      .where("owner_scope", "=", owner.customerId).where("id", "=", reservation.commandId)
      .forUpdate().executeTakeFirst();
    if (!command || command.state !== "pending" || command.generation !== reservation.generation ||
        command.lease_owner !== reservation.owner || !command.lease_until ||
        command.lease_until <= await tx.readClockTimestamp()) return "pending";
    if (unsent) {
      // Keep the pending command due and its generation advanced; no verification was sent.
      await tx.db.updateTable("idempotency_keys").set({lease_owner:null,lease_until:null,attempts:command.attempts-1})
        .where("id","=",reservation.commandId).execute();
      if (await tx.readClockTimestamp() >= command.lease_until) throw new RooqxError("OUTCOME_UNKNOWN");
      return "deferred";
    }
    const result = await finishPendingCancellation(tx, owner, reservation, outcome);
    // Canonical customer locking may outlast the command lease. Roll back any
    // completion (including audit and access events) rather than commit as an expired owner.
    if (await tx.readClockTimestamp() >= command.lease_until) throw new RooqxError("OUTCOME_UNKNOWN");
    return result;
  });
}

/**
 * Recovers one subscription under a fenced lease: resolves eligible pending cancellations,
 * runs deterministic local boundaries (never blocked by provider cooldown), then performs
 * one read-only provider lookup outside locks only when eligible.
 * Stale workers whose lease expired during lookup are fenced out without overwriting newer state.
 */
export async function recoverSubscription(
  db: DatabaseClient<DatabaseSchema>,
  owner: CustomerRef,
  subscriptionId: string,
  services: SubscriptionRecoveryServices,
  options: { leaseTtlMs?: number; deadline?: number; signal?: AbortSignal; correlationId?: string; destination?: string; respectCooldown?: boolean; commit?: RecoveryCommit; stopAfterCancellation?: boolean } = {},
): Promise<"healed" | "pending" | "busy" | "stale" | "deferred"> {
  const respectCooldown = options.respectCooldown ?? true;
  let didLocalProgress = false;
  let cancellationRead = false;
  let cancellationDeferred = false;
  if (services.cancellation) {
    const cancelOutcome = await recoverPendingCancellation(db, owner, subscriptionId, services.cancellation, { ...options, respectCooldown, ...(services.admissionDeferred ? {admissionDeferred:services.admissionDeferred} : {}) });
    if (cancelOutcome === "completed" || cancelOutcome === "review") didLocalProgress = true;
    // Shared sweep spends one provider admission per slot, even when cancellation is unresolved.
    cancellationRead = options.stopAfterCancellation === true && cancelOutcome !== "none";
    cancellationDeferred = cancelOutcome === "deferred";
  }

  // Run deterministic local boundary maintenance first so cooldown never delays expiry/promotion.
  const localCheck = await recoveryCommit(db, options.commit, (tx) =>
    expireSubscriptionAtBoundary(tx, owner, subscriptionId, options.correlationId ?? generateUuidV7(), options.destination),
  );
  if (localCheck.outcome === "canceled" || localCheck.outcome === "expired") {
    return "healed";
  }
  // A missing-date diagnosis leaves the subscription unresolved, even on the first visit.
  if (localCheck.outcome === "promoted" || localCheck.outcome === "grace_expired") {
    didLocalProgress = true;
  }

  if (cancellationRead) return didLocalProgress ? "healed" : cancellationDeferred ? "deferred" : "pending";

  const claimed = await recoveryCommit(db, options.commit, async (tx) => {
    const lease = await claimSubscriptionRecovery(tx, owner, subscriptionId, options.leaseTtlMs ?? 90_000, { respectCooldown });
    if (!lease) return null;
    const sub = await tx.db
      .selectFrom("subscriptions")
      .select(["id", "account_id", "remote_id", "paid_through", "trial_end", "created_at", "state"])
      .where("id", "=", subscriptionId)
      .executeTakeFirstOrThrow();
    return { lease, accountId: sub.account_id, remoteSubscriptionId: sub.remote_id, firstAt: (sub.paid_through ?? sub.trial_end ?? sub.created_at).getTime() };
  });
  // A fresh diagnosis during a real cooldown is recorded, not recovered; no read was due.
  if (!claimed) return didLocalProgress ? "healed" : localCheck.diagnosed ? "pending" : "busy";

  const { lease, accountId, remoteSubscriptionId, firstAt } = claimed;
  let lookup: SubscriptionLookupOutcome;
  let unsent = true;
  try {
    if (options.signal?.aborted || Date.now() >= (options.deadline ?? Infinity)) throw new RooqxError("OUTCOME_UNKNOWN");
    unsent = false;
    lookup = await services.lookup(
      { ...owner, subscriptionId, accountId, remoteSubscriptionId },
      { deadline: options.deadline ?? Date.now() + 10_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
  } catch {
    lookup = { kind: "unavailable" };
  }

  if (!unsent) unsent = services.admissionDeferred?.() === true;
  let applied: "healed" | "pending" | "deferred";
  try {
    applied = await recoveryCommit(db, options.commit, async (tx) => {
      if (options.signal?.aborted || Date.now() >= (options.deadline ?? Infinity)) throw new RooqxError("OUTCOME_UNKNOWN");
      await lockCustomer(tx, owner);
      // Read the lease without FOR UPDATE before running renewal settlement so we never
      // take a subscription row lock ahead of order/payment/attempt locks (RFC-001 F08).
      const preCheck = await tx.db
        .selectFrom("subscriptions")
        .select(["generation", "lease_owner", "lease_until", "account_id", "remote_id"])
        .where("project_id", "=", owner.projectId)
        .where("environment", "=", owner.environment)
        .where("customer_id", "=", owner.customerId)
        .where("id", "=", subscriptionId)
        .executeTakeFirst();
      const preNow = await tx.readClockTimestamp();
      if (!preCheck || preCheck.account_id !== accountId || preCheck.remote_id !== remoteSubscriptionId || preCheck.generation !== lease.generation || preCheck.lease_owner !== lease.owner || !preCheck.lease_until || preCheck.lease_until <= preNow) {
        throw new RooqxError("OUTCOME_UNKNOWN");
      }

      if (unsent) {
        // The claim advanced the fence but never reached the provider. Keep the original
        // retry/error and due age; only undo this lease's attempt increment.
        const released = await tx.db.updateTable("subscriptions").set({lease_owner:null,lease_until:null,attempts:sql<number>`attempts - 1`})
          .where("id","=",subscriptionId).where("generation","=",lease.generation)
          .where("lease_owner","=",lease.owner).where("lease_until",">",sql<Date>`clock_timestamp()`)
          .returning("id").executeTakeFirst();
        if (!released) throw new RooqxError("OUTCOME_UNKNOWN");
        return didLocalProgress ? "healed" : "deferred";
      }

      let nextAt: Date | null = null;
      let errorCode: string | null = null;
      let healed = false;

      if (lookup.kind === "lifecycle") {
        const res = await recordSubscriptionLifecycleState(tx, { ...owner, subscriptionId }, lookup.observation);
        if (res.applied) {
          healed = true;
        } else {
          const schedule = nextSubscriptionCheckpoint(Math.min(firstAt, preNow.getTime()), preNow.getTime(), 0);
          nextAt = schedule.nextAt;
          errorCode = schedule.escalate ? "verification_required" : "unresolved";
        }
      } else if (lookup.kind === "renewal") {
        if (
          lookup.target.projectId !== owner.projectId ||
          lookup.target.environment !== owner.environment ||
          lookup.target.customerId !== owner.customerId ||
          lookup.target.subscriptionId !== subscriptionId
        ) {
          invalid();
        }
        const res = await applyRecoveredBillingEvidence(tx, lookup.target, lookup.evidence, lookup.policy);
        const advanced =
          (res.kind === "capture" && res.settlement.disposition === "fulfilled") ||
          (res.kind === "failure" && !res.stale);
        if (advanced) {
          healed = true;
        } else {
          const schedule = nextSubscriptionCheckpoint(Math.min(firstAt, preNow.getTime()), preNow.getTime(), 0);
          nextAt = schedule.nextAt;
          errorCode = schedule.escalate ? "verification_required" : "unresolved";
        }
      } else {
        const boundary = await expireSubscriptionAtBoundary(
          tx,
          owner,
          subscriptionId,
          options.correlationId ?? generateUuidV7(),
          options.destination,
        );
        if (boundary.outcome === "canceled" || boundary.outcome === "expired") {
          healed = true;
        } else {
          const retryAfterMs = lookup.kind === "rate_limited" ? lookup.retryAfterMs : 0;
          const schedule = nextSubscriptionCheckpoint(Math.min(firstAt, preNow.getTime()), preNow.getTime(), retryAfterMs);
          nextAt = schedule.nextAt;
          errorCode = schedule.escalate ? "verification_required" : lookup.kind === "rate_limited" ? "rate_limited" : boundary.outcome === "missing_dates" ? "missing_dates" : "unresolved";
          if (schedule.escalate) {
            await tx.db
              .insertInto("audit_logs")
              .values({
                id: generateUuidV7(),
                project_id: owner.projectId,
                environment: owner.environment,
                action: "subscription.read.review",
                actor_ref: "subscription-repair",
                resource_ref: subscriptionId,
                command_ref: null,
                correlation_id: generateUuidV7(),
                reason_code: "verification_required",
                outcome: "recorded",
              })
              .execute();
          }
        }
      }

      // Re-verify ownership and expiry under FOR UPDATE after domain work; throwing rolls back all writes.
      const row = await tx.db
        .selectFrom("subscriptions")
        .select(["id", "generation", "lease_owner", "lease_until", "state", "paid_through", "cancel_at", "next_reconcile_at", "last_error_code"])
        .where("project_id", "=", owner.projectId)
        .where("environment", "=", owner.environment)
        .where("customer_id", "=", owner.customerId)
        .where("id", "=", subscriptionId)
        .forUpdate()
        .executeTakeFirst();
      const postNow = await tx.readClockTimestamp();
      if (!row || row.generation !== lease.generation || row.lease_owner !== lease.owner || !row.lease_until || row.lease_until <= postNow) {
        throw new RooqxError("OUTCOME_UNKNOWN");
      }
      if (healed) {
        // Historical settlement may leave the current coverage and an already-due poll
        // unchanged. A fulfilled old invoice is not a reason to poll again immediately.
        // Do not replace a newer checkpoint or clear a separate outstanding error.
        const due = row.next_reconcile_at === null || row.next_reconcile_at <= postNow;
        const active = ["active", "past_due", "trialing", "incomplete", "paused"].includes(row.state);
        if (lookup.kind === "renewal" && due && active) {
          const boundary = row.cancel_at && row.paid_through && row.cancel_at < row.paid_through ? row.cancel_at : row.paid_through;
          const checkpoint = row.state === "active" && !row.last_error_code && boundary && boundary > postNow
            ? boundary : nextSubscriptionCheckpoint(Math.min(firstAt, postNow.getTime()), postNow.getTime()).nextAt;
          if (!await releaseSubscriptionRecovery(tx, owner, lease, checkpoint, row.last_error_code)) throw new RooqxError("OUTCOME_UNKNOWN");
        } else {
          await tx.db.updateTable("subscriptions").set({ lease_owner: null, lease_until: null }).where("id", "=", subscriptionId).execute();
        }
      } else {
        if (!await releaseSubscriptionRecovery(tx, owner, lease, nextAt, errorCode)) throw new RooqxError("OUTCOME_UNKNOWN");
      }
      return healed ? ("healed" as const) : didLocalProgress ? ("healed" as const) : ("pending" as const);
    });
  } catch (err) {
    if (err instanceof RooqxError && err.code === "OUTCOME_UNKNOWN") return "stale";
    throw err;
  }
  return applied;
}

// Count pending due commands even during peer ownership; only ready commands enter selection.
function subscriptionCandidates(scope: CustomerScope) {
  return sql`
        WITH due_cancellations AS MATERIALIZED (
          SELECT k.owner_scope, k.resource_id,
            min(coalesce(k.next_reconcile_at,k.created_at)) AS due_at,
            min(greatest(coalesce(k.next_reconcile_at,k.created_at),k.last_admitted_at)) FILTER (
              WHERE k.lease_until IS NULL OR k.lease_until <= statement_timestamp()
            ) AS ready_at
          FROM idempotency_keys k
          WHERE k.project_id=${scope.projectId} AND k.environment=${scope.environment}
            AND k.operation_kind='subscription.cancel' AND k.state='pending'
            AND coalesce(k.next_reconcile_at,k.created_at)<=statement_timestamp()
          GROUP BY k.owner_scope, k.resource_id
        ), candidates AS (
          SELECT
            s.id,
            s.customer_id,
            s.next_reconcile_at IS NULL AS missing_date,
            s.last_admitted_at,
            CASE
              -- Valid unbound trials have a local boundary, not a remote checkpoint.
              WHEN s.state = 'trialing' AND s.account_id IS NULL AND s.remote_id IS NULL
                AND s.trial_start < s.trial_end THEN NULL
              WHEN s.next_reconcile_at IS NOT NULL THEN s.next_reconcile_at
              WHEN s.state = 'trialing' THEN coalesce(s.trial_end, s.created_at)
              WHEN s.state IN ('active', 'past_due') THEN coalesce(s.paid_through, s.created_at)
              ELSE s.created_at
            END AS provider_due_at,
            CASE
              -- Expiry and grace need a complete interval; a partial date alone cannot end access.
              WHEN s.revoked_at IS NOT NULL AND s.revoked_at <= statement_timestamp() THEN s.revoked_at
              WHEN s.cancel_at IS NOT NULL AND s.cancel_at <= statement_timestamp() THEN s.cancel_at
              WHEN s.state = 'trialing' AND s.remote_id IS NULL AND s.trial_start < s.trial_end AND s.trial_end <= statement_timestamp() THEN s.trial_end
              WHEN s.state = 'active' AND s.auto_renew = FALSE AND s.paid_from < s.paid_through AND s.paid_through <= statement_timestamp() THEN s.paid_through
              WHEN s.state = 'active' AND s.auto_renew = TRUE AND s.paid_from < s.paid_through AND (s.paid_through + interval '24 hours') <= statement_timestamp() THEN (s.paid_through + interval '24 hours')
              WHEN s.state IN ('active', 'past_due') THEN (
                SELECT min(b.period_start)
                FROM billing_occurrences b
                INNER JOIN purchase_receipts r
                  ON r.project_id = b.project_id
                 AND r.environment = b.environment
                 AND r.order_id = b.order_id
                 AND r.customer_id = b.customer_id
                WHERE b.project_id = s.project_id
                  AND b.environment = s.environment
                  AND b.customer_id = s.customer_id
                  AND b.subscription_id = s.id
                  AND b.account_id = s.account_id
                  AND b.plan_key = s.plan_key
                  AND b.collection_state = 'paid'
                  AND b.period_start < b.period_end
                  AND b.period_start <= statement_timestamp()
                  AND (s.paid_through IS NULL OR b.period_end > s.paid_through)
                  AND (s.cancel_at IS NULL OR b.period_start < s.cancel_at)
              )
              ELSE NULL
            END AS local_due_at,
            CASE
              -- Diagnose malformed intervals once in the normal lanes, behind actionable boundaries.
              WHEN s.renewal_state IS DISTINCT FROM 'missing_dates' AND s.state = 'trialing'
                AND (s.trial_start IS NULL OR s.trial_end IS NULL OR s.trial_start >= s.trial_end)
                THEN least(coalesce(s.next_reconcile_at,s.trial_end,s.created_at),statement_timestamp())
              WHEN s.renewal_state IS DISTINCT FROM 'missing_dates' AND s.state IN ('active','past_due')
                AND (s.paid_from IS NULL OR s.paid_through IS NULL OR s.paid_from >= s.paid_through)
                THEN least(coalesce(s.next_reconcile_at,s.paid_through,s.created_at),statement_timestamp())
              ELSE NULL
            END AS diagnosis_due_at,
            cancellation.due_at AS cancel_due_at,
            cancellation.ready_at AS cancel_ready_at,
            (s.lease_until IS NULL OR s.lease_until <= statement_timestamp()) AS lease_free
          FROM subscriptions s
          LEFT JOIN due_cancellations cancellation
            ON cancellation.resource_id=s.id AND cancellation.owner_scope=s.customer_id::text
          WHERE s.project_id = ${scope.projectId}
            AND s.environment = ${scope.environment}
            AND s.state IN ('incomplete', 'trialing', 'active', 'past_due', 'paused')
          UNION ALL
          -- Local access may end before the remote command is confirmed. Discover terminal
          -- subscriptions from due commands only; never restart their ordinary polling.
          SELECT s.id, s.customer_id, s.next_reconcile_at IS NULL, s.last_admitted_at,
            NULL::timestamptz, NULL::timestamptz, NULL::timestamptz, cancellation.due_at, cancellation.ready_at,
            false
          FROM due_cancellations cancellation
          JOIN subscriptions s ON s.id=cancellation.resource_id
            AND s.customer_id::text=cancellation.owner_scope
          WHERE s.project_id = ${scope.projectId}
            AND s.environment = ${scope.environment}
            AND s.state IN ('canceled', 'expired')
        ), eligible AS MATERIALIZED (
          -- An already-admitted cancellation retains due age but rotates through the
          -- normal lanes when blocked; a real local boundary always remains urgent.
          SELECT *, (local_due_at IS NOT NULL OR
            (cancel_ready_at IS NOT NULL AND cancel_ready_at = cancel_due_at)) AS urgent
          FROM candidates WHERE (lease_free AND provider_due_at <= statement_timestamp())
            OR local_due_at IS NOT NULL OR diagnosis_due_at IS NOT NULL OR cancel_ready_at IS NOT NULL
        )`;
}

/** Count due subscriptions, including provider work currently leased by another worker. */
export async function subscriptionBacklog(tx: CheckoutTx, scope: CustomerScope) {
  const row = (await sql<{remaining: string; oldest: Date | null}>`
    ${subscriptionCandidates(scope)}
    SELECT count(*)::text AS remaining,
      min(least(provider_due_at, local_due_at, diagnosis_due_at, cancel_due_at)) AS oldest
    FROM candidates WHERE provider_due_at <= statement_timestamp()
      OR local_due_at IS NOT NULL OR diagnosis_due_at IS NOT NULL OR cancel_due_at IS NOT NULL
  `.execute(tx.db)).rows[0]!;
  return {remaining: Number(row.remaining), oldestAt: row.oldest?.getTime() ?? null};
}

/**
 * Runs one bounded sweep of eligible local boundaries, provider lookups (respecting cooldown),
 * and pending cancellations in deterministic `(eligible_due_at, id)` order within the deadline budget.
 */
export async function recoverDueSubscriptions(
  db: DatabaseClient<DatabaseSchema>,
  scope: CustomerScope,
  services: SubscriptionRecoveryServices,
  options: { limit: number; deadline: number; signal?: AbortSignal; leaseTtlMs?: number; commit?: RecoveryCommit; destination?: string; stopAfterCancellation?: boolean },
): Promise<{ processed: number; healed: number; skipped: number; deferred: number; error: "partial_failure" | "deadline" | null }> {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 25) invalid();
  const discovery = await recoveryCommit(db, options.commit, async (tx) => {
    const rows = (
      await sql<{ id: string; customer_id: string }>`
        ${subscriptionCandidates(scope)}, turn AS (
          INSERT INTO job_leases(id,project_id,environment,job_key,generation)
          SELECT ${generateUuidV7()}::uuid,${scope.projectId}::uuid,${scope.environment},'repair:due:subscription-recovery',1
          WHERE EXISTS(SELECT 1 FROM eligible WHERE NOT urgent)
            AND (SELECT count(*) FROM eligible WHERE urgent)<${options.limit}
          ON CONFLICT(project_id,environment,job_key) DO UPDATE SET generation=job_leases.generation+1
          RETURNING generation%2=1 AS missing
        )
        SELECT id, customer_id
        FROM eligible
        -- Urgent-only runs do not spend a normal lane's next opportunity.
        -- Rotate an unsent claim behind other due work without changing its real due age.
        ORDER BY CASE WHEN urgent THEN 0
          WHEN missing_date = (SELECT missing FROM turn) THEN 1 ELSE 2 END, least(
          CASE WHEN cancel_ready_at IS NOT NULL THEN cancel_ready_at
            WHEN lease_free AND provider_due_at <= statement_timestamp() THEN greatest(provider_due_at,last_admitted_at)
            ELSE 'infinity'::timestamptz END,
          coalesce(local_due_at, 'infinity'::timestamptz),
          CASE WHEN diagnosis_due_at IS NOT NULL THEN greatest(diagnosis_due_at,last_admitted_at)
            ELSE 'infinity'::timestamptz END
        ), id
        LIMIT ${options.limit}
      `.execute(tx.db)
    ).rows;
    return rows;
  });

  let processed = 0;
  let healed = 0;
  let skipped = 0;
  let deferred = 0;
  let error: "partial_failure" | "deadline" | null = null;

  for (const row of discovery) {
    if (options.signal?.aborted || Date.now() >= options.deadline) {
      deferred++;
      error = "deadline";
      continue;
    }
    try {
      const outcome = await recoverSubscription(
        db,
        { ...scope, customerId: row.customer_id },
        row.id,
        services,
        {
          ...options,
          deadline: options.deadline,
          respectCooldown: true,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}),
        },
      );
      if (outcome === "deferred") deferred++;
      else if (outcome === "busy" || outcome === "stale") skipped++;
      else {
        processed++;
        if (outcome === "healed") healed++;
      }
    } catch {
      error = "partial_failure";
    }
  }
  return { processed, healed, skipped, deferred, error };
}
