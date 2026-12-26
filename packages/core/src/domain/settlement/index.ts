import { sql } from "kysely";
import type { ConversionCaptureProof,ConversionReadCredential } from "../../infra/providers/contract";
import { rememberRoute, snapshotRoute } from "../payments/route";
import { createHash } from "node:crypto";
import { RooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor } from "../../foundation/money";
import { encodePgInt8 } from "../../infra/database/codecs";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { sameBinding, type MerchantBinding } from "../../infra/vault/eligibility";
import { historicalPaymentBinding } from "../customers";
import { postPurchasedGrant } from "../credits/purchase";
import { hasReceipt, invalid, lockCheckout, lockOrder, readRevision, scopeColumns, snapshotDate, snapshotSessionScope, validateStoredRevision, type CheckoutTx } from "../checkout/orders";
import { appendFact, lockAttemptPayments, preparePayment, captureIdentityConflict, remoteIdentityConflict, newRemoteBindings, type Attempt, type Payment } from "../payments/records";

import { requireMatchingTerms } from "../subscriptions/billing";
import { readPlanRevision, readSubscriberPlan } from "../subscriptions/plans";
import type { BillingTarget } from "../subscriptions/billing";
import { activateTrial, prepareTrialSettlement, prepareMarkedConversion, trialCanActivate, trialSettlementIdentity,
  type TrialConversionEvidence, type TrialSettlement } from "./trial";
export type { TrialConversionEvidence } from "./trial";
export { loadConversionAuthority,conversionCredentialCurrent,correlateConversionGraph,correlateConversionFailure,settleMarkedConversionFailure,conversionTimeEligible,conversionCaptureWindowOpen } from "./trial";
import { activateRenewal, prepareRenewalSettlement, readRenewalAdoption, renewalCanActivate,
  renewalSettlementIdentity, RENEWAL_ADOPTION_PREFIX,
  type RenewalSettlement, type RenewalSettlementEvidence } from "./renewal";
export type { RenewalSettlementEvidence } from "./renewal";
import { lockCoveragePlaceholder, readTrialAdoption, TRIAL_ADOPTION_PREFIX } from "./trial-adoption";

import type { CaptureTarget, ObservationTarget, OccurrenceObservationTarget, SettlementPolicy,
  SettlementResult, VerifiedObservation } from "./types";
export type { ObservationTarget, OccurrenceObservationTarget, SettlementPolicy, SettlementResult, VerifiedObservation } from "./types";

const REVIEW_FACT_PREFIX = "review-observation:";
const REVIEW_REASONS = ["merchant_scope_mismatch", "remote_identity_conflict", "target_ownership_mismatch"] as const;
type ReviewReason = typeof REVIEW_REASONS[number];

function reviewFactKey(target: CaptureTarget, reason: ReviewReason, binding: MerchantBinding, key: string): string {
  return REVIEW_FACT_PREFIX + createHash("sha256")
    .update(JSON.stringify([target.attemptId, reason, binding, key])).digest("hex");
}

/** Own every mutable input before the first lock wait; the verifier's DTO may be reused. */
function snapshotObservation(input: VerifiedObservation): VerifiedObservation {
  const fact = {...input, binding: {...input.binding}};
  return fact.kind === "capture" ? {...fact, ...(fact.route ? {route:snapshotRoute(fact.route)} : {}), capturedAt: snapshotDate(fact.capturedAt)} : fact;
}

async function replayFact(tx: CheckoutTx, attempt: Attempt, payments: Payment[], target: CaptureTarget,
  binding: MerchantBinding, providerKey: string, digest: string, effectiveKey: string, localMerchant: boolean,
  conversion?: TrialSettlement, renewal?: RenewalSettlement): Promise<SettlementResult | undefined> {
  const reviewKeys = REVIEW_REASONS.map(reason => reviewFactKey(target, reason, binding, providerKey));
  const rows = await tx.db.selectFrom("payment_events").select(["payment_id", "facts", "fact_key"])
    .where("project_id", "=", attempt.project_id).where("environment", "=", attempt.environment)
    .where("account_id", "=", attempt.account_id)
    .where("fact_key", "in", localMerchant ? [providerKey, ...reviewKeys] : reviewKeys).execute();
  const exact = (row: typeof rows[number] | undefined) => {
    if (!row || !payments.some(p => p.id === row.payment_id)) return undefined;
    const data = row.facts as unknown as {
      digest?: string;
      result?: SettlementResult;
      conversion?: Record<string, unknown>;
      renewal?: Record<string, unknown>;
    };
    if (data.digest !== digest) return undefined;
    if (conversion && data.conversion && Object.entries(trialSettlementIdentity(conversion))
      .some(([key, value]) => data.conversion?.[key] !== value)) throw new RooqxError("IDEMPOTENCY_CONFLICT");
    if (renewal && data.renewal && Object.entries(renewalSettlementIdentity(renewal))
      .some(([key, value]) => data.renewal?.[key] !== value)) throw new RooqxError("IDEMPOTENCY_CONFLICT");
    return data.result;
  };
  // A review is independent of the ordinary fact, even when both share the provider key.
  // Match the original recorded content first, including reviews whose reason later changes.
  for (const row of rows.filter(r => r.fact_key !== providerKey)) {
    const result = exact(row);
    if (result) return result;
  }
  // An ordinary mismatch may acquire a remote owner later. Its exact replay is still valid.
  const ordinary = exact(rows.find(r => r.fact_key === providerKey));
  if (ordinary) return ordinary;
  if (rows.some(r => r.fact_key === effectiveKey)) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  return undefined;
}

function opaque(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0");
}
function validateObservation(fact: VerifiedObservation, policy: SettlementPolicy): void {
  assertUuidV7(fact.correlationId);
  assertUuidV7(fact.customerId);
  assertUuidV7(fact.revisionId);
  assertUuidV7(fact.binding.accountId);
  assertUuidV7(fact.binding.projectId);
  assertPositivePrincipalMinor(fact.amountMinor);
  if (!opaque(fact.factKey) || [REVIEW_FACT_PREFIX, TRIAL_ADOPTION_PREFIX, RENEWAL_ADOPTION_PREFIX,"conversion-coverage:","conversion-coverage-final:","conversion-coverage-boundary:","conversion-coverage-conflict:"].some(prefix => fact.factKey.startsWith(prefix)) || !opaque(fact.reference) || !opaque(fact.binding.merchantRef) ||
      !opaque(policy.destination) || !opaque(policy.assignee) || typeof fact.currency !== "string" || !/^[A-Z]{3}$/.test(fact.currency) ||
      typeof fact.generation !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(fact.generation) ||
      !["lookup", "webhook", "reconciliation", "review"].includes(fact.source) ||
      !["payment", "credits", "subscription"].includes(fact.mode) ||
      !["test", "live"].includes(fact.binding.environment) ||
      !["stripe", "paystack", "flutterwave"].includes(fact.binding.provider) ||
      (fact.remoteCustomerId !== null && !opaque(fact.remoteCustomerId)) ||
      [fact.remoteSessionId, fact.remoteIntentId, fact.remoteItemId].some(v => v !== undefined && !opaque(v))) invalid();
  if (fact.kind === "capture") {
    if (!opaque(fact.captureId) || !Number.isFinite(fact.capturedAt.getTime())) invalid();
  } else if (fact.kind !== "failure") invalid();
}

async function openCase(tx: CheckoutTx, target: CaptureTarget, payment: Payment,
  kind: string, policy: SettlementPolicy, now: Date, caseRef = payment.id) {
  const existing = await tx.db.selectFrom("adjustment_cases").select(["id", "deadline"])
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("account_id", "=", payment.account_id).where("kind", "=", kind)
    .where("case_ref", "=", caseRef).forUpdate().executeTakeFirst();
  if (existing) return {...existing, created: false};
  const id = generateUuidV7();
  const created = await tx.db.insertInto("adjustment_cases").values({id, ...scopeColumns(target),
    account_id: payment.account_id, payment_id: payment.id, kind, case_ref: caseRef,
    amount_minor: payment.amount_minor, currency: payment.currency, state: "open",
    assigned_to: policy.assignee, deadline: new Date(now.getTime() + 72 * 3600_000),
    next_reconcile_at: now}).returning(["id", "deadline"]).executeTakeFirstOrThrow();
  return {...created, created: true};
}

async function enqueue(tx: CheckoutTx, target: CaptureTarget, policy: SettlementPolicy,
  now: Date, key: string, result: SettlementResult, envelope: Record<string, unknown>): Promise<void> {
  await tx.db.insertInto("hook_deliveries").values({id: generateUuidV7(), project_id: target.projectId,
    environment: target.environment, event_key: key, destination: policy.destination,
    delivery_key: generateUuidV7(), receipt_id: result.receiptId, state: "pending", next_reconcile_at: now,
    envelope: JSON.stringify(envelope)}).onConflict(c => c.columns(["project_id", "environment", "event_key", "destination"])
    .doNothing()).execute();
}

// A terminal attempt may receive late money after another attempt owns the open slot.
async function monitorMismatch(tx: CheckoutTx, attempt: Attempt, now: Date): Promise<void> {
  if (attempt.state === "succeeded" || attempt.state === "superseded") return;
  const replacement = await tx.db.selectFrom("provider_transactions").select("id")
    .where("project_id", "=", attempt.project_id).where("environment", "=", attempt.environment)
    .where("order_id", "=", attempt.order_id).where("session_id", "is not", null)
    .where("id", "!=", attempt.id).where("state", "in", ["prepared", "sending", "usable", "uncertain", "review"])
    .executeTakeFirst();
  // Preserve the replacement's unique slot; the late attempt still has a due check and case.
  await tx.db.updateTable("provider_transactions").set({
    ...(replacement ? {} : {state: "review" as const, lease_owner: null, lease_until: null}),
    next_reconcile_at: now
  }).where("id", "=", attempt.id).execute();
}

/**
 * Single verified-observation entry point. Authenticate, verify original provider resource and
 * normalize actual fund movement outside the transaction. Caller supplies an authorized target,
 * not a browser-selected owner or an inferred account. Commit before acknowledging input.
 * Unbound observations belong to the later inbox owner; never fabricate a target.
 */
export async function settleObservation(tx: CheckoutTx, input: ObservationTarget,
  supplied: VerifiedObservation, routing: SettlementPolicy): Promise<SettlementResult> {
  const target = {...snapshotSessionScope(input), attemptId: input.attemptId};
  return settleBoundObservation(tx, target, supplied, routing);
}

/** Recognize verified money for an existing sessionless bill, without authorizing dispatch.
 * The billing owner must verify invoice association outside the transaction and project collection
 * before committing. Both routes use the same payment facts, locks and capture accounting.
 */
export async function settleOccurrenceObservation(tx: CheckoutTx, input: OccurrenceObservationTarget,
  supplied: VerifiedObservation, routing: SettlementPolicy): Promise<SettlementResult> {
  const {projectId, environment, customerId, orderId, occurrenceId, subscriptionId, revisionId, planRevisionId, attemptId} = input;
  for (const id of [projectId, customerId, orderId, occurrenceId, subscriptionId, revisionId, planRevisionId, attemptId]) assertUuidV7(id);
  return settleBoundObservation(tx, {projectId, environment, customerId, orderId, occurrenceId, subscriptionId, revisionId, planRevisionId, attemptId}, supplied, routing);
}

/**
 * Settle an authorized trial's first collection in one transaction. Ordinary checkout and
 * renewal observations retain their existing review behavior without explicit conversion evidence.
 */
export async function settleTrialConversion(tx: CheckoutTx, target: BillingTarget,
  evidence: TrialConversionEvidence, routing: SettlementPolicy) {
  const policy = {...routing};
  const snapshot = snapshotObservation(evidence.capture);
  if (snapshot.kind !== "capture") invalid();
  validateObservation(snapshot, policy);
  const {route, capture, conversion} = await prepareTrialSettlement(tx, target, {...evidence, capture: snapshot});
  const settlement = await settleBoundObservation(tx, route, capture, policy, conversion);
  if (conversion.accountingLink && settlement.disposition === "quarantined") {
    // An amount or currency discrepancy can keep its attributed capture. A review with
    // no attributable capture cannot use a new accounting link on this customer's trial.
    const attributed = await tx.db.selectFrom("payments").select("id").where("id", "=", settlement.paymentId)
      .where("capture_id", "=", capture.captureId).executeTakeFirst();
    if (!attributed) invalid();
  }
  const {occurrenceId} = conversion;
  let state: "paid" | "review" = "review";
  if (occurrenceId) {
    // Collection status alone is not activation. Preserve only the occurrence selected
    // by the immutable conversion event when a later capture arrives for the same bill.
    const event = await tx.db.selectFrom("subscription_events").select("facts")
      .where("subscription_id", "=", conversion.target.subscriptionId)
      .where("fact_key", "=", "trial:converted:" + conversion.target.subscriptionId).executeTakeFirst();
    const facts = event?.facts;
    if (facts && typeof facts === "object" && !Array.isArray(facts) && facts.occurrenceId === occurrenceId) {
      state = "paid";
    } else {
      await tx.db.updateTable("billing_occurrences").set({collection_state: "review"})
        .where("id", "=", occurrenceId).execute();
    }
  }
  return {settlement, collection: {state, paymentIds: [settlement.paymentId],
    caseIds: settlement.caseId ? [settlement.caseId] : []}};
}

/** An unresolved capture can outlive another confirmed charge on the same
 * dispatch. Keep its original read-only candidate due; never re-open a send. */
async function projectMarkedCoverageAttempt(tx:CheckoutTx,target:ObservationTarget,terminal:boolean) {
  const attempt=await tx.db.selectFrom("provider_transactions").selectAll().where("id","=",target.attemptId).executeTakeFirstOrThrow();
  const pending=await tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
    .innerJoin("adjustment_cases as c","c.id","e.case_id").select("e.id")
    .where("e.project_id","=",target.projectId).where("e.environment","=",target.environment)
    .where("e.customer_id","=",target.customerId).where("e.account_id","=",attempt.account_id).where("p.attempt_id","=",attempt.id)
    .where("e.kind","=","conversion_capture_coverage").where("c.state","in",["open","review"]).where("c.resolution","is",null)
    .where(sql<boolean>`e.facts->>'reason'='conversion_coverage_pending' AND NOT EXISTS (
      SELECT 1 FROM payment_events f WHERE f.project_id=e.project_id AND f.environment=e.environment AND f.account_id=e.account_id
        AND f.payment_id=e.payment_id AND f.fact_key IN (replace(e.fact_key,'conversion-coverage:','conversion-capture:'),
          replace(e.fact_key,'conversion-coverage:','conversion-coverage-final:')))`).executeTakeFirst();
  if(pending) {
    const replacement=await tx.db.selectFrom("provider_transactions").select("id").where("project_id","=",target.projectId)
      .where("environment","=",target.environment).where("order_id","=",target.orderId).where("session_id","is not",null)
      .where("id","!=",attempt.id).where("state","in",["prepared","sending","usable","uncertain","review"]).executeTakeFirst();
    await tx.db.updateTable("provider_transactions").set({state:replacement||attempt.state==="superseded"?"superseded":"review",
      lease_owner:null,lease_until:null,next_reconcile_at:await tx.readClockTimestamp(),redirect_ciphertext:null,redirect_expires_at:null})
      .where("id","=",attempt.id).execute();
  } else if(terminal) {
    await tx.db.updateTable("provider_transactions").set({state:"succeeded",lease_owner:null,lease_until:null,
      next_reconcile_at:null,redirect_ciphertext:null,redirect_expires_at:null}).where("id","=",attempt.id).execute();
  }
}

/** Only an authenticated marked first-collection graph may enter the shared capture writer. */
export async function settleMarkedConversion(tx:CheckoutTx,target:ObservationTarget,graph:ConversionCaptureProof,
  credential:ConversionReadCredential,generation:string,policy:SettlementPolicy) {
  const prepared=await prepareMarkedConversion(tx,target,graph,credential,generation);
  if(prepared.kind==="coverage-final") {
    const {graph,a,finalKey,caseId,paymentId,decisionAt,capture,acceptedCoverage}=prepared;
    const payments=await lockAttemptPayments(tx,target,a.id);
    const payment=payments.find(p=>p.id===paymentId&&p.capture_id===graph.charge.id);
    if(!payment||!caseId||payment.status!=="succeeded") invalid();
    const result:SettlementResult={disposition:"surplus",paymentId:payment.id,receiptId:null,caseId};
    await appendFact(tx,payment,{key:finalKey,kind:"conversion_capture_coverage_final",source:"lookup",
      at:await tx.readClockTimestamp(),correlationId:capture.correlationId,caseId,
      facts:{reason:"conversion_coverage_ineligible",result,decisionAt,acceptedCoverage,conversion:{graph,attemptId:a.id}}});
    await projectMarkedCoverageAttempt(tx,target,true);
    return {kind:"settled" as const,result};
  }
  if(prepared.kind==="coverage") {
    const {a,capture,graph,partialKey,canComplete,amountMatches,invalidCoverage,decisionAt}=prepared;
    validateObservation(capture,policy);
    const payments=await lockAttemptPayments(tx,target,a.id);
    const amount=encodePgInt8(capture.amountMinor);
    // An independently attributable charge is never lost behind missing coverage.
    // Reuse only the original matching unbound row; a different actual charge
    // must get its own immutable financial identity.
    if(payments.some(p=>p.capture_id===capture.captureId)) invalid();
    const payment=payments.find(p=>p.capture_id===null&&p.status!=="quarantined"&&p.amount_minor===amount&&p.currency===capture.currency)
      ??await preparePayment(tx,target,a,amount,capture.currency);
    await tx.db.updateTable("payments").set({status:amountMatches?"succeeded":"quarantined",
      capture_id:capture.captureId,captured_at:sql<Date>`${graph.charge.capturedAt}::timestamptz`}).where("id","=",payment.id).execute();
    const aliases=newRemoteBindings(a,capture);
    if(Object.keys(aliases).length) await tx.db.updateTable("provider_transactions").set(aliases).where("id","=",a.id).execute();
    const now=await tx.readClockTimestamp();
    // Keep unresolved coverage discoverable on the same read-only attempt;
    // the existing slot/terminal-state guard protects competing checkout work.
    if(!amountMatches||invalidCoverage) await monitorMismatch(tx,a,now);
    const kind=amountMatches&&!invalidCoverage?"surplus_payment":"observation_mismatch";
    const reason=canComplete?"conversion_coverage_pending":!amountMatches?"observation_mismatch":invalidCoverage?"conversion_coverage_invalid":"conversion_coverage_ineligible";
    const review=await openCase(tx,target,payment,kind,policy,now);
    const result:SettlementResult={disposition:canComplete||!amountMatches||invalidCoverage?"quarantined":"surplus",paymentId:payment.id,receiptId:null,caseId:review.id};
    await appendFact(tx,payment,{key:partialKey,kind:"conversion_capture_coverage",source:"lookup",at:now,
      correlationId:capture.correlationId,caseId:review.id,facts:{reason,result,decisionAt,
        conversion:{graph,attemptId:a.id,claimId:a.conversion_trial_claim_id,policy:a.conversion_policy},
        capture:{captureId:capture.captureId,capturedAt:graph.charge.capturedAt}}});
    if(review.created) await enqueue(tx,target,policy,now,"case:"+review.id,result,{version:1,kind:"onPaymentQuarantined",reason,
      deadline:review.deadline.toISOString(),receiptId:null,caseId:review.id,paymentId:payment.id,projectId:target.projectId,
      environment:target.environment,customerId:target.customerId,orderId:target.orderId,revisionId:a.revision_id,
      termsHash:a.request_hash,amountMinor:amount,currency:capture.currency,disposition:result.disposition});
    await projectMarkedCoverageAttempt(tx,target,amountMatches&&!invalidCoverage&&!canComplete);
    return {kind:"settled" as const,result};
  }
  if(prepared.kind!=="ready") return prepared;
  const result=await settleBoundObservation(tx,target,prepared.capture,policy,prepared.conversion);
  if(prepared.conversion.marked?.eligible&&result.disposition!=="fulfilled") invalid();
  if(result.disposition==="fulfilled") {
    const others=await tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
      .select(["e.fact_key","e.case_id","p.id as paymentId"]).where("e.project_id","=",target.projectId)
      .where("e.environment","=",target.environment).where("e.customer_id","=",target.customerId)
      .where("p.attempt_id","=",target.attemptId).where("p.id","!=",result.paymentId)
      .where("e.kind","=","conversion_capture_coverage").where(sql<boolean>`e.facts->>'reason'='conversion_coverage_pending'`).execute();
    const payments=await lockAttemptPayments(tx,target,target.attemptId);
    for(const entry of others) {
      const payment=payments.find(p=>p.id===entry.paymentId);
      if(!payment||!entry.case_id) invalid();
      const suffix=entry.fact_key.slice("conversion-coverage:".length);
      const finalKey="conversion-coverage-final:"+suffix;
      const existing=await tx.db.selectFrom("payment_events").select("id").where("project_id","=",target.projectId)
        .where("environment","=",target.environment).where("account_id","=",payment.account_id)
        .where("fact_key","in",[finalKey,"conversion-capture:"+suffix]).executeTakeFirst();
      if(!existing) await appendFact(tx,payment,{key:finalKey,kind:"conversion_capture_coverage_final",source:"lookup",
        at:await tx.readClockTimestamp(),caseId:entry.case_id,correlationId:prepared.capture.correlationId,
        facts:{reason:"competing_conversion_won",winnerPaymentId:result.paymentId,
          result:{disposition:"surplus",paymentId:payment.id,receiptId:null,caseId:entry.case_id}}});
    }
  }
  await projectMarkedCoverageAttempt(tx,target,prepared.conversion.marked?.pendingPayment===true&&result.disposition!=="quarantined");
  return {kind:"settled" as const,result};
}

/**
 * Settle a verified subscription renewal in one transaction. Reuses canonical payment facts,
 * receipts, locks and surplus review; advances paid coverage forward only on eligible captures.
 */
export async function settleRenewalPayment(tx: CheckoutTx, target: BillingTarget,
  evidence: RenewalSettlementEvidence, routing: SettlementPolicy) {
  const policy = {...routing};
  const snapshot = snapshotObservation(evidence.capture);
  if (snapshot.kind !== "capture") invalid();
  validateObservation(snapshot, policy);
  const {route, capture, renewal} = await prepareRenewalSettlement(tx, target, {...evidence, capture: snapshot});
  const settlement = await settleBoundObservation(tx, route, capture, policy, undefined, renewal);
  if (!renewal.occurrenceId && settlement.disposition === "quarantined") {
    const attributed = await tx.db.selectFrom("payments").select("id").where("id", "=", settlement.paymentId)
      .where("capture_id", "=", capture.captureId).executeTakeFirst();
    if (!attributed) invalid();
  }
  const {occurrenceId} = renewal;
  let state: "paid" | "review" = "review";
  if (occurrenceId) {
    // Only the occurrence selected by the immutable renewal_paid event remains paid when
    // duplicate or mismatched captures share the same period.
    const event = await tx.db.selectFrom("subscription_events").select("facts")
      .where("subscription_id", "=", renewal.target.subscriptionId)
      .where("fact_key", "=", "renewal:paid:" + occurrenceId).executeTakeFirst();
    const facts = event?.facts;
    if (facts && typeof facts === "object" && !Array.isArray(facts) && facts.occurrenceId === occurrenceId) {
      state = "paid";
    } else {
      await tx.db.updateTable("billing_occurrences").set({collection_state: "review"})
        .where("id", "=", occurrenceId).execute();
    }
  }
  return {settlement, collection: {state, paymentIds: [settlement.paymentId],
    caseIds: settlement.caseId ? [settlement.caseId] : []}};
}

async function lockOccurrence(tx: CheckoutTx, target: OccurrenceObservationTarget,
  conversion?: TrialSettlement) {
  const order = await lockOrder(tx, target);
  const bill = await tx.db.selectFrom("billing_occurrences").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("order_id", "=", target.orderId)
    .where("id", "=", target.occurrenceId).where("subscription_id", "=", target.subscriptionId)
    .where("revision_id", "=", target.revisionId).where("plan_revision_id", "=", target.planRevisionId).executeTakeFirst();
  if (!bill || !bill.invoice_ref || bill.period_start.getTime() >= bill.period_end.getTime()) invalid();
  const sub = await tx.db.selectFrom("subscriptions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("id", "=", bill.subscription_id)
    .where("account_id", "=", bill.account_id).where("plan_key", "=", bill.plan_key).executeTakeFirst();
  if (!sub || !sub.plan_revision_id || (!conversion && !sub.remote_id)) invalid();
  const revision = await readRevision(tx, target, bill.revision_id);
  const active = await readSubscriberPlan(tx, target, sub.id);
  const plan = await readPlanRevision(tx, target, bill.account_id, bill.plan_key, bill.plan_revision_id);
  requireMatchingTerms(plan, revision);
  if (!conversion && active.id !== plan.id) {
    if (bill.collection_state !== "review" || plan.revision <= active.revision) invalid();
  }
  return {order, revision, session: null, bill};
}

async function settleBoundObservation(tx: CheckoutTx, target: ObservationTarget | OccurrenceObservationTarget,
  supplied: VerifiedObservation, routing: SettlementPolicy, conversion?: TrialSettlement, renewal?: RenewalSettlement): Promise<SettlementResult> {
  if (conversion && renewal) invalid();
  const fact = snapshotObservation(supplied);
  const policy = {destination: routing.destination, assignee: routing.assignee};
  validateObservation(fact, policy);
  assertUuidV7(target.attemptId);
  const context = "sessionId" in target ? await lockCheckout(tx, target) : await lockOccurrence(tx, target, conversion);
  const {order, session, revision} = context;
  const payments = await lockAttemptPayments(tx, target, target.attemptId);
  let query = tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("order_id", "=", target.orderId)
    .where("id", "=", target.attemptId);
  query = "sessionId" in target ? query.where("session_id", "=", target.sessionId) :
    query.where("session_id", "is", null).where("occurrence_id", "=", target.occurrenceId);
  const attempt = await query.forUpdate().executeTakeFirst();
  if (!attempt || attempt.revision_id !== revision.id || payments.length === 0) invalid();
  if(attempt.conversion_trial_claim_id != null && !conversion?.marked) invalid();
  if ("bill" in context) {
    const {bill} = context;
    if (attempt.account_id !== bill.account_id || attempt.plan_key !== bill.plan_key ||
        attempt.plan_revision_id !== bill.plan_revision_id || attempt.request_hash !== revision.terms_hash ||
        payments.some(p => p.account_id !== bill.account_id || p.revision_id !== revision.id)) invalid();
  }
  const expectedBinding = await historicalPaymentBinding(tx, target, payments[0]!.id);
  const link = await tx.db.selectFrom("customer_provider_links").select("remote_id")
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("account_id", "=", attempt.account_id).executeTakeFirst();
  if ("bill" in context && !link) invalid();
  const expected = {binding: expectedBinding, customerId: target.customerId, remoteCustomerId: link?.remote_id ?? null,
    reference: attempt.reference, remoteSessionId: attempt.remote_session_id,
    remoteIntentId: attempt.remote_intent_id, remoteItemId: attempt.remote_item_id, revisionId: revision.id, mode: revision.mode,
    amountMinor: revision.amount_minor, currency: revision.currency};
  const observed = {binding: {projectId: fact.binding.projectId, environment: fact.binding.environment,
    accountId: fact.binding.accountId, provider: fact.binding.provider, merchantRef: fact.binding.merchantRef},
    customerId: fact.customerId, remoteCustomerId: fact.remoteCustomerId, reference: fact.reference,
    remoteSessionId: fact.remoteSessionId ?? null, remoteIntentId: fact.remoteIntentId ?? null, remoteItemId: fact.remoteItemId ?? null,
    revisionId: fact.revisionId, mode: fact.mode, amountMinor: encodePgInt8(fact.amountMinor), currency: fact.currency};
  const foreign = !sameBinding(expectedBinding, observed.binding);
  const wrongTarget = expected.customerId !== observed.customerId || expected.remoteCustomerId !== observed.remoteCustomerId ||
    expected.reference !== observed.reference || expected.revisionId !== observed.revisionId || expected.mode !== observed.mode;
  const remoteConflict = !foreign && await remoteIdentityConflict(tx, attempt, fact);
  const captureConflict = !foreign && await captureIdentityConflict(tx, attempt, fact.factKey,
    fact.kind === "capture" ? fact.captureId : undefined);
  const now = await tx.readClockTimestamp();
  const capture = fact.kind === "capture" ? {captureId: fact.captureId, capturedAt: conversion?.marked?.graph.charge.capturedAt??fact.capturedAt.toISOString(), ...(fact.route ? {route:fact.route} : {})} : null;
  // A fact identity is independent of webhook delivery, worker generation and correlation ID.
  const digest = createHash("sha256").update(JSON.stringify({observed, kind: fact.kind, capture})).digest("hex");
  // Only correctly attributed money can claim the ordinary fact and capture identity.
  const reviewReason: ReviewReason | null = foreign ? "merchant_scope_mismatch" :
    wrongTarget || captureConflict ? "target_ownership_mismatch" : remoteConflict ? "remote_identity_conflict" : null;
  const factKey = reviewReason ? reviewFactKey(target, reviewReason, observed.binding, fact.factKey) : fact.factKey;
  const replay = await replayFact(tx, attempt, payments, target, observed.binding, fact.factKey, digest, factKey, !foreign, conversion, renewal);
  if (replay && (!(conversion || renewal) || fact.kind !== "capture" || reviewReason || replay.disposition !== "surplus")) return replay;

  const mismatches = Object.keys(expected).filter(key => {
    const k = key as keyof typeof expected;
    // Unbound IDs are eligible only after the scoped conflict check has locked
    // their identities. A verified matching capture binds them before commit.
    if (["remoteSessionId", "remoteIntentId", "remoteItemId"].includes(k) && expected[k] === null) return false;
    return JSON.stringify(expected[k]) !== JSON.stringify(observed[k]);
  });
  // Different fact deliveries for the same contradictory capture share one review case.
  // Its ID is not a claim on the provider's actual capture identity.
  const reviewRef = reviewReason ? "review:" + createHash("sha256")
    .update(JSON.stringify([target.attemptId, reviewReason, observed.binding, capture?.captureId ?? fact.factKey]))
    .digest("hex") : undefined;
  const existingReview = reviewRef ? await tx.db.selectFrom("adjustment_cases").select("payment_id")
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("account_id", "=", attempt.account_id).where("kind", "=", reviewReason!)
    .where("case_ref", "=", reviewRef).executeTakeFirst() : undefined;
  const candidate = payments.find(p => p.capture_id === null && p.status !== "quarantined");
  let payment = reviewReason ? (existingReview ? payments.find(p => p.id === existingReview.payment_id) :
    await preparePayment(tx, target, attempt, observed.amountMinor, fact.currency)) : fact.kind === "capture" ? payments.find(p => p.capture_id === fact.captureId) :
    payments.find(p => p.status === "succeeded") ?? candidate ?? payments[0];
  if (!reviewReason && fact.kind === "capture" && !payment) {
    // A provisional candidate has immutable amount/currency. Keep the observed money in a
    // separate row if those values differ; never rewrite the original approved principal.
    if (candidate && candidate.amount_minor === observed.amountMinor && candidate.currency === fact.currency &&
        candidate.status !== "quarantined") payment = candidate;
    else payment = await preparePayment(tx, target, attempt, observed.amountMinor, fact.currency);
  }
  if (!payment) invalid();
  let adoptedCaseId: string | undefined=conversion?.marked?.eligible?conversion.marked.pendingCaseId:undefined;
  const adopting = conversion ?? renewal;
  if (adopting && !conversion?.marked && fact.kind === "capture" && !reviewReason && mismatches.length === 0 &&
      payment.status === "succeeded" && payment.amount_minor === observed.amountMinor &&
      payment.currency === fact.currency && payment.captured_at?.getTime() === fact.capturedAt.getTime()) {
    const alreadyAdopted = conversion
      ? await readTrialAdoption(tx, payment, conversion)
      : await readRenewalAdoption(tx, payment, renewal!);
    if (alreadyAdopted) return alreadyAdopted;
    const eligible = conversion
      ? trialCanActivate(conversion.subscription, conversion.bill, fact.capturedAt, now)
      : renewalCanActivate(renewal!.subscription, renewal!.bill, fact.capturedAt, now);
    if (attempt.state === "succeeded" && !order.cancelled_at && order.hold_reason === null && adopting.bindingMatches &&
        eligible && !await hasReceipt(tx, target)) {
      adoptedCaseId = await lockCoveragePlaceholder(tx, payment);
    }
  }
  if (replay && !adoptedCaseId) return replay;
  const result: SettlementResult = {disposition: "ignored", paymentId: payment.id, receiptId: null, caseId: null};
  const previousStatus = payment.status;
  let kind: string = fact.kind === "capture" ? "capture_observed" : "failure_observed";
  let reason: string | null = null;
  let newReceipt = false;
  let reviewCase: Awaited<ReturnType<typeof openCase>> | undefined;

  if (reviewReason) {
    // Keep disputed ownership in review evidence, not in the target's capture columns.
    // Misrouted money cannot retire a valid local attempt.
    await tx.db.updateTable("payments").set({status: "quarantined"}).where("id", "=", payment.id).execute();
    if (reviewReason === "remote_identity_conflict" && (fact.kind === "capture" || attempt.generation === fact.generation)) await monitorMismatch(tx, attempt, now);
    reason = reviewReason;
    result.disposition = "quarantined";
    kind = "quarantined";
    reviewCase = await openCase(tx, target, payment, reviewReason, policy, now, reviewRef);
    result.caseId = reviewCase.id;
  } else if (fact.kind === "failure" && attempt.generation !== fact.generation) {
    // A formerly authorized verifier cannot retire the current worker's attempt.
    kind = "stale_failure_evidence";
  } else if (mismatches.length > 0 || payment.status === "quarantined" ||
      (fact.kind === "capture" && (payment.amount_minor !== observed.amountMinor || payment.currency !== fact.currency ||
        (payment.captured_at !== null && payment.captured_at.getTime() !== fact.capturedAt.getTime())))) {
    // A conflicting later observation cannot erase a confirmed capture.
    if (payment.status !== "succeeded") {
      await tx.db.updateTable("payments").set({status: "quarantined",
        ...(fact.kind === "capture" && payment.capture_id === null ?
          {capture_id: fact.captureId, captured_at: conversion?.marked?sql<Date>`${conversion.marked.graph.charge.capturedAt}::timestamptz`:fact.capturedAt} : {})}).where("id", "=", payment.id).execute();
      await monitorMismatch(tx, attempt, now);
    }
    result.disposition = "quarantined";
    reason = "observation_mismatch";
    reviewCase = await openCase(tx, target, payment, reason, policy, now);
    result.caseId = reviewCase.id;
    kind = "quarantined";
  } else if (fact.kind === "failure") {
    if (payment.status !== "succeeded" && attempt.state !== "succeeded" && attempt.state !== "superseded" &&
        attempt.state !== "review" && attempt.generation === fact.generation) {
      await tx.db.updateTable("payments").set({status: "failed"}).where("id", "=", payment.id).execute();
      await tx.db.updateTable("provider_transactions").set({...newRemoteBindings(attempt, fact), state: "unpayable", lease_owner: null, lease_until: null,
        next_reconcile_at: null, redirect_ciphertext: null, redirect_expires_at: null}).where("id", "=", attempt.id).execute();
      result.disposition = "failed";
    }
  } else if (payment.status === "succeeded" && !adoptedCaseId) {
    // A later verified observation may reveal a previously unknown object ID.
    // Bind it under the same identity lock without recreating the financial effect.
    const bindings = newRemoteBindings(attempt, fact);
    if (Object.keys(bindings).length) await tx.db.updateTable("provider_transactions").set(bindings)
      .where("id", "=", attempt.id).execute();
    const receipt = await tx.db.selectFrom("purchase_receipts").select("id").where("payment_id", "=", payment.id).executeTakeFirst();
    const surplus = await tx.db.selectFrom("adjustment_cases").select("id")
      .where("payment_id", "=", payment.id).where("kind", "=", "surplus_payment").executeTakeFirst();
    result.receiptId = receipt?.id ?? null;
    result.caseId = surplus?.id ?? null;
    result.disposition = receipt ? "fulfilled" : surplus ? "surplus" : "ignored";
    if(conversion?.marked&&surplus&&!receipt) reason="trial_conversion_ineligible";
  } else {
    if (adoptedCaseId) {
      kind = renewal ? "renewal_capture_adopted" : "trial_capture_adopted";
      const bindings = newRemoteBindings(attempt, fact);
      if (Object.keys(bindings).length) await tx.db.updateTable("provider_transactions").set(bindings).where("id", "=", attempt.id).execute();
    } else {
      if (fact.route) await rememberRoute(tx,payment,fact.binding,fact.route,now,"settlement");
      await tx.db.updateTable("payments").set({status: "succeeded", capture_id: fact.captureId, captured_at: conversion?.marked?sql<Date>`${conversion.marked.graph.charge.capturedAt}::timestamptz`:fact.capturedAt})
        .where("id", "=", payment.id).execute();
      await tx.db.updateTable("provider_transactions").set({...newRemoteBindings(attempt, fact), state: "succeeded", lease_owner: null, lease_until: null,
        next_reconcile_at: null, redirect_ciphertext: null, redirect_expires_at: null}).where("id", "=", attempt.id).execute();
      if (previousStatus === "failed" || previousStatus === "cancelled" || attempt.state === "unpayable") kind = "capture_correction";
    }
    const terms = validateStoredRevision(revision);

    // Only explicit conversion or renewal paths can advance paid coverage. An already selected
    // slot, cancelled subscription or ineligible period leaves the capture in a surplus case.
    const subscriptionReason = conversion
      ? (!conversion.bindingMatches || !(conversion.marked?.eligible ?? trialCanActivate(conversion.subscription, conversion.bill, fact.capturedAt, now))
          ? "trial_conversion_ineligible" : null)
      : renewal
      ? (!renewal.bindingMatches || !renewalCanActivate(renewal.subscription, renewal.bill, fact.capturedAt, now)
          ? "renewal_ineligible" : null)
      : "subscription_coverage_pending";
    reason = order.cancelled_at ? "order_cancelled" : order.hold_reason !== null ? "order_held" :
      revision.mode === "subscription" ? subscriptionReason : null;
    if (!reason) {
      // Ordinary purchases require a real checkout. Verified trial and renewal bills may be sessionless.
      if (!session && !conversion && !renewal) invalid();
      const receipt = await tx.db.insertInto("purchase_receipts").values({id: generateUuidV7(), ...scopeColumns(target),
        order_id: order.id, payment_id: payment.id, issued_at: now})
        .onConflict(c => c.doNothing()).returning("id").executeTakeFirst();
      if (receipt) {
        result.disposition = "fulfilled";
        newReceipt = true;
        result.receiptId = receipt.id;
        const features = revision.mode === "payment" ? terms.features : undefined;
        if (Array.isArray(features)) for (const feature of features) {
          await tx.db.insertInto("entitlement_grants").values({id: generateUuidV7(), ...scopeColumns(target),
            receipt_id: receipt.id, payment_id: payment.id, feature_key: feature as string, valid_from: now}).execute();
        }
        if (revision.mode === "credits") {
          const units = terms.units as string;
          await tx.db.insertInto("credit_buckets").values({id: generateUuidV7(), ...scopeColumns(target),
            receipt_id: receipt.id, payment_id: payment.id, original_units: units, remaining_units: units,
            created_at: now, expires_at: typeof terms.expiresAt === "string" ? new Date(terms.expiresAt) : null}).execute();
          await postPurchasedGrant(tx, {...target, groupId: receipt.id, reason: "purchase"}, payment.id);
        }
        if (adoptedCaseId) {
          await tx.db.updateTable("adjustment_cases").set({state: "resolved",
            resolution: renewal ? "renewal_verified" : "trial_conversion_verified",
            next_reconcile_at: null}).where("id", "=", adoptedCaseId).execute();
        }
        if (conversion) await activateTrial(tx, conversion, receipt.id, fact, policy, now, adoptedCaseId);
        if (renewal) await activateRenewal(tx, renewal, receipt.id, fact, policy, now, adoptedCaseId);
        if (session) await tx.db.updateTable("checkout_sessions").set({state: "completed",
          closed_at: session.closed_at ?? now, completed_at: (conversion || renewal) ? session.completed_at ?? now : now}).where("id", "=", session.id).execute();
      } else {
        // No case or activation changes until the receipt insert actually wins.
        if (adoptedCaseId) return replay ?? {disposition: "surplus", paymentId: payment.id, receiptId: null, caseId: adoptedCaseId};
        reason = "receipt_already_issued";
      }
    }
    if (reason) {
      result.disposition = "surplus";
      reviewCase = await openCase(tx, target, payment, "surplus_payment", policy, now);
      result.caseId = reviewCase.id;
    }
  }

  const auditCaseId = adoptedCaseId ?? result.caseId;
  await appendFact(tx, payment, {key: adoptedCaseId && !conversion?.marked ? (renewal ? RENEWAL_ADOPTION_PREFIX : TRIAL_ADOPTION_PREFIX) + payment.id : factKey, kind, source: fact.source, at: now,
    correlationId: fact.correlationId, ...(auditCaseId ? {caseId: auditCaseId} : {}),
    facts: {digest, expected, observed, capture, ...(conversion ? {conversion: trialSettlementIdentity(conversion)} : {}),
      ...(renewal ? {renewal: renewalSettlementIdentity(renewal)} : {}), providerFactKey: fact.factKey, previousStatus, generation: fact.generation, mismatches, reason, result}});
  // The original effect fixes its audience. A later fact may add history, not destinations.
  if (newReceipt || reviewCase?.created) {
    const eventKey = result.receiptId ? "receipt:" + result.receiptId : "case:" + result.caseId;
    await enqueue(tx, target, policy, now, eventKey, result, {
      version: 1, kind: result.receiptId ? "onPaymentSucceeded" : "onPaymentQuarantined",
      ...(reviewCase ? {reason, deadline: reviewCase.deadline.toISOString()} : {}),
      ...(adoptedCaseId ? {resolvedCaseId: adoptedCaseId} : {}),
      receiptId: result.receiptId, caseId: result.caseId, paymentId: payment.id,
      projectId: target.projectId, environment: target.environment, customerId: target.customerId,
      orderId: order.id, ...(newReceipt ? {orderReference: order.external_ref} : {}), revisionId: revision.id,
      // A misrouted observation may carry another customer's amount and currency.
      // The target's delivery may describe only its own approved terms.
      termsHash: revision.terms_hash, amountMinor: reviewReason ? revision.amount_minor : payment.amount_minor,
      currency: reviewReason ? revision.currency : payment.currency,
      disposition: result.disposition
    });
  }
  return result;
}

// Case effects retain the settlement boundary for purchase corrections.
export { applyCaseAdjustment } from "./adjustments";
