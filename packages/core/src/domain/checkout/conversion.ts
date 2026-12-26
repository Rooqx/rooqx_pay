import { createHash } from "node:crypto";
import { sql } from "kysely";
import { z } from "zod";
import { RooqxError } from "../../foundation/errors";
import { generateReference } from "../../foundation/reference";
import type { ConversionSend } from "../../infra/providers/contract";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { snapshotRoute, rememberRoute, originalRoute, sameRoute } from "../payments/route";
import { appendFact, preparePayment, lockAttemptPayments } from "../payments/records";
import { invalid, lockCheckout, scopeColumns, hasReceipt, validateStoredRevision, type CheckoutTx } from "./orders";
import { readPlanRevision } from "../subscriptions/plans";
import { requireMatchingTerms } from "../subscriptions/billing";
import { lockTrialSubscription } from "../subscriptions/trial-records";

export const CONVERSION_OPERATION = "subscription.convert";
export const CONVERSION_POLICY = "bounded_preexpiry_v1";
function deny(): never { throw new RooqxError("UNSUPPORTED_CAPABILITY"); }
function conflict(): never { throw new RooqxError("IDEMPOTENCY_CONFLICT"); }
const uuid = z.string().refine(s => { try { assertUuidV7(s); return true; } catch { return false; } });
const opaque = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// Use canonical six-digit UTC strings at the boundary, never JS Date for authority.
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/).refine(s =>
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,23)===s.slice(0,23));
const binding = z.object({projectId:uuid,environment:z.literal("test"),accountId:uuid,provider:z.literal("stripe"),merchantRef:opaque}).strict();
const route = z.object({method:z.literal("card"),region:z.string().regex(/^[A-Z]{2}$/),apiVersion:z.string().regex(/^[A-Za-z0-9._-]{1,100}$/)}).strict();
const evidence = z.object({binding,purpose:z.literal("api"),version:z.number().int().positive().max(2147483647),
  source:z.enum(["environment","vault"]),status:z.literal("verified"),verifiedAt:instant,expiresAt:instant}).strict();
const approvalSchema = z.object({
  projectId:uuid,environment:z.literal("test"),customerId:uuid,orderId:uuid,sessionId:uuid,
  revisionId:uuid,revisionHash:digest,trialClaimId:uuid,subscriptionId:uuid,trialEnd:instant,
  planKey:opaque,originalPlanRevisionId:uuid,planRevisionId:uuid,planHash:digest,
  amountMinor:z.string().regex(/^[1-9]\d{0,18}$/),currency:z.string().regex(/^[A-Z]{3}$/),
  binding,remoteCustomerId:opaque,credentialVersion:z.number().int().positive().max(2147483647),
  route,commandKey:opaque,consentId:opaque,actorRef:opaque,correlationId:uuid,
  operation:z.literal(CONVERSION_OPERATION),policy:z.literal(CONVERSION_POLICY),
  explicitConsent:z.literal(true),noRecurringDebits:z.literal(true),allowOverlap:z.boolean(),
  changePolicy:z.enum(["original","period_boundary"]),credentialEvidence:evidence
}).strict();
export type ConversionApproval = z.infer<typeof approvalSchema>;
export type PrivacyEpoch = Readonly<{installationId:string;nonce:string}>;
export type ConversionClaim = Readonly<{attemptId:string;commandId:string;paymentId:string;owner:string;generation:string;hash:string}>;
export type ConversionReservation = {kind:"pending";attemptId:string}|{kind:"dispatch";claim:ConversionClaim};


/** The host supplies only a separately authenticated server approval, never request metadata. */
export function snapshotConversionApproval(input: unknown): ConversionApproval {
  const r=approvalSchema.safeParse(input);
  if(!r.success) return invalid();
  const a=r.data;
  if(a.binding.projectId!==a.projectId || a.binding.environment!==a.environment ||
     a.credentialEvidence.version!==a.credentialVersion ||
     JSON.stringify(a.credentialEvidence.binding)!==JSON.stringify(a.binding) ||
     a.credentialEvidence.verifiedAt>=a.credentialEvidence.expiresAt) invalid();
  snapshotRoute(a.route);
  return a;
}

/** Fixed v1 tuple: evidence freshness and request correlation are rechecked, not business intent. */
export function conversionHash(input: ConversionApproval): string {
  const a=snapshotConversionApproval(input);
  return createHash("sha256").update(JSON.stringify([1,CONVERSION_OPERATION,a.projectId,a.environment,a.customerId,
    a.trialClaimId,a.subscriptionId,a.planKey,a.originalPlanRevisionId,a.planRevisionId,a.planHash,a.changePolicy,
    a.orderId,a.revisionId,a.revisionHash,a.sessionId,a.amountMinor,a.currency,a.binding.accountId,a.binding.provider,
    a.binding.merchantRef,a.remoteCustomerId,a.credentialVersion,a.credentialEvidence.source,
    a.policy,a.trialEnd,900,259200,a.route.method,a.route.region,a.route.apiVersion,
    a.commandKey,a.consentId,a.actorRef,a.explicitConsent,a.noRecurringDebits,a.allowOverlap])).digest("hex");
}
const at = (s:string) => sql<Date>`${s}::timestamptz`;
const utc = (v:ReturnType<typeof at>) => sql<string>`to_char((${v}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const clock = sql<Date>`clock_timestamp()`;
const scopedCommands=(tx:CheckoutTx,a:ConversionApproval)=>tx.db.selectFrom("idempotency_keys").selectAll()
  .where("project_id","=",a.projectId).where("environment","=",a.environment)
  .where("owner_scope","=",a.customerId).where("operation_kind","=",CONVERSION_OPERATION).where("business_key","=",a.commandKey);
const scopedAttempts=(tx:CheckoutTx,a:ConversionApproval)=>tx.db.selectFrom("provider_transactions").selectAll()
  .where("project_id","=",a.projectId).where("environment","=",a.environment).where("customer_id","=",a.customerId);
const events=(tx:CheckoutTx,a:ConversionApproval)=>tx.db.selectFrom("subscription_events")
  .where("project_id","=",a.projectId).where("environment","=",a.environment)
  .where("customer_id","=",a.customerId).where("subscription_id","=",a.subscriptionId);
const consentKey=(id:string)=>"conversion:consent:"+id;
const gateKey=(id:string)=>"conversion:dispatch-gate:"+id;
async function ready(tx:CheckoutTx,a:ConversionApproval,epoch:PrivacyEpoch) {
  if(!opaque.safeParse(epoch.installationId).success || !uuid.safeParse(epoch.nonce).success) invalid();
  const r=await sql<{ready:boolean}>`SELECT ${sql.id(tx.schema,"privacy_ready")}(${a.projectId}::uuid,
    ${a.environment},${epoch.installationId},${epoch.nonce}::uuid,false,false) AS ready`.execute(tx.db);
  if(r.rows[0]?.ready!==true) deny();
}

/** Validate the original permanent claim, frozen trial terms and current purchase under customer/checkout locks. */
async function eligible(tx:CheckoutTx,a:ConversionApproval,epoch:PrivacyEpoch,context:Awaited<ReturnType<typeof lockCheckout>>) {
  const {order,session,revision}=context;
  if(order.cancelled_at || order.hold_reason!==null || session.state!=="open" || session.closed_at!==null || session.completed_at!==null || revision.id!==a.revisionId ||
    revision.terms_hash!==a.revisionHash || revision.amount_minor!==a.amountMinor || revision.currency!==a.currency ||
    revision.mode!=="subscription" || await hasReceipt(tx,a)) invalid();
  const latest=await tx.db.selectFrom("order_revisions").select("id").where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("customer_id","=",a.customerId).where("order_id","=",a.orderId)
    .orderBy("revision","desc").executeTakeFirst();
  if(latest?.id!==revision.id) invalid();
  const terms=validateStoredRevision(revision);
  // No native trial, prorated change or future recurring mandate is authorized here.
  if(terms.trialDays!==undefined && terms.trialDays!==0) invalid();
  const permanent=await tx.db.selectFrom("trial_claims").selectAll().where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("customer_id","=",a.customerId)
    .where("id","=",a.trialClaimId).where("subscription_id","=",a.subscriptionId).where("plan_key","=",a.planKey).executeTakeFirst();
  if(!permanent) invalid();
  const sub=await lockTrialSubscription(tx,a,a.subscriptionId);
  const frozen=sub.trial_terms;
  if(sub.state!=="trialing" || sub.account_id!==null || sub.plan_revision_id!==null || sub.remote_id!==null ||
     sub.paid_from!==null || sub.paid_through!==null || sub.cancel_at!==null || sub.revoked_at!==null || sub.auto_renew ||
     !sub.trial_start || !sub.trial_end || sub.plan_key!==a.planKey ||
     !frozen || typeof frozen!=="object" || Array.isArray(frozen) || frozen.version!==1 || frozen.kind!=="cardless" ||
     frozen.native!==null || frozen.accountId!==a.binding.accountId || frozen.planKey!==a.planKey ||
     frozen.planRevisionId!==a.originalPlanRevisionId || typeof frozen.originalEnd!=="string" ||
     !Number.isFinite(Date.parse(frozen.originalEnd)) || new Date(frozen.originalEnd).toISOString()!==frozen.originalEnd) invalid();
  const original=await readPlanRevision(tx,a,a.binding.accountId,a.planKey,a.originalPlanRevisionId);
  if(frozen.revision!==original.revision || frozen.productRevision!==original.productRevision ||
    frozen.interval!==original.interval || frozen.amountMinor!==original.amountMinor.toString() || frozen.currency!==original.currency ||
    JSON.stringify(frozen.features)!==JSON.stringify(original.features)) invalid();
  const started=await events(tx,a).select("id").where("fact_key","=","trial:started:"+sub.id)
    .where("kind","=","trial_started").where("source","=","local")
    .where(sql<boolean>`facts = ${JSON.stringify(frozen)}::jsonb`).executeTakeFirst();
  if(!started) invalid();
  const plan=await readPlanRevision(tx,a,a.binding.accountId,a.planKey,a.planRevisionId);
  requireMatchingTerms(plan,revision);
  if(plan.hash!==a.planHash || (plan.id===original.id ? a.changePolicy!=="original" :
    a.changePolicy!=="period_boundary" || plan.revision<=original.revision)) invalid();
  const conflicting=await tx.db.selectFrom("subscriptions").select("id").where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("customer_id","=",a.customerId).where("plan_key","=",a.planKey)
    .where("id","!=",sub.id).where("state","in",["incomplete","trialing","active","past_due","paused"]).executeTakeFirst();
  const veto=await events(tx,a).select("id").where(eb=>eb.or([
    eb("kind","in",["trial_conversion_vetoed","trial_converted","trial_expired","subscription_canceled","subscription_revoked"]),
    eb("fact_key","=","trial:converted:"+sub.id),
    // A reserved exact-scope veto key is ambiguous even if the event's
    // type, payload or command link is corrupt. Never authorize new I/O.
    eb("fact_key","like","cancel:conversion-veto:%")
  ])).executeTakeFirst();
  // Never lock cancellation commands under the customer lock (opposite lock order).
  const cancellation=await tx.db.selectFrom("idempotency_keys").select("id")
    .where("project_id","=",a.projectId).where("environment","=",a.environment).where("owner_scope","=",a.customerId)
    .where("operation_kind","=","subscription.cancel").where("resource_id","=",sub.id).executeTakeFirst();
  const legacyCompetition=await scopedAttempts(tx,a).where("conversion_trial_claim_id","is",null)
    .where("plan_key","=",a.planKey).where("account_id","=",a.binding.accountId)
    .where("state","in",["prepared","sending","usable","uncertain","review"]).executeTakeFirst();
  if(conflicting||veto||cancellation||legacyCompetition) deny();
  const account=await tx.db.selectFrom("merchant_provider_accounts").select("id").where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("id","=",a.binding.accountId).where("provider","=",a.binding.provider)
    .where("merchant_ref","=",a.binding.merchantRef).where("verified_at","is not",null)
    .where("disabled_at","is",null).executeTakeFirst();
  const link=await tx.db.selectFrom("customer_provider_links").select("remote_id").where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("customer_id","=",a.customerId).where("account_id","=",a.binding.accountId)
    .where("remote_id","=",a.remoteCustomerId).executeTakeFirst();
  if(!account||!link) deny();
  await ready(tx,a,epoch);
  // One locked DB clock, exact timestamptz checks. Derive bounds from T in SQL, not from provider dates.
  const result=await sql<{now:string;capture:string;ceiling:string;dispatchBy:string;remaining:string}>`
    WITH t AS MATERIALIZED (SELECT clock_timestamp() AS n)
    SELECT ${utc(sql<Date>`t.n`)} AS now,
      ${utc(sql<Date>`${at(a.trialEnd)} + interval '15 minutes'`)} AS capture,
      ${utc(sql<Date>`${at(a.trialEnd)} + interval '15 minutes' + interval '72 hours'`)} AS ceiling,
      ${utc(sql<Date>`least(s.trial_end,c.expires_at,r.reservation_expires_at,k.valid_until,${at(a.credentialEvidence.expiresAt)},t.n+interval '60 seconds')`)} AS "dispatchBy",
      floor(extract(epoch from (least(s.trial_end,c.expires_at,r.reservation_expires_at,k.valid_until,${at(a.credentialEvidence.expiresAt)},t.n+interval '60 seconds')-t.n))*1000000)::bigint::text AS remaining
    FROM t, subscriptions s, checkout_sessions c, order_revisions r, credential_versions k
    WHERE s.id=${sub.id} AND c.id=${session.id} AND r.id=${revision.id}
      AND s.project_id=${a.projectId} AND s.environment=${a.environment} AND s.customer_id=${a.customerId}
      AND c.project_id=${a.projectId} AND c.environment=${a.environment} AND c.customer_id=${a.customerId}
      AND r.project_id=${a.projectId} AND r.environment=${a.environment} AND r.customer_id=${a.customerId}
      AND s.trial_end=${at(a.trialEnd)} AND isfinite(s.trial_end) AND isfinite(s.trial_start)
      AND s.trial_start<${at(frozen.originalEnd)} AND ${at(frozen.originalEnd)}<=s.trial_end
      AND s.trial_start<=t.n AND t.n<s.trial_end AND isfinite(c.expires_at) AND t.n<c.expires_at
      AND (r.reservation_expires_at IS NULL OR (isfinite(r.reservation_expires_at) AND t.n<r.reservation_expires_at))
      AND k.project_id=${a.projectId} AND k.environment=${a.environment} AND k.account_id=${a.binding.accountId}
      AND k.purpose='api' AND k.version=${a.credentialVersion} AND k.source=${a.credentialEvidence.source}
      AND k.activated_at IS NOT NULL AND isfinite(k.activated_at) AND k.activated_at<=t.n AND k.revoked_at IS NULL
      AND (k.valid_until IS NULL OR t.n<k.valid_until)
      AND ${at(a.credentialEvidence.verifiedAt)}<=t.n AND t.n<${at(a.credentialEvidence.expiresAt)}
      AND EXISTS (SELECT 1 FROM merchant_provider_accounts m WHERE m.id=${a.binding.accountId}
        AND m.verified_at IS NOT NULL AND m.verified_at<=t.n AND m.disabled_at IS NULL)
    `.execute(tx.db);
  const bounds=result.rows[0];
  if(!bounds || BigInt(bounds.remaining)<=0n) deny();
  return {plan,bounds};
}

async function consentFact(tx:CheckoutTx,a:ConversionApproval,paymentId:string,claim:ConversionClaim) {
  return tx.db.selectFrom("payment_events").select("facts").where("project_id","=",a.projectId)
    .where("environment","=",a.environment).where("customer_id","=",a.customerId).where("account_id","=",a.binding.accountId)
    .where("payment_id","=",paymentId).where("kind","=","conversion_authorized").where("fact_key","=",consentKey(claim.commandId)).executeTakeFirst();
}

/** Atomic command/claim/consent and possible-send fence. A durable replay never returns a dispatch claim. */
export async function claimCardlessConversion(tx:CheckoutTx,input:ConversionApproval,epoch:PrivacyEpoch):Promise<ConversionReservation> {
  const a=snapshotConversionApproval(input),hash=conversionHash(a);
  await tx.db.insertInto("idempotency_keys").values({id:generateUuidV7(),project_id:a.projectId,environment:a.environment,
    owner_scope:a.customerId,operation_kind:CONVERSION_OPERATION,business_key:a.commandKey,hash_version:1,request_hash:hash,state:"claimed"})
    .onConflict(c=>c.doNothing()).execute();
  const cmd=await scopedCommands(tx,a).forUpdate().executeTakeFirstOrThrow();
  if(cmd.hash_version!==1 || cmd.request_hash!==hash) conflict();
  const context=await lockCheckout(tx,a);
  if(cmd.state==="completed" && cmd.outcome==="applied" && cmd.resource_id) {
    const prior=await scopedAttempts(tx,a).where("id","=",cmd.resource_id).where("conversion_command_id","=",cmd.id)
      .where("order_id","=",a.orderId).where("revision_id","=",a.revisionId).where("session_id","=",a.sessionId)
      .where("conversion_trial_claim_id","=",a.trialClaimId).where("account_id","=",a.binding.accountId).executeTakeFirst();
    if(!prior || prior.request_hash!==a.revisionHash || prior.plan_revision_id!==a.planRevisionId ||
      prior.conversion_remote_customer_id!==a.remoteCustomerId || prior.credential_version!==a.credentialVersion) invalid();
    const fact=await tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
      .select("e.facts").where("e.project_id","=",a.projectId).where("e.environment","=",a.environment)
      .where("e.customer_id","=",a.customerId).where("e.account_id","=",a.binding.accountId)
      .where("p.attempt_id","=",prior.id).where("e.kind","=","conversion_authorized")
      .where("e.fact_key","=",consentKey(cmd.id)).executeTakeFirst();
    if(!fact?.facts || typeof fact.facts!=="object" || Array.isArray(fact.facts) ||
      fact.facts.hash!==hash || fact.facts.consentId!==a.consentId) invalid();
    return {kind:"pending",attemptId:prior.id};
  }
  if(cmd.state!=="claimed" || cmd.resource_id!==null || cmd.outcome!==null || cmd.lease_owner!==null) deny();
  if(await scopedAttempts(tx,a).where(eb=>eb.or([eb("order_id","=",a.orderId),eb("session_id","=",a.sessionId),
    eb("conversion_command_id","=",cmd.id)])).executeTakeFirst()) conflict();
  const alreadyConsented=await tx.db.selectFrom("payment_events").select("id")
    .where("project_id","=",a.projectId).where("environment","=",a.environment).where("customer_id","=",a.customerId)
    .where("kind","=","conversion_authorized").where(sql<boolean>`facts->>'consentId' = ${a.consentId}`).executeTakeFirst();
  if(alreadyConsented) conflict();
  const others=await scopedAttempts(tx,a).where("conversion_trial_claim_id","=",a.trialClaimId).limit(3).execute();
  if(others.length>=2 || (others.length!==0 && !a.allowOverlap)) deny();
  if(others.length) {
    const prior=await tx.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
      .select("e.facts").where("e.project_id","=",a.projectId).where("e.environment","=",a.environment)
      .where("e.customer_id","=",a.customerId).where("p.attempt_id","in",others.map(o=>o.id))
      .where("e.kind","=","conversion_authorized").execute();
    if(prior.length!==others.length || prior.some(e=>!e.facts||typeof e.facts!=="object"||Array.isArray(e.facts)||
      typeof e.facts.consentId!=="string"||e.facts.consentId===a.consentId)) deny();
  }
  const {bounds}=await eligible(tx,a,epoch,context);
  const reference=generateReference("payment"),owner=generateUuidV7(),attemptId=generateUuidV7();
  // No pre-existing financial rows to lock for this independent order. All new
  // rows commit together; customer and checkout prevent concurrent admission.
  const attempt=await tx.db.insertInto("provider_transactions").values({id:attemptId,...scopeColumns(a),order_id:a.orderId,
    revision_id:a.revisionId,session_id:a.sessionId,account_id:a.binding.accountId,plan_key:a.planKey,plan_revision_id:a.planRevisionId,
    reference,request_hash:a.revisionHash,credential_version:a.credentialVersion,request_key:reference,
    conversion_trial_claim_id:a.trialClaimId,conversion_command_id:cmd.id,conversion_remote_customer_id:a.remoteCustomerId,
    conversion_authorized_at:at(bounds.now),conversion_trial_end:at(a.trialEnd),conversion_policy:CONVERSION_POLICY,
    conversion_capture_by:at(bounds.capture),conversion_activation_ceiling:at(bounds.ceiling),state:"prepared"
  }).returningAll().executeTakeFirstOrThrow();
  const payment=await preparePayment(tx,a,attempt,a.amountMinor,a.currency);
  await rememberRoute(tx,payment,a.binding,a.route,new Date(bounds.now),"checkout");
  await appendFact(tx,payment,{key:consentKey(cmd.id),kind:"conversion_authorized",source:"checkout",at:new Date(bounds.now),
    correlationId:a.correlationId,facts:{version:1,commandId:cmd.id,attemptId,claimId:a.trialClaimId,subscriptionId:a.subscriptionId,
      consentId:a.consentId,actorRef:a.actorRef,hash,authorizedAt:bounds.now,trialEnd:a.trialEnd,captureBy:bounds.capture,
      activationCeiling:bounds.ceiling,policy:CONVERSION_POLICY,noRecurringDebits:true,allowOverlap:a.allowOverlap}});
  await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:a.projectId,environment:a.environment,
    action:"subscription.convert",actor_ref:a.actorRef,command_ref:cmd.id,resource_ref:attemptId,
    correlation_id:a.correlationId,reason_code:"explicit_consent",outcome:"claim_prepared"}).execute();
  // Re-read a fresh DB clock immediately before persisting the possible-send fence.
  const armed=await tx.db.updateTable("provider_transactions").set({state:"sending",sent_at:clock,generation:"1",lease_owner:owner,
    lease_until:at(bounds.dispatchBy),last_admitted_at:clock,next_reconcile_at:at(bounds.dispatchBy),attempts:1})
    .where("id","=",attemptId).where("state","=","prepared").where("generation","=","0")
    .where(sql<boolean>`clock_timestamp() < ${at(bounds.dispatchBy)}`)
    .returning("id").executeTakeFirst();
  if(!armed) deny();
  const completed=await tx.db.updateTable("idempotency_keys").set({state:"completed",resource_id:attemptId,outcome:"applied"})
    .where("id","=",cmd.id).where("state","=","claimed").returning("id").executeTakeFirst();
  if(!completed) deny();
  return {kind:"dispatch",claim:{attemptId,commandId:cmd.id,paymentId:payment.id,owner,generation:"1",hash}};
}

async function lockedDispatch(tx:CheckoutTx,a:ConversionApproval,claim:ConversionClaim,current=true) {
  const cmd=await scopedCommands(tx,a).where("id","=",claim.commandId).forUpdate().executeTakeFirst();
  if(!cmd || cmd.hash_version!==1 || cmd.request_hash!==claim.hash || conversionHash(a)!==claim.hash ||
      cmd.state!=="completed" || cmd.outcome!=="applied" || cmd.resource_id!==claim.attemptId) deny();
  const context=await lockCheckout(tx,a);
  const payments=await lockAttemptPayments(tx,a,claim.attemptId);
  const attempt=await scopedAttempts(tx,a).where("id","=",claim.attemptId).where("order_id","=",a.orderId)
    .where("session_id","=",a.sessionId).where("revision_id","=",a.revisionId).forUpdate().executeTakeFirst();
  const payment=payments[0];
  if(!attempt || !payment || payments.length!==1 || payment.id!==claim.paymentId || payment.status!=="pending" ||
    payment.capture_id!==null || payment.amount_minor!==a.amountMinor || payment.currency!==a.currency ||
    attempt.account_id!==a.binding.accountId || attempt.credential_version!==a.credentialVersion ||
    attempt.plan_revision_id!==a.planRevisionId || attempt.plan_key!==a.planKey ||
    attempt.request_hash!==a.revisionHash || !attempt.request_key || !attempt.sent_at ||
    attempt.conversion_trial_claim_id!==a.trialClaimId || attempt.conversion_command_id!==cmd.id ||
    attempt.conversion_remote_customer_id!==a.remoteCustomerId || attempt.conversion_policy!==CONVERSION_POLICY ||
    (current && (attempt.state!=="sending" || attempt.generation!==claim.generation || attempt.lease_owner!==claim.owner)) ||
    attempt.remote_session_id!==null || attempt.remote_intent_id!==null || attempt.remote_item_id!==null ||
    attempt.conversion_remote_subscription_id!==null || attempt.conversion_first_invoice_id!==null) deny();
  const fact=await consentFact(tx,a,payment.id,claim);
  if(!fact?.facts || typeof fact.facts!=="object" || Array.isArray(fact.facts) ||
    fact.facts.hash!==claim.hash || fact.facts.consentId!==a.consentId || fact.facts.commandId!==cmd.id ||
    fact.facts.attemptId!==attempt.id || fact.facts.trialEnd!==a.trialEnd) deny();
  const original=await originalRoute(tx,payment,a.binding);
  if(!original||!sameRoute(original,a.route)) deny();
  return {context,attempt,payment};
}

/** Once-only durable pre-I/O token consumption; no transport is available in this transaction. */
export async function gateConversionDispatch(tx:CheckoutTx,input:ConversionApproval,epoch:PrivacyEpoch,claim:ConversionClaim) {
  const a=snapshotConversionApproval(input);
  const {context,attempt,payment}=await lockedDispatch(tx,a,claim);
  const {plan,bounds}=await eligible(tx,a,epoch,context);
  const checked=await sql<{deadline:string;remaining:string}>`
    WITH t AS MATERIALIZED (SELECT clock_timestamp() AS n)
    SELECT ${utc(sql<Date>`least(p.lease_until,${at(bounds.dispatchBy)})`)} AS deadline,
      floor(extract(epoch from (least(p.lease_until,${at(bounds.dispatchBy)})-t.n))*1000000)::bigint::text AS remaining
    FROM t,provider_transactions p WHERE p.id=${attempt.id}
      AND p.lease_until>t.n AND p.conversion_trial_end=${at(a.trialEnd)} AND p.sent_at<p.conversion_trial_end
      AND p.conversion_capture_by=${at(bounds.capture)} AND p.conversion_activation_ceiling=${at(bounds.ceiling)}
      AND t.n<${at(bounds.dispatchBy)}`.execute(tx.db);
  const limit=checked.rows[0];
  if(!limit || BigInt(limit.remaining)<=0n) deny();
  // The immutable unique fact is consumed before any possible transport. It
  // cannot be recreated by restart, lease takeover or replay of this claim.
  const inserted=await tx.db.insertInto("payment_events").values({id:generateUuidV7(),...scopeColumns(a),
    account_id:attempt.account_id,payment_id:payment.id,fact_key:gateKey(claim.commandId),kind:"conversion_dispatch_gate",
    source:"checkout",correlation_id:a.correlationId,observed_at:clock,facts:JSON.stringify({
      commandId:claim.commandId,attemptId:attempt.id,owner:claim.owner,generation:claim.generation,hash:claim.hash,
      dispatchBy:limit.deadline})}).onConflict(c=>c.doNothing()).returning("id").executeTakeFirst();
  if(!inserted) deny();
  const send:ConversionSend={attemptId:attempt.id,paymentId:payment.id,commandId:claim.commandId,reference:attempt.reference,
    requestKey:attempt.request_key!,projectId:a.projectId,environment:"test",accountId:attempt.account_id,
    merchantRef:a.binding.merchantRef,remoteCustomerId:a.remoteCustomerId,credentialVersion:a.credentialVersion,
    providerPlanId:plan.providerPlanId,amountMinor:a.amountMinor,currency:a.currency,route:Object.freeze({...a.route}),
    trialEnd:a.trialEnd,captureBy:bounds.capture,activationCeiling:bounds.ceiling,dispatchBy:limit.deadline,noRecurringDebits:true};
  return {send:Object.freeze(send),remainingMicros:limit.remaining};
}

/** A synthetic response is not proof of capture or aliases. Keep the original attempt due for read-only recovery. */
export async function recordConversionDispatch(tx:CheckoutTx,a:ConversionApproval,claim:ConversionClaim,outcome:"acknowledged"|"unknown"|"not_sent") {
  const {attempt,payment}=await lockedDispatch(tx,a,claim,false);
  const proof=await tx.db.selectFrom("payment_events").select("id").where("payment_id","=",payment.id)
    .where("project_id","=",a.projectId).where("environment","=",a.environment)
    .where("customer_id","=",a.customerId).where("account_id","=",attempt.account_id)
    .where("fact_key","=",gateKey(claim.commandId)).where("kind","=","conversion_dispatch_gate").executeTakeFirst();
  if(!proof) deny();
  const now=await tx.readClockTimestamp();
  await appendFact(tx,payment,{key:"conversion:dispatch-result:"+claim.commandId,kind:"conversion_dispatch_result",source:"checkout",
    at:now,correlationId:a.correlationId,facts:{attemptId:attempt.id,commandId:claim.commandId,generation:claim.generation,outcome}});
  // A stale owner may record minimal evidence, never modify a successor projection.
  await tx.db.updateTable("provider_transactions").set({state:"uncertain",lease_owner:null,lease_until:null,next_reconcile_at:clock})
    .where("id","=",attempt.id).where("generation","=",claim.generation).where("lease_owner","=",claim.owner)
    .where("state","=","sending").where(sql<boolean>`lease_until>clock_timestamp()`).execute();
}
