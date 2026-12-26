import { createHash } from "node:crypto";
import type { ValidatedVaultConfig } from "../../foundation/config";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { sealSecret, useSecret, type EncryptedValue, type SecretContext, type VaultAuthority } from "../../infra/vault/cipher";
import { invalid, lockCustomer, snapshotDate, type CheckoutTx } from "../checkout/orders";
import type { CustomerRef } from "../customers";
import { opaqueIdentity } from "./terms";
import { lockTrialSubscription, recordTrialEvent, trialConflict } from "./trial-records";

export type CancellationMode = "period_end" | "immediate";
export type CancellationStatus = "pending" | "completed" | "review";

/** Authorized cancellation request; defaults to `period_end` when `mode` is omitted. */
export interface CancellationRequest {
  owner: CustomerRef;
  subscriptionId: string;
  commandKey: string;
  correlationId: string;
  actor: string;
  reason: string;
  mode?: CancellationMode;
  destination?: string | undefined;
}

/** Redacted identity of a persisted cancellation command passed to provider services (zero secrets/tokens). */
export interface CancellationTarget {
  readonly projectId: string;
  readonly environment: "test" | "live";
  readonly accountId: string;
  readonly remoteSubscriptionId: string;
  readonly reference: string;
  readonly mode: CancellationMode;
}

/** Verified provider outcome from rereading the original subscription resource. */
export type VerifiedCancellationOutcome =
  | { kind: "scheduled_stop"; accountId: string; remoteSubscriptionId: string; cancelAt: Date; effectiveAt: Date }
  | { kind: "revoked_immediately"; accountId: string; remoteSubscriptionId: string; revokedAt: Date; effectiveAt: Date }
  | { kind: "still_active"; accountId: string; remoteSubscriptionId: string; retryAfterMs?: number };

/**
 * Provider-backed cancellation services executed strictly outside database transactions.
 * `send` runs at most once after the command is durably persisted as `pending`.
 * `verify` rereads the original resource on the original account without changing accounts or keys.
 */
export interface CancellationServices {
  readonly supportsImmediateCancellation?: boolean;
  send(target: CancellationTarget): Promise<void>;
  verify(target: CancellationTarget): Promise<VerifiedCancellationOutcome | null>;
}

/** Scope context for sealing/opening Paystack cancellation tokens under vault purpose `cancellation-token`. */
export interface CancellationTokenScope {
  readonly app: string;
  readonly projectId: string;
  readonly environment: "test" | "live";
  readonly accountId: string;
  readonly merchantRef: string;
  readonly subscriptionId: string;
  readonly credentialVersion: number;
}

function tokenContext(scope: CancellationTokenScope): SecretContext {
  return {
    app: scope.app,
    projectId: scope.projectId,
    environment: scope.environment,
    provider: "paystack",
    merchantRef: scope.merchantRef,
    accountId: scope.accountId,
    secretId: scope.subscriptionId,
    purpose: "cancellation-token",
    credentialVersion: scope.credentialVersion,
  };
}

/** Seals a Paystack cancellation token with authenticated vault context so plaintext never enters logs or events. */
export async function protectCancellationToken(
  vault: ValidatedVaultConfig,
  salt: Buffer,
  scope: CancellationTokenScope,
  token: string,
  authority: VaultAuthority,
): Promise<EncryptedValue> {
  opaqueIdentity(token);
  return sealSecret(vault, salt, tokenContext(scope), Buffer.from(token, "utf8"), authority);
}

/** Opens a sealed Paystack cancellation token for a single synchronous consumer; buffer is wiped on return. */
export function useCancellationToken(
  vault: ValidatedVaultConfig,
  salt: Buffer,
  scope: CancellationTokenScope,
  value: EncryptedValue,
  authority: VaultAuthority,
  consume: (token: string) => void,
): void {
  useSecret(vault, salt, tokenContext(scope), value, authority, (bytes) => {
    consume(bytes.toString("utf8"));
  });
}

const CANCEL_OP = "subscription.cancel";
const CANCEL_LEASE_MS = 60_000;
const CANCEL_CHECKPOINTS_MS = [5 * 60_000, 20 * 60_000, 80 * 60_000, 6 * 3600_000, 24 * 3600_000, 48 * 3600_000, 72 * 3600_000];

function nextCancelCheck(firstMs: number, nowMs: number, retryAfterMs = 0) {
  const elapsed = nowMs - firstMs;
  const step = CANCEL_CHECKPOINTS_MS.find((offset) => offset > elapsed);
  const reviewAt = firstMs + 72 * 3600_000;
  const nextAt = Math.max(step === undefined ? nowMs + 24 * 3600_000 : firstMs + step, nowMs + Math.max(0, retryAfterMs));
  return { nextAt: new Date(nextAt), escalate: nowMs >= reviewAt };
}

type SavedCancel = {
  version: 1;
  subscriptionId: string;
  mode: CancellationMode;
  accountId: string;
  remoteSubscriptionId: string;
  correlationId: string;
  actor: string;
  reason: string;
  destination: string | null;
  firstUncertainAt: number;
};

type CancelReservation =
  | { kind: "completed" | "review" | "pending" }
  | {
      kind: "verify";
      commandId: string;
      owner: string;
      generation: string;
      send: boolean;
      target: CancellationTarget;
      saved: SavedCancel;
    };

function cancelIntentHash(subscriptionId: string, mode: CancellationMode, destination: string | undefined): string {
  // Exclude actor and reason so authorized staff can resume the same cancellation command (RFC-003 F03).
  return createHash("sha256").update(JSON.stringify([1, subscriptionId, mode, destination ?? null])).digest("hex");
}

function validateRequest(request: CancellationRequest) {
  assertUuidV7(request.owner.projectId);
  assertUuidV7(request.owner.customerId);
  assertUuidV7(request.subscriptionId);
  assertUuidV7(request.correlationId);
  if (request.owner.environment !== "test" && request.owner.environment !== "live") invalid();
  opaqueIdentity(request.commandKey);
  opaqueIdentity(request.actor);
  opaqueIdentity(request.reason);
  if (request.destination !== undefined) opaqueIdentity(request.destination);
  const mode: CancellationMode = request.mode ?? "period_end";
  if (mode !== "period_end" && mode !== "immediate") invalid();
  return { ...request, owner: { ...request.owner }, mode };
}

async function appendAudit(
  tx: CheckoutTx,
  owner: CustomerRef,
  action: string,
  actor: string,
  resourceId: string,
  commandId: string | null,
  correlationId: string,
  reasonCode: string | null,
  outcome: string,
) {
  await tx.db
    .insertInto("audit_logs")
    .values({
      id: generateUuidV7(),
      project_id: owner.projectId,
      environment: owner.environment,
      action,
      actor_ref: actor,
      resource_ref: resourceId,
      command_ref: commandId,
      correlation_id: correlationId,
      reason_code: reasonCode,
      outcome,
    })
    .execute();
}

async function reserveCancellation(
  tx: CheckoutTx,
  input: ReturnType<typeof validateRequest>,
  services: CancellationServices | undefined,
): Promise<CancelReservation> {
  const { owner, subscriptionId, mode, commandKey, actor, reason, correlationId, destination } = input;
  const hash = cancelIntentHash(subscriptionId, mode, destination);
  await tx.db
    .insertInto("idempotency_keys")
    .values({
      id: generateUuidV7(),
      project_id: owner.projectId,
      environment: owner.environment,
      owner_scope: owner.customerId,
      operation_kind: CANCEL_OP,
      business_key: commandKey,
      hash_version: 1,
      request_hash: hash,
      state: "claimed",
    })
    .onConflict((c) => c.doNothing())
    .execute();
  const command = await tx.db
    .selectFrom("idempotency_keys")
    .selectAll()
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("owner_scope", "=", owner.customerId)
    .where("operation_kind", "=", CANCEL_OP)
    .where("business_key", "=", commandKey)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (command.hash_version !== 1 || command.request_hash !== hash) trialConflict();

  await lockCustomer(tx, owner);
  const sub = await lockTrialSubscription(tx, owner, subscriptionId);
  // Existing completed legacy command with no event is allowed as historical
  // fallback; an existing veto fact must agree exactly with the scoped command.
  async function terminalVeto(create:boolean) {
    if(sub.remote_id!==null||!["canceled","expired"].includes(sub.state)) return;
      const terms=sub.trial_terms;
      if(terms && typeof terms==="object" && !Array.isArray(terms) && terms.version===1 && terms.kind==="cardless" &&
        sub.account_id===null && sub.paid_from===null && sub.paid_through===null) {
        const claim=await tx.db.selectFrom("trial_claims").select("id").where("project_id","=",owner.projectId)
          .where("environment","=",owner.environment).where("customer_id","=",owner.customerId)
          .where("subscription_id","=",sub.id).where("plan_key","=",sub.plan_key).executeTakeFirst();
        if(!claim) invalid();
        const key="cancel:conversion-veto:"+command.id;
        const facts={version:1,claimId:claim.id,subscriptionId:sub.id,commandId:command.id,mode,disposition:"local_terminal"};
        const prior=await tx.db.selectFrom("subscription_events").selectAll().where("project_id","=",owner.projectId)
          .where("environment","=",owner.environment).where("customer_id","=",owner.customerId)
          .where("subscription_id","=",sub.id).where("fact_key","=",key).executeTakeFirst();
        if(prior) {
          const saved=prior.facts;
          if(prior.kind!=="trial_conversion_vetoed" || prior.source!=="local" || !saved || typeof saved!=="object" ||
            Array.isArray(saved) || Object.entries(facts).some(([k,v])=>saved[k]!==v)) trialConflict();
        } else if(create) await recordTrialEvent(tx,owner,sub.id,{key,kind:"trial_conversion_vetoed",source:"local",at:await tx.readClockTimestamp(),correlationId,facts});
      }
  }
  if (command.state === "completed" || command.state === "review") {
    if(command.state==="completed") await terminalVeto(false);
    return { kind: command.state };
  }

  const competing = await tx.db
    .selectFrom("idempotency_keys")
    .select("id")
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("owner_scope", "=", owner.customerId)
    .where("operation_kind", "=", CANCEL_OP)
    .where("resource_id", "=", subscriptionId)
    .where("state", "in", ["pending", "review"])
    .where("id", "!=", command.id)
    .executeTakeFirst();
  if (competing) trialConflict();

  const now = await tx.readClockTimestamp();
  const localOnly = sub.remote_id === null;
  if (localOnly) {
    if (sub.state === "canceled" || sub.state === "expired") {
      await terminalVeto(true);
      await tx.db.updateTable("idempotency_keys").set({ state: "completed", resource_id: sub.id, outcome: "applied", next_reconcile_at: null }).where("id", "=", command.id).execute();
      return { kind: "completed" };
    }
    if (mode === "immediate") {
      await tx.db.updateTable("subscriptions").set({ state: "canceled", auto_renew: false, revoked_at: now, next_reconcile_at: null }).where("id", "=", sub.id).execute();
      await recordTrialEvent(tx, owner, sub.id, {
        key: "cancel:revoked:" + command.id,
        kind: "subscription_revoked_immediately",
        source: "local",
        at: now,
        correlationId,
        destination,
        facts: { actor, reason, mode, revokedAt: now.toISOString(), effectiveAt: now.toISOString() },
      });
    } else {
      const stopAt = sub.trial_end ?? sub.paid_through;
      if (!stopAt) invalid();
      await tx.db.updateTable("subscriptions").set({ auto_renew: false, cancel_at: stopAt, ...(stopAt <= now ? { state: "canceled" as const, next_reconcile_at: null } : { next_reconcile_at: stopAt }) }).where("id", "=", sub.id).execute();
      await recordTrialEvent(tx, owner, sub.id, {
        key: "cancel:scheduled:" + command.id,
        kind: "subscription_scheduled_stop",
        source: "local",
        at: now,
        correlationId,
        destination,
        facts: { actor, reason, mode, cancelAt: stopAt.toISOString(), effectiveAt: now.toISOString() },
      });
    }
    await tx.db.updateTable("idempotency_keys").set({ state: "completed", resource_id: sub.id, outcome: "applied", next_reconcile_at: null }).where("id", "=", command.id).execute();
    await appendAudit(tx, owner, "subscription.cancel", actor, sub.id, command.id, correlationId, reason, "completed");
    return { kind: "completed" };
  }

  if (!services || !sub.account_id || !sub.remote_id) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  if (command.state === "claimed" && (sub.state === "canceled" || sub.state === "expired")) {
    // Never dispatch a fresh provider cancellation for an already-terminal subscription.
    invalid();
  }
  const account = await tx.db
    .selectFrom("merchant_provider_accounts")
    .select(["verified_at", "disabled_at"])
    .where("id", "=", sub.account_id)
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .executeTakeFirst();
  if (!account || account.verified_at === null) invalid();
  // First send requires an enabled account; disabled accounts still permit read-only recovery verify.
  if (command.state === "claimed" && account.disabled_at !== null) invalid();
  if (mode === "immediate" && services.supportsImmediateCancellation !== true) {
    // Reject unsupported immediate cancellation before marking pending or contacting the provider.
    throw new RooqxError("UNSUPPORTED_CAPABILITY");
  }
  if (command.state === "pending" && command.lease_owner !== null && command.lease_until !== null && command.lease_until > now) {
    return { kind: "pending" };
  }

  const send = command.state === "claimed";
  const saved: SavedCancel = send
    ? {
        version: 1,
        subscriptionId: sub.id,
        mode,
        accountId: sub.account_id,
        remoteSubscriptionId: sub.remote_id,
        correlationId,
        actor,
        reason,
        destination: destination ?? null,
        firstUncertainAt: now.getTime(),
      }
    : (command.safe_response as unknown as SavedCancel);
  if (!saved || saved.version !== 1 || saved.accountId !== sub.account_id || saved.remoteSubscriptionId !== sub.remote_id) {
    throw new RooqxError("OUTCOME_UNKNOWN");
  }

  const leaseOwner = generateUuidV7();
  const generation = (BigInt(command.generation) + 1n).toString();
  await tx.db
    .updateTable("idempotency_keys")
    .set({
      state: "pending",
      resource_id: sub.id,
      generation,
      lease_owner: leaseOwner,
      lease_until: new Date(now.getTime() + CANCEL_LEASE_MS),
      last_admitted_at: now,
      next_reconcile_at: new Date(now.getTime() + 5 * 60_000),
      attempts: command.attempts + 1,
      safe_response: JSON.stringify(saved),
    })
    .where("id", "=", command.id)
    .execute();
  await appendAudit(tx, owner, "subscription.cancel", actor, sub.id, command.id, saved.correlationId, reason, send ? "pending_send" : "pending_verify");
  return {
    kind: "verify",
    commandId: command.id,
    owner: leaseOwner,
    generation,
    send,
    saved,
    target: {
      projectId: owner.projectId,
      environment: owner.environment,
      accountId: saved.accountId,
      remoteSubscriptionId: saved.remoteSubscriptionId,
      reference: command.id,
      mode: saved.mode,
    },
  };
}

/** Claims an existing pending cancellation command for read-only verification recovery (`send = false`). */
export async function reservePendingCancellationRecovery(
  tx: CheckoutTx,
  owner: CustomerRef,
  subscriptionId: string,
  options: { respectCooldown?: boolean } = {},
): Promise<Extract<CancelReservation, { kind: "verify" }> | null> {
  const command = await tx.db
    .selectFrom("idempotency_keys")
    .selectAll()
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .where("owner_scope", "=", owner.customerId)
    .where("operation_kind", "=", CANCEL_OP)
    .where("resource_id", "=", subscriptionId)
    .where("state", "=", "pending")
    .forUpdate()
    .executeTakeFirst();
  if (!command) return null;
  const now = await tx.readClockTimestamp();
  if (command.lease_owner !== null && command.lease_until !== null && command.lease_until > now) return null;
  if (options.respectCooldown && (command.next_reconcile_at ?? command.created_at) > now) return null;
  const saved = command.safe_response as unknown as SavedCancel;
  if (!saved || saved.version !== 1 || saved.subscriptionId !== subscriptionId) return null;
  const leaseOwner = generateUuidV7();
  const generation = (BigInt(command.generation) + 1n).toString();
  await tx.db
    .updateTable("idempotency_keys")
    .set({
      generation,
      lease_owner: leaseOwner,
      lease_until: new Date(now.getTime() + CANCEL_LEASE_MS),
      last_admitted_at: now,
      attempts: command.attempts + 1,
    })
    .where("id", "=", command.id)
    .execute();
  return {
    kind: "verify",
    commandId: command.id,
    owner: leaseOwner,
    generation,
    send: false,
    saved,
    target: {
      projectId: owner.projectId,
      environment: owner.environment,
      accountId: saved.accountId,
      remoteSubscriptionId: saved.remoteSubscriptionId,
      reference: command.id,
      mode: saved.mode,
    },
  };
}

/** Finalizes a pending cancellation command under its active command lease and canonical customer/subscription locks. */
export async function finishPendingCancellation(
  tx: CheckoutTx,
  owner: CustomerRef,
  reservation: Extract<CancelReservation, { kind: "verify" }>,
  outcome: VerifiedCancellationOutcome | null,
): Promise<CancellationStatus> {
  const command = await tx.db
    .selectFrom("idempotency_keys")
    .selectAll()
    .where("id", "=", reservation.commandId)
    .where("project_id", "=", owner.projectId)
    .where("environment", "=", owner.environment)
    .forUpdate()
    .executeTakeFirst();
  if (!command) return "pending";
  if (command.state === "completed" || command.state === "review") return command.state;
  const now = await tx.readClockTimestamp();
  if (command.generation !== reservation.generation || command.lease_owner !== reservation.owner || !command.lease_until || command.lease_until <= now) {
    return "pending";
  }

  await lockCustomer(tx, owner);
  const sub = await lockTrialSubscription(tx, owner, reservation.saved.subscriptionId);
  const { saved } = reservation;

  if (!outcome || outcome.kind === "still_active") {
    const schedule = nextCancelCheck(saved.firstUncertainAt, now.getTime(), outcome?.kind === "still_active" ? outcome.retryAfterMs : 0);
    await tx.db
      .updateTable("idempotency_keys")
      .set({
        lease_owner: null,
        lease_until: null,
        next_reconcile_at: schedule.nextAt,
        last_error_code: schedule.escalate ? "verification_required" : "unresolved",
      })
      .where("id", "=", command.id)
      .execute();
    if (schedule.escalate) {
      await appendAudit(tx, owner, "subscription.cancel.review", saved.actor, sub.id, command.id, saved.correlationId, "verification_required", "escalated");
    }
    return "pending";
  }

  if (
    command.resource_id !== saved.subscriptionId ||
    sub.account_id !== saved.accountId ||
    sub.remote_id !== saved.remoteSubscriptionId ||
    outcome.accountId !== saved.accountId ||
    outcome.remoteSubscriptionId !== saved.remoteSubscriptionId
  ) {
    await tx.db
      .updateTable("idempotency_keys")
      .set({ state: "review", lease_owner: null, lease_until: null, next_reconcile_at: null, last_error_code: "scope_mismatch" })
      .where("id", "=", command.id)
      .execute();
    await appendAudit(tx, owner, "subscription.cancel.review", saved.actor, sub.id, command.id, saved.correlationId, "scope_mismatch", "review");
    return "review";
  }

  // Contradictory cancellation mode (e.g. immediate revocation returned for a period-end request)
  // must never silently complete or end access early.
  const modeMatches =
    (saved.mode === "period_end" && outcome.kind === "scheduled_stop") ||
    (saved.mode === "immediate" && outcome.kind === "revoked_immediately");
  const effectiveAt = snapshotDate(outcome.effectiveAt);
  if (!modeMatches) {
    await tx.db
      .updateTable("idempotency_keys")
      .set({ state: "review", lease_owner: null, lease_until: null, next_reconcile_at: null, last_error_code: "mode_mismatch" })
      .where("id", "=", command.id)
      .execute();
    await recordTrialEvent(tx, owner, sub.id, {
      key: "cancel:review:" + command.id,
      kind: "subscription_cancel_review",
      source: "lookup",
      at: now,
      correlationId: saved.correlationId,
      facts: {
        actor: saved.actor,
        reason: saved.reason,
        requestedMode: saved.mode,
        observedKind: outcome.kind,
        effectiveAt: effectiveAt.toISOString(),
        reviewReason: "mode_mismatch",
      },
    });
    await appendAudit(tx, owner, "subscription.cancel.review", saved.actor, sub.id, command.id, saved.correlationId, "mode_mismatch", "review");
    return "review";
  }

  if (outcome.kind === "scheduled_stop") {
    const cancelAt = snapshotDate(outcome.cancelAt);
    if (effectiveAt > now) {
      await tx.db
        .updateTable("idempotency_keys")
        .set({ state: "review", lease_owner: null, lease_until: null, next_reconcile_at: null, last_error_code: "future_effective_time" })
        .where("id", "=", command.id)
        .execute();
      await recordTrialEvent(tx, owner, sub.id, {
        key: "cancel:review:" + command.id,
        kind: "subscription_cancel_review",
        source: "lookup",
        at: now,
        correlationId: saved.correlationId,
        facts: {
          actor: saved.actor,
          reason: saved.reason,
          requestedMode: saved.mode,
          observedKind: outcome.kind,
          cancelAt: cancelAt.toISOString(),
          effectiveAt: effectiveAt.toISOString(),
          reviewReason: "future_effective_time",
        },
      });
      await appendAudit(tx, owner, "subscription.cancel.review", saved.actor, sub.id, command.id, saved.correlationId, "future_effective_time", "review");
      return "review";
    }
    const stop = sub.cancel_at && sub.cancel_at < cancelAt ? sub.cancel_at : cancelAt;
    await tx.db
      .updateTable("subscriptions")
      .set({
        auto_renew: false,
        cancel_at: stop,
        ...(stop <= now ? { state: "canceled" as const, next_reconcile_at: null } : { next_reconcile_at: stop }),
      })
      .where("id", "=", sub.id)
      .execute();
    await recordTrialEvent(tx, owner, sub.id, {
      key: "cancel:scheduled:" + command.id,
      kind: "subscription_scheduled_stop",
      source: "lookup",
      at: now,
      correlationId: saved.correlationId,
      destination: saved.destination ?? undefined,
      facts: { actor: saved.actor, reason: saved.reason, mode: saved.mode, cancelAt: stop.toISOString(), effectiveAt: effectiveAt.toISOString() },
    });
  } else {
    const revokedAt = snapshotDate(outcome.revokedAt);
    // An immediate revocation carrying a future effective or revocation timestamp is contradictory
    // and must be held in review rather than terminating earned access today.
    if (effectiveAt > now || revokedAt > now) {
      await tx.db
        .updateTable("idempotency_keys")
        .set({ state: "review", lease_owner: null, lease_until: null, next_reconcile_at: null, last_error_code: "future_revocation" })
        .where("id", "=", command.id)
        .execute();
      await recordTrialEvent(tx, owner, sub.id, {
        key: "cancel:review:" + command.id,
        kind: "subscription_cancel_review",
        source: "lookup",
        at: now,
        correlationId: saved.correlationId,
        facts: {
          actor: saved.actor,
          reason: saved.reason,
          requestedMode: saved.mode,
          observedKind: outcome.kind,
          revokedAt: revokedAt.toISOString(),
          effectiveAt: effectiveAt.toISOString(),
          reviewReason: "future_revocation",
        },
      });
      await appendAudit(tx, owner, "subscription.cancel.review", saved.actor, sub.id, command.id, saved.correlationId, "future_revocation", "review");
      return "review";
    }
    await tx.db
      .updateTable("subscriptions")
      .set({
        state: "canceled",
        auto_renew: false,
        revoked_at: sub.revoked_at && sub.revoked_at < revokedAt ? sub.revoked_at : revokedAt,
        next_reconcile_at: null,
      })
      .where("id", "=", sub.id)
      .execute();
    await recordTrialEvent(tx, owner, sub.id, {
      key: "cancel:revoked:" + command.id,
      kind: "subscription_revoked_immediately",
      source: "lookup",
      at: now,
      correlationId: saved.correlationId,
      destination: saved.destination ?? undefined,
      facts: { actor: saved.actor, reason: saved.reason, mode: saved.mode, revokedAt: revokedAt.toISOString(), effectiveAt: effectiveAt.toISOString() },
    });
  }

  await tx.db
    .updateTable("idempotency_keys")
    .set({ state: "completed", outcome: "applied", lease_owner: null, lease_until: null, next_reconcile_at: null, last_error_code: null })
    .where("id", "=", command.id)
    .execute();
  await appendAudit(tx, owner, "subscription.cancel", saved.actor, sub.id, command.id, saved.correlationId, saved.reason, "completed");
  return "completed";
}

/**
 * Cancels a subscription, defaulting to `period_end`. Provider mutations persist an idempotent
 * `pending` command before leaving the transaction and never execute HTTP inside a lock.
 * Lost replies stay `pending` and must be resolved via read-only verification on the original account.
 */
export async function cancelSubscription(
  db: DatabaseClient<DatabaseSchema>,
  request: CancellationRequest,
  services?: CancellationServices,
): Promise<CancellationStatus> {
  const input = validateRequest(request);
  const admitted = await runTransaction(db, (tx) => reserveCancellation(tx, input, services));
  if (admitted.status !== "committed") throw admitted.error;
  const reservation = admitted.value;
  if (reservation.kind !== "verify") return reservation.kind;

  let outcome: VerifiedCancellationOutcome | null = null;
  try {
    if (reservation.send) await services!.send({ ...reservation.target });
    outcome = await services!.verify({ ...reservation.target });
  } catch {
    // Lost or ambiguous reply leaves the persisted pending command recoverable by read only.
    outcome = null;
  }

  const finished = await runTransaction(db, (tx) => finishPendingCancellation(tx, input.owner, reservation, outcome));
  if (finished.status !== "committed") throw finished.error;
  return finished.value;
}
