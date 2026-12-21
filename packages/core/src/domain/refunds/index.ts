import { createHash } from "node:crypto";
import { types } from "node:util";
import { sql, type Selectable } from "kysely";
import { RooqxError, isRooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor } from "../../foundation/money";
import { generateReference } from "../../foundation/reference";
import { decodePgInt8, encodePgInt8 } from "../../infra/database/codecs";
import type { DatabaseSchema, RefundsTable, PaymentsTable, AdjustmentCasesTable } from "../../infra/database/schema";
import type { DatabaseTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import { lockCustomer, scopeColumns } from "../checkout/orders";
import { refundCapacity, transitionRefund, type RefundOutcome } from "./policy";
import { assessConfirmedRefund } from "../credits/purchase";
import { observationIdentity, reservationFactKey } from "./facts";

/** Caller-owned pinned transaction; commit must be known before any dispatch. */
export type RefundTx = DatabaseTransaction<DatabaseSchema>;
/** Server-authorized owner and original payment. Authorization must run on every call. */
export interface RefundScope {
  readonly projectId:string;
  readonly environment:"test"|"live";
  readonly customerId:string;
  readonly paymentId:string;
}
/** Exact minor units; omission means remaining capacity, and is distinct from an explicit amount. */
export interface RefundRequest extends RefundScope {
  readonly businessKey:string;
  readonly currency:string;
  readonly amountMinor?:bigint;
  readonly reverseUnits?:boolean;
  readonly actorRef:string;
  readonly destination:string;
}
/** Stored local reservation; no field grants permission to send. */
export type Refund = Selectable<RefundsTable>;
const OPERATION="refund-reservation-v1";

function invalid():never { throw new RooqxError("VALIDATION_ERROR"); }
function opaque(value:unknown):string {
  if(typeof value!=="string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) invalid();
  return value;
}
// Snapshot only data properties before I/O so mutation and accessors cannot alter approved intent.
function data(input:unknown):Record<string,unknown> {
  if(typeof input!=="object" || input===null || types.isProxy(input) ||
    ![Object.prototype,null].includes(Object.getPrototypeOf(input))) invalid();
  const copy:Record<string,unknown>={};
  for(const key of Reflect.ownKeys(input)) {
    if(typeof key!=="string" || ["__proto__","prototype","constructor"].includes(key)) invalid();
    const d=Object.getOwnPropertyDescriptor(input,key);
    if(!d || !("value" in d)) invalid();
    copy[key]=d.value;
  }
  return copy;
}
function scopeSnapshot(input:RefundScope):RefundScope {
  const s=data(input);
  const projectId=assertUuidV7(s.projectId),customerId=assertUuidV7(s.customerId),paymentId=assertUuidV7(s.paymentId);
  if(s.environment!=="test" && s.environment!=="live") invalid();
  return {projectId,customerId,paymentId,environment:s.environment};
}
function requestSnapshot(input:RefundRequest):RefundRequest {
  const r=data(input), scope=scopeSnapshot(r as unknown as RefundScope);
  if(Object.keys(r).some(k=>!["projectId","environment","customerId","paymentId","businessKey","currency","amountMinor","reverseUnits","actorRef","destination"].includes(k))) invalid();
  if(typeof r.currency!=="string" || !/^[A-Z]{3}$/.test(r.currency)) invalid();
  if(r.amountMinor!==undefined) assertPositivePrincipalMinor(r.amountMinor as bigint);
  if(r.reverseUnits!==undefined && typeof r.reverseUnits!=="boolean") invalid();
  return {...scope,businessKey:opaque(r.businessKey),currency:r.currency,actorRef:opaque(r.actorRef),destination:opaque(r.destination),
    ...(r.amountMinor===undefined?{}:{amountMinor:r.amountMinor as bigint}),
    ...(r.reverseUnits===undefined?{}:{reverseUnits:r.reverseUnits as boolean})};
}
function refundQuery(tx:RefundTx,s:RefundScope) {
  return tx.db.selectFrom("refunds").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId);
}
async function lockedPayment(tx:RefundTx,s:RefundScope) {
  await lockCustomer(tx,s);
  const p=await tx.db.selectFrom("payments").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("id","=",s.paymentId)
    .forUpdate().executeTakeFirst();
  if(!p || p.status!=="succeeded" || p.capture_id===null || p.captured_at===null) invalid();
  return p;
}
async function lockedRefunds(tx:RefundTx,s:RefundScope) {
  return refundQuery(tx,s).orderBy("id").forUpdate().execute();
}
async function assessedRefundIds(tx:RefundTx,s:RefundScope):Promise<ReadonlySet<string>> {
  const rows=await tx.db.selectFrom("refund_assessments").select("refund_id").where("payment_id","=",s.paymentId)
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId).execute();
  return new Set(rows.map(r=>r.refund_id));
}
function hasDeferredCredits(refunds:readonly Refund[],assessed:ReadonlySet<string>,cases:readonly Pick<ReviewCase,"kind"|"case_ref">[]):boolean {
  return refunds.some(r=>r.status==="succeeded" && !assessed.has(r.id) && cases.some(c=>
    c.kind==="refund_credit_pending" && c.case_ref.startsWith(`refund:${r.id}:`)));
}
async function blockedPayment(tx:RefundTx,s:RefundScope):Promise<boolean> {
  const cases=await tx.db.selectFrom("adjustment_cases").select(["kind","case_ref","resolution"]).where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId).execute();
  if(cases.some(c=>c.resolution===null)) return true;
  if(!cases.some(c=>c.kind==="refund_credit_pending")) return false;
  // Even a closed review cannot discard an unassessed, explicitly deferred credit obligation.
  return hasDeferredCredits(await refundQuery(tx,s).execute(),await assessedRefundIds(tx,s),cases);
}
async function projectRefunds(tx:RefundTx,s:RefundScope,principal:bigint,rows:readonly Refund[]) {
  const confirmed=rows.filter(r=>r.status==="succeeded").reduce((a,r)=>a+decodePgInt8(r.amount_minor),0n);
  const active=rows.some(r=>!["succeeded","failed","reversed"].includes(r.status));
  const refund_status=confirmed>=principal?"full":confirmed>0n?"partial":active?"pending":"none";
  await tx.db.updateTable("payments").set({refund_status}).where("id","=",s.paymentId)
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId).execute();
}

/**
 * Reserves from stored capture facts in one transaction. Replays return the original amount and
 * reference even after balances change. Same owner/key with changed intent throws IDEMPOTENCY_CONFLICT.
 * Invalid scope, currency, policy or capacity throws VALIDATION_ERROR without reserving.
 * Commit the result before claiming a send; reconcile an unknown commit with this same request.
 */
export async function reserveRefund(tx:RefundTx,input:RefundRequest):Promise<Refund> {
  const r=requestSnapshot(input);
  const project=await tx.db.selectFrom("projects").select("id").where("id","=",r.projectId).executeTakeFirst();
  if(!project) invalid();
  const requestHash=createHash("sha256").update(JSON.stringify([1,r.paymentId,r.currency,
    r.amountMinor?.toString()??null,r.reverseUnits??null,r.destination])).digest("hex");
  // A single local transaction completes this private command namespace; it has no remote lease.
  const namespace={project_id:r.projectId,environment:r.environment,owner_scope:r.customerId,
    operation_kind:OPERATION,business_key:r.businessKey};
  await tx.db.insertInto("idempotency_keys").values({id:generateUuidV7(),...namespace,hash_version:1,
    request_hash:requestHash,state:"claimed",resource_id:null,outcome:null,cache_until:null,safe_response:null,
    lease_owner:null,lease_until:null,next_reconcile_at:null,last_admitted_at:null,last_error_code:null})
    .onConflict(c=>c.columns(["project_id","environment","owner_scope","operation_kind","business_key"]).doNothing()).execute();
  const command=await tx.db.selectFrom("idempotency_keys").selectAll().where("project_id","=",r.projectId)
    .where("environment","=",r.environment).where("owner_scope","=",r.customerId).where("operation_kind","=",OPERATION)
    .where("business_key","=",r.businessKey).forUpdate().executeTakeFirstOrThrow();
  if(command.hash_version!==1) throw new RooqxError("OUTCOME_UNKNOWN");
  if(command.request_hash!==requestHash) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  const payment=await lockedPayment(tx,r);
  if(command.resource_id!==null) {
    const prior=await refundQuery(tx,r).where("id","=",command.resource_id).executeTakeFirst();
    if(!prior || prior.business_key!==r.businessKey || prior.account_id!==payment.account_id || command.state!=="completed")
      throw new RooqxError("OUTCOME_UNKNOWN");
    await audit(tx,r,prior.id,"refund.replay",r.actorRef,command.id);
    return prior;
  }
  if(command.state!=="claimed") throw new RooqxError("OUTCOME_UNKNOWN");
  const account=await tx.db.selectFrom("merchant_provider_accounts").selectAll().where("project_id","=",r.projectId)
    .where("environment","=",r.environment).where("id","=",payment.account_id).executeTakeFirst();
  if(!account || account.verified_at===null || account.disabled_at!==null || payment.currency!==r.currency ||
    payment.dispute_status!=="none" || await blockedPayment(tx,r)) invalid();
  const revision=await tx.db.selectFrom("order_revisions").selectAll().where("id","=",payment.revision_id)
    .where("project_id","=",r.projectId).where("environment","=",r.environment).where("customer_id","=",r.customerId).executeTakeFirstOrThrow();
  const purchasePolicy=revision.mode==="credits" && typeof revision.terms==="object" && revision.terms!==null &&
    !Array.isArray(revision.terms) ? revision.terms.reverseUnits??true : false;
  if(typeof purchasePolicy!=="boolean") invalid();
  const reverseUnits=r.reverseUnits??purchasePolicy;
  if(revision.mode!=="credits" && reverseUnits) invalid();
  const previous=await lockedRefunds(tx,r);
  if(previous.some(f=>f.account_id!==payment.account_id || f.currency!==payment.currency)) invalid();
  const capacity=refundCapacity(decodePgInt8(payment.amount_minor),previous.map(f=>({amount:decodePgInt8(f.amount_minor),status:f.status})));
  // Flutterwave v3 supplies no safe correlation for overlapping automatic refunds.
  if(account.provider==="flutterwave" && capacity.reserved>0n) invalid();
  const amount=r.amountMinor??capacity.remaining;
  assertPositivePrincipalMinor(amount);
  if(amount>capacity.remaining) invalid();
  const now=await tx.readClockTimestamp();
  const refund=await tx.db.insertInto("refunds").values({id:generateUuidV7(),...scopeColumns(r),payment_id:r.paymentId,
    account_id:payment.account_id,amount_minor:encodePgInt8(amount),currency:payment.currency,business_key:r.businessKey,
    provider_ref:generateReference("refund"),remote_id:null,reverse_units:reverseUnits,allocation:null,sent_at:null,
    status:"pending",lease_owner:null,lease_until:null,next_reconcile_at:now,last_admitted_at:null,last_error_code:null})
    .returningAll().executeTakeFirstOrThrow();
  await tx.db.insertInto("payment_events").values({id:generateUuidV7(),...scopeColumns(r),account_id:payment.account_id,
    payment_id:payment.id,refund_id:refund.id,case_id:null,fact_key:reservationFactKey(refund.id),kind:"refund_reserved",
    source:"refunds",correlation_id:command.id,observed_at:now,
    facts:JSON.stringify({destination:r.destination,purchasePolicy,reverseUnits,amountMinor:refund.amount_minor,currency:refund.currency})}).execute();
  await tx.db.updateTable("idempotency_keys").set({state:"completed",resource_id:refund.id,outcome:"applied"})
    .where("id","=",command.id).execute();
  await projectRefunds(tx,r,decodePgInt8(payment.amount_minor),[...previous,refund]);
  await audit(tx,r,refund.id,"refund.reserve",r.actorRef,command.id);
  return refund;
}
async function audit(tx:RefundTx,s:RefundScope,refundId:string,action:string,actor:string,correlationId:string) {
  await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:s.projectId,environment:s.environment,
    action,actor_ref:actor,resource_ref:refundId,command_ref:null,correlation_id:correlationId,reason_code:null,outcome:"recorded"}).execute();
}

/** Fences local projection writes; expiry permits observation only, never an automatic resend. */
export interface RefundLease { readonly owner:string; readonly generation:string }
/** Internal dispatcher result; HTTP is allowed only after a known committed dispatch result. */
export interface RefundClaim {
  readonly kind:"dispatch"|"reconcile"|"busy"|"terminal";
  readonly refund:Refund;
  readonly captureId:string;
  readonly lease?:RefundLease;
}

/**
 * Claims a pending first send, or an observation-only recovery generation for 60 seconds.
 * Only one committed dispatch result may send. Pass "observe" for webhook or repair reads;
 * this never marks a pending reservation as sent. An unresolved send only reconciles.
 * The returned reference, original account and charge must be reused outside this transaction.
 */
export async function claimRefund(tx:RefundTx,input:RefundScope,refundId:string, admission:"dispatch"|"observe" = "dispatch"):Promise<RefundClaim> {
  const s=scopeSnapshot(input);assertUuidV7(refundId);
  if(admission!=="dispatch" && admission!=="observe") invalid();
  const payment=await lockedPayment(tx,s);
  const refunds=await lockedRefunds(tx,s), refund=refunds.find(r=>r.id===refundId);
  if(!refund || refund.account_id!==payment.account_id || refund.currency!==payment.currency) invalid();
  const now=await tx.readClockTimestamp();
  if(refund.lease_until!==null && refund.lease_until>now && refund.lease_owner!==null)
    return {kind:refund.status==="succeeded"||refund.status==="failed"?"terminal":"busy",refund,captureId:payment.capture_id!};
  const terminal=["succeeded","failed","reversed"].includes(refund.status);
  // A reservation cannot authorize a new send after the original merchant is disabled.
  const merchant=await tx.db.selectFrom("merchant_provider_accounts").select(["verified_at","disabled_at"])
    .where("project_id","=",s.projectId).where("environment","=",s.environment)
    .where("id","=",payment.account_id).executeTakeFirst();
  const merchantReady=merchant!==undefined && merchant.verified_at!==null && merchant.disabled_at===null;
  // Notification and repair reads can never spend first-send authority.
  const dispatch=admission==="dispatch" && merchantReady && safeRefundHistory(payment,refunds) && refund.status==="pending" && refund.sent_at===null && payment.dispute_status==="none" && !await blockedPayment(tx,s);
  const lease={owner:generateUuidV7(),generation:encodePgInt8(decodePgInt8(refund.generation)+1n)};
  const updated=await tx.db.updateTable("refunds").set({lease_owner:lease.owner,generation:lease.generation,
    lease_until:new Date(now.getTime()+60000),last_admitted_at:now,attempts:refund.attempts+1,
    next_reconcile_at:new Date(now.getTime()+60000),
    ...(dispatch?{status:"sending" as const,sent_at:now}:{})})
    .where("id","=",refund.id).where("project_id","=",s.projectId).where("environment","=",s.environment)
    .returningAll().executeTakeFirstOrThrow();
  return {kind:dispatch?"dispatch":terminal?"terminal":"reconcile",refund:updated,captureId:payment.capture_id!,lease};
}

/**
 * Server-verified normalized evidence from the original merchant/charge, obtained outside locks.
 * Never accept browser metadata or raw provider payloads. Owner/generation belong to a local claim.
 */
export interface RefundEvidence extends RefundLease {
  readonly factKey:string;
  readonly outcome:RefundOutcome;
  readonly accountId:string;
  readonly captureId:string;
  readonly reference:string;
  readonly amountMinor:bigint;
  readonly currency:string;
  readonly remoteId?:string;
  readonly actorRef:string;
}
function evidenceSnapshot(input:RefundEvidence):RefundEvidence {
  const e=data(input);
  assertUuidV7(e.owner);assertUuidV7(e.accountId);
  if(typeof e.generation!=="string" || encodePgInt8(decodePgInt8(e.generation))!==e.generation) invalid();
  if(!["processing","uncertain","needs_attention","succeeded","failed"].includes(e.outcome as string)) invalid();
  assertPositivePrincipalMinor(e.amountMinor as bigint);
  for(const v of [e.captureId,e.reference,...(e.remoteId===undefined?[]:[e.remoteId])])
    if(typeof v!=="string" || v.length===0 || v.length>512 || /[\x00-\x1f\x7f]/u.test(v)) invalid();
  if(typeof e.currency!=="string" || !/^[A-Z]{3}$/.test(e.currency)) invalid();
  return {owner:e.owner as string,generation:e.generation,factKey:opaque(e.factKey),outcome:e.outcome as RefundOutcome,
    accountId:e.accountId as string,captureId:e.captureId as string,reference:e.reference as string,
    amountMinor:e.amountMinor as bigint,currency:e.currency,actorRef:opaque(e.actorRef),
    ...(e.remoteId===undefined?{}:{remoteId:e.remoteId as string})};
}
type Payment = Selectable<PaymentsTable>;
type ReviewCase = Selectable<AdjustmentCasesTable>;

function safeRefundHistory(payment:Payment,refunds:readonly Refund[]):boolean {
  if(refunds.some(r=>r.account_id!==payment.account_id || r.currency!==payment.currency)) return false;
  try {
    refundCapacity(decodePgInt8(payment.amount_minor),refunds.map(r=>({amount:decodePgInt8(r.amount_minor),status:r.status})));
    return true;
  } catch(error) {
    if(isRooqxError(error) && error.code==="VALIDATION_ERROR") return false;
    throw error;
  }
}
async function lockedReviewCases(tx:RefundTx,s:RefundScope):Promise<ReviewCase[]> {
  return tx.db.selectFrom("adjustment_cases").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId)
    .orderBy("id").forUpdate().execute();
}
async function ensureReview(tx:RefundTx,s:RefundScope,refund:Refund,now:Date,eventId:string,cases:ReviewCase[],
  kind:"refund_inconsistent"|"refund_credit_pending"="refund_inconsistent"):Promise<ReviewCase> {
  const prefix=`refund:${refund.id}:`;
  const existing=cases.find(c=>c.kind===kind && c.resolution===null && c.case_ref.startsWith(prefix));
  if(existing) return existing;
  // A closed incident keeps its resolution. A later distinct fact needs a new assigned freeze.
  const incident=await tx.db.insertInto("adjustment_cases").values({id:generateUuidV7(),...scopeColumns(s),
    account_id:refund.account_id,payment_id:s.paymentId,case_ref:`${prefix}${kind}:${eventId}`,kind,
    amount_minor:null,currency:null,state:"open",assigned_to:kind==="refund_credit_pending"?"refund-credit-review":"refund-review",
    deadline:new Date(now.getTime()+86400000),resolution:null,lease_owner:null,lease_until:null,
    next_reconcile_at:now,last_admitted_at:null,last_error_code:"OUTCOME_UNKNOWN"}).returningAll().executeTakeFirstOrThrow();
  cases.push(incident);
  return incident;
}

type CreditDisposition = {status:"not_required"|"assessed";newAssessment:boolean} |
  {status:"pending_review";newAssessment:false;case:ReviewCase};
async function creditDisposition(tx:RefundTx,s:RefundScope,payment:Payment,refund:Refund,current:readonly Refund[],
  cases:ReviewCase[],now:Date,eventId:string,safeVerifiedSuccess:boolean):Promise<CreditDisposition> {
  if(refund.status!=="succeeded") return {status:"not_required",newAssessment:false};
  const revision=await tx.db.selectFrom("order_revisions").select("mode").where("id","=",payment.revision_id)
    .where("project_id","=",s.projectId).where("environment","=",s.environment).where("customer_id","=",s.customerId)
    .executeTakeFirstOrThrow();
  if(revision.mode!=="credits") return {status:"not_required",newAssessment:false};
  const assessed=await assessedRefundIds(tx,s);
  if(assessed.has(refund.id)) return {status:"assessed",newAssessment:false};
  // Closing a case is not an assessment. Previously deferred confirmed amounts need reviewed
  // disposition before a cumulative calculation could consume that unresolved history.
  const deferred=hasDeferredCredits(current,assessed,cases);
  if(safeVerifiedSuccess && !deferred) {
    const result=await assessConfirmedRefund(tx,{...s,groupId:eventId,reason:"refund-confirmed"},payment.id,refund.id);
    if(result.status!=="paused") return {status:"assessed",newAssessment:result.status==="assessed"};
  }
  const pending=await ensureReview(tx,s,refund,now,eventId,cases,"refund_credit_pending");
  return {status:"pending_review",newAssessment:false,case:pending};
}
async function appendObservation(tx:RefundTx,s:RefundScope,refund:Refund,e:RefundEvidence,now:Date,eventId:string,
  identity:{key:string;digest:string},active:boolean,credit:CreditDisposition,incident?:ReviewCase) {
  // The parent lock serializes lookup and insert. Never suppress an insert and audit an orphan ID.
  await tx.db.insertInto("payment_events").values({id:eventId,...scopeColumns(s),account_id:refund.account_id,payment_id:s.paymentId,
    refund_id:refund.id,case_id:incident?.id??null,fact_key:identity.key,kind:active?"refund_observed":"refund_stale_evidence",
    source:"refunds",correlation_id:eventId,observed_at:now,
    facts:JSON.stringify({digest:identity.digest,outcome:e.outcome,accountId:e.accountId,captureId:e.captureId,reference:e.reference,
      amountMinor:e.amountMinor.toString(),currency:e.currency,remoteId:e.remoteId??null,creditDisposition:credit.status,
      creditCaseId:credit.status==="pending_review"?credit.case.id:null})}).execute();
}
async function enqueueRefundHook(tx:RefundTx,s:RefundScope,refund:Refund,eventId:string,now:Date,attention:boolean,incident?:ReviewCase) {
  const reserved=await tx.db.selectFrom("payment_events").select("facts").where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("account_id","=",refund.account_id).where("refund_id","=",refund.id)
    .where("kind","=","refund_reserved").where("fact_key","in",[reservationFactKey(refund.id),`refund:${refund.id}:reserved`])
    .executeTakeFirstOrThrow();
  const destination=typeof reserved.facts==="object" && reserved.facts!==null && !Array.isArray(reserved.facts)?reserved.facts.destination:undefined;
  opaque(destination);
  const hook=attention?"onRefundNeedsAttention":"onRefundSucceeded";
  // New incidents notify again; success stays one permanent business effect per refund.
  const eventKey=`refund:${refund.id}:${hook}${attention && incident?`:${incident.id}`:""}`;
  await tx.db.insertInto("hook_deliveries").values({id:generateUuidV7(),project_id:s.projectId,environment:s.environment,
    event_key:eventKey,destination:destination as string,delivery_key:generateUuidV7(),receipt_id:null,
    envelope:JSON.stringify({version:1,id:eventId,kind:hook,refundId:refund.id,paymentId:s.paymentId,customerId:s.customerId,
      amountMinor:refund.amount_minor,currency:refund.currency,caseId:incident?.id??null}),state:"pending",lease_owner:null,lease_until:null,
    next_reconcile_at:now,last_admitted_at:null,last_error_code:null})
    .onConflict(c=>c.columns(["project_id","environment","event_key","destination"]).doNothing()).execute();
}

/** Record an inconclusive read under the refund's canonical locks, without releasing capacity.
 * Local deadline review can run independently of provider admission; the provider due time is
 * changed only by a current observation generation (or a known unclaimed lookup-only incident).
 */
export async function scheduleRefundRead(tx:RefundTx,input:RefundScope,refundId:string,options:{
  generation:string;owner?:string;review:boolean;localOnly:boolean;nextAt:Date;
}):Promise<boolean> {
  const s=scopeSnapshot(input);
  await lockedPayment(tx,s);
  const refunds=await lockedRefunds(tx,s),refund=refunds.find(r=>r.id===refundId);
  if(!refund || refund.generation!==options.generation || ["succeeded","failed","reversed"].includes(refund.status)) return false;
  const now=await tx.readClockTimestamp();
  if(options.owner && (refund.lease_owner!==options.owner || !refund.lease_until || refund.lease_until<=now)) return false;
  const aged=now.getTime()-(refund.sent_at??refund.created_at).getTime()>=72*3600000;
  const review=options.review || aged;
  if(!options.localOnly && (options.owner || !refund.lease_until || refund.lease_until<=now)) {
    await tx.db.updateTable("refunds").set({next_reconcile_at:options.nextAt,last_error_code:review?"verification_required":"unresolved",
      ...(options.owner?{lease_owner:null,lease_until:null}:{})}).where("id","=",refund.id).execute();
  }
  if(!review) return false;
  if(options.localOnly) {
    const recorded=await tx.db.selectFrom("audit_logs").select("id").where("project_id","=",s.projectId).where("environment","=",s.environment)
      .where("action","=","refund.read.review").where("resource_ref","=",refund.id).executeTakeFirst();
    if(recorded) return false;
  }
  const cases=await lockedReviewCases(tx,s);
  const incident=await ensureReview(tx,s,refund,now,generateUuidV7(),cases);
  const prior=await tx.db.selectFrom("audit_logs").select("id").where("project_id","=",s.projectId).where("environment","=",s.environment)
    .where("action","=","refund.read.review").where("resource_ref","=",refund.id).where("correlation_id","=",incident.id).executeTakeFirst();
  if(prior) return false;
  await tx.db.updateTable("adjustment_cases").set({last_error_code:"verification_required"}).where("id","=",incident.id).execute();
  await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:s.projectId,environment:s.environment,action:"refund.read.review",actor_ref:incident.assigned_to,
    resource_ref:refund.id,command_ref:null,correlation_id:incident.id,reason_code:"verification_required",outcome:"recorded"}).execute();
  await enqueueRefundHook(tx,s,refund,incident.id,now,true,incident);
  return true;
}

/**
 * Applies verified evidence atomically with projection, optional purchased-credit assessment,
 * audit and durable outbox. Failure rolls back all effects. Duplicate evidence is inert.
 * Stale generations append evidence only; a current verifier must reconcile it. Contradictions
 * remain visible and freeze ordinary refunds. No timeout or lease loss releases capacity.
 */
export async function observeRefund(tx:RefundTx,input:RefundScope,refundId:string,supplied:RefundEvidence):Promise<"applied"|"replayed"|"stale"|"review"> {
  const s=scopeSnapshot(input),e=evidenceSnapshot(supplied);assertUuidV7(refundId);
  const payment=await lockedPayment(tx,s), refunds=await lockedRefunds(tx,s);
  const refund=refunds.find(r=>r.id===refundId);
  if(!refund) invalid();
  const cases=await lockedReviewCases(tx,s);
  const now=await tx.readClockTimestamp();
  const active=refund.generation===e.generation && refund.lease_owner===e.owner && refund.lease_until!==null && refund.lease_until>now;
  const identity=await observationIdentity(tx,s,refund.id,refund.account_id,e,active);
  if(identity.duplicate) return active?"replayed":"stale";
  const eventId=generateUuidV7();
  if(!active) {
    await appendObservation(tx,s,refund,e,now,eventId,identity,false,{status:"not_required",newAssessment:false});
    return "stale";
  }
  let mismatch=identity.conflict || e.accountId!==refund.account_id || e.accountId!==payment.account_id || e.captureId!==payment.capture_id ||
    e.reference!==refund.provider_ref || e.amountMinor!==decodePgInt8(refund.amount_minor) || e.currency!==refund.currency ||
    (refund.remote_id!==null && e.remoteId!==undefined && refund.remote_id!==e.remoteId);
  if(e.remoteId!==undefined) {
    // Different payments of one merchant must not bind the same external refund ID.
    await importRemoteLock(tx,s,refund.account_id,e.remoteId);
    const owner=await tx.db.selectFrom("refunds").select("id").where("project_id","=",s.projectId)
      .where("environment","=",s.environment).where("account_id","=",refund.account_id).where("remote_id","=",e.remoteId).executeTakeFirst();
    mismatch ||= owner!==undefined && owner.id!==refund.id;
  }
  const next=transitionRefund(refund.status,e.outcome);
  let needsReview=mismatch || next.review;
  const status=mismatch ? (["succeeded","failed","reversed"].includes(refund.status)?refund.status:"needs_attention") : next.status;
  const updated=await tx.db.updateTable("refunds").set({status,
    ...(!mismatch && e.remoteId!==undefined ? {remote_id:e.remoteId}:{}),
    next_reconcile_at:["succeeded","failed"].includes(status)?null:new Date(now.getTime()+60000)})
    .where("id","=",refund.id).where("generation","=",e.generation).where("lease_owner","=",e.owner)
    .returningAll().executeTakeFirstOrThrow();
  const current=refunds.map(r=>r.id===refund.id?updated:r);
  needsReview ||= !safeRefundHistory(payment,current);
  let incident=needsReview?await ensureReview(tx,s,refund,now,eventId,cases):undefined;
  // An unrelated reservation's case cannot erase a safe confirmed refund's credit obligation.
  // Reverification also repairs a missing assessment on an already-succeeded cash projection.
  const credit=await creditDisposition(tx,s,payment,updated,current,cases,now,eventId,
    !mismatch && e.outcome==="succeeded" && !needsReview);
  if(credit.status==="pending_review") { needsReview=true;incident=credit.case; }
  await appendObservation(tx,s,refund,e,now,eventId,identity,true,credit,incident);
  await projectRefunds(tx,s,decodePgInt8(payment.amount_minor),current);
  await audit(tx,s,refund.id,"refund.observe",e.actorRef,eventId);
  if(needsReview || status!==refund.status && (status==="succeeded" || status==="needs_attention") || credit.newAssessment) {
    await enqueueRefundHook(tx,s,refund,eventId,now,needsReview || status==="needs_attention",incident);
  }
  // Credit eligibility can wait on a lot lock beyond this worker's deadline.
  const fenced=await tx.db.selectFrom("refunds").select("id").where("id","=",refund.id)
    .where("generation","=",e.generation).where("lease_owner","=",e.owner)
    .where("lease_until",">",sql<Date>`clock_timestamp()`).executeTakeFirst();
  if(!fenced) throw new RooqxError("IDEMPOTENCY_IN_PROGRESS");
  return needsReview?"review":"applied";
}

async function importRemoteLock(tx:RefundTx,s:RefundScope,accountId:string,remoteId:string) {
  const key=JSON.stringify(["rqxp:refund-remote",tx.schema,s.projectId,s.environment,accountId,remoteId]);
  await sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`.execute(tx.db);
}
