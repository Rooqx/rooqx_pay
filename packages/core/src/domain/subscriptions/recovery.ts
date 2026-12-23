import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { invalid, lockCustomer, type CheckoutTx } from "../checkout/orders";
import type { CustomerRef, CustomerScope } from "../customers";
import {
  finishPendingCancellation,
  reservePendingCancellationRecovery,
  type CancellationServices,
  type CancellationStatus,
} from "./cancellations";
import { expireSubscriptionAtBoundary, recordSubscriptionLifecycleState, type LifecycleStateObservation } from "./lifecycle";
import { applyRenewalEvidence, type RenewalEvidence } from "./renewals";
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
    .select(["id", "state", "generation", "lease_owner", "lease_until", "attempts", "next_reconcile_at", "trial_end", "paid_through", "created_at"])
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId)
    .where("id", "=", subscriptionId)
    .forUpdate()
    .executeTakeFirst();
  if (!sub) return null;
  const now = await tx.readClockTimestamp();
  if (sub.lease_owner !== null && sub.lease_until !== null && sub.lease_until > now) return null;
  if ((options.respectCooldown ?? true) && !isProviderEligible(sub, now)) return null;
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
}

/** Recovers a pending `subscription.cancel` command by read-only verification on the original account. */
export async function recoverPendingCancellation(
  db: DatabaseClient<DatabaseSchema>,
  owner: CustomerRef,
  subscriptionId: string,
  services: Pick<CancellationServices, "verify">,
  options: { respectCooldown?: boolean } = {},
): Promise<CancellationStatus | "none"> {
  const admitted = await runTransaction(db, (tx) => reservePendingCancellationRecovery(tx, owner, subscriptionId, options));
  if (admitted.status !== "committed") throw admitted.error;
  const reservation = admitted.value;
  if (!reservation) return "none";

  let outcome = null;
  try {
    outcome = await services.verify({ ...reservation.target });
  } catch {
    outcome = null;
  }
  const finished = await runTransaction(db, (tx) => finishPendingCancellation(tx, owner, reservation, outcome));
  if (finished.status !== "committed") throw finished.error;
  return finished.value;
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
  options: { leaseTtlMs?: number; deadline?: number; signal?: AbortSignal; correlationId?: string; destination?: string; respectCooldown?: boolean } = {},
): Promise<"healed" | "pending" | "busy" | "stale"> {
  const respectCooldown = options.respectCooldown ?? true;
  let didLocalProgress = false;
  if (services.cancellation) {
    const cancelOutcome = await recoverPendingCancellation(db, owner, subscriptionId, services.cancellation, { respectCooldown });
    if (cancelOutcome === "completed" || cancelOutcome === "review") didLocalProgress = true;
  }

  // Run deterministic local boundary maintenance first so cooldown never delays expiry/promotion.
  const localCheck = await runTransaction(db, (tx) =>
    expireSubscriptionAtBoundary(tx, owner, subscriptionId, options.correlationId ?? generateUuidV7(), options.destination),
  );
  if (localCheck.status !== "committed") throw localCheck.error;
  if (localCheck.value.outcome === "canceled" || localCheck.value.outcome === "expired") {
    return "healed";
  }
  if (localCheck.value.outcome === "promoted" || localCheck.value.outcome === "grace_expired" || localCheck.value.outcome === "missing_dates") {
    didLocalProgress = true;
  }

  const claimed = await runTransaction(db, async (tx) => {
    const lease = await claimSubscriptionRecovery(tx, owner, subscriptionId, options.leaseTtlMs ?? 90_000, { respectCooldown });
    if (!lease) return null;
    const sub = await tx.db
      .selectFrom("subscriptions")
      .select(["id", "account_id", "remote_id", "paid_through", "trial_end", "created_at", "state"])
      .where("id", "=", subscriptionId)
      .executeTakeFirstOrThrow();
    return { lease, accountId: sub.account_id, remoteSubscriptionId: sub.remote_id, firstAt: (sub.paid_through ?? sub.trial_end ?? sub.created_at).getTime() };
  });
  if (claimed.status !== "committed") throw claimed.error;
  if (!claimed.value) return didLocalProgress ? "healed" : "busy";

  const { lease, accountId, remoteSubscriptionId, firstAt } = claimed.value;
  let lookup: SubscriptionLookupOutcome;
  try {
    lookup = await services.lookup(
      { ...owner, subscriptionId, accountId, remoteSubscriptionId },
      { deadline: options.deadline ?? Date.now() + 10_000, ...(options.signal ? { signal: options.signal } : {}) },
    );
  } catch {
    lookup = { kind: "unavailable" };
  }

  let applied: Awaited<ReturnType<typeof runTransaction<DatabaseSchema, "healed" | "pending">>>;
  try {
    applied = await runTransaction(db, async (tx) => {
      await lockCustomer(tx, owner);
      // Read the lease without FOR UPDATE before running renewal settlement so we never
      // take a subscription row lock ahead of order/payment/attempt locks (RFC-001 F08).
      const preCheck = await tx.db
        .selectFrom("subscriptions")
        .select(["generation", "lease_owner", "lease_until"])
        .where("project_id", "=", owner.projectId)
        .where("environment", "=", owner.environment)
        .where("customer_id", "=", owner.customerId)
        .where("id", "=", subscriptionId)
        .executeTakeFirst();
      const preNow = await tx.readClockTimestamp();
      if (!preCheck || preCheck.generation !== lease.generation || preCheck.lease_owner !== lease.owner || !preCheck.lease_until || preCheck.lease_until <= preNow) {
        throw new RooqxError("OUTCOME_UNKNOWN");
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
        const res = await applyRenewalEvidence(tx, lookup.target, lookup.evidence, lookup.policy);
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
        .select(["id", "generation", "lease_owner", "lease_until"])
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
        await tx.db.updateTable("subscriptions").set({ lease_owner: null, lease_until: null }).where("id", "=", subscriptionId).execute();
      } else {
        await releaseSubscriptionRecovery(tx, owner, lease, nextAt, errorCode);
      }
      return healed ? ("healed" as const) : didLocalProgress ? ("healed" as const) : ("pending" as const);
    });
  } catch (err) {
    if (err instanceof RooqxError && err.code === "OUTCOME_UNKNOWN") return "stale";
    throw err;
  }
  if (applied.status !== "committed") throw applied.error;
  return applied.value;
}

/**
 * Runs one bounded sweep of eligible local boundaries, provider lookups (respecting cooldown),
 * and pending cancellations in deterministic `(eligible_due_at, id)` order within the deadline budget.
 */
export async function recoverDueSubscriptions(
  db: DatabaseClient<DatabaseSchema>,
  scope: CustomerScope,
  services: SubscriptionRecoveryServices,
  options: { limit: number; deadline: number; signal?: AbortSignal; leaseTtlMs?: number },
): Promise<{ processed: number; healed: number; skipped: number; deferred: number; error: "partial_failure" | "deadline" | null }> {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 25) invalid();
  const discovery = await runTransaction(db, async (tx) => {
    const rows = (
      await sql<{ id: string; customer_id: string }>`
        WITH candidates AS (
          SELECT
            s.id,
            s.customer_id,
            s.next_reconcile_at IS NULL AS missing_date,
            CASE
              WHEN s.next_reconcile_at IS NOT NULL THEN s.next_reconcile_at
              WHEN s.state = 'trialing' THEN coalesce(s.trial_end, s.created_at)
              WHEN s.state IN ('active', 'past_due') THEN coalesce(s.paid_through, s.created_at)
              ELSE s.created_at
            END AS provider_due_at,
            CASE
              WHEN s.revoked_at IS NOT NULL AND s.revoked_at <= statement_timestamp() THEN s.revoked_at
              WHEN s.cancel_at IS NOT NULL AND s.cancel_at <= statement_timestamp() THEN s.cancel_at
              WHEN s.state = 'trialing' AND s.remote_id IS NULL AND s.trial_end IS NOT NULL AND s.trial_end <= statement_timestamp() THEN s.trial_end
              WHEN s.state = 'active' AND s.auto_renew = FALSE AND s.paid_through IS NOT NULL AND s.paid_through <= statement_timestamp() THEN s.paid_through
              WHEN s.state = 'active' AND s.auto_renew = TRUE AND s.paid_through IS NOT NULL AND (s.paid_through + interval '24 hours') <= statement_timestamp() THEN (s.paid_through + interval '24 hours')
              WHEN s.state = 'trialing' AND (s.trial_start IS NULL OR s.trial_end IS NULL OR s.trial_start >= s.trial_end) AND s.renewal_state IS DISTINCT FROM 'missing_dates' THEN s.created_at
              WHEN s.state IN ('active', 'past_due') AND (s.paid_from IS NULL OR s.paid_through IS NULL OR s.paid_from >= s.paid_through) AND s.renewal_state IS DISTINCT FROM 'missing_dates' THEN s.created_at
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
            (
              SELECT min(coalesce(k.next_reconcile_at, k.created_at))
              FROM idempotency_keys k
              WHERE k.project_id = s.project_id
                AND k.environment = s.environment
                AND k.owner_scope = s.customer_id::text
                AND k.operation_kind = 'subscription.cancel'
                AND k.resource_id = s.id
                AND k.state = 'pending'
                AND (k.lease_until IS NULL OR k.lease_until <= statement_timestamp())
                AND coalesce(k.next_reconcile_at, k.created_at) <= statement_timestamp()
            ) AS cancel_due_at,
            (s.lease_until IS NULL OR s.lease_until <= statement_timestamp()) AS lease_free
          FROM subscriptions s
          WHERE s.project_id = ${scope.projectId}
            AND s.environment = ${scope.environment}
            AND s.state IN ('incomplete', 'trialing', 'active', 'past_due', 'paused')
        ), eligible AS MATERIALIZED (
          SELECT *, (local_due_at IS NOT NULL OR cancel_due_at IS NOT NULL) AS urgent
          FROM candidates WHERE (lease_free AND provider_due_at <= statement_timestamp())
            OR local_due_at IS NOT NULL OR cancel_due_at IS NOT NULL
        ), turn AS (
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
        ORDER BY CASE WHEN urgent THEN 0
          WHEN missing_date = (SELECT missing FROM turn) THEN 1 ELSE 2 END, least(
          CASE WHEN lease_free AND provider_due_at <= statement_timestamp() THEN provider_due_at ELSE 'infinity'::timestamptz END,
          coalesce(local_due_at, 'infinity'::timestamptz),
          coalesce(cancel_due_at, 'infinity'::timestamptz)
        ), id
        LIMIT ${options.limit}
      `.execute(tx.db)
    ).rows;
    return rows;
  });
  if (discovery.status !== "committed") throw discovery.error;

  let processed = 0;
  let healed = 0;
  let skipped = 0;
  let deferred = 0;
  let error: "partial_failure" | "deadline" | null = null;

  for (const row of discovery.value) {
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
          deadline: options.deadline,
          respectCooldown: true,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}),
        },
      );
      if (outcome === "busy" || outcome === "stale") skipped++;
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
