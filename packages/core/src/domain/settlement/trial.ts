import { sql,type RawBuilder,type Selectable } from "kysely";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ConversionCaptureGraph,ConversionCaptureProof,ConversionNoncaptureFailure,ConversionReadCredential,ConversionReadRequest } from "../../infra/providers/contract";
import { RooqxError } from "../../foundation/errors";
import type { JsonValue,SubscriptionsTable } from "../../infra/database/schema";
import { assertUuidV7,generateUuidV7 } from "../../infra/database/uuid";
import { sameBinding } from "../../infra/vault/eligibility";
import { hasReceipt, invalid, lockCheckout, lockOrder, snapshotDate,scopeColumns, type CheckoutTx } from "../checkout/orders";
import { appendFact, lockAttemptPayments, captureIdentityConflict, remoteIdentityConflict, newRemoteBindings, type Payment } from "../payments/records";
import { readPlanRevision } from "../subscriptions/plans";
import { opaqueIdentity } from "../subscriptions/terms";
import { requireMatchingTerms,prepareBillingAttempt, snapshotBillingInput, storeBillingOccurrence, verifyBillingOrder,
  type BillingTarget, type VerifiedBillingFact } from "../subscriptions/billing";
import { originalRoute } from "../payments/route";
import { lockTrialProviderIdentity, lockTrialSubscription, recordTrialEvent } from "../subscriptions/trial-records";
import { readNativeTrial } from "../subscriptions/trials";
import type { ObservationTarget, OccurrenceObservationTarget, SettlementPolicy, SettlementResult, VerifiedObservation } from "./types";

type Capture = Extract<VerifiedObservation, {kind: "capture"}>;
type Subscription = Selectable<SubscriptionsTable>;

/** Trusted first-collection evidence. The verifier matches the invoice, individual subscription and capture. */
export interface TrialConversionEvidence {
  billing: VerifiedBillingFact;
  capture: Capture;
  attempt: {reference: string; sessionId?: string};
}

export interface TrialSettlement {
  target: BillingTarget;
  bill: VerifiedBillingFact;
  occurrenceId: string | null;
  bindingMatches: boolean;
  firstBinding: boolean;
  accountingLink: boolean;
  subscription: Subscription;
  marked?: {graph:ConversionCaptureGraph;attemptId:string;claimId:string;eligible:boolean;decisionAt:string;trialEnd:string;
    captureBy:string;activationCeiling:string;expiryEventId:string|null;pendingCaseId?:string;pendingPayment?:boolean};
}

/** Under customer lock, a first paid selection can only occupy a still-eligible trial slot. */
export function trialCanActivate(sub: Subscription, bill: VerifiedBillingFact, capturedAt: Date, now: Date) {
  return sub.state === "trialing" && sub.paid_from === null && sub.paid_through === null &&
    sub.cancel_at === null && sub.revoked_at === null && sub.trial_start !== null && sub.trial_end !== null &&
    sub.trial_start < sub.trial_end && sub.trial_end <= bill.periodStart &&
    bill.periodStart <= now && now < bill.periodEnd && sub.trial_end <= capturedAt && capturedAt <= now;
}

export function trialSettlementIdentity(conversion: TrialSettlement) {
  const {target, bill, occurrenceId} = conversion;
  return {subscriptionId: target.subscriptionId, planRevisionId: target.planRevisionId,
    invoiceRef: bill.invoiceRef, remoteSubscriptionId: bill.remoteSubscriptionId, providerPlanId: bill.providerPlanId,
    remoteItemId: bill.remoteItemId ?? null, periodStart: conversion.marked?.graph.invoice.periodStart??bill.periodStart.toISOString(),
    periodEnd: conversion.marked?.graph.invoice.periodEnd??bill.periodEnd.toISOString(), occurrenceId, ...(conversion.marked?{graph:conversion.marked.graph,attemptId:conversion.marked.attemptId,claimId:conversion.marked.claimId,policy:"bounded_preexpiry_v1",trialEnd:conversion.marked.trialEnd,captureBy:conversion.marked.captureBy,activationCeiling:conversion.marked.activationCeiling,decisionAt:conversion.marked.decisionAt,expiryEventId:conversion.marked.expiryEventId}:{})};
}

/**
 * Validate the authorized order, frozen plan and permanent trial claim. Same-account losing
 * invoices may attach to the local trial for review. An incompatible account must retain its
 * original checkout attempt because its invoice cannot reference the winning subscription.
 */
export async function prepareTrialSettlement(tx: CheckoutTx, input: BillingTarget, supplied: TrialConversionEvidence) {
  const {target, fact: bill} = snapshotBillingInput(input, supplied.billing);
  const capture = {...supplied.capture, binding: {...supplied.capture.binding}, capturedAt: snapshotDate(supplied.capture.capturedAt)};
  const {reference, sessionId} = supplied.attempt;
  opaqueIdentity(reference);
  if (capture.kind !== "capture" || capture.source === "webhook" || capture.reference !== reference ||
      capture.mode !== "subscription" || !sameBinding(capture.binding, bill.binding) ||
      capture.revisionId !== target.revisionId || capture.customerId !== target.customerId ||
      capture.remoteCustomerId !== bill.remoteCustomerId) invalid();
  if (sessionId !== undefined) assertUuidV7(sessionId);
  const order = await lockOrder(tx, target);
  const session = sessionId === undefined ? null : (await lockCheckout(tx, {...target, sessionId})).session;
  if (session && session.revision_id !== target.revisionId) invalid();
  const {plan, accountId, revision} = await verifyBillingOrder(tx, target, bill);
  const subscription = await tx.db.selectFrom("subscriptions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("id", "=", target.subscriptionId).executeTakeFirst();
  if (!subscription || subscription.plan_key !== plan.planKey || !subscription.trial_start || !subscription.trial_end) invalid();
  const claim = await tx.db.selectFrom("trial_claims").select("id")
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("customer_id", "=", target.customerId).where("subscription_id", "=", subscription.id)
    .where("plan_key", "=", plan.planKey).executeTakeFirst();
  if (!claim) invalid();

  const terms = subscription.trial_terms;
  const local = terms && typeof terms === "object" && !Array.isArray(terms) && terms.version === 1 && terms.kind === "cardless";
  // The cardless quote remains the original comparison point even after a different approved
  // revision wins. An older competing charge must still be accounted for under its own order.
  const originalRevisionId = local ? terms.planRevisionId : subscription.plan_revision_id;
  const originalAccountId = local ? terms.accountId : subscription.account_id;
  if (typeof originalRevisionId !== "string" || typeof originalAccountId !== "string") invalid();
  if (plan.id !== originalRevisionId) {
    const original = await readPlanRevision(tx, target, originalAccountId, plan.planKey, originalRevisionId);
    if (target.changePolicy !== "period_boundary" || plan.revision <= original.revision) invalid();
  }

  const candidate = await tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
    .where("account_id", "=", accountId).where("reference", "=", reference).executeTakeFirst();
  if (candidate?.conversion_trial_claim_id != null) invalid();
  if (candidate && (candidate.customer_id !== target.customerId || candidate.order_id !== target.orderId ||
      candidate.revision_id !== target.revisionId || candidate.session_id !== (sessionId ?? null) ||
      candidate.request_hash !== revision.terms_hash)) throw new RooqxError("IDEMPOTENCY_CONFLICT");

  const prior = candidate && await tx.db.selectFrom("payment_events as e")
    .innerJoin("payments as p", join => join.onRef("p.project_id", "=", "e.project_id")
      .onRef("p.environment", "=", "e.environment").onRef("p.id", "=", "e.payment_id"))
    .select("e.facts").where("e.project_id", "=", target.projectId).where("e.environment", "=", target.environment)
    .where("e.account_id", "=", accountId).where("e.fact_key", "=", capture.factKey)
    .where("p.attempt_id", "=", candidate.id).executeTakeFirst();
  const audited = prior && prior.facts;
  const previous = audited && typeof audited === "object" && !Array.isArray(audited) ? audited.conversion : null;
  const checkoutOnlyReplay = previous && typeof previous === "object" && !Array.isArray(previous) && previous.occurrenceId === null;

  let firstBinding = false;
  let accountingLink = false;
  let remoteSelected = false;
  if (subscription.remote_id === null && local && !checkoutOnlyReplay &&
      (subscription.account_id === null || subscription.account_id === accountId)) {
    // An existing checkout's payment and attempt locks precede the subscription lock.
    // For a new sessionless bill the attempt and payment rows do not exist yet.
    if (candidate) {
      await lockAttemptPayments(tx, target, candidate.id);
      const locked = await tx.db.selectFrom("provider_transactions").selectAll().where("id", "=", candidate.id)
        .forUpdate().executeTakeFirstOrThrow();
      if (await remoteIdentityConflict(tx, locked, capture) ||
          await captureIdentityConflict(tx, locked, capture.factKey, capture.captureId)) invalid();
    }
    await lockTrialProviderIdentity(tx, target, accountId, bill.remoteSubscriptionId);
    const remoteOwner = await tx.db.selectFrom("subscriptions").select("id")
      .where("project_id", "=", target.projectId).where("environment", "=", target.environment)
      .where("account_id", "=", accountId).where("remote_id", "=", bill.remoteSubscriptionId).executeTakeFirst();
    if (remoteOwner) invalid();
    if (!order.cancelled_at && order.hold_reason === null && !await hasReceipt(tx, target) &&
        capture.amountMinor === plan.amountMinor && capture.currency === plan.currency &&
        trialCanActivate(subscription, bill, capture.capturedAt, await tx.readClockTimestamp())) {
      // Defer the individual subscription binding until the receipt wins. Bills need the
      // account FK now, but neither a losing receipt nor a quarantined capture selects a remote ID.
      remoteSelected = true;
    }
    if (subscription.account_id === null && (remoteSelected || (sessionId === undefined && accountId === originalAccountId))) {
      // An ineligible original-account capture uses the frozen quote for its accounting
      // parent. Its actual invoice and purchased revision still have their own immutable bill.
      await tx.db.updateTable("subscriptions").set({account_id: accountId,
        plan_revision_id: remoteSelected ? plan.id : originalRevisionId})
        .where("id", "=", subscription.id).where("account_id", "is", null).returning("id").executeTakeFirstOrThrow();
      accountingLink = true;
    }
    firstBinding = remoteSelected && (accountingLink || subscription.account_id === accountId);
  }

  const billCanAttach = !checkoutOnlyReplay && (accountingLink || subscription.account_id === accountId);
  const native = terms && typeof terms === "object" && !Array.isArray(terms) && terms.version === 1 && terms.kind === "card-first";
  const itemMatches = !native || readNativeTrial(terms).itemId === bill.remoteItemId;
  const bindingMatches = firstBinding || (billCanAttach && subscription.remote_id === bill.remoteSubscriptionId && itemMatches);
  const occurrence = billCanAttach
    ? await storeBillingOccurrence(tx, target, bill, plan.planKey, !bindingMatches || plan.id !== originalRevisionId)
    : null;
  const conversion: TrialSettlement = {target, bill, occurrenceId: occurrence?.id ?? null, bindingMatches, firstBinding, accountingLink, subscription};

  let route: ObservationTarget | OccurrenceObservationTarget;
  if (sessionId !== undefined && candidate && candidate.occurrence_id === null) {
    route = {...target, sessionId, attemptId: candidate.id};
  } else {
    if (!occurrence || (candidate && candidate.occurrence_id !== occurrence.id)) invalid();
    const attemptId = await prepareBillingAttempt(tx, target, occurrence, {reference, ...(sessionId ? {sessionId} : {})});
    route = sessionId === undefined ? {...target, occurrenceId: occurrence.id, attemptId} : {...target, sessionId, attemptId};
  }
  return {route, capture, conversion};
}

/** Commit the selected paid period and its subscription event after winning the receipt insert. */
export async function activateTrial(tx: CheckoutTx, conversion: TrialSettlement,
  receiptId: string, capture: Capture, policy: SettlementPolicy, now: Date, resolvedCaseId?: string) {
  const {subscription, target, bill, occurrenceId} = conversion;
  if (!occurrenceId) invalid();
  const marked=conversion.marked;
  await tx.db.updateTable("subscriptions").set({state: "active", paid_from: marked?sql<Date>`${marked.graph.invoice.periodStart}::timestamptz`:bill.periodStart,
    paid_through: marked?sql<Date>`${marked.graph.invoice.periodEnd}::timestamptz`:bill.periodEnd,
    ...(marked?{auto_renew:false}:{}),
    ...(conversion.firstBinding ? {remote_id: bill.remoteSubscriptionId} : {}),
    next_reconcile_at: marked?sql<Date>`${marked.graph.invoice.periodEnd}::timestamptz`:bill.periodEnd, renewal_state: null}).where("id", "=", subscription.id).execute();
  await tx.db.updateTable("billing_occurrences").set({collection_state: "paid"}).where("id", "=", occurrenceId).execute();
  const identity = trialSettlementIdentity(conversion);
  await recordTrialEvent(tx, target, subscription.id, {key: "trial:converted:" + subscription.id,
    kind: "trial_converted", at: now, correlationId: capture.correlationId, source: "lookup",
    destination: policy.destination, facts: JSON.parse(JSON.stringify({...identity, receiptId, resolvedCaseId: resolvedCaseId ?? null})) as JsonValue,
    deliveryFacts: {planRevisionId: target.planRevisionId, occurrenceId, receiptId,
      ...(resolvedCaseId ? {resolvedCaseId} : {}),
      periodStart: identity.periodStart, periodEnd: identity.periodEnd}});
}

const opaqueGraphId=z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const exactInstant=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
  .refine(s=>Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,23)===s.slice(0,23));
const money=z.string().regex(/^[1-9]\d{0,18}$/).refine(s=>BigInt(s)<=9223372036854775807n);
const graphSchema=z.object({
  kind:z.literal("captured_first_invoice"),
  scope:z.object({projectId:opaqueGraphId,environment:z.literal("test"),accountId:opaqueGraphId,merchantRef:opaqueGraphId,provider:z.literal("stripe"),apiVersion:opaqueGraphId}).strict(),
  session:z.object({id:opaqueGraphId,reference:opaqueGraphId,requestKey:opaqueGraphId,customerId:opaqueGraphId,subscriptionId:opaqueGraphId}).strict(),
  subscription:z.object({id:opaqueGraphId,customerId:opaqueGraphId,itemId:opaqueGraphId,noFutureDebits:z.literal(true)}).strict(),
  item:z.object({id:opaqueGraphId,subscriptionId:opaqueGraphId,providerPlanId:opaqueGraphId,quantity:z.literal(1)}).strict(),
  invoice:z.object({id:opaqueGraphId,subscriptionId:opaqueGraphId,customerId:opaqueGraphId,itemId:opaqueGraphId,intentId:opaqueGraphId,
    reason:z.literal("subscription_create"),paid:z.literal(true),prorated:z.literal(false),amountMinor:money,currency:z.string().regex(/^[A-Z]{3}$/),
    periodStart:exactInstant,periodEnd:exactInstant}).strict(),
  intent:z.object({id:opaqueGraphId,invoiceId:opaqueGraphId,customerId:opaqueGraphId,chargeId:opaqueGraphId}).strict(),
  charge:z.object({id:opaqueGraphId,intentId:opaqueGraphId,customerId:opaqueGraphId,captured:z.literal(true),amountMinor:money,
    currency:z.string().regex(/^[A-Z]{3}$/),capturedAt:exactInstant}).strict()
}).strict();
const proofSchema=z.discriminatedUnion("kind",[graphSchema,graphSchema.extend({
  kind:z.literal("captured_first_invoice_pending_coverage"),
  invoice:graphSchema.shape.invoice.extend({periodStart:exactInstant.optional(),periodEnd:exactInstant.optional()})
})]);
const noncaptureSchema=graphSchema.pick({scope:true,session:true,subscription:true,item:true}).extend({
  kind:z.literal("verified_noncapture_failure"),attemptId:opaqueGraphId,
  invoice:graphSchema.shape.invoice.omit({periodStart:true,periodEnd:true}).extend({
    paid:z.literal(false),state:z.literal("void"),amountPaidMinor:z.literal("0")}),
  intent:graphSchema.shape.intent.extend({chargeId:z.null(),status:z.literal("canceled"),amountReceivedMinor:z.literal("0")}),
  terminalAt:exactInstant
}).strict();

/** Require the complete independently read graph and exact approved principal,
 * remote customer, reference, one-shot key and provider plan. In particular a
 * zero invoice or empty/latest-charge lookup alone cannot prove noncapture. */
export function correlateConversionFailure(request:ConversionReadRequest,input:unknown):ConversionNoncaptureFailure|undefined {
  const parsed=noncaptureSchema.safeParse(input);
  if(!parsed.success) return;
  const f=parsed.data,{scope:s,session:c,subscription:u,item:i,invoice:v,intent:p}=f;
  if(f.attemptId!==request.attemptId||s.projectId!==request.projectId||s.accountId!==request.accountId||
    s.environment!==request.environment||s.merchantRef!==request.merchantRef||s.apiVersion!==request.route.apiVersion||
    c.reference!==request.reference||c.requestKey!==request.requestKey||
    c.customerId!==request.remoteCustomerId||u.customerId!==c.customerId||v.customerId!==c.customerId||p.customerId!==c.customerId||
    c.subscriptionId!==u.id||u.itemId!==i.id||i.subscriptionId!==u.id||v.subscriptionId!==u.id||v.itemId!==i.id||
    i.providerPlanId!==request.providerPlanId||v.intentId!==p.id||p.invoiceId!==v.id||
    v.amountMinor!==request.amountMinor||v.currency!==request.currency) return;
  return f;
}
const at=(value:string)=>sql<Date>`${value}::timestamptz`;
const utc=(column:string)=>sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const obj=(value:unknown):Record<string,unknown>|undefined=>value!==null&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:undefined;

/** Verify every provider-controlled edge against original local request identity. */
export function correlateConversionGraph(request:ConversionReadRequest,input:unknown):ConversionCaptureProof|undefined {
  const parsed=proofSchema.safeParse(input);
  if(!parsed.success) return;
  const g=parsed.data,{scope:s,session:c,subscription:u,item:i,invoice:v,intent:p,charge:h}=g;
  if(s.projectId!==request.projectId||s.accountId!==request.accountId||s.environment!==request.environment||
    s.merchantRef!==request.merchantRef||s.apiVersion!==request.route.apiVersion||
    c.reference!==request.reference||c.requestKey!==request.requestKey||
    c.customerId!==request.remoteCustomerId||u.customerId!==c.customerId||v.customerId!==c.customerId||
    p.customerId!==c.customerId||h.customerId!==c.customerId||c.subscriptionId!==u.id||i.subscriptionId!==u.id||
    u.itemId!==i.id||v.subscriptionId!==u.id||v.itemId!==i.id||i.providerPlanId!==request.providerPlanId||
    v.intentId!==p.id||p.invoiceId!==v.id||p.chargeId!==h.id||h.intentId!==p.id||
    v.amountMinor!==h.amountMinor||v.currency!==h.currency) return;
  const intervalValid=v.periodStart!==undefined&&v.periodEnd!==undefined&&
    v.periodStart<v.periodEnd&&h.capturedAt>=v.periodStart&&h.capturedAt<v.periodEnd;
  // An explicit qualified partial variant is required; malformed full graphs never become money.
  if((g.kind==="captured_first_invoice")!==intervalValid) return;
  return g as ConversionCaptureProof;
}

/** Re-read the exact scoped Stage 2 consent, immutable gate, original route and frozen terms.
 * No gate or known not-sent result means no provider read. Missing ACK is only possible send. */
export async function loadConversionAuthority(tx:CheckoutTx,target:ObservationTarget) {
  const a=await tx.db.selectFrom("provider_transactions").selectAll()
    .where("project_id","=",target.projectId).where("environment","=",target.environment)
    .where("customer_id","=",target.customerId).where("order_id","=",target.orderId)
    .where("session_id","=",target.sessionId).where("id","=",target.attemptId).executeTakeFirst();
  if(!a || a.environment!=="test" || !a.conversion_trial_claim_id || !a.conversion_command_id ||
    !a.conversion_remote_customer_id || a.conversion_policy!=="bounded_preexpiry_v1" || !a.sent_at ||
    !a.request_key||!a.credential_version||!a.plan_key||!a.plan_revision_id||a.occurrence_id!==null||a.state==="prepared") return;
  const cmd=await tx.db.selectFrom("idempotency_keys").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("owner_scope","=",a.customer_id).where("id","=",a.conversion_command_id)
    .where("operation_kind","=","subscription.convert").executeTakeFirst();
  if(!cmd||cmd.state!=="completed"||cmd.outcome!=="applied"||cmd.hash_version!==1||cmd.resource_id!==a.id) return;
  const permanent=await tx.db.selectFrom("trial_claims").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("plan_key","=",a.plan_key)
    .where("id","=",a.conversion_trial_claim_id).executeTakeFirst();
  if(!permanent) return;
  const stamps=await tx.db.selectFrom("provider_transactions").select([utc("conversion_authorized_at").as("authorizedAt"),
    utc("sent_at").as("sentAt"),utc("conversion_trial_end").as("trialEnd"),utc("conversion_capture_by").as("captureBy"),utc("conversion_activation_ceiling").as("activationCeiling")])
    .where("id","=",a.id).where(sql<boolean>`conversion_authorized_at<=sent_at AND sent_at<conversion_trial_end`).executeTakeFirst();
  if(!stamps) return;
  const facts=await tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
    .select(["e.kind","e.facts","e.payment_id","e.fact_key","e.source","e.correlation_id",utc("e.observed_at").as("seen")])
    .where("e.project_id","=",a.project_id).where("e.environment","=",a.environment).where("e.customer_id","=",a.customer_id)
    .where("e.account_id","=",a.account_id).where("p.attempt_id","=",a.id)
    .where("e.fact_key","in",["conversion:consent:"+cmd.id,"conversion:dispatch-gate:"+cmd.id,"conversion:dispatch-result:"+cmd.id]).execute();
  const consent=facts.find(r=>r.kind==="conversion_authorized"&&r.fact_key==="conversion:consent:"+cmd.id),
    gate=facts.find(r=>r.kind==="conversion_dispatch_gate"&&r.fact_key==="conversion:dispatch-gate:"+cmd.id),
    result=facts.find(r=>r.kind==="conversion_dispatch_result"&&r.fact_key==="conversion:dispatch-result:"+cmd.id);
  const c=obj(consent?.facts),g=obj(gate?.facts),r=obj(result?.facts);
  if(!consent||!gate||!c||!g||consent.source!=="checkout"||gate.source!=="checkout"||gate.payment_id!==consent.payment_id||c.version!==1||c.commandId!==cmd.id||c.attemptId!==a.id||
    c.claimId!==permanent.id||c.subscriptionId!==permanent.subscription_id||c.hash!==cmd.request_hash||c.policy!==a.conversion_policy||
    c.noRecurringDebits!==true||typeof c.consentId!=="string"||!c.consentId||typeof c.actorRef!=="string"||!c.actorRef||typeof c.allowOverlap!=="boolean"||c.authorizedAt!==stamps.authorizedAt||c.trialEnd!==stamps.trialEnd||
    c.captureBy!==stamps.captureBy||c.activationCeiling!==stamps.activationCeiling||
    g.commandId!==cmd.id||g.attemptId!==a.id||g.hash!==cmd.request_hash||g.generation!=="1"||typeof g.owner!=="string"||
    typeof g.dispatchBy!=="string"||!exactInstant.safeParse(g.dispatchBy).success||gate.seen>=g.dispatchBy||
    gate.seen<stamps.sentAt||g.dispatchBy>stamps.trialEnd||
    (result&&(!r||result.source!=="checkout"||result.payment_id!==consent.payment_id||r.commandId!==cmd.id||r.attemptId!==a.id||
      r.generation!==g.generation||!(r.outcome==="acknowledged"||r.outcome==="unknown")))) return;
  const audit=await tx.db.selectFrom("audit_logs").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("command_ref","=",cmd.id).where("resource_ref","=",a.id)
    .where("action","=","subscription.convert").where("actor_ref","=",c.actorRef)
    .where("correlation_id","=",consent.correlation_id).where("reason_code","=","explicit_consent")
    .where("outcome","=","claim_prepared").executeTakeFirst();
  if(!audit) return;
  const payment=await tx.db.selectFrom("payments").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("account_id","=",a.account_id)
    .where("attempt_id","=",a.id).where("id","=",consent.payment_id).executeTakeFirst();
  const account=await tx.db.selectFrom("merchant_provider_accounts").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("id","=",a.account_id).executeTakeFirst();
  if(!account||account.provider!=="stripe"||!account.verified_at||account.disabled_at||!payment) return;
  const binding={projectId:a.project_id,environment:"test" as const,accountId:a.account_id,provider:"stripe" as const,merchantRef:account.merchant_ref};
  const link=await tx.db.selectFrom("customer_provider_links").select("remote_id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("account_id","=",a.account_id).where("customer_id","=",a.customer_id).executeTakeFirst();
  if(link?.remote_id!==a.conversion_remote_customer_id) return;
  const route=await originalRoute(tx,payment,binding);
  if(!route||route.method!=="card") return;
  const revision=await tx.db.selectFrom("order_revisions").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("order_id","=",a.order_id).where("id","=",a.revision_id).executeTakeFirst();
  if(!revision||revision.terms_hash!==a.request_hash||revision.mode!=="subscription"||payment.amount_minor!==revision.amount_minor||payment.currency!==revision.currency) return;
  const plan=await readPlanRevision(tx,target,a.account_id,a.plan_key,a.plan_revision_id);
  requireMatchingTerms(plan,revision);
  const request:ConversionReadRequest={...binding,reference:a.reference,requestKey:a.request_key,attemptId:a.id,
    remoteCustomerId:link.remote_id,providerPlanId:plan.providerPlanId,amountMinor:revision.amount_minor,currency:revision.currency,
    route:{method:"card",region:route.region,apiVersion:route.apiVersion},dispatchCredentialVersion:a.credential_version};
  return {a,cmd,permanent,stamps,payment,plan,binding,request,gate:g};
}

/** Independently verified current API credentials may rotate on the same merchant for reads only. */
export async function conversionCredentialCurrent(tx:CheckoutTx,request:ConversionReadRequest,credential:ConversionReadCredential) {
  if(!credential||!credential.binding||credential.purpose!=="api"||credential.status!=="verified"||
    !Number.isSafeInteger(credential.version)||credential.version<=0||
    !["environment","vault"].includes(credential.source)||!exactInstant.safeParse(credential.verifiedAt).success||
    !exactInstant.safeParse(credential.expiresAt).success||
    credential.binding.projectId!==request.projectId||credential.binding.environment!==request.environment||
    credential.binding.accountId!==request.accountId||credential.binding.merchantRef!==request.merchantRef||credential.binding.provider!=="stripe") return false;
  return !!await tx.db.selectFrom("credential_versions as k").innerJoin("merchant_provider_accounts as m","m.id","k.account_id")
    .select("k.id").where("k.project_id","=",request.projectId).where("k.environment","=","test")
    .where("k.account_id","=",request.accountId).where("k.purpose","=","api").where("k.version","=",credential.version)
    .where("k.source","=",credential.source).where("m.merchant_ref","=",request.merchantRef).where("m.provider","=","stripe")
    .where(sql<boolean>`k.activated_at<=clock_timestamp() AND k.revoked_at IS NULL AND (k.valid_until IS NULL OR k.valid_until>clock_timestamp())
      AND m.verified_at<=clock_timestamp() AND m.disabled_at IS NULL AND ${at(credential.verifiedAt)}<=clock_timestamp()
      AND clock_timestamp()<${at(credential.expiresAt)}`).executeTakeFirst();
}

/** Definitive noncapture is never a capture writer or a new send. Use the
 * same command/customer/order/payment/attempt and remote-identity lock order
 * as marked settlement, under the caller's account/resource/inbox fences.
 * The runtime role has SELECT-only credential authority; recheck current
 * credential under the domain locks and again before the fenced commit. */
export async function settleMarkedConversionFailure(tx:CheckoutTx,target:ObservationTarget,raw:ConversionNoncaptureFailure,
  credential:ConversionReadCredential,generation:string) {
  const review={kind:"review" as const};
  const initial=await loadConversionAuthority(tx,target);
  if(!initial) return review;
  await tx.db.selectFrom("idempotency_keys").select("id").where("id","=",initial.cmd.id).forUpdate().executeTakeFirstOrThrow();
  await lockCheckout(tx,target);
  const payments=await lockAttemptPayments(tx,target,target.attemptId);
  const locked=await tx.db.selectFrom("provider_transactions").select("id").where("id","=",target.attemptId).forUpdate().executeTakeFirst();
  if(!locked) return review;
  const auth=await loadConversionAuthority(tx,target);
  if(!auth||auth.a.generation!==generation||!await conversionCredentialCurrent(tx,auth.request,credential)) return review;
  const graph=correlateConversionFailure(auth.request,raw);
  if(!graph||graph.terminalAt<auth.stamps.sentAt) return review;
  const {a,payment}=auth;
  const factKey="conversion-failure:"+createHash("sha256").update(JSON.stringify([a.id])).digest("hex");
  const previous=await tx.db.selectFrom("payment_events").select(["payment_id","kind","source","facts",
    sql<boolean>`facts->'conversion'->'graph'=${JSON.stringify(graph)}::jsonb`.as("same")])
    .where("project_id","=",a.project_id).where("environment","=",a.environment).where("account_id","=",a.account_id)
    .where("fact_key","=",factKey).executeTakeFirst();
  if(previous) {
    const data=obj(previous.facts),linked=obj(data?.conversion),result=obj(data?.result);
    return previous.payment_id===payment.id&&previous.kind==="failure_observed"&&previous.source==="lookup"&&previous.same&&
      linked?.attemptId===a.id&&result?.disposition==="failed"&&result.paymentId===payment.id&&result.receiptId===null&&result.caseId===null?
      {kind:"replay" as const,result:result as unknown as SettlementResult}:review;
  }
  // Never retire a captured, ambiguous, superseded or independently quarantined
  // attempt. The exact originally authorized provisional payment must be alone.
  if(payments.length!==1||payments[0]?.id!==payment.id||payment.capture_id!==null||payment.captured_at!==null||
    !["pending","processing","uncertain"].includes(payment.status)||!["sending","usable","uncertain","review"].includes(a.state)||
    payment.refund_status!=="none"||payment.dispute_status!=="none") return review;
  const ids={remoteSessionId:graph.session.id,remoteIntentId:graph.intent.id,remoteItemId:graph.item.id};
  if(await remoteIdentityConflict(tx,a,ids)||await captureIdentityConflict(tx,a,factKey)) return review;
  await lockTrialProviderIdentity(tx,target,a.account_id,graph.subscription.id);
  await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["conversion-invoice",tx.schema,a.project_id,a.environment,a.account_id,graph.invoice.id])},0))`.execute(tx.db);
  const alias=await tx.db.selectFrom("provider_transactions").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("account_id","=",a.account_id).where("id","!=",a.id)
    .where(eb=>eb.or([eb("conversion_remote_subscription_id","=",graph.subscription.id),eb("conversion_first_invoice_id","=",graph.invoice.id)])).executeTakeFirst();
  if(alias||(a.conversion_remote_subscription_id!==null&&a.conversion_remote_subscription_id!==graph.subscription.id)||
    (a.conversion_first_invoice_id!==null&&a.conversion_first_invoice_id!==graph.invoice.id)) return review;
  const sub=await lockTrialSubscription(tx,target,auth.permanent.subscription_id);
  const remoteOwner=await tx.db.selectFrom("subscriptions").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("account_id","=",a.account_id).where("remote_id","=",graph.subscription.id).executeTakeFirst();
  if(remoteOwner&&remoteOwner.id!==sub.id) return review;
  // Check exact time after all waits, and verify current credentials again.
  const time=await tx.db.selectFrom("provider_transactions").select(sql<boolean>`${at(graph.terminalAt)}<=clock_timestamp()`.as("valid"))
    .where("id","=",a.id).executeTakeFirst();
  if(!time?.valid||!await conversionCredentialCurrent(tx,auth.request,credential)) return review;
  const now=await tx.readClockTimestamp();
  const result:SettlementResult={disposition:"failed",paymentId:payment.id,receiptId:null,caseId:null};
  await tx.db.updateTable("payments").set({status:"failed",next_reconcile_at:null,last_error_code:null}).where("id","=",payment.id).execute();
  // Retain authenticated aliases for a later signed capture correction; no
  // subscription binding, no coverage dates and no local recurring mandate.
  await tx.db.updateTable("provider_transactions").set({...newRemoteBindings(a,ids),conversion_remote_subscription_id:graph.subscription.id,
    conversion_first_invoice_id:graph.invoice.id,state:"unpayable",lease_owner:null,lease_until:null,next_reconcile_at:null,
    last_error_code:null,redirect_ciphertext:null,redirect_expires_at:null}).where("id","=",a.id).execute();
  await appendFact(tx,payment,{key:factKey,kind:"failure_observed",source:"lookup",at:now,correlationId:generateUuidV7(),
    facts:{reason:"verified_conversion_noncapture",previousStatus:payment.status,generation,result,
      conversion:{graph,attemptId:a.id,claimId:a.conversion_trial_claim_id,commandId:auth.cmd.id,policy:a.conversion_policy}}});
  return {kind:"settled" as const,result};
}

/** SQL-only half-open eligibility predicate. The real caller supplies post-lock
 * clock_timestamp(); fixed test expressions exercise equality without moving authority. */
export function conversionCaptureWindowOpen(t:RawBuilder<Date>,capture:RawBuilder<Date>,cap:RawBuilder<Date>,
  ceiling:RawBuilder<Date>,now:RawBuilder<Date>) {
  return sql<boolean>`(${t}<=${capture} AND ${capture}<${cap} AND ${capture}<=${now} AND ${now}<${ceiling})`;
}
export function conversionTimeEligible(t:RawBuilder<Date>,start:RawBuilder<Date>,capture:RawBuilder<Date>,
  cap:RawBuilder<Date>,ceiling:RawBuilder<Date>,end:RawBuilder<Date>,now:RawBuilder<Date>) {
  return sql<boolean>`(${conversionCaptureWindowOpen(t,capture,cap,ceiling,now)} AND ${t}<=${start}
    AND ${start}<=${capture} AND ${now}<${end})`;
}
const coverageFields=["periodStart","periodEnd"] as const;
type CoverageField=typeof coverageFields[number];
type CoverageBounds=Partial<Record<CoverageField,string>>;
function financialGraphIdentity(p:ConversionCaptureProof) {
  const {periodStart,periodEnd,...invoice}=p.invoice;
  void periodStart;void periodEnd;
  return JSON.stringify({scope:p.scope,session:p.session,subscription:p.subscription,item:p.item,invoice,intent:p.intent,charge:p.charge});
}
function incompatibleCoverage(known:CoverageBounds,proof:ConversionCaptureProof) {
  return coverageFields.some(field=>known[field]!==undefined&&proof.invoice[field]!==undefined&&known[field]!==proof.invoice[field]);
}

/** Locked marked variant. Never fabricate a bill/attempt for an unbound losing capture.
 * Returns review before financial writes when the graph or authority is contradictory. */
export async function prepareMarkedConversion(tx:CheckoutTx,target:ObservationTarget,raw:ConversionCaptureProof,
  credential:ConversionReadCredential,generation:string) {
  const initial=await loadConversionAuthority(tx,target);
  if(!initial) return {kind:"review" as const};
  // Command first, then canonical customer/order/session/payment/attempt/subscription.
  await tx.db.selectFrom("idempotency_keys").select("id").where("id","=",initial.cmd.id).forUpdate().executeTakeFirstOrThrow();
  const context=await lockCheckout(tx,target);
  await lockAttemptPayments(tx,target,target.attemptId);
  const locked=await tx.db.selectFrom("provider_transactions").select("id").where("id","=",target.attemptId).forUpdate().executeTakeFirst();
  if(!locked) return {kind:"review" as const};
  const auth=await loadConversionAuthority(tx,target);
  if(!auth||auth.a.generation!==generation||!await conversionCredentialCurrent(tx,auth.request,credential)) return {kind:"review" as const};
  const graph=correlateConversionGraph(auth.request,raw);
  if(!graph) return {kind:"review" as const};
  const {a,binding,permanent,plan,stamps}=auth;
  const factKey="conversion-capture:"+createHash("sha256").update(JSON.stringify([a.id,graph.charge.id])).digest("hex");
  const suffix=factKey.slice("conversion-capture:".length);
  const partialKey="conversion-coverage:"+suffix;
  const finalKey="conversion-coverage-final:"+suffix;
  const boundaryKey=(field:CoverageField)=>"conversion-coverage-boundary:"+field+":"+suffix;
  const conflictKey="conversion-coverage-conflict:"+suffix;
  // Stable replay before eligibility (including after H/paid end or cancellation).
  // The original coverage event owns the payment/case; at most two first-boundary
  // additions and one conflict fact share that immutable scoped capture identity.
  const histories=await tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
    .select(["e.facts","e.fact_key","e.kind","e.source","e.case_id","p.id as paymentId",
      sql<boolean>`e.facts->'conversion'->'graph' = ${JSON.stringify(graph)}::jsonb`.as("same")])
    .where("e.project_id","=",a.project_id).where("e.environment","=",a.environment).where("e.account_id","=",a.account_id)
    .where("e.customer_id","=",a.customer_id).where("p.attempt_id","=",a.id)
    .where("e.fact_key","in",[factKey,partialKey,finalKey,...coverageFields.map(boundaryKey),conflictKey]).execute();
  const prior=histories.find(h=>h.fact_key===factKey), pending=histories.find(h=>h.fact_key===partialKey),
    final=histories.find(h=>h.fact_key===finalKey), recordedConflict=histories.find(h=>h.fact_key===conflictKey);
  const sameMoney=(previous:ConversionCaptureProof)=>financialGraphIdentity(previous)===financialGraphIdentity(graph);
  if(prior) {
    const result=obj(prior.facts)?.result;
    const stored=correlateConversionGraph(auth.request,obj(obj(prior.facts)?.conversion)?.graph);
    return (prior.same||graph.kind==="captured_first_invoice_pending_coverage"&&stored&&sameMoney(stored)&&!incompatibleCoverage(stored.invoice,graph))&&obj(result)?
      {kind:"replay" as const,result:result as SettlementResult}:{kind:"review" as const};
  }
  const accepted:CoverageBounds={};
  let stableResult:SettlementResult|undefined, pendingResult:SettlementResult|undefined, blockedResult:SettlementResult|undefined;
  let dateConflict=false;
  let learned:CoverageField[]=[];
  if(pending) {
    const data=obj(pending.facts),result=obj(data?.result), recorded=correlateConversionGraph(auth.request,obj(data?.conversion)?.graph);
    if(pending.kind!=="conversion_capture_coverage"||pending.source!=="lookup"||!pending.case_id||
      !recorded||recorded.kind!=="captured_first_invoice_pending_coverage"||!sameMoney(recorded)||
      !result||result.paymentId!==pending.paymentId||result.caseId!==pending.case_id||result.receiptId!==null||
      (result.disposition!=="quarantined"&&result.disposition!=="surplus")) return {kind:"review" as const};
    pendingResult=result as unknown as SettlementResult;
    for(const field of coverageFields) {
      const value=recorded.invoice[field];
      if(value!==undefined) accepted[field]=value;
    }
    const supplements:ConversionCaptureProof[]=[];
    for(const field of coverageFields) {
      const row=histories.find(h=>h.fact_key===boundaryKey(field));
      if(!row) continue;
      const evidence=obj(row.facts), linked=obj(evidence?.conversion);
      const observed=correlateConversionGraph(auth.request,linked?.graph);
      const value=observed?.invoice[field];
      if(row.kind!=="conversion_capture_coverage_boundary"||row.source!=="lookup"||row.paymentId!==pending.paymentId||
        row.case_id!==pending.case_id||linked?.attemptId!==a.id||evidence?.field!==field||value===undefined||
        evidence.value!==value||!observed||!sameMoney(observed)||accepted[field]!==undefined) return {kind:"review" as const};
      accepted[field]=value;
      supplements.push(observed);
    }
    // Check the other supplied date in each supplemental proof too. Restore the
    // original facts; do not combine incomplete observations into full authority.
    if(supplements.some(observed=>incompatibleCoverage(accepted,observed))) return {kind:"review" as const};
    if(final) {
      const outcome=obj(obj(final.facts)?.result);
      if(final.kind!=="conversion_capture_coverage_final"||final.source!=="lookup"||final.paymentId!==pending.paymentId||
        final.case_id!==pending.case_id||!outcome||outcome.paymentId!==pending.paymentId||outcome.caseId!==pending.case_id||
        outcome.receiptId!==null||outcome.disposition!=="surplus") return {kind:"review" as const};
      stableResult=outcome as unknown as SettlementResult;
    }else if(data?.reason!=="conversion_coverage_pending") stableResult=pendingResult;
    dateConflict=incompatibleCoverage(accepted,graph);
    learned=coverageFields.filter(field=>accepted[field]===undefined&&graph.invoice[field]!==undefined);
    if(recordedConflict) {
      const evidence=obj(recordedConflict.facts), linked=obj(evidence?.conversion);
      const observed=correlateConversionGraph(auth.request,linked?.graph), outcome=obj(evidence?.result);
      if(recordedConflict.kind!=="conversion_capture_coverage_conflict"||recordedConflict.source!=="lookup"||
        recordedConflict.paymentId!==pending.paymentId||recordedConflict.case_id!==pending.case_id||linked?.attemptId!==a.id||
        !observed||!sameMoney(observed)||!incompatibleCoverage(accepted,observed)||
        !outcome||outcome.disposition!=="quarantined"||outcome.paymentId!==pending.paymentId||
        outcome.caseId!==pending.case_id||outcome.receiptId!==null) return {kind:"review" as const};
      // A contradiction is a persistent veto on unresolved coverage, not just
      // the disposition of one delivery. A previously final surplus stays final.
      blockedResult=outcome as unknown as SettlementResult;
      if(dateConflict||learned.length===0) return {kind:"replay" as const,result:stableResult&&!dateConflict?stableResult:blockedResult};
      // Compatible evidence can still establish a previously unknown bound,
      // but the unresolved contradiction remains a veto on adoption.
    }
    if(stableResult&&!dateConflict&&learned.length===0) return {kind:"replay" as const,result:stableResult};
  }else if(final||recordedConflict||coverageFields.some(field=>histories.some(h=>h.fact_key===boundaryKey(field)))) return {kind:"review" as const};
  const ids={remoteSessionId:graph.session.id,remoteIntentId:graph.intent.id,remoteItemId:graph.item.id};
  if(await remoteIdentityConflict(tx,a,ids)||await captureIdentityConflict(tx,a,factKey,graph.charge.id)) return {kind:"review" as const};
  await lockTrialProviderIdentity(tx,target,a.account_id,graph.subscription.id);
  await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["conversion-invoice",tx.schema,a.project_id,a.environment,a.account_id,graph.invoice.id])},0))`.execute(tx.db);
  const alias=await tx.db.selectFrom("provider_transactions").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("account_id","=",a.account_id).where("id","!=",a.id)
    .where(eb=>eb.or([eb("conversion_remote_subscription_id","=",graph.subscription.id),eb("conversion_first_invoice_id","=",graph.invoice.id)])).executeTakeFirst();
  if(alias||(a.conversion_remote_subscription_id!==null&&a.conversion_remote_subscription_id!==graph.subscription.id)||
    (a.conversion_first_invoice_id!==null&&a.conversion_first_invoice_id!==graph.invoice.id)) return {kind:"review" as const};
  // Adoption is permitted only from our own unresolved, payment-scoped placeholder.
  // No other financial case, refund/dispute, receipt, operator or lease may be overridden.
  let pendingCaseId:string|undefined;
  let coveragePayment:Payment|undefined;
  if(pending) {
    const payment=await tx.db.selectFrom("payments").selectAll().where("id","=",pending.paymentId)
      .where("capture_id","=",graph.charge.id).where(sql<boolean>`captured_at=${at(graph.charge.capturedAt)}`).executeTakeFirst();
    if(!payment||(payment.status!=="succeeded"&&!(stableResult&&payment.status==="quarantined"))||
      payment.amount_minor!==graph.charge.amountMinor||payment.currency!==graph.charge.currency) return {kind:"review" as const};
    coveragePayment=payment;
    const cases=await tx.db.selectFrom("adjustment_cases").selectAll().where("project_id","=",a.project_id)
      .where("environment","=",a.environment).where("account_id","=",a.account_id).where("payment_id","=",payment.id)
      .orderBy("id").forUpdate().execute();
    const placeholder=cases.find(c=>c.id===pending.case_id);
    if(!placeholder||placeholder.case_ref!==payment.id||
      (!stableResult?placeholder.kind!=="surplus_payment":!["surplus_payment","observation_mismatch"].includes(placeholder.kind))) return {kind:"review" as const};
    // Retain the existing narrow placeholder rule: an already recorded second
    // capture on the same order is independent money, not permission to adopt
    // this placeholder. A fresh independently verified complete capture still
    // takes the ordinary one-winner path if otherwise eligible.
    const otherCapture=await tx.db.selectFrom("payments").select("id").where("project_id","=",a.project_id)
      .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("order_id","=",a.order_id)
      .where("id","!=",payment.id).where("capture_id","is not",null).executeTakeFirst();
    if(!stableResult&&!otherCapture&&cases.length===1&&placeholder.state==="open"&&placeholder.resolution===null&&placeholder.lease_owner===null&&placeholder.lease_until===null&&
      placeholder.amount_minor===payment.amount_minor&&placeholder.currency===payment.currency&&payment.refund_status==="none"&&payment.dispute_status==="none")
      pendingCaseId=placeholder.id;
  }
  const sub=await lockTrialSubscription(tx,target,permanent.subscription_id);
  const frozen=obj(sub.trial_terms);
  if(!frozen||frozen.version!==1||frozen.kind!=="cardless"||frozen.accountId!==a.account_id||frozen.planKey!==plan.planKey||
    typeof frozen.planRevisionId!=="string") return {kind:"review" as const};
  const started=await tx.db.selectFrom("subscription_events").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("subscription_id","=",sub.id)
    .where("kind","=","trial_started").where("fact_key","=","trial:started:"+sub.id).where("source","=","local")
    .where(sql<boolean>`facts=${JSON.stringify(frozen)}::jsonb`).executeTakeFirst();
  if(!started) return {kind:"review" as const};
  const original=await readPlanRevision(tx,target,a.account_id,plan.planKey,frozen.planRevisionId);
  if(frozen.revision!==original.revision||frozen.currency!==original.currency||frozen.amountMinor!==original.amountMinor.toString()||
    frozen.productRevision!==original.productRevision||frozen.interval!==original.interval||
    JSON.stringify(frozen.features)!==JSON.stringify(original.features)) return {kind:"review" as const};
  if(plan.id!==original.id&&plan.revision<=original.revision) return {kind:"review" as const};
  const events=await tx.db.selectFrom("subscription_events").selectAll().where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("subscription_id","=",sub.id)
    .where(eb=>eb.or([eb("kind","=","trial_conversion_vetoed"),eb("fact_key","=","trial:converted:"+sub.id),
      eb("fact_key","=","boundary:trial-expired:"+sub.id),eb("fact_key","like","cancel:conversion-veto:%")])).execute();
  const expiry=events.find(e=>e.fact_key==="boundary:trial-expired:"+sub.id&&e.kind==="subscription_expired"&&e.source==="local"&&
    obj(e.facts)?.trialEnd===sub.trial_end?.toISOString());
  // Only the locked exact-scope trial is considered. A reserved veto key
  // with malformed kind/payload/link is not proof of cancellation or money;
  // it only denies new adoption. Verified capture accounting still runs.
  const veto=events.some(e=>e.kind==="trial_conversion_vetoed"||e.fact_key==="trial:converted:"+sub.id||
    e.fact_key.startsWith("cancel:conversion-veto:"));
  const canceled=await tx.db.selectFrom("idempotency_keys").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("owner_scope","=",a.customer_id).where("operation_kind","=","subscription.cancel")
    .where("resource_id","=",sub.id).executeTakeFirst();
  const slot=await tx.db.selectFrom("subscriptions").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("customer_id","=",a.customer_id).where("plan_key","=",plan.planKey)
    .where("id","!=",sub.id).where("state","in",["incomplete","trialing","active","past_due","paused"]).executeTakeFirst();
  const remoteOwner=await tx.db.selectFrom("subscriptions").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("account_id","=",a.account_id).where("remote_id","=",graph.subscription.id).executeTakeFirst();
  if(remoteOwner&&remoteOwner.id!==sub.id) return {kind:"review" as const};
  const latest=await tx.db.selectFrom("order_revisions").select("id").where("project_id","=",a.project_id)
    .where("environment","=",a.environment).where("order_id","=",a.order_id).orderBy("revision","desc").executeTakeFirst();
  const receipt=await hasReceipt(tx,target);
  // Exact post-lock DB time. Do not use JS Date for the exclusive cutoffs.
  if(!await conversionCredentialCurrent(tx,auth.request,credential)) return {kind:"review" as const};
  const start=accepted.periodStart??graph.invoice.periodStart, end=accepted.periodEnd??graph.invoice.periodEnd;
  const paidWindow=graph.kind==="captured_first_invoice"&&!dateConflict?
    conversionTimeEligible(sql<Date>`p.conversion_trial_end`,at(graph.invoice.periodStart),at(graph.charge.capturedAt),sql<Date>`p.conversion_capture_by`,sql<Date>`p.conversion_activation_ceiling`,at(graph.invoice.periodEnd),sql<Date>`t.n`):sql<boolean>`false`;
  const timing=(await sql<{now:string;eligible:boolean;future:boolean;potential:boolean}>`
    WITH t AS MATERIALIZED(SELECT clock_timestamp() AS n)
    SELECT to_char(t.n AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now,
    (isfinite(s.trial_start) AND s.trial_start<s.trial_end AND s.trial_end=p.conversion_trial_end AND ${paidWindow}) AS eligible,
    (isfinite(s.trial_start) AND s.trial_start<s.trial_end AND s.trial_end=p.conversion_trial_end
      AND ${conversionCaptureWindowOpen(sql<Date>`p.conversion_trial_end`,at(graph.charge.capturedAt),sql<Date>`p.conversion_capture_by`,sql<Date>`p.conversion_activation_ceiling`,sql<Date>`t.n`)} AND ${start===undefined?sql<boolean>`true`:sql<boolean>`p.conversion_trial_end<=${at(start)} AND ${at(start)}<=${at(graph.charge.capturedAt)}`}
      AND ${end===undefined?sql<boolean>`true`:sql<boolean>`${at(graph.charge.capturedAt)}<${at(end)} AND t.n<${at(end)}`}) AS potential,
    (${at(graph.charge.capturedAt)}>t.n) AS future
    FROM t,subscriptions s,provider_transactions p WHERE s.id=${sub.id} AND p.id=${a.id}`.execute(tx.db)).rows[0];
  if(!timing||timing.future) return {kind:"retry" as const};
  const amountMatches=graph.charge.amountMinor===auth.request.amountMinor&&graph.charge.currency===auth.request.currency;
  const localEligible=!veto&&!canceled&&!slot&&!receipt&&!context.order.cancelled_at&&context.order.hold_reason===null&&
    latest?.id===a.revision_id&&sub.account_id===null&&sub.plan_revision_id===null&&sub.remote_id===null&&
    sub.cancel_at===null&&sub.revoked_at===null&&sub.paid_from===null&&sub.paid_through===null&&!sub.auto_renew&&
    (sub.state==="trialing"||(sub.state==="expired"&&!!expiry));
  const capture:Capture={kind:"capture",binding,customerId:target.customerId,remoteCustomerId:graph.session.customerId,reference:a.reference,
    ...ids,revisionId:a.revision_id,mode:"subscription",amountMinor:BigInt(graph.charge.amountMinor),currency:graph.charge.currency,
    factKey,source:"lookup",correlationId:generateUuidV7(),generation,captureId:graph.charge.id,capturedAt:new Date(graph.charge.capturedAt)};
  if(pending&&coveragePayment&&pending.case_id&&pendingResult) {
    // The exact scoped payment and case are already locked. Append new
    // coverage evidence in the same credential-fenced transaction as the
    // observation; no payment projection or case resolution happens here.
    const caseId=pending.case_id, observedAt=await tx.readClockTimestamp();
    if(dateConflict) {
      const result:SettlementResult={disposition:"quarantined",paymentId:coveragePayment.id,receiptId:null,caseId};
      await appendFact(tx,coveragePayment,{key:conflictKey,kind:"conversion_capture_coverage_conflict",source:"lookup",
        at:observedAt,caseId,correlationId:capture.correlationId,
        facts:{reason:"conversion_coverage_conflict",result,acceptedCoverage:accepted,decisionAt:timing.now,
          conversion:{graph,attemptId:a.id}}});
      return {kind:"replay" as const,result};
    }
    for(const field of learned) {
      const value=graph.invoice[field];
      if(value===undefined) invalid();
      await appendFact(tx,coveragePayment,{key:boundaryKey(field),kind:"conversion_capture_coverage_boundary",source:"lookup",
        at:observedAt,caseId,correlationId:capture.correlationId,
        facts:{field,value,decisionAt:timing.now,conversion:{graph,attemptId:a.id}}});
    }
    if(stableResult||blockedResult) return {kind:"replay" as const,result:stableResult??blockedResult!};
  }
  if(graph.kind==="captured_first_invoice_pending_coverage") {
    // Both remembered dates may now be known. Only a separately authenticated
    // full graph is eligible for settlement; the merged boundaries are used
    // solely to restrict the potential window of the read-only partial path.
    const invalidCoverage=(graph.invoice.periodStart!==undefined&&graph.invoice.periodEnd!==undefined)||
      (start!==undefined&&start>graph.charge.capturedAt)||(end!==undefined&&end<=graph.charge.capturedAt)||
      (start!==undefined&&end!==undefined&&start>=end);
    const canComplete=amountMatches&&!invalidCoverage&&localEligible&&timing.potential===true&&(!pending||pendingCaseId!==undefined);
    if(pending) {
      const result=obj(pending.facts)!.result as SettlementResult;
      if(canComplete) return {kind:"replay" as const,result};
      // Once a previously unresolved capture is definitely ineligible, make
      // that final classification durable without inventing missing coverage.
      return {kind:"coverage-final" as const,graph,capture,a,finalKey,caseId:pending.case_id,paymentId:pending.paymentId,decisionAt:timing.now,acceptedCoverage:{periodStart:start,periodEnd:end}};
    }
    await tx.db.updateTable("provider_transactions").set({conversion_remote_subscription_id:graph.subscription.id,
      conversion_first_invoice_id:graph.invoice.id}).where("id","=",a.id).execute();
    return {kind:"coverage" as const,graph,capture,a,partialKey,canComplete,amountMatches,invalidCoverage,decisionAt:timing.now};
  }
  const eligible=timing.eligible===true&&amountMatches&&localEligible&&(!pending||pendingCaseId!==undefined);
  const billTarget:BillingTarget={projectId:target.projectId,environment:target.environment,customerId:target.customerId,
    orderId:target.orderId,subscriptionId:sub.id,revisionId:a.revision_id,planRevisionId:plan.id,
    ...(plan.id!==original.id?{changePolicy:"period_boundary" as const}:{})};
  const bill:VerifiedBillingFact={source:"lookup",binding,customerId:target.customerId,orderId:target.orderId,revisionId:a.revision_id,
    remoteCustomerId:graph.session.customerId,remoteSubscriptionId:graph.subscription.id,remoteItemId:graph.item.id,
    providerPlanId:graph.item.providerPlanId,invoiceRef:graph.invoice.id,amountMinor:BigInt(graph.charge.amountMinor),currency:graph.charge.currency,
    periodStart:new Date(graph.invoice.periodStart),periodEnd:new Date(graph.invoice.periodEnd),collection:"paid"};
  // Bind only authenticated candidate aliases, not the subscription.
  await tx.db.updateTable("provider_transactions").set({conversion_remote_subscription_id:graph.subscription.id,
    conversion_first_invoice_id:graph.invoice.id}).where("id","=",a.id).execute();
  let occurrenceId:string|null=null;
  if(eligible) {
    await tx.db.updateTable("subscriptions").set({account_id:a.account_id,plan_revision_id:plan.id})
      .where("id","=",sub.id).where("account_id","is",null).returning("id").executeTakeFirstOrThrow();
    occurrenceId=generateUuidV7();
    await tx.db.insertInto("billing_occurrences").values({id:occurrenceId,...scopeColumns(target),
      order_id:target.orderId,revision_id:a.revision_id,account_id:a.account_id,subscription_id:sub.id,plan_key:plan.planKey,
      plan_revision_id:plan.id,invoice_ref:graph.invoice.id,period_start:at(graph.invoice.periodStart),period_end:at(graph.invoice.periodEnd),
      collection_state:"awaiting_capture"}).execute();
  }
  const conversion:TrialSettlement={target:billTarget,bill,occurrenceId,bindingMatches:eligible,firstBinding:eligible,
    accountingLink:eligible,subscription:sub,marked:{graph,attemptId:a.id,claimId:permanent.id,eligible,decisionAt:timing.now,
      trialEnd:stamps.trialEnd,captureBy:stamps.captureBy,activationCeiling:stamps.activationCeiling,expiryEventId:expiry?.id??null,...(pendingCaseId?{pendingCaseId}:{}),...(pending?{pendingPayment:true}:{})}};
  return {kind:"ready" as const,conversion,capture};
}
