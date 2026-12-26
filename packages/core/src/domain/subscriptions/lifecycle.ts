import type { Selectable } from "kysely";
import type { SubscriptionsTable } from "../../infra/database/schema";
import { assertUuidV7 } from "../../infra/database/uuid";
import { invalid, lockCustomer, snapshotDate, type CheckoutTx } from "../checkout/orders";
import type { CustomerRef } from "../customers";
import { resolveEffectiveCoverage } from "./plans";
import { opaqueIdentity, snapshotPeriod } from "./terms";
import { lockTrialSubscription, recordTrialEvent } from "./trial-records";

type Subscription = Selectable<SubscriptionsTable>;

/** Bounded grace for previously paid auto-renewing subscriptions with unknown collection status (RFC-001 F10). */
export const RENEWAL_GRACE_MS = 24 * 60 * 60 * 1000;

const NO_GRACE_STATES = new Set(["failed", "action_required", "missing_dates", "review", "grace_expired"]);

/** Lifecycle state and half-open UTC boundary facts handed to Task 028 (entitlements). */
export interface SubscriptionLifecycleFacts {
  readonly subscriptionId: string;
  readonly state: Subscription["state"];
  readonly planKey: string;
  readonly activePlanRevisionId: string | null;
  readonly autoRenew: boolean;
  readonly renewalState: string | null;
  readonly hasAccess: boolean;
  readonly coverageKind: "paid" | "grace" | "trial" | "none";
  readonly inGrace: boolean;
  readonly missingDates: boolean;
  readonly needsRepair: boolean;
  readonly paidFrom: Date | null;
  readonly paidThrough: Date | null;
  readonly trialStart: Date | null;
  readonly trialEnd: Date | null;
  readonly cancelAt: Date | null;
  readonly revokedAt: Date | null;
  readonly graceEndsAt: Date | null;
  readonly effectiveEnd: Date | null;
}

/**
 * Pure, deterministic half-open UTC boundary evaluator for one subscription snapshot.
 * Never grants indefinite access when required dates are missing, and never grants grace
 * after intentional cancellation, revocation, confirmed failure, or trial expiry.
 */
export function evaluateSubscriptionLifecycle(
  sub: Subscription,
  now: Date,
  activePlanRevisionId: string | null,
): SubscriptionLifecycleFacts {
  const decision = snapshotDate(now);
  const nowMs = decision.getTime();
  const base = {
    subscriptionId: sub.id,
    state: sub.state,
    planKey: sub.plan_key,
    activePlanRevisionId,
    autoRenew: sub.auto_renew,
    renewalState: sub.renewal_state,
    paidFrom: sub.paid_from,
    paidThrough: sub.paid_through,
    trialStart: sub.trial_start,
    trialEnd: sub.trial_end,
    cancelAt: sub.cancel_at,
    revokedAt: sub.revoked_at,
  };

  if (sub.revoked_at !== null && sub.revoked_at.getTime() <= nowMs) {
    return { ...base, hasAccess: false, coverageKind: "none", inGrace: false, missingDates: false, needsRepair: false, graceEndsAt: null, effectiveEnd: sub.revoked_at };
  }
  if (sub.state === "canceled" || sub.state === "expired" || sub.state === "incomplete" || sub.state === "paused") {
    return { ...base, hasAccess: false, coverageKind: "none", inGrace: false, missingDates: false, needsRepair: sub.state === "incomplete", graceEndsAt: null, effectiveEnd: sub.cancel_at ?? sub.revoked_at ?? null };
  }
  if (sub.state === "trialing") {
    if (!sub.trial_start || !sub.trial_end || sub.trial_start >= sub.trial_end) {
      return { ...base, hasAccess: false, coverageKind: "none", inGrace: false, missingDates: true, needsRepair: true, graceEndsAt: null, effectiveEnd: null };
    }
    const trialCap = sub.cancel_at && sub.cancel_at < sub.trial_end ? sub.cancel_at : sub.trial_end;
    const active = sub.trial_start.getTime() <= nowMs && nowMs < trialCap.getTime();
    return { ...base, hasAccess: active, coverageKind: active ? "trial" : "none", inGrace: false, missingDates: false, needsRepair: !active, graceEndsAt: null, effectiveEnd: trialCap };
  }

  // Active and past_due subscriptions require explicit finite paid boundaries.
  if (!sub.paid_from || !sub.paid_through || sub.paid_from >= sub.paid_through) {
    return { ...base, hasAccess: false, coverageKind: "none", inGrace: false, missingDates: true, needsRepair: true, graceEndsAt: null, effectiveEnd: null };
  }
  // Consider cancellation/revocation boundaries before applying any paid or grace window (RFC-001 F10).
  const caps = [sub.paid_through, sub.cancel_at, sub.revoked_at].filter((d): d is Date => d !== null);
  const hardCap = new Date(Math.min(...caps.map((d) => d.getTime())));
  if (sub.paid_from.getTime() <= nowMs && nowMs < hardCap.getTime()) {
    // Earned paid time stays accessible until hardCap; action_required flags repair and denies post-period grace.
    const blocked = sub.renewal_state === "missing_dates";
    return {
      ...base,
      hasAccess: !blocked,
      coverageKind: blocked ? "none" : "paid",
      inGrace: false,
      missingDates: false,
      needsRepair: blocked || sub.renewal_state === "action_required",
      graceEndsAt: null,
      effectiveEnd: hardCap,
    };
  }

  // Only previously paid, auto-renewing active subscriptions with unknown renewal status qualify for grace.
  const graceEligible =
    sub.state === "active" &&
    sub.auto_renew &&
    sub.cancel_at === null &&
    sub.revoked_at === null &&
    (sub.renewal_state === null || !NO_GRACE_STATES.has(sub.renewal_state));
  if (!graceEligible) {
    return { ...base, hasAccess: false, coverageKind: "none", inGrace: false, missingDates: false, needsRepair: sub.state === "active" && sub.cancel_at !== null && nowMs >= sub.cancel_at.getTime(), graceEndsAt: null, effectiveEnd: hardCap };
  }

  // Anchor grace strictly to paid_through so repeated failures never reset it.
  const graceEndsAt = new Date(sub.paid_through.getTime() + RENEWAL_GRACE_MS);
  const inGrace = nowMs >= sub.paid_through.getTime() && nowMs < graceEndsAt.getTime();
  return {
    ...base,
    hasAccess: inGrace,
    coverageKind: inGrace ? "grace" : "none",
    inGrace,
    missingDates: false,
    needsRepair: true,
    graceEndsAt,
    effectiveEnd: graceEndsAt,
  };
}

async function evaluateEffectiveLifecycle(tx: CheckoutTx, owner: CustomerRef, sub: Subscription, now: Date): Promise<SubscriptionLifecycleFacts> {
  if (sub.account_id === null || sub.plan_revision_id === null) {
    return evaluateSubscriptionLifecycle(sub, now, null);
  }
  const effective = await resolveEffectiveCoverage(tx, owner, sub, now);
  return evaluateSubscriptionLifecycle(
    { ...sub, paid_from: effective.paidFrom, paid_through: effective.paidThrough },
    now,
    effective.planRevisionId,
  );
}

/** Reads lifecycle state and boundary facts using the database clock. */
export async function readSubscriptionLifecycle(
  tx: CheckoutTx,
  owner: CustomerRef,
  subscriptionId: string,
): Promise<SubscriptionLifecycleFacts> {
  assertUuidV7(owner.projectId);
  assertUuidV7(owner.customerId);
  assertUuidV7(subscriptionId);
  if (owner.environment !== "test" && owner.environment !== "live") invalid();
  const sub = await tx.db
    .selectFrom("subscriptions")
    .selectAll()
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId)
    .where("id", "=", subscriptionId)
    .executeTakeFirst();
  if (!sub) invalid();
  const now = await tx.readClockTimestamp();
  return evaluateEffectiveLifecycle(tx, owner, sub, now);
}

/** Lists lifecycle facts for every subscription owned by one authorized customer. */
export async function listSubscriptionLifecycles(
  tx: CheckoutTx,
  owner: CustomerRef,
): Promise<SubscriptionLifecycleFacts[]> {
  assertUuidV7(owner.projectId);
  assertUuidV7(owner.customerId);
  if (owner.environment !== "test" && owner.environment !== "live") invalid();
  const rows = await tx.db
    .selectFrom("subscriptions")
    .selectAll()
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("customer_id", "=", owner.customerId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  const now = await tx.readClockTimestamp();
  const results: SubscriptionLifecycleFacts[] = [];
  for (const sub of rows) {
    results.push(await evaluateEffectiveLifecycle(tx, owner, sub, now));
  }
  return results;
}

/** Verified non-settlement lifecycle observation recorded with separate effective and delivery times. */
export type LifecycleStateObservation = {
  source: "local" | "lookup";
  factKey: string;
  correlationId: string;
  effectiveAt: Date;
  destination?: string | undefined;
} & (
  | { kind: "paused" | "action_required" | "past_due" | "failed" | "missing_dates" | "review" | "expired" }
  | { kind: "reactivated"; periodStart: Date; periodEnd: Date }
  | { kind: "scheduled_stop"; cancelAt: Date }
  | { kind: "revoked_immediately"; revokedAt: Date }
);

/**
 * Applies a verified lifecycle state transition under canonical customer-then-subscription locks.
 * Preserves earned coverage on pause/failure unless effective revocation applies, and never allows
 * a stale failure to demote a later verified paid period.
 */
export async function recordSubscriptionLifecycleState(
  tx: CheckoutTx,
  target: CustomerRef & { subscriptionId: string },
  input: LifecycleStateObservation,
): Promise<{ applied: boolean; state: Subscription["state"] }> {
  const owner = { projectId: target.projectId, environment: target.environment, customerId: target.customerId };
  opaqueIdentity(input.factKey);
  assertUuidV7(input.correlationId);
  const effectiveAt = snapshotDate(input.effectiveAt);
  if (input.destination !== undefined) opaqueIdentity(input.destination);

  await lockCustomer(tx, owner);
  const sub = await lockTrialSubscription(tx, owner, target.subscriptionId);
  const existing = await tx.db
    .selectFrom("subscription_events")
    .select("id")
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("subscription_id", "=", sub.id)
    .where("fact_key", "=", input.factKey)
    .executeTakeFirst();
  if (existing) return { applied: false, state: sub.state };

  const now = await tx.readClockTimestamp();
  const isTerminal = sub.state === "canceled" || sub.state === "expired";
  const effective =
    sub.account_id !== null && sub.plan_revision_id !== null
      ? await resolveEffectiveCoverage(tx, owner, sub, now)
      : { paidFrom: sub.paid_from, paidThrough: sub.paid_through, planRevisionId: sub.plan_revision_id ?? "" };

  // Compute authority watermarks strictly from coverage and applied events effective at or before `now`
  // so future-dated renewal evidence (e.g. an early adjacent payment) never blocks a current pause.
  const nowMs = now.getTime();
  const priorEvents = await tx.db
    .selectFrom("subscription_events")
    .select(["kind", "facts"])
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("subscription_id", "=", sub.id)
    .where("kind", "in", ["renewal_paid", "subscription_paused", "subscription_reactivated"])
    .execute();
  const readDateMs = (value: unknown, key: string): number | null => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = (value as Record<string, unknown>)[key];
    if (typeof raw !== "string") return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  };
  const wasApplied = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
    return (value as Record<string, unknown>).applied !== false;
  };
  let latestCoverageAt: number | null =
    effective.paidFrom && effective.paidFrom.getTime() <= nowMs ? effective.paidFrom.getTime() : null;
  let latestPauseAt: number | null = null;
  let latestReactivateAt: number | null = null;
  for (const evt of priorEvents) {
    const ms = readDateMs(evt.facts, "effectiveAt");
    if (ms === null || !wasApplied(evt.facts) || ms > nowMs) continue;
    if (evt.kind === "renewal_paid") {
      const periodStartMs = readDateMs(evt.facts, "periodStart");
      if (periodStartMs !== null && periodStartMs > nowMs) continue;
      const authorityMs = periodStartMs !== null ? Math.max(ms, periodStartMs) : ms;
      if (latestCoverageAt === null || authorityMs > latestCoverageAt) latestCoverageAt = authorityMs;
    } else if (evt.kind === "subscription_reactivated") {
      const periodStartMs = readDateMs(evt.facts, "periodStart");
      if (periodStartMs !== null && periodStartMs > nowMs) continue;
      const authorityMs = periodStartMs !== null ? Math.max(ms, periodStartMs) : ms;
      if (latestCoverageAt === null || authorityMs > latestCoverageAt) latestCoverageAt = authorityMs;
      if (latestReactivateAt === null || ms > latestReactivateAt) latestReactivateAt = ms;
    } else if (evt.kind === "subscription_paused") {
      if (latestPauseAt === null || ms > latestPauseAt) latestPauseAt = ms;
    }
  }
  const effectiveMs = effectiveAt.getTime();
  const hasActivePaidWindow =
    effective.paidFrom !== null &&
    effective.paidThrough !== null &&
    effective.paidFrom.getTime() <= nowMs &&
    nowMs < effective.paidThrough.getTime();
  const hasFiniteDates =
    sub.state === "trialing"
      ? sub.trial_start !== null && sub.trial_end !== null && sub.trial_start < sub.trial_end
      : effective.paidFrom !== null && effective.paidThrough !== null && effective.paidFrom < effective.paidThrough;

  let nextState: Subscription["state"] = sub.state;
  let applied = false;
  let ignoredReason: string | null = null;
  const update: Partial<Pick<Selectable<SubscriptionsTable>, "state" | "renewal_state" | "auto_renew" | "cancel_at" | "revoked_at" | "paid_from" | "paid_through" | "next_reconcile_at" | "last_error_code">> = {};
  const facts: Record<string, string | boolean | null> = { effectiveAt: effectiveAt.toISOString(), kind: input.kind };

  switch (input.kind) {
    case "paused":
      if (isTerminal) ignoredReason = "terminal_state";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      else if (latestCoverageAt !== null && effectiveMs < latestCoverageAt) ignoredReason = "stale_before_coverage";
      else if (latestReactivateAt !== null && effectiveMs < latestReactivateAt) ignoredReason = "stale_before_reactivation";
      else {
        applied = true;
        nextState = "paused";
        update.state = "paused";
        update.renewal_state = "paused";
        update.next_reconcile_at = new Date(nowMs + RENEWAL_GRACE_MS);
      }
      break;
    case "action_required":
      if (isTerminal) ignoredReason = "terminal_state";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      else if (latestCoverageAt !== null && effectiveMs < latestCoverageAt) ignoredReason = "stale_before_coverage";
      else {
        applied = true;
        update.renewal_state = "action_required";
        update.last_error_code = "action_required";
        update.next_reconcile_at = new Date(nowMs + 5 * 60_000);
      }
      break;
    case "past_due":
    case "failed":
      if (isTerminal || sub.state === "paused") ignoredReason = isTerminal ? "terminal_state" : "paused_state";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      else if (latestCoverageAt !== null && effectiveMs < latestCoverageAt) ignoredReason = "stale_before_coverage";
      else {
        applied = true;
        nextState = "past_due";
        update.state = "past_due";
        update.renewal_state = "failed";
        update.last_error_code = "renewal_failed";
        update.next_reconcile_at = new Date(nowMs + 5 * 60_000);
      }
      break;
    case "missing_dates":
      if (isTerminal) ignoredReason = "terminal_state";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      else if (latestCoverageAt !== null && effectiveMs < latestCoverageAt) ignoredReason = "stale_before_coverage";
      else if (hasFiniteDates && (hasActivePaidWindow || (sub.state === "trialing" && sub.trial_end !== null && now < sub.trial_end))) {
        ignoredReason = "active_finite_coverage";
      } else {
        applied = true;
        update.renewal_state = "missing_dates";
        update.last_error_code = "missing_dates";
        update.next_reconcile_at = now;
      }
      break;
    case "review":
      if (isTerminal) ignoredReason = "terminal_state";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      else if (latestCoverageAt !== null && effectiveMs < latestCoverageAt) ignoredReason = "stale_before_coverage";
      else {
        applied = true;
        update.renewal_state = "review";
        update.last_error_code = "verification_required";
        update.next_reconcile_at = now;
      }
      break;
    case "reactivated": {
      if (isTerminal) invalid();
      const period = snapshotPeriod(input.periodStart, input.periodEnd);
      facts.periodStart = period.start.toISOString();
      facts.periodEnd = period.end.toISOString();
      if (sub.state !== "paused") ignoredReason = "not_paused";
      else if (sub.revoked_at !== null) ignoredReason = "revoked";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      // Strict `>` prevents equal or older reactivation claims from undoing a pause.
      else if (latestPauseAt !== null && effectiveMs <= latestPauseAt) ignoredReason = "stale_or_tied_pause";
      else if (sub.cancel_at !== null && period.end > sub.cancel_at) ignoredReason = "exceeds_cancel_at";
      else if (effective.paidThrough !== null && period.end < effective.paidThrough) ignoredReason = "shortens_coverage";
      else {
        applied = true;
        nextState = "active";
        update.state = "active";
        update.renewal_state = null;
        update.paid_from = period.start;
        update.paid_through = period.end;
        update.last_error_code = null;
        update.next_reconcile_at = sub.cancel_at ?? period.end;
      }
      break;
    }
    case "scheduled_stop": {
      const cancelAt = snapshotDate(input.cancelAt);
      if (isTerminal) ignoredReason = "terminal_state";
      else {
        // Keep the earliest authoritative cancellation stop when competing stops arrive.
        const effectiveStop = sub.cancel_at && sub.cancel_at < cancelAt ? sub.cancel_at : cancelAt;
        applied = true;
        update.auto_renew = false;
        update.cancel_at = effectiveStop;
        if (effectiveStop <= now && effectiveAt <= now) {
          nextState = "canceled";
          update.state = "canceled";
          update.next_reconcile_at = null;
        } else {
          update.next_reconcile_at = effectiveStop > now ? effectiveStop : now;
        }
        facts.cancelAt = effectiveStop.toISOString();
      }
      break;
    }
    case "revoked_immediately": {
      const revokedAt = snapshotDate(input.revokedAt);
      const effectiveRevokedAt = sub.revoked_at && sub.revoked_at < revokedAt ? sub.revoked_at : revokedAt;
      applied = true;
      update.auto_renew = false;
      update.revoked_at = effectiveRevokedAt;
      // Only end access immediately once both revocation and observation effective times have arrived.
      if (effectiveRevokedAt <= now && effectiveAt <= now) {
        nextState = "canceled";
        update.state = "canceled";
        update.next_reconcile_at = null;
      } else {
        update.next_reconcile_at = effectiveRevokedAt > now ? effectiveRevokedAt : now;
      }
      facts.revokedAt = effectiveRevokedAt.toISOString();
      break;
    }
    case "expired":
      if (isTerminal) ignoredReason = "terminal_state";
      else if (effectiveMs > nowMs) ignoredReason = "future_observation";
      else if (latestCoverageAt !== null && effectiveMs < latestCoverageAt) ignoredReason = "stale_before_coverage";
      else if (hasActivePaidWindow && effective.paidThrough !== null && effectiveMs < effective.paidThrough.getTime()) {
        ignoredReason = "before_paid_through";
      } else {
        applied = true;
        nextState = "expired";
        update.state = "expired";
        update.auto_renew = false;
        update.next_reconcile_at = null;
      }
      break;
  }

  facts.applied = applied;
  if (ignoredReason) facts.ignoredReason = ignoredReason;
  if (applied && Object.keys(update).length > 0) {
    await tx.db.updateTable("subscriptions").set(update).where("id", "=", sub.id).execute();
  }
  await recordTrialEvent(tx, owner, sub.id, {
    key: input.factKey,
    kind: "subscription_" + input.kind,
    source: input.source,
    at: now,
    correlationId: input.correlationId,
    // Keep non-applied evidence durably audited without emitting false state-change deliveries.
    destination: applied ? input.destination : undefined,
    facts,
  });
  return { applied, state: nextState };
}

// The diagnosis is not a provider result. Preserve the existing retry deadline
// and error (including a real throttle); initialize only an absent deadline to
// its discovery fallback, not to a fresh timestamp on every visit.
async function markMissingDates(tx: CheckoutTx, sub: Subscription, now: Date): Promise<boolean> {
  if (sub.renewal_state === "missing_dates") return false;
  const fallback = sub.state === "trialing" ? sub.trial_end : sub.paid_through;
  await tx.db.updateTable("subscriptions").set({
    renewal_state: "missing_dates",
    ...(sub.last_error_code === null ? { last_error_code: "missing_dates" } : {}),
    ...(sub.next_reconcile_at === null ? { next_reconcile_at: new Date(Math.min((fallback ?? sub.created_at).getTime(), now.getTime())) } : {}),
  }).where("id", "=", sub.id).execute();
  return true;
}

/**
 * Enforces deterministic local boundary transitions at database time: missing dates enter repair,
 * scheduled cancellations become terminal canceled (releasing the slot without resetting trial claims),
 * early paid renewals promote at their start boundary, local cardless trials expire, and unknown
 * renewals past the 24h grace become past_due.
 */
export async function expireSubscriptionAtBoundary(
  tx: CheckoutTx,
  owner: CustomerRef,
  subscriptionId: string,
  correlationId: string,
  destination?: string,
): Promise<{ outcome: "none" | "missing_dates" | "canceled" | "expired" | "grace_expired" | "promoted"; needsRepair: boolean; diagnosed?: boolean }> {
  assertUuidV7(correlationId);
  if (destination !== undefined) opaqueIdentity(destination);
  await lockCustomer(tx, owner);
  const sub = await lockTrialSubscription(tx, owner, subscriptionId);
  const now = await tx.readClockTimestamp();

  if (sub.state === "canceled" || sub.state === "expired") {
    return { outcome: "none", needsRepair: false };
  }
  if (sub.revoked_at !== null && sub.revoked_at <= now) {
    await tx.db.updateTable("subscriptions").set({ state: "canceled", auto_renew: false, next_reconcile_at: null }).where("id", "=", sub.id).execute();
    await recordTrialEvent(tx, owner, sub.id, {
      key: "boundary:revoked:" + sub.id,
      kind: "subscription_revoked_immediately",
      source: "local",
      at: now,
      correlationId,
      destination,
      facts: { effectiveAt: sub.revoked_at.toISOString(), revokedAt: sub.revoked_at.toISOString() },
    });
    return { outcome: "canceled", needsRepair: false };
  }

  if (sub.cancel_at !== null && sub.cancel_at <= now) {
    await tx.db.updateTable("subscriptions").set({ state: "canceled", auto_renew: false, next_reconcile_at: null }).where("id", "=", sub.id).execute();
    await recordTrialEvent(tx, owner, sub.id, {
      key: "boundary:canceled:" + sub.id,
      kind: "subscription_canceled",
      source: "local",
      at: now,
      correlationId,
      destination,
      facts: { effectiveAt: sub.cancel_at.toISOString(), cancelAt: sub.cancel_at.toISOString() },
    });
    return { outcome: "canceled", needsRepair: false };
  }

  if (sub.state === "trialing") {
    if (!sub.trial_start || !sub.trial_end || sub.trial_start >= sub.trial_end) {
      const diagnosed = await markMissingDates(tx, sub, now);
      return { outcome: "missing_dates", needsRepair: true, diagnosed };
    }
    if (sub.trial_end <= now && sub.remote_id === null) {
      await tx.db.updateTable("subscriptions").set({ state: "expired", auto_renew: false, next_reconcile_at: null }).where("id", "=", sub.id).execute();
      await recordTrialEvent(tx, owner, sub.id, {
        key: "boundary:trial-expired:" + sub.id,
        kind: "subscription_expired",
        source: "local",
        at: now,
        correlationId,
        destination,
        facts: { effectiveAt: sub.trial_end.toISOString(), trialEnd: sub.trial_end.toISOString() },
      });
      return { outcome: "expired", needsRepair: false };
    }
    return { outcome: "none", needsRepair: sub.trial_end <= now };
  }

  if (sub.state === "active" || sub.state === "past_due") {
    let current = sub;
    if (sub.account_id !== null && sub.plan_revision_id !== null) {
      const effective = await resolveEffectiveCoverage(tx, owner, sub, now);
      if (
        effective.paidFrom &&
        effective.paidThrough &&
        (sub.paid_through === null || effective.paidThrough.getTime() > sub.paid_through.getTime())
      ) {
        current = await tx.db
          .updateTable("subscriptions")
          .set({
            state: "active",
            paid_from: effective.paidFrom,
            paid_through: effective.paidThrough,
            renewal_state: null,
            last_error_code: null,
            next_reconcile_at: sub.cancel_at ?? effective.paidThrough,
          })
          .where("id", "=", sub.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        if (now < effective.paidThrough) {
          return { outcome: "promoted", needsRepair: false };
        }
      }
    }
    if (!current.paid_from || !current.paid_through || current.paid_from >= current.paid_through) {
      const diagnosed = await markMissingDates(tx, current, now);
      return { outcome: "missing_dates", needsRepair: true, diagnosed };
    }
    if (current.state === "active" && now >= current.paid_through && !current.auto_renew) {
      await tx.db.updateTable("subscriptions").set({ state: "expired", next_reconcile_at: null }).where("id", "=", current.id).execute();
      return { outcome: "expired", needsRepair: false };
    }
    const graceEndsAt = new Date(current.paid_through.getTime() + RENEWAL_GRACE_MS);
    if (current.state === "active" && now >= graceEndsAt) {
      await tx.db.updateTable("subscriptions").set({ state: "past_due", renewal_state: "grace_expired", last_error_code: "grace_expired", next_reconcile_at: new Date(now.getTime() + 60 * 60_000) }).where("id", "=", current.id).execute();
      await recordTrialEvent(tx, owner, current.id, {
        key: "boundary:grace-expired:" + current.id + ":" + current.paid_through.toISOString(),
        kind: "subscription_grace_expired",
        source: "local",
        at: now,
        correlationId,
        destination,
        facts: { effectiveAt: graceEndsAt.toISOString(), paidThrough: current.paid_through.toISOString() },
      });
      return { outcome: "grace_expired", needsRepair: true };
    }
  }
  return { outcome: "none", needsRepair: false };
}
