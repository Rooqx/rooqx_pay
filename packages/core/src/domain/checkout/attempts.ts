import { sql } from "kysely";
import { originalRoute, sameRoute, rememberRoute, snapshotRoute, type PaymentRoute } from "../payments/route";
import { RooqxError } from "../../foundation/errors";
import { generateReference } from "../../foundation/reference";
import { encodePgInt8 } from "../../infra/database/codecs";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import { appendFact, lockAttemptPayments, preparePayment, remoteIdentityConflict } from "../payments/records";
import { hasReceipt, invalid, lockCheckout, scopeColumns, snapshotDate, snapshotSessionScope, validateStoredRevision, type CheckoutTx, type SessionScope } from "./orders";
import { canRedirect, canStart } from "./policy";

const OPEN = ["prepared", "sending", "usable", "uncertain", "review"] as const;
const NEXT_CHECK_MS = 60_000;

export interface StartCheckout extends SessionScope {
  /** Trusted server-selected terms. Omission disables automatic refunds unless proven at capture. */
  route?: PaymentRoute;
  binding: MerchantBinding;
  credentialVersion: number;
}
export interface DispatchClaim extends SessionScope {
  attemptId: string;
  owner: string;
  generation: string;
}
export type StartResult =
  | {kind: "dispatch"; claim: DispatchClaim; reference: string; accountId: string; credentialVersion: number;
      revisionId: string; amountMinor: string; currency: string; requestHash: string}
  | {kind: "pending"; attemptId: string}
  | {kind: "redirect"; attemptId: string; ciphertext: Buffer; expiresAt: Date};

function scopedAttempts(tx: CheckoutTx, scope: SessionScope) {
  return tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("order_id", "=", scope.orderId);
}

/** Claims one dispatch across every revision. Commit before any provider I/O; never resend on timeout. */
export async function claimCheckout(tx: CheckoutTx, request: StartCheckout): Promise<StartResult> {
  // The selected merchant and credential must not change while the caller waits for a lock.
  const route = request.route && snapshotRoute(request.route);
  const input = {...snapshotSessionScope(request), binding: {...request.binding}, credentialVersion: request.credentialVersion};
  const {order, session, revision} = await lockCheckout(tx, input);
  // Ordinary checkout is not conversion authorization, including saved redirect reuse.
  if (revision.mode === "subscription") throw new RooqxError("UNSUPPORTED_CAPABILITY");
  // JSON row introspection also works on installations through v4. Do not start
  // a replacement ordinary checkout against a marked order, even after retirement.
  const marked = await scopedAttempts(tx,input)
    .where(sql<boolean>`to_jsonb(provider_transactions)->>'conversion_trial_claim_id' IS NOT NULL`)
    .clearSelect().select("id").executeTakeFirst();
  if (marked) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  let attempt = await scopedAttempts(tx, input).where("session_id", "is not", null)
    .where("state", "in", OPEN).executeTakeFirst();
  if (attempt) {
    if (!(await lockAttemptPayments(tx, input, attempt.id)).length) invalid();
    attempt = await scopedAttempts(tx, input).where("id", "=", attempt.id).forUpdate().executeTakeFirst();
    if (!attempt) invalid();
    if (!(OPEN as readonly string[]).includes(attempt.state)) attempt = undefined;
  }
  const now = await tx.readClockTimestamp();
  if (!canStart(session.state, session.expires_at, now) ||
      (revision.reservation_expires_at !== null && revision.reservation_expires_at <= now)) throw new RooqxError("SESSION_EXPIRED");
  if (order.cancelled_at !== null || order.hold_reason !== null || await hasReceipt(tx, input)) invalid();
  validateStoredRevision(revision);
  if (!attempt) {
    // A late mismatch may have kept a retired attempt out of the open slot while a replacement ran.
    // Do not start yet another charge if that review remains unresolved.
    const review = await tx.db.selectFrom("adjustment_cases as c")
      .innerJoin("payments as p", "p.id", "c.payment_id")
      .innerJoin("provider_transactions as a", "a.id", "p.attempt_id")
      .select("a.id").where("p.project_id", "=", input.projectId).where("p.environment", "=", input.environment)
      .where("p.customer_id", "=", input.customerId).where("p.order_id", "=", input.orderId)
      .where("c.kind", "in", ["observation_mismatch", "remote_identity_conflict"]).where("c.state", "=", "open")
      .where("a.state", "=", "unpayable").orderBy("a.id").executeTakeFirst();
    if (review) return {kind: "pending", attemptId: review.id};
  }
  if (attempt && attempt.state !== "prepared") {
    // A different or expired presentation cannot disclose a saved redirect.
    if (attempt.session_id === session.id && attempt.redirect_ciphertext !== null &&
        canRedirect(session.state, session.expires_at, attempt.state, attempt.redirect_expires_at, now)) {
      return {kind: "redirect", attemptId: attempt.id, ciphertext: attempt.redirect_ciphertext,
        expiresAt: new Date(Math.min(session.expires_at.getTime(), attempt.redirect_expires_at!.getTime()))};
    }
    return {kind: "pending", attemptId: attempt.id};
  }
  if (attempt && attempt.session_id !== session.id) return {kind: "pending", attemptId: attempt.id};
  const binding = input.binding;
  assertUuidV7(binding.accountId);
  if (binding.projectId !== input.projectId || binding.environment !== input.environment ||
      !Number.isSafeInteger(input.credentialVersion) || input.credentialVersion <= 0) invalid();
  const account = await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id", "=", input.projectId).where("environment", "=", input.environment)
    .where("id", "=", binding.accountId).where("provider", "=", binding.provider)
    .where("merchant_ref", "=", binding.merchantRef).where("verified_at", "is not", null)
    .where("disabled_at", "is", null).executeTakeFirst();
  const credential = await tx.db.selectFrom("credential_versions").selectAll()
    .where("project_id", "=", input.projectId).where("environment", "=", input.environment)
    .where("account_id", "=", binding.accountId).where("purpose", "=", "api")
    .where("version", "=", input.credentialVersion).executeTakeFirst();
  if (!account || !credential || !credential.activated_at || credential.activated_at > now ||
      credential.revoked_at || (credential.valid_until && credential.valid_until <= now)) {
    throw new RooqxError("UNSUPPORTED_CAPABILITY");
  }
  const due = new Date(now.getTime() + NEXT_CHECK_MS);
  if (!attempt) {
    const reference = generateReference("payment");
    attempt = await tx.db.insertInto("provider_transactions").values({
      id: generateUuidV7(), ...scopeColumns(input), order_id: order.id, revision_id: revision.id,
      session_id: session.id, account_id: binding.accountId, reference, request_hash: revision.terms_hash,
      credential_version: input.credentialVersion, request_key: reference, state: "prepared", next_reconcile_at: due
    }).returningAll().executeTakeFirstOrThrow();
    const payment = await preparePayment(tx, input, attempt, revision.amount_minor, revision.currency);
    if (route) await rememberRoute(tx,payment,binding,route,now,"checkout");
  } else {
    if (attempt.account_id !== binding.accountId || attempt.credential_version !== input.credentialVersion) invalid();
    const [payment] = await lockAttemptPayments(tx,input,attempt.id);
    if (!payment) invalid();
    const stored = await originalRoute(tx,payment,binding);
    if (stored ? !route || !sameRoute(stored,route) : route) invalid();
  }
  const owner = generateUuidV7(), generation = encodePgInt8(BigInt(attempt.generation) + 1n);
  const won = await tx.db.updateTable("provider_transactions").set({state: "sending", generation, lease_owner: owner,
    lease_until: due, sent_at: now, last_admitted_at: now, next_reconcile_at: due, attempts: attempt.attempts + 1})
    .where("id", "=", attempt.id).where("state", "=", "prepared").where("generation", "=", attempt.generation)
    .returning("id").executeTakeFirst();
  if (!won) return {kind: "pending", attemptId: attempt.id};
  const claim = {projectId: input.projectId, environment: input.environment, customerId: input.customerId,
    orderId: input.orderId, sessionId: input.sessionId, attemptId: attempt.id, owner, generation};
  return {kind: "dispatch", claim, reference: attempt.reference, accountId: attempt.account_id,
    credentialVersion: input.credentialVersion, revisionId: revision.id, amountMinor: revision.amount_minor,
    currency: revision.currency, requestHash: attempt.request_hash};
}

async function lockResponseContext(tx: CheckoutTx, scope: SessionScope & {attemptId: string}) {
  const context = await lockCheckout(tx, scope);
  assertUuidV7(scope.attemptId);
  const payments = await lockAttemptPayments(tx, scope, scope.attemptId);
  const attempt = await scopedAttempts(tx, scope).where("id", "=", scope.attemptId)
    .where("session_id", "=", scope.sessionId).forUpdate().executeTakeFirst();
  const payment = payments.find(p => p.capture_id === null) ?? payments[0];
  if (!attempt || !payment) invalid();
  if (attempt.conversion_trial_claim_id != null) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  return {...context, attempt, payment};
}

export interface InitResponse {
  remoteSessionId: string;
  remoteIntentId?: string;
  remoteItemId?: string;
  /** Encrypted by the authorized caller; never supply a plaintext URL. */
  redirectCiphertext: Buffer;
  redirectExpiresAt: Date;
}

function opaque(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0");
}

function snapshotClaim(input: DispatchClaim): DispatchClaim {
  const {attemptId, owner, generation} = input;
  assertUuidV7(attemptId);
  assertUuidV7(owner);
  if (typeof generation !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(generation)) invalid();
  return {...snapshotSessionScope(input), attemptId, owner, generation};
}

/** Stores only the current sending owner's response. Stale results append reconciliation evidence. */
export async function saveCheckoutResponse(tx: CheckoutTx, input: DispatchClaim, supplied: InitResponse): Promise<"stored" | "evidence"> {
  const claim = snapshotClaim(input);
  const {redirectCiphertext, redirectExpiresAt, ...ids} = supplied;
  if (!Buffer.isBuffer(redirectCiphertext) || redirectCiphertext.length === 0) invalid();
  // Own the identity, expiry and encrypted bytes before either a row or object lock can wait.
  const response = {...ids, redirectCiphertext: Buffer.from(redirectCiphertext), redirectExpiresAt: snapshotDate(redirectExpiresAt)};
  if (!opaque(response.remoteSessionId) || (response.remoteIntentId !== undefined && !opaque(response.remoteIntentId)) ||
    (response.remoteItemId !== undefined && !opaque(response.remoteItemId))) invalid();
  const {attempt, payment, session, order, revision} = await lockResponseContext(tx, claim);
  const conflictingRemote = await remoteIdentityConflict(tx, attempt, response);
  const now = await tx.readClockTimestamp();
  const current = attempt.state === "sending" && attempt.lease_owner === claim.owner &&
    attempt.generation === claim.generation && attempt.lease_until !== null && now < attempt.lease_until;
  if (!current || !canStart(session.state, session.expires_at, now) || response.redirectExpiresAt <= now ||
      order.cancelled_at !== null || order.hold_reason !== null || await hasReceipt(tx, claim) || conflictingRemote ||
      (revision.reservation_expires_at !== null && revision.reservation_expires_at <= now) ||
      (attempt.remote_session_id !== null && attempt.remote_session_id !== response.remoteSessionId) ||
      (attempt.remote_intent_id !== null && attempt.remote_intent_id !== response.remoteIntentId) ||
      (attempt.remote_item_id !== null && attempt.remote_item_id !== response.remoteItemId)) {
    await appendFact(tx, payment, {key: "init-evidence:" + generateUuidV7(), kind: "late_init_response",
      source: "checkout", at: now, correlationId: generateUuidV7(), facts: {
        attemptId: attempt.id, generation: claim.generation, remoteSessionId: response.remoteSessionId,
        remoteIntentId: response.remoteIntentId ?? null, remoteItemId: response.remoteItemId ?? null,
        redirectExpiresAt: response.redirectExpiresAt.toISOString()
      }});
    return "evidence";
  }
  await tx.db.updateTable("provider_transactions").set({state: "usable", remote_session_id: response.remoteSessionId,
    remote_intent_id: response.remoteIntentId ?? null, remote_item_id: response.remoteItemId ?? null,
    redirect_ciphertext: response.redirectCiphertext, redirect_expires_at: response.redirectExpiresAt,
    lease_owner: null, lease_until: null}).where("id", "=", attempt.id).execute();
  return "stored";
}

/** A send with unknown outcome stays blocking; no other caller obtains dispatch permission. */
export async function markCheckoutUncertain(tx: CheckoutTx, input: DispatchClaim): Promise<boolean> {
  const claim = snapshotClaim(input);
  const {attempt, payment} = await lockResponseContext(tx, claim);
  const now = await tx.readClockTimestamp();
  if (attempt.state !== "sending" || attempt.lease_owner !== claim.owner || attempt.generation !== claim.generation ||
      !attempt.lease_until || attempt.lease_until <= now) return false;
  await tx.db.updateTable("provider_transactions").set({state: "uncertain", lease_owner: null, lease_until: null,
    next_reconcile_at: now}).where("id", "=", attempt.id).execute();
  if (payment.status === "pending" || payment.status === "processing") {
    await tx.db.updateTable("payments").set({status:"uncertain"}).where("id","=",payment.id).execute();
  }
  return true;
}

/** Authorized reviewed exception only: record residual risk and monitoring before freeing the open slot. */
export async function supersedeCheckout(tx: CheckoutTx, input: SessionScope & {attemptId: string},
  decision: {reviewer: string; reason: string; compensatingSteps: string}): Promise<void> {
  const scope = {...snapshotSessionScope(input), attemptId: input.attemptId};
  assertUuidV7(scope.attemptId);
  const review = {...decision};
  if (!opaque(review.reviewer) || !opaque(review.reason) || !opaque(review.compensatingSteps)) invalid();
  const {attempt, payment} = await lockResponseContext(tx, scope);
  if (!["sending", "usable", "uncertain", "review"].includes(attempt.state)) invalid();
  const now = await tx.readClockTimestamp(), caseId = generateUuidV7();
  await tx.db.insertInto("adjustment_cases").values({id: caseId, ...scopeColumns(scope),
    account_id: attempt.account_id, payment_id: payment.id, case_ref: attempt.id, kind: "residual_risk",
    state: "open", assigned_to: review.reviewer, deadline: new Date(now.getTime() + 72 * 3600_000),
    resolution: null, next_reconcile_at: now}).execute();
  await appendFact(tx, payment, {key: "superseded:" + attempt.id, kind: "attempt_superseded",
    source: "review", at: now, correlationId: generateUuidV7(), caseId,
    facts: {reviewer: review.reviewer, reason: review.reason, compensatingSteps: review.compensatingSteps}});
  await tx.db.updateTable("provider_transactions").set({state: "superseded",
    generation: encodePgInt8(BigInt(attempt.generation) + 1n), lease_owner: null, lease_until: null,
    next_reconcile_at: now, redirect_ciphertext: null, redirect_expires_at: null})
    .where("id", "=", attempt.id).execute();
}
